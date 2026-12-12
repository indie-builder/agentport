import { appendStreamEvent, fail } from '@agentport/core';
import { logEvent, type Logger } from '@agentport/core/logger';
import * as S from '@agentport/shared';
import {
  channelEventSchema,
  channelEventsConnectionName,
  channelStreamKey,
  chatEventSchema,
  DATA_DOMAIN_BUILDS_QUEUE,
  DATA_DOMAIN_ENRICHMENTS_QUEUE,
  EVAL_RUNS_QUEUE,
  isActiveJobState,
  isRedisStreamId,
  KNOWLEDGE_CANCEL_PAYLOAD,
  KNOWLEDGE_JOBS_QUEUE,
  knowledgeCancelKey,
  liveWebhookEventSchema,
  parseJsonAs,
  RUN_CANCEL_PAYLOAD,
  runCancelKey,
  runEventsConnectionName,
  RUNS_QUEUE,
  runStreamKey,
  RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
  SERVER_SHUTDOWN_MESSAGE,
  STREAM_INTERRUPTED_MESSAGE,
  STREAM_TTL_SECONDS,
  webhookLiveConnectionName,
  webhookLiveStreamKey,
} from '@agentport/shared';
import { createBunRedisClient, type JobsOptions, Queue } from 'bullmq';
import { RedisClient } from 'bun';

type QueueEntry = { queue: Queue; conn: ReturnType<typeof createBunRedisClient> };
type StreamEntry = [string, string[]];
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

export function createLazyRedis(opts: { connectionTimeout?: number; idleTimeout?: number } = {}) {
  const pool = new Map<string, { client: RedisClient; connecting?: Promise<void> | undefined }>();
  const drop = (url: string, target: RedisClient) => {
    if (pool.get(url)?.client === target) pool.delete(url);
    target.onclose = () => undefined;
    target.close();
  };
  return {
    async get(url: string): Promise<RedisClient> {
      let entry = pool.get(url);
      if (!entry) {
        const c = new RedisClient(url, {
          connectionTimeout: opts.connectionTimeout ?? 3_000,
          ...(opts.idleTimeout === undefined ? {} : { idleTimeout: opts.idleTimeout }),
          autoReconnect: false,
        });
        const cur: { client: RedisClient; connecting?: Promise<void> | undefined } = { client: c };
        c.onclose = () => {
          if (pool.get(url) === cur) pool.delete(url);
        };
        pool.set(url, (entry = cur));
      }
      if (!entry.client.connected) {
        const cur = entry;
        cur.connecting ??= cur.client
          .connect()
          .catch((err) => {
            drop(url, cur.client);
            throw err;
          })
          .finally(() => {
            cur.connecting = undefined;
          });
        await cur.connecting;
      }
      return entry.client;
    },
    drop,
    close(): void {
      for (const { client: c } of pool.values()) {
        c.onclose = () => undefined;
        c.close();
      }
      pool.clear();
    },
  };
}

let redisUrl: string | undefined;
let logger: Logger | undefined;
let client: RedisClient | undefined;
let queueConnection: ReturnType<typeof createBunRedisClient> | undefined;
const channelPool = createLazyRedis({ connectionTimeout: 1_000, idleTimeout: 1_000 });
const queues = new Map<string, QueueEntry>();
const subscriptions = new Set<() => void>();
const READ_PAGE_SIZE = 128;
const MAX_PENDING_ENTRIES = 1_024;
const isRedisServerError = (err: unknown): boolean =>
  err instanceof Error && 'code' in err && err.code === 'ERR_REDIS_SERVER_ERROR';

const compareStreamIds = (a: string, b: string) => {
  const [aMs = 0, aSeq = 0] = a.split('-').map(Number);
  const [bMs = 0, bSeq = 0] = b.split('-').map(Number);
  return aMs !== bMs ? aMs - bMs : aSeq - bSeq;
};

const parseStreamEntry = <T>(entry: StreamEntry, parse: (p: string) => T | null): T | null => {
  const idx = entry[1].indexOf('payload');
  return parse((idx >= 0 ? entry[1][idx + 1] : undefined) ?? '');
};

