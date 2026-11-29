import { appendStreamEvent } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import * as S from '@agentport/shared';
import { createBunRedisClient, Queue } from 'bullmq';
import { RedisClient } from 'bun';
import type { Logger } from 'pino';
import type { z } from 'zod';

let redisUrl: string | undefined;
let logger: Logger | undefined;
let client: RedisClient | undefined;
let channelClient: RedisClient | undefined;
let queueConnection: ReturnType<typeof createBunRedisClient> | undefined;
const queues = new Map<string, Queue>();
const subscriptions = new Map<RedisClient, () => void>();
const PAGE = 2;
const PAGE_STR = String(PAGE);

type StreamEntry = [string, string[]];
type StreamCb<T> = (event: T) => void | Promise<void>;
export interface RunSubscription {
  close: () => void;
}
export function configureQueueProducer(url: string, log?: Logger): void {
  redisUrl ??= url;
  logger ??= log;
}
const requireUrl = () => {
  if (redisUrl !== undefined) return redisUrl;
  throw new Error('Queue producer used before configureQueueProducer(redisUrl)');
};
const logErr =
  (queue: string) =>
  (err: unknown): void => {
    if (logger)
      logEvent(logger, 'queue error', { queue }, 'error', {
        err: err instanceof Error ? err : new Error(String(err)),
      });
  };
const getQueueConn = () =>
  (queueConnection ??= createBunRedisClient(new RedisClient(requireUrl())));
function getOrCreateQueue<T>(name: string, skipMetasUpdate = false): Queue<T> {
  let q = queues.get(name);
  if (!q) {
    q = new Queue<T>(name, {
      connection: getQueueConn(),
      ...(skipMetasUpdate ? { skipMetasUpdate: true } : {}),
    });
    q.on('error', logErr(name));
    queues.set(name, q);
  }
  return q as Queue<T>;
}
const lazy =
  <T>(name: string) =>
  (): Queue<T> =>
    getOrCreateQueue<T>(name);
export const getQueue = lazy<S.AgentRunJob>(S.RUNS_QUEUE);
export const getEvalQueue = lazy<S.EvalRunJob>(S.EVAL_RUNS_QUEUE);
export const getKnowledgeQueue = lazy<S.KnowledgeJobQueuePayload>(S.KNOWLEDGE_JOBS_QUEUE);
export const getRuntimeEnvironmentBuildQueue = lazy<S.RuntimeEnvironmentBuildJob>(
  S.RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
);
export const getDataDomainBuildQueue = lazy<S.DataDomainBuildJob>(S.DATA_DOMAIN_BUILDS_QUEUE);
export const getDataDomainEnrichmentQueue = lazy<S.DataDomainEnrichmentJob>(
  S.DATA_DOMAIN_ENRICHMENTS_QUEUE,
);
export const getMonitoringQueue = (name: S.MonitoredQueueName): Queue =>
  getOrCreateQueue(name, true);
const getClient = () =>
  (client ??= Object.assign(new RedisClient(requireUrl()), { onclose: logErr('redis') }));
const getChannelClient = () =>
  (channelClient ??= Object.assign(
    new RedisClient(requireUrl(), {
      connectionTimeout: 1_000,
      idleTimeout: 1_000,
      autoReconnect: false,
    }),
    { onclose: () => undefined },
  ));
const closeQuietly = (redis: RedisClient | undefined) => {
  if (!redis) return;
  redis.onclose = () => undefined;
  redis.close();
};
export const publishKnowledgeCancel = (jobId: string) =>
  getClient()
    .set(S.knowledgeCancelKey(jobId), S.KNOWLEDGE_CANCEL_PAYLOAD, 'EX', S.STREAM_TTL_SECONDS)
    .then(() => undefined);
export const publishRun = (runId: string, event: S.ChatEvent) =>
  appendStreamEvent(getClient(), S.runStreamKey(runId), event);
export async function publishChannelEventSafely(
  log: Logger,
  channelId: string,
  event: S.ChannelEvent,
  fields: Record<string, unknown> = {},
) {
  try {
    const redis = getChannelClient();
    if (!redis.connected) await redis.connect();
    await appendStreamEvent(redis, S.channelStreamKey(channelId), event);
  } catch (err) {
    log.warn({ err, channelId, ...fields, type: event.type }, 'channel event publish failed');
  }
}
export async function requestRunCancel(runId: string): Promise<boolean> {
  const redis = getClient();
  const key = S.runCancelKey(runId);
  const [res] = await Promise.all([
    redis.send('SET', [key, S.RUN_CANCEL_PAYLOAD, 'EX', String(S.STREAM_TTL_SECONDS), 'NX']),
    redis.publish(key, S.RUN_CANCEL_PAYLOAD),
  ]);
  return res !== null;
}
export const isRunCancelRequested = (runId: string): Promise<boolean> =>
  getClient().exists(S.runCancelKey(runId));
export const subscribeRun = (id: string, cb: StreamCb<S.ChatEvent>, sig?: AbortSignal) =>
  subscribeStream(S.runStreamKey(id), S.runEventsConnectionName(id), S.chatEventSchema, cb, sig);
export const subscribeChannel = (id: string, cb: StreamCb<S.ChannelEvent>, sig?: AbortSignal) =>
  subscribeStream(
    S.channelStreamKey(id),
    S.channelEventsConnectionName(id),
    S.channelEventSchema,
    cb,
    sig,
    getChannelClient(),
  );

