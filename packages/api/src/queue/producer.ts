import { appendStreamEvent } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import type {
  AgentRunJob,
  ChannelEvent,
  ChatEvent,
  DataDomainBuildJob,
  DataDomainEnrichmentJob,
  EvalRunJob,
  KnowledgeJobQueuePayload,
  MonitoredQueueName,
  RuntimeEnvironmentBuildJob,
} from '@agentport/shared';
import {
  channelEventSchema,
  channelEventsConnectionName,
  channelStreamKey,
  chatEventSchema,
  DATA_DOMAIN_BUILDS_QUEUE,
  DATA_DOMAIN_ENRICHMENTS_QUEUE,
  EVAL_RUNS_QUEUE,
  isRedisStreamId,
  KNOWLEDGE_CANCEL_PAYLOAD,
  KNOWLEDGE_JOBS_QUEUE,
  knowledgeCancelKey,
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
} from '@agentport/shared';
import { createBunRedisClient, Queue } from 'bullmq';
import { RedisClient } from 'bun';
import type { Logger } from 'pino';

type QueueEntry = { queue: Queue; conn: ReturnType<typeof createBunRedisClient> };
let redisUrl: string | undefined;
let logger: Logger | undefined;
let client: RedisClient | undefined;
let channelClient: RedisClient | undefined;
let channelConnecting: Promise<RedisClient> | undefined;
let queueConnection: ReturnType<typeof createBunRedisClient> | undefined;
const queues = new Map<string, QueueEntry>();
const subscriptions = new Set<() => void>();
const READ_PAGE_SIZE = 128;
type StreamEntry = [string, string[]];

function compareStreamIds(a: string, b: string): number {
  const [aMs = 0, aSeq = 0] = a.split('-').map(Number);
  const [bMs = 0, bSeq = 0] = b.split('-').map(Number);
  return aMs !== bMs ? aMs - bMs : aSeq - bSeq;
}

function parseStreamEntry<T>(entry: StreamEntry, parse: (payload: string) => T | null): T | null {
  const [, fields] = entry;
  const idx = fields.indexOf('payload');
  return parse((idx >= 0 ? fields[idx + 1] : undefined) ?? '');
}

function isStreamTrimmed(info: unknown): boolean {
  if (!info || typeof info !== 'object') return false;
  const rec = info as Record<string, unknown>;
  const added = Number(rec['entries-added']);
  const length = Number(rec.length);
  return Number.isFinite(added) && Number.isFinite(length) && added > length;
}

const isTerminalChatEvent = (ev: ChatEvent): boolean =>
  ev.type === 'run_finished' || ev.type === 'error' || ev.type === 'run_unavailable';

export function configureQueueProducer(url: string, log?: Logger): void {
  redisUrl ??= url;
  logger ??= log;
}