function isStreamTrimmed(info: unknown): boolean {
  if (!info || typeof info !== 'object') return false;
  const r = info as Record<string, unknown>;
  const [added, len] = [Number(r['entries-added']), Number(r.length)];
  return Number.isFinite(added) && Number.isFinite(len) && added > len;
}

export function configureQueueProducer(url: string, log?: Logger): void {
  redisUrl ??= url;
  logger ??= log;
}

const requireRedisUrl = () => {
  if (redisUrl === undefined) throw new Error('Queue producer used before configureQueueProducer(redisUrl)');
  return redisUrl;
};
const logErr = (queue: string) => (err: unknown) => {
  if (logger) logEvent(logger, 'queue error', { queue }, 'error', { err: asError(err) });
};
const getConn = () => {
  if (!queueConnection) {
    queueConnection = createBunRedisClient(
      new RedisClient(requireRedisUrl(), { connectionTimeout: 3_000, autoReconnect: false }),
    );
    queueConnection.on('error', logErr('redis'));
  }
  return queueConnection;
};

function resetQueueConnection(broken: ReturnType<typeof createBunRedisClient>): void {
  if (queueConnection === broken) queueConnection = undefined;
  for (const [k, entry] of queues) {
    if (entry.conn === broken) {
      queues.delete(k);
      void entry.queue.close().catch(() => undefined);
    }
  }
  void broken.quit().catch(() => undefined);
}

export function lazyQueue<T>(name: string, skipMetasUpdate = false): Queue<T> {
  const key = skipMetasUpdate ? `mon:${name}` : name;
  let entry = queues.get(key);
  if (!entry) {
    const conn = getConn();
    const queue = new Queue(name, { connection: conn, ...(skipMetasUpdate ? { skipMetasUpdate: true } : {}) });
    queue.on('error', logErr(name));
    queues.set(key, (entry = { queue, conn }));
    const current = entry;
    void queue.waitUntilReady().catch((err) => {
      if (queues.get(key) === current) {
        logErr(name)(err);
        queues.delete(key);
        void queue.close().catch(() => undefined);
      }
      if (conn.status !== 'ready') resetQueueConnection(conn);
    });
  }
  return entry.queue as Queue<T>;
}

export async function closeQueue(name: string): Promise<void> {
  const entry = queues.get(name);
  if (!entry) return;
  queues.delete(name);
  await entry.queue.close();
}

export interface EnqueueWithCompensationOptions<T, N extends string = string> {
  queue: Queue<T, unknown, N>;
  jobName: Parameters<Queue<T, unknown, N>['add']>[0];
  jobId: string;
  payload: Parameters<Queue<T, unknown, N>['add']>[1];
  jobOptions: JobsOptions;
  verifyActive?: boolean;
  isProgressedInDb?: () => Promise<boolean>;
  compensate: (err: unknown) => Promise<void>;
  onError?: (err: unknown) => void;
  failureMessage: string;
}

export async function enqueueWithCompensation<T, N extends string = string>(
  opts: EnqueueWithCompensationOptions<T, N>,
): Promise<void> {
  const {
    queue,
    jobName,
    jobId,
    payload,
    jobOptions,
    verifyActive,
    isProgressedInDb,
    compensate,
    onError,
    failureMessage,
  } = opts;
  try {
    if (!verifyActive) {
      await queue.add(jobName, payload, jobOptions);
      return;
    }
    const existing = await queue.getJob(jobId);
    if (existing) {
      const st = await existing.getState();
      if (st === 'completed' || st === 'failed') await existing.remove().catch(() => undefined);
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await queue.add(jobName, payload, jobOptions);
      const after = await queue.getJob(jobId);
      const st = after ? await after.getState() : null;
      if (st !== null && isActiveJobState(st)) return;
      if (st === null || st === 'completed' || st === 'failed') {
        if (isProgressedInDb && (await isProgressedInDb())) return;
        if (attempt === 0 && after) {
          await after.remove().catch(() => undefined);
          continue;
        }
      }
      throw new Error(`job ${jobId} not active after enqueue (state=${st ?? 'missing'})`);
    }
  } catch (err) {
    await compensate(err).catch(() => undefined);
    onError?.(err);
    fail('SERVICE_UNAVAILABLE', failureMessage, { cause: err });
  }
}

