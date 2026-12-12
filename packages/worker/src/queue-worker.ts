import { EventEmitter } from 'node:events';

import { logEvent, type Logger } from '@agentport/core/logger';
import { SUPERVISOR_CANCEL_GRACE_MS } from '@agentport/shared';
import { createBunRedisClient, type Job, type Processor, Queue, Worker } from 'bullmq';
import { RedisClient } from 'bun';

import { startIntervalTicker } from './interval-ticker.js';

// 长耗时任务（智能体运行 / 镜像构建 / 评测 / 知识库摄取 / 数据域构建）放大锁超时，避免事件循环或 Redis 短暂抖动误判 stalled。
export const LONG_JOB_LOCK_OPTIONS = { lockDuration: 120_000, stalledInterval: 60_000 } as const;

export function createBullConnection(redisUrl: string, onError?: (err: Error) => void) {
  let closing = false;
  const tracked = new Set<RedisClient>();
  const track = (c: RedisClient): RedisClient => {
    tracked.add(c);
    const orig = c.duplicate.bind(c);
    c.duplicate = async () => track(await orig());
    return c;
  };
  const connection = createBunRedisClient(track(new RedisClient(redisUrl)));
  connection.on('error', (err: Error) => {
    if (!closing && (!(connection instanceof EventEmitter) || connection.listenerCount('error') <= 1)) onError?.(err);
  });
  return {
    connection,
    close: async () => {
      closing = true;
      await connection.quit().catch(() => undefined);
      connection.status = 'end';
      for (const c of tracked) c.close();
      tracked.clear();
    },
  };
}

// BullMQ 最佳实践：非阻塞 Queue 实例共享同一连接，仅阻塞型 Worker / QueueEvents 保留独立连接。
type SharedConnEntry = {
  conn: ReturnType<typeof createBullConnection>;
  onError?: ((err: Error) => void) | undefined;
};
const sharedQueueConns = new Map<string, SharedConnEntry>();

export function getSharedQueueConnection(redisUrl: string, onError?: (err: Error) => void) {
  let entry = sharedQueueConns.get(redisUrl);
  if (!entry) {
    const cur: SharedConnEntry = {
      onError,
      conn: createBullConnection(redisUrl, (err) => cur.onError?.(err)),
    };
    sharedQueueConns.set(redisUrl, (entry = cur));
  } else if (onError && !entry.onError) {
    entry.onError = onError;
  }
  return entry.conn.connection;
}

export async function closeSharedQueueConnections(): Promise<void> {
  const entries = [...sharedQueueConns.values()];
  sharedQueueConns.clear();
  await Promise.allSettled(entries.map((e) => e.conn.close()));
}

export function openQueue<T = unknown>(
  redisUrl: string,
  name: string,
  opts?: { prefix?: string; onError?: (err: Error) => void; logger?: Logger },
) {
  const log = opts?.logger;
  const handleError =
    opts?.onError ??
    (log ? (err: Error) => logEvent(log, 'queue error', { queue: name }, 'error', { err }) : undefined);
  const connection = getSharedQueueConnection(redisUrl, handleError);
  const queue = new Queue<T>(name, {
    connection,
    ...(opts?.prefix === undefined ? {} : { prefix: opts.prefix }),
  });
  queue.on('error', handleError ?? (() => undefined));
  return {
    queue,
    connection,
    close: async () => {
      await queue.close().catch(() => undefined);
    },
  };
}

export async function withQueue<T, R>(
  redisUrl: string,
  name: string,
  fn: (queue: Queue<T>) => Promise<R>,
  onError?: (err: Error) => void,
): Promise<R> {
  const h = openQueue<T>(redisUrl, name, onError ? { onError } : undefined);
  try {
    await h.queue.waitUntilReady();
    return await fn(h.queue);
  } finally {
    await h.close();
  }
}

