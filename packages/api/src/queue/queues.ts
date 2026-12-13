import { appendStreamEvent, fail } from '@agentport/core';
import { logEvent, type Logger } from '@agentport/core/logger';
import * as S from '@agentport/shared';
import {
  channelStreamKey,
  DATA_DOMAIN_BUILDS_QUEUE,
  DATA_DOMAIN_ENRICHMENTS_QUEUE,
  EVAL_RUNS_QUEUE,
  isActiveJobState,
  KNOWLEDGE_CANCEL_PAYLOAD,
  KNOWLEDGE_JOBS_QUEUE,
  knowledgeCancelKey,
  RUN_CANCEL_PAYLOAD,
  runCancelKey,
  RUNS_QUEUE,
  runStreamKey,
  RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
  STREAM_TTL_SECONDS,
} from '@agentport/shared';
import { createBunRedisClient, type JobsOptions, Queue } from 'bullmq';
import { RedisClient } from 'bun';

import { createLazyRedis } from '../redis/client.js';

type QueueEntry = { queue: Queue; conn: ReturnType<typeof createBunRedisClient> };
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

let redisUrl: string | undefined;
let logger: Logger | undefined;
let client: RedisClient | undefined;
let queueConnection: ReturnType<typeof createBunRedisClient> | undefined;
const channelPool = createLazyRedis({ connectionTimeout: 1_000, idleTimeout: 1_000 });
const queues = new Map<string, QueueEntry>();

export function configureQueueProducer(url: string, log?: Logger): void {
  redisUrl ??= url;
  logger ??= log;
}

export const hasRedisUrl = (): boolean => redisUrl !== undefined;

export const requireRedisUrl = (): string => {
  if (redisUrl === undefined) throw new Error('Queue producer used before configureQueueProducer(redisUrl)');
  return redisUrl;
};

export const logQueueErr = (queue: string) => (err: unknown) => {
  if (logger) logEvent(logger, 'queue error', { queue }, 'error', { err: asError(err) });
};

const getConn = () => {
  if (!queueConnection) {
    queueConnection = createBunRedisClient(
      new RedisClient(requireRedisUrl(), { connectionTimeout: 3_000, autoReconnect: false }),
    );
    queueConnection.on('error', logQueueErr('redis'));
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
    queue.on('error', logQueueErr(name));
    queues.set(key, (entry = { queue, conn }));
    const current = entry;
    void queue.waitUntilReady().catch((err) => {
      if (queues.get(key) === current) {
        logQueueErr(name)(err);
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

interface EnqueueWithCompensationOptions<T, N extends string = string> {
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

export const getCommandClient = (): RedisClient => {
  if (!client) {
    client = new RedisClient(requireRedisUrl());
    client.onclose = logQueueErr('redis');
  }
  return client;
};
export const getChannelClient = () => channelPool.get(requireRedisUrl());

export const publishKnowledgeCancel = async (jobId: string): Promise<void> => {
  const r = getCommandClient();
  const key = knowledgeCancelKey(jobId);
  await Promise.all([
    r.set(key, KNOWLEDGE_CANCEL_PAYLOAD, 'EX', STREAM_TTL_SECONDS),
    r.publish(key, KNOWLEDGE_CANCEL_PAYLOAD),
  ]);
};
export const publishRun = (runId: string, event: S.ChatEvent) =>
  appendStreamEvent(getCommandClient(), runStreamKey(runId), event);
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
  const r = getCommandClient();
  const key = runCancelKey(runId);
  const [setRes] = await Promise.all([
    r.send('SET', [key, RUN_CANCEL_PAYLOAD, 'EX', String(STREAM_TTL_SECONDS), 'NX']),
    r.publish(key, RUN_CANCEL_PAYLOAD),
  ]);
  return setRes !== null;
}
export const isRunCancelRequested = (runId: string) => getCommandClient().exists(runCancelKey(runId));
const pubWake = (key: string) =>
  getCommandClient()
    .publish(key, S.RUN_WAKE_PAYLOAD)
    .then(() => undefined, logQueueErr('redis'));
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
    c.onclose = (err) => channels.size > 0 && logQueueErr('redis')(err);
    c.onconnect = () => {
      if (!connected) return void (connected = true);
      channels.forEach((e, ch) => {
        void c.subscribe(ch, e.onMsg).then(() => fire(e.listeners), logQueueErr('redis'));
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

export function closeWakeAndChannelPool(): void {
  wakeHub.close();
  channelPool.close();
}

export function detachAllQueues(): Queue[] {
  const openQueues = [...queues.values()].map((e) => e.queue);
  queues.clear();
  return openQueues;
}

export async function closeQueueClients(): Promise<void> {
  const [openClient, openConn] = [client, queueConnection];
  client = queueConnection = undefined;
  if (openClient) openClient.onclose = () => undefined;
  openClient?.close();
  await openConn?.quit();
}