export const getQueue = () => lazyQueue<S.AgentRunJob>(RUNS_QUEUE);
export const getEvalQueue = () => lazyQueue<S.EvalRunJob>(EVAL_RUNS_QUEUE);
export const getKnowledgeQueue = () => lazyQueue<S.KnowledgeJobQueuePayload>(KNOWLEDGE_JOBS_QUEUE);
export const getRuntimeEnvironmentBuildQueue = () =>
  lazyQueue<S.RuntimeEnvironmentBuildJob>(RUNTIME_ENVIRONMENT_BUILDS_QUEUE);
export const getDataDomainBuildQueue = () => lazyQueue<S.DataDomainBuildJob>(DATA_DOMAIN_BUILDS_QUEUE);
export const getDataDomainEnrichmentQueue = () => lazyQueue<S.DataDomainEnrichmentJob>(DATA_DOMAIN_ENRICHMENTS_QUEUE);
export const getMonitoringQueue = (name: S.MonitoredQueueName): Queue => lazyQueue(name, true);

const getClient = () => {
  if (!client) {
    client = new RedisClient(requireRedisUrl());
    client.onclose = logErr('redis');
  }
  return client;
};
const getChannelClient = () => channelPool.get(requireRedisUrl());

export const publishKnowledgeCancel = async (jobId: string) => {
  await getClient().set(knowledgeCancelKey(jobId), KNOWLEDGE_CANCEL_PAYLOAD, 'EX', STREAM_TTL_SECONDS);
};
export const publishRun = (runId: string, event: S.ChatEvent) =>
  appendStreamEvent(getClient(), runStreamKey(runId), event);
export async function publishChannelEventSafely(
  log: Logger,
  channelId: string,
  event: S.ChannelEvent,
  fields: Record<string, unknown> = {},
): Promise<void> {
  try {
    await appendStreamEvent(await getChannelClient(), channelStreamKey(channelId), event);
  } catch (err) {
    log.warn({ err, channelId, ...fields, type: event.type }, 'channel event publish failed');
  }
}
export async function requestRunCancel(runId: string): Promise<boolean> {
  const r = getClient();
  const key = runCancelKey(runId);
  const [setRes] = await Promise.all([
    r.send('SET', [key, RUN_CANCEL_PAYLOAD, 'EX', String(STREAM_TTL_SECONDS), 'NX']),
    r.publish(key, RUN_CANCEL_PAYLOAD),
  ]);
  return setRes !== null;
}
export const isRunCancelRequested = (runId: string) => getClient().exists(runCancelKey(runId));
const pubWake = (key: string) =>
  getClient()
    .publish(key, S.RUN_WAKE_PAYLOAD)
    .then(() => undefined, logErr('redis'));
export const publishRunWake = (runId: string) => pubWake(S.runWakeKey(runId));
export const publishApprovalWake = (approvalId: string) => pubWake(S.approvalWakeKey(approvalId));

const wakeHub = (() => {
  type Entry = { listeners: Set<() => void>; onMsg: (m: string, ch: string) => void; ready: Promise<void> };
  let [sub, connected]: [RedisClient | undefined, boolean] = [undefined, false];
  const channels = new Map<string, Entry>();
  const fire = (ls: Set<() => void>) => ls.forEach((fn) => fn());
  const getSub = () => {
    if (sub) return sub;
    const c = (sub = new RedisClient(requireRedisUrl()));
    connected = false;
    c.onclose = (err) => channels.size > 0 && logErr('redis')(err);
    c.onconnect = () => {
      if (!connected) return void (connected = true);
      channels.forEach((e, ch) => {
        void c.subscribe(ch, e.onMsg).then(() => fire(e.listeners), logErr('redis'));
      });
    };
    return c;
  };
  return {
    open(keys: readonly string[], onWake: () => void) {
      const c = getSub();
      const readies = keys.map((ch) => {
        let e = channels.get(ch);
        if (!e) {
          const listeners = new Set<() => void>();
          const onMsg = () => fire(listeners);
          const cur: Entry = { listeners, onMsg, ready: Promise.resolve() };
          const drop = (err: unknown) => {
            if (channels.get(ch) === cur) channels.delete(ch);
            throw err;
          };
          cur.ready = c.subscribe(ch, onMsg).then(() => undefined, drop);
          cur.ready.catch(() => undefined);
          channels.set(ch, (e = cur));
        }
        e.listeners.add(onWake);
        return e.ready;
      });
      let closed = false;
      return {
        ready: Promise.all(readies).then(() => undefined),
        close() {
          if (closed) return;
          closed = true;
          for (const ch of keys) {
            const e = channels.get(ch);
            if (!e || (e.listeners.delete(onWake), e.listeners.size > 0)) continue;
            channels.delete(ch);
            void sub?.unsubscribe(ch, e.onMsg).catch(() => {});
          }
        },
      };
    },
    close() {
      channels.forEach((e) => fire(e.listeners));
      channels.clear();
      if (sub) sub.onclose = () => undefined;
      sub?.close();
      [sub, connected] = [undefined, false];
    },
  };
})();
export const openApprovalWake = (approvalId: string, runId: string, onWake: () => void) =>
  wakeHub.open([S.approvalWakeKey(approvalId), runCancelKey(runId)], onWake);