const requireRedisUrl = () => {
  if (redisUrl === undefined) throw new Error('Queue producer used before configureQueueProducer(redisUrl)');
  return redisUrl;
};
const logErr = (queue: string) => (err: Error) => {
  if (logger) logEvent(logger, 'queue error', { queue }, 'error', { err });
};
const getConn = () => {
  if (!queueConnection) {
    queueConnection = createBunRedisClient(
      new RedisClient(requireRedisUrl(), {
        connectionTimeout: 3_000,
        autoReconnect: false,
      }),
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

function lazyQueue<T>(name: string, skipMetasUpdate = false): Queue<T> {
  const key = skipMetasUpdate ? `mon:${name}` : name;
  let entry = queues.get(key);
  if (!entry) {
    const conn = getConn();
    const queue = new Queue(name, {
      connection: conn,
      ...(skipMetasUpdate ? { skipMetasUpdate: true } : {}),
    });
    queue.on('error', logErr(name));
    entry = { queue, conn };
    queues.set(key, entry);
    const current = entry;
    void queue.waitUntilReady().catch((err) => {
      const stillCached = queues.get(key) === current;
      if (stillCached) {
        logErr(name)(err instanceof Error ? err : new Error(String(err)));
        queues.delete(key);
        void queue.close().catch(() => undefined);
      }
      if (conn.status !== 'ready') resetQueueConnection(conn);
    });
  }
  return entry.queue as Queue<T>;
}

export const getQueue = () => lazyQueue<AgentRunJob>(RUNS_QUEUE);
export const getEvalQueue = () => lazyQueue<EvalRunJob>(EVAL_RUNS_QUEUE);
export const getKnowledgeQueue = () => lazyQueue<KnowledgeJobQueuePayload>(KNOWLEDGE_JOBS_QUEUE);
export const getRuntimeEnvironmentBuildQueue = () =>
  lazyQueue<RuntimeEnvironmentBuildJob>(RUNTIME_ENVIRONMENT_BUILDS_QUEUE);
export const getDataDomainBuildQueue = () => lazyQueue<DataDomainBuildJob>(DATA_DOMAIN_BUILDS_QUEUE);
export const getDataDomainEnrichmentQueue = () => lazyQueue<DataDomainEnrichmentJob>(DATA_DOMAIN_ENRICHMENTS_QUEUE);
export const getMonitoringQueue = (name: MonitoredQueueName): Queue => lazyQueue(name, true);

const getClient = () => {
  if (!client) {
    client = new RedisClient(requireRedisUrl());
    client.onclose = logErr('redis');
  }
  return client;
};
async function getChannelClient(): Promise<RedisClient> {
  if (!channelClient) {
    const created = new RedisClient(requireRedisUrl(), {
      connectionTimeout: 1_000,
      idleTimeout: 1_000,
      autoReconnect: false,
    });
    created.onclose = () => {
      if (channelClient === created) channelClient = undefined;
    };
    channelClient = created;
  }
  if (channelClient.connected) return channelClient;
  const target = channelClient;
  if (!channelConnecting) {
    const pending = target
      .connect()
      .then(() => target)
      .catch((err) => {
        if (channelClient === target) channelClient = undefined;
        target.onclose = () => undefined;
        target.close();
        throw err;
      })
      .finally(() => {
        if (channelConnecting === pending) channelConnecting = undefined;
      });
    channelConnecting = pending;
  }
  return channelConnecting;
}

export const publishKnowledgeCancel = async (jobId: string) => {
  await getClient().set(knowledgeCancelKey(jobId), KNOWLEDGE_CANCEL_PAYLOAD, 'EX', STREAM_TTL_SECONDS);
};
export const publishRun = (runId: string, event: ChatEvent) =>
  appendStreamEvent(getClient(), runStreamKey(runId), event);
export async function publishChannelEventSafely(
  log: Logger,
  channelId: string,
  event: ChannelEvent,
  fields: Record<string, unknown> = {},
): Promise<void> {
  try {
    const r = await getChannelClient();
    await appendStreamEvent(r, channelStreamKey(channelId), event);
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
export interface RunSubscription {
  close: () => void;
  atTerminalTail?: boolean;
}

type ErrEvent = { type: 'error'; message: string };
const ERR_SHUTDOWN: ErrEvent = { type: 'error', message: SERVER_SHUTDOWN_MESSAGE };
const ERR_INTERRUPTED: ErrEvent = { type: 'error', message: STREAM_INTERRUPTED_MESSAGE };

export const subscribeRun = (
  runId: string,
  cb: (e: ChatEvent, streamId?: string) => void | Promise<void>,
  signal?: AbortSignal,
  lastEventId?: string,
) =>
  subscribeStream<ChatEvent>({
    key: runStreamKey(runId),
    connName: runEventsConnectionName(runId),
    parse: (p) => parseJsonAs(p, chatEventSchema),
    shutdownEvent: ERR_SHUTDOWN,
    errorEvent: ERR_INTERRUPTED,
    cb,
    signal,
    lastEventId,
    retentionEvent: { type: 'replay_truncated', reason: 'retention' },
    isTerminalEvent: isTerminalChatEvent,
  });
export const subscribeChannel = (
  channelId: string,
  cb: (e: ChannelEvent, streamId?: string) => void | Promise<void>,
  signal?: AbortSignal,
  lastEventId?: string,
) =>
  subscribeStream<ChannelEvent>({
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

interface SubscribeStreamOptions<T> {
  key: string;
  connName: string;
  parse: (payload: string) => T | null;
  shutdownEvent: T;
  errorEvent: T;
  cb: (event: T, streamId?: string) => void | Promise<void>;
  signal?: AbortSignal | undefined;
  getReplayClient?: (() => Promise<RedisClient>) | undefined;
  lastEventId?: string | undefined;
  retentionEvent?: T | undefined;
  isTerminalEvent?: ((event: T) => boolean) | undefined;
}

async function subscribeStream<T>(opts: SubscribeStreamOptions<T>): Promise<RunSubscription> {
  const {
    key,
    connName,
    parse,
    shutdownEvent,
    errorEvent,
    cb,
    signal,
    getReplayClient,
    lastEventId,
    retentionEvent,
    isTerminalEvent,
  } = opts;
  if (signal?.aborted) return { close: () => undefined };
  let closed = false;
  let redis: RedisClient | undefined;
  let shutdown: (() => void) | undefined;
  const release = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', release);
    if (shutdown) subscriptions.delete(shutdown);
    if (redis) {
      // QUIT 会排在阻塞中的 XREAD 后面等它返回，所以关闭必须直接断开连接。
      redis.onclose = () => undefined;
      redis.close();
    }
  };
  signal?.addEventListener('abort', release, { once: true });
  shutdown = () => {
    void Promise.resolve(cb(shutdownEvent)).catch((e: unknown) =>
      logErr('redis')(e instanceof Error ? e : new Error(String(e))),
    );
    release();
  };
  subscriptions.add(shutdown);
  const liveOnly = lastEventId === '$';
  const resumeId = !liveOnly && lastEventId !== undefined && isRedisStreamId(lastEventId) ? lastEventId : undefined;
  let lastId = resumeId ?? '0-0';
  const emit = async (entries: StreamEntry[]) => {
    for (const entry of entries) {
      if (closed) return;
      lastId = entry[0];
      const ev = parseStreamEntry(entry, parse);
      if (ev) await cb(ev, entry[0]);
    }
  };
  const readClient = async () => (getReplayClient ? getReplayClient() : getClient());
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
      const headEntry = headPage[0];
      const tailEntry = tailPage[0];

      if (headEntry && retentionEvent !== undefined) {
        let truncated = false;
        if (resumeId !== undefined && resumeId !== '0-0') {
          truncated = compareStreamIds(resumeId, headEntry[0]) < 0;
        } else {
          const info = await reader.send('XINFO', ['STREAM', key]).catch(() => null);
          truncated = isStreamTrimmed(info);
        }
        if (truncated) {
          await cb(retentionEvent);
          if (closed) return { close: release, atTerminalTail: false };
        }
      }

      if (resumeId !== undefined && tailEntry && isTerminalEvent) {
        const tailEvent = parseStreamEntry(tailEntry, parse);
        if (tailEvent !== null && isTerminalEvent(tailEvent) && compareStreamIds(resumeId, tailEntry[0]) >= 0) {
          atTerminalTail = true;
        }
      }

      if (!atTerminalTail) {
        let cursor = resumeId ? `(${resumeId}` : '0-0';
        for (;;) {
          if (closed) break;
          const r = await readClient();
          const page: StreamEntry[] = await r.send('XRANGE', [key, cursor, '+', 'COUNT', String(READ_PAGE_SIZE)]);
          await emit(page);
          const newest = page.at(-1)?.[0];
          if (closed || page.length < READ_PAGE_SIZE || newest === undefined) break;
          cursor = `(${newest}`;
        }
      }
    }
    if (closed || atTerminalTail) {
      release();
      return { close: release, atTerminalTail };
    }
    redis = new RedisClient(requireRedisUrl());
    redis.onclose = (err) => {
      if (!closed) logErr('redis')(err);
    };
    await redis.send('CLIENT', ['SETNAME', connName]);
  } catch (err) {
    release();
    throw err;
  }
  const activeClient = redis;
  void (async () => {
    let conn = activeClient;
    try {
      while (!closed) {
        let reply: Record<string, StreamEntry[]> | null;
        try {
          if (!conn.connected) {
            await conn.connect();
            await conn.send('CLIENT', ['SETNAME', connName]);
          }
          reply = await conn.send('XREAD', ['COUNT', String(READ_PAGE_SIZE), 'BLOCK', '0', 'STREAMS', key, lastId]);
        } catch (err) {
          if (closed) return;
          if (err instanceof Error && 'code' in err && err.code === 'ERR_REDIS_SERVER_ERROR') throw err;
          logErr('redis')(err instanceof Error ? err : new Error(String(err)));
          conn.onclose = () => undefined;
          conn.close();
          conn = new RedisClient(requireRedisUrl());
          conn.onclose = (closeErr) => {
            if (!closed) logErr('redis')(closeErr);
          };
          redis = conn;
          await Bun.sleep(500);
          continue;
        }
        for (const batch of Object.values(reply ?? {})) await emit(batch);
      }
    } catch (err) {
      if (!closed) {
        logErr('redis')(err instanceof Error ? err : new Error(String(err)));
        try {
          await cb(errorEvent);
        } finally {
          release();
        }
      }
    }
  })().catch(logErr('redis'));
  return { close: release, atTerminalTail: false };
}

export async function closeProducer(): Promise<void> {
  if (channelClient) channelClient.onclose = () => undefined;
  channelClient?.close();
  channelClient = undefined;
  channelConnecting = undefined;
  const openQueues = [...queues.values()].map((e) => e.queue);
  const openClient = client;
  const openConn = queueConnection;
  queues.clear();
  client = undefined;
  queueConnection = undefined;
  const closingQueues = Promise.allSettled(openQueues.map((q) => q.close()));
  for (const close of subscriptions) close();
  await closingQueues;
  if (openClient) openClient.onclose = () => undefined;
  openClient?.close();
  await openConn?.quit();
  subscriptions.clear();
}