async function subscribeStream<T extends S.ChatEvent | S.ChannelEvent>(
  key: string,
  connName: string,
  schema: z.ZodType<T>,
  cb: StreamCb<T>,
  signal?: AbortSignal,
  replayClient?: RedisClient,
): Promise<RunSubscription> {
  if (signal?.aborted) return { close: () => undefined };
  let [closed, lastId] = [false, '0-0'];
  const open = () =>
    Object.assign(new RedisClient(requireUrl()), {
      onclose: (e: unknown) => !closed && logErr('redis')(e),
    });
  let redis = open();
  const release = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', release);
    subscriptions.delete(redis);
    // QUIT 会排在阻塞中的 XREAD 后面等它返回，所以关闭必须直接断开连接。
    closeQuietly(redis);
  };
  signal?.addEventListener('abort', release, { once: true });
  const shutdown = () => {
    void Promise.resolve(cb({ type: 'error', message: S.SERVER_SHUTDOWN_MESSAGE } as T)).catch(
      logErr('redis'),
    );
    release();
  };
  subscriptions.set(redis, shutdown);
  const consume = async (entries: StreamEntry[]) => {
    for (const [id, fields] of entries) {
      if (closed) break;
      lastId = id;
      const idx = fields.indexOf('payload');
      const event = S.parseJsonAs((idx >= 0 ? fields[idx + 1] : undefined) ?? '', schema);
      if (event) await cb(event);
    }
  };
  const connectStream = async () => {
    if (!redis.connected) await redis.connect();
    await redis.send('CLIENT', ['SETNAME', connName]);
  };
  const reader = replayClient ?? getClient();
  try {
    await connectStream();
    for (let cursor = '0-0'; !closed; ) {
      if (replayClient && !replayClient.connected) await replayClient.connect();
      const page: StreamEntry[] = await reader.send('XRANGE', [
        key,
        cursor,
        '+',
        'COUNT',
        PAGE_STR,
      ]);
      await consume(page);
      const newest = page.at(-1)?.[0];
      if (closed || page.length < PAGE || newest === undefined) break;
      cursor = `(${newest}`;
    }
  } catch (err) {
    release();
    throw err;
  }
  if (closed) return { close: release };
  void (async () => {
    try {
      while (!closed) {
        let reply: Record<string, StreamEntry[]> | null;
        try {
          if (!redis.connected) await connectStream();
          reply = await redis.send('XREAD', [
            'COUNT',
            PAGE_STR,
            'BLOCK',
            '0',
            'STREAMS',
            key,
            lastId,
          ]);
        } catch (err) {
          if (closed) return;
          if (err instanceof Error && 'code' in err && err.code === 'ERR_REDIS_SERVER_ERROR')
            throw err;
          logErr('redis')(err);
          subscriptions.delete(redis);
          closeQuietly(redis);
          redis = open();
          subscriptions.set(redis, shutdown);
          await Bun.sleep(500);
          continue;
        }
        for (const batch of Object.values(reply ?? {})) await consume(batch);
      }
    } catch (err) {
      if (closed) return;
      logErr('redis')(err);
      try {
        await cb({ type: 'error', message: S.STREAM_INTERRUPTED_MESSAGE } as T);
      } finally {
        release();
      }
    }
  })().catch(logErr('redis'));
  return { close: release };
}
export async function closeProducer(): Promise<void> {
  closeQuietly(channelClient);
  channelClient = undefined;
  const [closingQueues, closingClient] = [[...queues.values()], client];
  queues.clear();
  client = undefined;
  await Promise.allSettled([
    ...closingQueues.map((q) => q.close()),
    ...[...subscriptions.values()].map((c) => c()),
  ]);
  closeQuietly(closingClient);
  await queueConnection?.quit();
  queueConnection = undefined;
  subscriptions.clear();
}

const JOB_STATES = ['waiting', 'active', 'completed', 'failed', 'delayed'] as const;
interface QueueLike {
  getJobCounts: (...states: (typeof JOB_STATES)[number][]) => Promise<Record<string, number>>;
  getWaiting: (start: number, end: number) => Promise<{ timestamp: number }[]>;
}
export async function jobCounts(
  queue: QueueLike,
  options: { waitingTimeoutMs?: number } = {},
): Promise<S.QueueCounts> {
  let timer: NodeJS.Timeout | undefined;
  const [counts, waiting] = await Promise.all([
    queue.getJobCounts(...JOB_STATES),
    (options.waitingTimeoutMs === undefined
      ? queue.getWaiting(0, 0)
      : Promise.race([
          queue.getWaiting(0, 0),
          new Promise<{ timestamp: number }[]>((resolve) => {
            timer = setTimeout(() => resolve([]), options.waitingTimeoutMs).unref();
          }),
        ])
    )
      .catch(() => [] as { timestamp: number }[])
      .finally(() => clearTimeout(timer)),
  ]);
  return {
    waiting: counts.waiting ?? 0,
    active: counts.active ?? 0,
    completed: counts.completed ?? 0,
    failed: counts.failed ?? 0,
    delayed: counts.delayed ?? 0,
    oldestWaitingMs:
      waiting[0] === undefined ? null : Math.max(0, Date.now() - waiting[0].timestamp),
  };
}