export const openRunCancelWake = (runId: string, onWake: () => void) => wakeHub.open([runCancelKey(runId)], onWake);

export interface RunSubscription {
  close: () => void;
  atTerminalTail?: boolean;
}

const ERR_SHUTDOWN = { type: 'error' as const, message: SERVER_SHUTDOWN_MESSAGE };
const ERR_INTERRUPTED = { type: 'error' as const, message: STREAM_INTERRUPTED_MESSAGE };

export const subscribeRun = (
  runId: string,
  cb: (e: S.ChatEvent, streamId?: string) => void | Promise<void>,
  signal?: AbortSignal,
  lastEventId?: string,
) =>
  subscribeStream<S.ChatEvent>({
    key: runStreamKey(runId),
    connName: runEventsConnectionName(runId),
    parse: (p) => parseJsonAs(p, chatEventSchema),
    shutdownEvent: ERR_SHUTDOWN,
    errorEvent: ERR_INTERRUPTED,
    cb,
    signal,
    lastEventId,
    retentionEvent: { type: 'replay_truncated', reason: 'retention' },
    isTerminalEvent: (ev) => ev.type === 'run_finished' || ev.type === 'error' || ev.type === 'run_unavailable',
  });

export const subscribeChannel = (
  channelId: string,
  cb: (e: S.ChannelEvent, streamId?: string) => void | Promise<void>,
  signal?: AbortSignal,
  lastEventId?: string,
) =>
  subscribeStream<S.ChannelEvent>({
    key: channelStreamKey(channelId),
    connName: channelEventsConnectionName(channelId),
    parse: (p) => parseJsonAs(p, channelEventSchema),
    shutdownEvent: ERR_SHUTDOWN,
    errorEvent: ERR_INTERRUPTED,
    cb,
    signal,
    getReplayClient: getChannelClient,
    lastEventId,
  });

export const subscribeWebhookLive = (
  ownerBusinessId: string,
  cb: (e: S.LiveWebhookEvent, streamId?: string) => void | Promise<void>,
  signal?: AbortSignal,
  lastEventId?: string,
  onDisconnect?: () => void,
) =>
  subscribeStream<S.LiveWebhookEvent>({
    key: webhookLiveStreamKey(ownerBusinessId),
    connName: webhookLiveConnectionName(ownerBusinessId),
    parse: (p) => parseJsonAs(p, liveWebhookEventSchema),
    cb,
    signal,
    lastEventId: lastEventId ?? '$',
    onDisconnect,
  });

interface SubscribeStreamOptions<T> {
  key: string;
  connName: string;
  parse: (payload: string) => T | null;
  shutdownEvent?: T | undefined;
  errorEvent?: T | undefined;
  onDisconnect?: ((reason: 'shutdown' | 'error' | 'backpressure') => void | Promise<void>) | undefined;
  cb: (event: T, streamId?: string) => void | Promise<void>;
  signal?: AbortSignal | undefined;
  getReplayClient?: (() => Promise<RedisClient>) | undefined;
  lastEventId?: string | undefined;
  retentionEvent?: T | undefined;
  isTerminalEvent?: ((event: T) => boolean) | undefined;
}