export function startRedisWorker<Data>(o: {
  queue: string;
  redisUrl: string;
  logger: Logger;
  failureMessage?: string;
  onFailed?: (job: Job<Data> | undefined, err: Error) => void | Promise<void>;
  processor: (signal: AbortSignal) => Processor<Data>;
  prefix?: string;
  externalSignal?: AbortSignal;
  includeErrorInFailedLog?: boolean;
  concurrency?: number;
  lockDuration?: number;
  stalledInterval?: number;
  autorun?: boolean;
}) {
  const closing = new AbortController();
  const onAbort = () => closing.abort();
  o.externalSignal?.addEventListener('abort', onAbort, { once: true });
  if (o.externalSignal?.aborted) closing.abort();
  const onQueueErr = (err: Error) => logEvent(o.logger, 'queue error', { queue: o.queue }, 'error', { err });
  const conn = createBullConnection(o.redisUrl, onQueueErr);
  const worker = new Worker<Data>(o.queue, o.processor(closing.signal), {
    connection: conn.connection,
    ...(o.prefix === undefined ? {} : { prefix: o.prefix }),
    ...(o.lockDuration === undefined ? {} : { lockDuration: o.lockDuration }),
    ...(o.stalledInterval === undefined ? {} : { stalledInterval: o.stalledInterval }),
    ...(o.autorun === undefined ? {} : { autorun: o.autorun }),
    concurrency: o.concurrency ?? 1,
  });
  worker.on('error', onQueueErr);
  worker.on('failed', (job, err) => {
    if (o.onFailed) return void o.onFailed(job, err);
    o.logger.warn(
      { jobId: job?.id, ...(o.includeErrorInFailedLog ? { err } : {}) },
      o.failureMessage ?? `${o.queue} job failed`,
    );
  });
  return {
    waitUntilReady: () => worker.waitUntilReady(),
    run: () => worker.run(),
    close: async () => {
      closing.abort();
      o.externalSignal?.removeEventListener('abort', onAbort);
      await worker.close().catch(() => undefined);
      await conn.close();
    },
  };
}

export function startQueueReconciler<T = unknown>(o: {
  redisUrl: string;
  queue: string;
  intervalMs: number;
  logger: Logger;
  label: string;
  tick: (queue: Queue<T>) => Promise<void>;
}) {
  const qh = openQueue<T>(o.redisUrl, o.queue, {
    onError: (err) => o.logger.warn({ err }, `${o.label} queue connection failed`),
  });
  const stop = startIntervalTicker(
    () => o.tick(qh.queue).catch((err: unknown) => o.logger.error({ err }, `${o.label} reconcile failed`)),
    o.intervalMs,
  );
  return async () => {
    await stop();
    await qh.close();
  };
}

// CANCEL_GRACE_MS (SUPERVISOR_CANCEL_GRACE_MS + 2s) + docker stop/rm (~6s) + finalize (~5s), within Compose 30s stop grace.
export const WORKER_RUNS_CLOSE_TIMEOUT_MS = SUPERVISOR_CANCEL_GRACE_MS + 13_000;

export async function waitClose(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), ms);
    timer.unref();
  });
  return Promise.race([promise.then(() => true), timeout]).finally(() => clearTimeout(timer));
}

export type ShutdownStep = [label: string, close: () => Promise<unknown>];

export async function runShutdown(o: {
  abort: () => void;
  logError: (label: string, err: unknown) => void;
  logWarn?: (message: string, details?: Record<string, unknown>) => void;
  workers: ShutdownStep[];
  provider: ShutdownStep;
  steps: ShutdownStep[];
  finalSteps: ShutdownStep[];
  database: ShutdownStep;
  runsTimeoutMs?: number;
  stepTimeoutMs?: number;
  databaseTimeoutMs?: number;
}): Promise<number> {
  let failed = false;
  const run = async ([label, close]: ShutdownStep) => {
    try {
      await close();
      return true;
    } catch (err) {
      failed = true;
      o.logError(label, err);
      return false;
    }
  };
  const stepMs = o.stepTimeoutMs ?? 5_000;
  o.abort();
  const [runs, others] = [Promise.all(o.workers.map(run)), Promise.all(o.steps.map(run))];
  const runsOk = await waitClose(runs, o.runsTimeoutMs ?? WORKER_RUNS_CLOSE_TIMEOUT_MS);
  await run(o.provider);
  const othersOk = await waitClose(others, stepMs);
  let finalOk = true;
  for (const s of o.finalSteps) finalOk = (await waitClose(run(s), stepMs)) && finalOk;
  if (!runsOk || !othersOk || !finalOk) {
    o.logWarn?.('prior shutdown steps timed out before closing database', {
      workersTimedOut: !runsOk,
      stepsTimedOut: !othersOk,
      finalStepsTimedOut: !finalOk,
    });
  }
  const dbOk = await waitClose(run(o.database), o.databaseTimeoutMs ?? 2_000);
  if (!dbOk) o.logWarn?.('database close timed out');
  return failed ? 1 : 0;
}
