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

let redisUrl: string | undefined;
let logger: Logger | undefined;
let client: RedisClient | undefined;
let channelClient: RedisClient | undefined;
let queueConnection: ReturnType<typeof createBunRedisClient> | undefined;
const queues = new Map<string, Queue>();
const subscriptions = new Map<RedisClient, () => void>();
const READ_PAGE_SIZE = 128;
type StreamEntry = [string, string[]];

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
  queueConnection ??= createBunRedisClient(new RedisClient(requireRedisUrl()));
  return queueConnection;
};

function lazyQueue<T>(name: string, skipMetasUpdate = false): Queue<T> {
  const key = skipMetasUpdate ? `mon:${name}` : name;
  let q = queues.get(key);
  if (!q) {
    q = new Queue(name, {
      connection: getConn(),
      ...(skipMetasUpdate ? { skipMetasUpdate: true } : {}),
    });
    q.on('error', logErr(name));
    queues.set(key, q);
  }
  return q as Queue<T>;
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
const getChannelClient = () => {
  if (!channelClient) {
    channelClient = new RedisClient(requireRedisUrl(), {
      connectionTimeout: 1_000,
      idleTimeout: 1_000,
      autoReconnect: false,
    });
    channelClient.onclose = () => undefined;
  }
  return channelClient;
};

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
    const r = getChannelClient();
    if (!r.connected) await r.connect();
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
  subscribeStream<ChatEvent>(
    runStreamKey(runId),
    runEventsConnectionName(runId),
    (p) => parseJsonAs(p, chatEventSchema),
    [ERR_SHUTDOWN, ERR_INTERRUPTED],
    cb,
    signal,
    undefined,
    lastEventId,
  );
export const subscribeChannel = (
  channelId: string,
  cb: (e: ChannelEvent, streamId?: string) => void | Promise<void>,
  signal?: AbortSignal,
  lastEventId?: string,
) =>
  subscribeStream<ChannelEvent>(
    channelStreamKey(channelId),
    channelEventsConnectionName(channelId),
    (p) => parseJsonAs(p, channelEventSchema),
    [ERR_SHUTDOWN, ERR_INTERRUPTED],
    cb,
    signal,
    getChannelClient(),
    lastEventId,
  );

async function subscribeStream<T>(
  key: string,
  connName: string,
  parse: (payload: string) => T | null,
  [shutdownEvent, errorEvent]: [T, T],
  cb: (event: T, streamId?: string) => void | Promise<void>,
  signal?: AbortSignal,
  replayClient?: RedisClient,
  lastEventId?: string,
): Promise<RunSubscription> {
  if (signal?.aborted) return { close: () => undefined };
  let closed = false;
  let redis = new RedisClient(requireRedisUrl());
  redis.onclose = (err) => {
    if (!closed) logErr('redis')(err);
  };
  const resumeId = lastEventId !== undefined && isRedisStreamId(lastEventId) ? lastEventId : undefined;
  let lastId = resumeId ?? '0-0';
  const release = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', release);
    subscriptions.delete(redis);
    // QUIT 会排在阻塞中的 XREAD 后面等它返回，所以关闭必须直接断开连接。
    redis.onclose = () => undefined;
    redis.close();
  };
  signal?.addEventListener('abort', release, { once: true });
  const shutdown = () => {
    void Promise.resolve(cb(shutdownEvent)).catch((e: unknown) =>
      logErr('redis')(e instanceof Error ? e : new Error(String(e))),
    );
    release();
  };
  subscriptions.set(redis, shutdown);
  const emit = async (entries: StreamEntry[]) => {
    for (const [id, fields] of entries) {
      if (closed) return;
      lastId = id;
      const idx = fields.indexOf('payload');
      const ev = parse((idx >= 0 ? fields[idx + 1] : undefined) ?? '');
      if (ev) await cb(ev, id);
    }
  };
  try {
    await redis.send('CLIENT', ['SETNAME', connName]);
    let cursor = resumeId ? `(${resumeId}` : '0-0';
    for (;;) {
      if (closed) break;
      if (replayClient && !replayClient.connected) await replayClient.connect();
      const page: StreamEntry[] = await (replayClient ?? getClient()).send('XRANGE', [
        key,
        cursor,
        '+',
        'COUNT',
        String(READ_PAGE_SIZE),
      ]);
      await emit(page);
      const newest = page.at(-1)?.[0];
      if (closed || page.length < READ_PAGE_SIZE || newest === undefined) break;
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
          if (!redis.connected) {
            await redis.connect();
            await redis.send('CLIENT', ['SETNAME', connName]);
          }
          reply = await redis.send('XREAD', ['COUNT', String(READ_PAGE_SIZE), 'BLOCK', '0', 'STREAMS', key, lastId]);
        } catch (err) {
          if (closed) return;
          if (err instanceof Error && 'code' in err && err.code === 'ERR_REDIS_SERVER_ERROR') throw err;
          logErr('redis')(err instanceof Error ? err : new Error(String(err)));
          subscriptions.delete(redis);
          redis.onclose = () => undefined;
          redis.close();
          redis = new RedisClient(requireRedisUrl());
          redis.onclose = logErr('redis');
          subscriptions.set(redis, shutdown);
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
  return { close: release };
}

export async function closeProducer(): Promise<void> {
  if (channelClient) channelClient.onclose = () => undefined;
  channelClient?.close();
  channelClient = undefined;
  const openQueues = [...queues.values()];
  const openClient = client;
  queues.clear();
  client = undefined;
  const closingQueues = Promise.allSettled(openQueues.map((q) => q.close()));
  for (const close of subscriptions.values()) close();
  await closingQueues;
  if (openClient) openClient.onclose = () => undefined;
  openClient?.close();
  await queueConnection?.quit();
  queueConnection = undefined;
  subscriptions.clear();
}