type StreamListener = {
  push: (entries: StreamEntry[]) => void;
  onError: () => void;
};
type HubStream = {
  key: string;
  connName: string;
  lastId: string;
  listeners: Set<StreamListener>;
};

const streamHub = (() => {
  let wakeKey = `api:stream-hub:wake:${crypto.randomUUID()}`;
  const streams = new Map<string, HubStream>();
  let wakeId = '0-0';
  let reader: RedisClient | undefined;
  let currentConnName = '';
  let loopPromise: Promise<void> | undefined;
  let wakeSent = false;
  let closing = false;
  let consecutiveUnisolatedErrors = 0;

  const openReader = () => {
    const c = new RedisClient(requireRedisUrl());
    c.onclose = (err) => {
      if (!closing && streams.size > 0) logErr('redis')(err);
    };
    return c;
  };

  const resetReader = () => {
    if (!reader) return;
    reader.onclose = () => undefined;
    reader.close();
    reader = undefined;
    currentConnName = '';
  };

  const sendWake = () => {
    if (closing || wakeSent || !loopPromise) return;
    wakeSent = true;
    const cmd = getClient();
    void Promise.all([cmd.send('XADD', [wakeKey, 'MAXLEN', '~', '16', '*', '_', '1']), cmd.expire(wakeKey, 60)]).catch(
      (err) => {
        wakeSent = false;
        if (!closing) logErr('redis')(err);
      },
    );
  };

  const isolateServerError = async (entries: HubStream[]): Promise<boolean> => {
    const probeClient = getClient();
    const [wakeProbe, ...streamProbes] = await Promise.allSettled([
      probeClient.send('XREAD', ['COUNT', '1', 'STREAMS', wakeKey, wakeId]),
      ...entries.map((e) => probeClient.send('XREAD', ['COUNT', '1', 'STREAMS', e.key, e.lastId])),
    ]);
    let isolated = false;
    if (wakeProbe?.status === 'rejected' && isRedisServerError(wakeProbe.reason)) {
      wakeKey = `api:stream-hub:wake:${crypto.randomUUID()}`;
      wakeId = '0-0';
      isolated = true;
    }
    for (const [i, res] of streamProbes.entries()) {
      const entry = entries[i];
      if (!entry || res.status !== 'rejected' || !isRedisServerError(res.reason)) continue;
      isolated = true;
      if (streams.get(entry.key) === entry) streams.delete(entry.key);
      for (const listener of entry.listeners) listener.onError();
    }
    return isolated;
  };

  const runLoop = async () => {
    while (!closing) {
      wakeSent = false;
      if (streams.size === 0) break;
      const entries = [...streams.values()];
      const desiredName = entries.length === 1 && entries[0] ? entries[0].connName : 'stream-hub';
      let reply: Record<string, StreamEntry[]> | null;
      let activeReader: RedisClient | undefined;
      try {
        reader ??= openReader();
        activeReader = reader;
        if (!reader.connected) {
          await reader.connect();
          currentConnName = '';
        }
        if (currentConnName !== desiredName) {
          await reader.send('CLIENT', ['SETNAME', desiredName]);
          currentConnName = desiredName;
        }
        if (closing || streams.size === 0 || reader !== activeReader) break;
        if (wakeSent) continue;
        const keys = [wakeKey, ...entries.map((e) => e.key)];
        const ids = [wakeId, ...entries.map((e) => e.lastId)];
        reply = (await reader.send('XREAD', [
          'COUNT',
          String(READ_PAGE_SIZE),
          'BLOCK',
          '0',
          'STREAMS',
          ...keys,
          ...ids,
        ])) as Record<string, StreamEntry[]> | null;
        consecutiveUnisolatedErrors = 0;
      } catch (err) {
        if (closing || streams.size === 0 || reader !== activeReader) break;
        logErr('redis')(err);
        if (isRedisServerError(err)) {
          const isolated = await isolateServerError(entries).catch(() => false);
          if (closing || streams.size === 0 || reader !== activeReader) break;
          if (isolated || entries.some((e) => streams.get(e.key) !== e)) {
            consecutiveUnisolatedErrors = 0;
            continue;
          }
          consecutiveUnisolatedErrors += 1;
          if (consecutiveUnisolatedErrors >= 3) {
            consecutiveUnisolatedErrors = 0;
            for (const entry of entries) {
              if (streams.get(entry.key) !== entry) continue;
              streams.delete(entry.key);
              for (const listener of entry.listeners) listener.onError();
            }
            resetReader();
            continue;
          }
        }
        resetReader();
        await Bun.sleep(500);
        continue;
      }
      if (!reply) continue;
      const wakeBatch = reply[wakeKey];
      const lastWake = wakeBatch?.at(-1)?.[0];
      if (lastWake !== undefined) wakeId = lastWake;
      for (const [k, batch] of Object.entries(reply)) {
        if (k === wakeKey || batch.length === 0) continue;
        const st = streams.get(k);
        if (!st) continue;
        const newest = batch.at(-1)?.[0];
        if (newest !== undefined && compareStreamIds(newest, st.lastId) > 0) st.lastId = newest;
        for (const listener of st.listeners) listener.push(batch);
      }
    }
  };

  const ensureLoop = () => {
    if (loopPromise || closing || streams.size === 0) return;
    loopPromise = runLoop().finally(() => {
      loopPromise = undefined;
      if (!closing && streams.size > 0) ensureLoop();
    });
  };

  return {
    attach(key: string, connName: string, initialLastId: string, listener: StreamListener) {
      const existing = streams.get(key);
      if (existing) {
        existing.listeners.add(listener);
      } else {
        streams.set(key, { key, connName, lastId: initialLastId, listeners: new Set([listener]) });
        if (loopPromise) sendWake();
        else ensureLoop();
      }
    },
    detach(key: string, listener: StreamListener) {
      const existing = streams.get(key);
      if (!existing) return;
      existing.listeners.delete(listener);
      if (existing.listeners.size === 0) {
        streams.delete(key);
        sendWake();
      }
    },
    close() {
      closing = true;
      streams.clear();
      resetReader();
      wakeId = '0-0';
      wakeSent = false;
      consecutiveUnisolatedErrors = 0;
      closing = false;
    },
  };
})();

async function subscribeStream<T>(opts: SubscribeStreamOptions<T>): Promise<RunSubscription> {
  const {
    key,
    connName,
    parse,
    shutdownEvent,
    errorEvent,
    onDisconnect,
    cb,
    signal,
    getReplayClient,
    lastEventId,
    retentionEvent,
    isTerminalEvent,
  } = opts;
  if (signal?.aborted) return { close: () => undefined };
  let closed = false;
  let attached = false;
  let bridging = true;
  let draining = false;
  const pending: StreamEntry[] = [];

  const liveOnly = lastEventId === '$';
  const resumeId = !liveOnly && lastEventId !== undefined && isRedisStreamId(lastEventId) ? lastEventId : undefined;
  let lastId = resumeId ?? '0-0';

  const emit = async (entries: StreamEntry[]) => {
    for (const entry of entries) {
      if (closed) return;
      if (compareStreamIds(entry[0], lastId) <= 0) continue;
      lastId = entry[0];
      const ev = parseStreamEntry(entry, parse);
      if (ev) await cb(ev, entry[0]);
    }
  };

  const release = () => {
    if (closed) return;
    closed = true;
    pending.length = 0;
    signal?.removeEventListener('abort', release);
    subscriptions.delete(shutdown);
    if (attached) {
      attached = false;
      streamHub.detach(key, listener);
    }
  };

  const disconnect = (reason: 'shutdown' | 'error' | 'backpressure') => {
    if (closed) return;
    release();
    if (onDisconnect) {
      void Promise.resolve(onDisconnect(reason)).catch(logErr('redis'));
      return;
    }
    const ev = reason === 'shutdown' ? shutdownEvent : errorEvent;
    if (ev !== undefined) void Promise.resolve(cb(ev)).catch(logErr('redis'));
  };

  const drain = async () => {
    draining = true;
    try {
      while (!closed && pending.length > 0) {
        const batch = pending.splice(0, READ_PAGE_SIZE);
        await emit(batch);
      }
    } catch (err) {
      if (!closed) {
        logErr('redis')(err);
        disconnect('error');
      }
    } finally {
      draining = false;
      if (!closed && !bridging && pending.length > 0) void drain();
    }
  };

  const listener: StreamListener = {
    push: (entries) => {
      if (closed) return;
      if (pending.length + entries.length > MAX_PENDING_ENTRIES) {
        logErr('redis')(new Error(`stream subscriber buffer exceeded (${MAX_PENDING_ENTRIES}) for ${key}`));
        disconnect('backpressure');
        return;
      }
      pending.push(...entries);
      if (!bridging && !draining) void drain();
    },
    onError: () => disconnect('error'),
  };

  const shutdown = () => disconnect('shutdown');
  signal?.addEventListener('abort', release, { once: true });
  subscriptions.add(shutdown);

  const readClient = () => (getReplayClient ? getReplayClient() : Promise.resolve(getClient()));
  const replayFrom = async (startCursor: string) => {
    let cursor = startCursor;
    while (!closed) {
      const page: StreamEntry[] = await (
        await readClient()
      ).send('XRANGE', [key, cursor, '+', 'COUNT', String(READ_PAGE_SIZE)]);
      await emit(page);
      const newest = page.at(-1)?.[0];
      if (closed || page.length < READ_PAGE_SIZE || newest === undefined) break;
      cursor = `(${newest}`;
    }
  };

  let atTerminalTail = false;
  try {
    const reader = await readClient();
    if (liveOnly) {
      const tailPage = (await reader.send('XREVRANGE', [key, '+', '-', 'COUNT', '1'])) as StreamEntry[];
      lastId = tailPage[0]?.[0] ?? '0-0';
    } else {
      const [headPage, tailPage] = (await Promise.all([
        reader.send('XRANGE', [key, '-', '+', 'COUNT', '1']),
        reader.send('XREVRANGE', [key, '+', '-', 'COUNT', '1']),
      ])) as [StreamEntry[], StreamEntry[]];
      const [headEntry, tailEntry] = [headPage[0], tailPage[0]];
      if (headEntry && retentionEvent !== undefined) {
        const truncated =
          resumeId !== undefined && resumeId !== '0-0'
            ? compareStreamIds(resumeId, headEntry[0]) < 0
            : isStreamTrimmed(await reader.send('XINFO', ['STREAM', key]).catch(() => null));
        if (truncated) {
          await cb(retentionEvent);
          if (closed) return { close: release, atTerminalTail: false };
        }
      }
      if (resumeId !== undefined && tailEntry && isTerminalEvent) {
        const tailEvent = parseStreamEntry(tailEntry, parse);
        if (tailEvent !== null && isTerminalEvent(tailEvent) && compareStreamIds(resumeId, tailEntry[0]) >= 0)
          atTerminalTail = true;
      }
      if (!atTerminalTail) await replayFrom(resumeId ? `(${resumeId}` : '0-0');
    }
    if (closed || atTerminalTail) {
      release();
      return { close: release, atTerminalTail };
    }
    // Attach to shared fanout hub BEFORE catch-up XRANGE so live events arriving during handoff buffer losslessly.
    attached = true;
    streamHub.attach(key, connName, lastId, listener);
    await replayFrom(`(${lastId}`);
    while (!closed && pending.length > 0) {
      const batch = pending.splice(0, READ_PAGE_SIZE);
      await emit(batch);
    }
    bridging = false;
    if (closed) {
      release();
      return { close: release, atTerminalTail: false };
    }
    if (pending.length > 0 && !draining) void drain();
  } catch (err) {
    release();
    throw err;
  }
  return { close: release, atTerminalTail: false };
}

export async function closeProducer(): Promise<void> {
  streamHub.close();
  wakeHub.close();
  channelPool.close();
  const openQueues = [...queues.values()].map((e) => e.queue);
  const [openClient, openConn] = [client, queueConnection];
  queues.clear();
  client = queueConnection = undefined;
  const closingQueues = Promise.allSettled(openQueues.map((q) => q.close()));
  for (const close of subscriptions) close();
  await closingQueues;
  if (openClient) openClient.onclose = () => undefined;
  openClient?.close();
  await openConn?.quit();
  subscriptions.clear();
}
