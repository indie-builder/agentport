import { logEvent, type Logger } from '@agentport/core/logger';
import { SUPERVISOR_CANCEL_GRACE_MS } from '@agentport/shared';
import { createBunRedisClient, type Job, type Processor, Queue, Worker } from 'bullmq';
import { RedisClient } from 'bun';

import { startIntervalTicker } from './interval-ticker.js';

export function createBullConnection(redisUrl: string) {
  const tracked = new Set<RedisClient>();
  const track = (c: RedisClient): RedisClient => {
    tracked.add(c);
    const orig = c.duplicate.bind(c);
    c.duplicate = async () => track(await orig());
    return c;
  };
  const connection = createBunRedisClient(track(new RedisClient(redisUrl)));
  connection.on('error', () => undefined);
  return {
    connection,
    close: async () => {
      await connection.quit().catch(() => undefined);
      connection.status = 'end';
      for (const c of tracked) c.close();
      tracked.clear();
    },
  };
}

// BullMQ 最佳实践：非阻塞 Queue 实例共享同一连接，仅阻塞型 Worker / QueueEvents 保留独立连接。
const sharedQueueConns = new Map<string, ReturnType<typeof createBullConnection>>();

export function getSharedQueueConnection(redisUrl: string) {
  let conn = sharedQueueConns.get(redisUrl);
  if (!conn) {
    conn = createBullConnection(redisUrl);
    sharedQueueConns.set(redisUrl, conn);
  }
  return conn.connection;
}

export async function closeSharedQueueConnections(): Promise<void> {
  const conns = [...sharedQueueConns.values()];
  sharedQueueConns.clear();
  await Promise.allSettled(conns.map((c) => c.close()));
}

export function openQueue<T = unknown>(
  redisUrl: string,
  name: string,
  opts?: { prefix?: string; onError?: (err: Error) => void; logger?: Logger },
) {
  const connection = getSharedQueueConnection(redisUrl);
  const queue = new Queue<T>(name, {
    connection,
    ...(opts?.prefix === undefined ? {} : { prefix: opts.prefix }),
  });
  const log = opts?.logger;
  queue.on(
    'error',
    opts?.onError ??
      (log ? (err: Error) => logEvent(log, 'queue error', { queue: name }, 'error', { err }) : () => undefined),
  );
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
}) {
  const closing = new AbortController();
  const onAbort = () => closing.abort();
  o.externalSignal?.addEventListener('abort', onAbort, { once: true });
  if (o.externalSignal?.aborted) closing.abort();
  const conn = createBullConnection(o.redisUrl);
  const worker = new Worker<Data>(o.queue, o.processor(closing.signal), {
    connection: conn.connection,
    ...(o.prefix === undefined ? {} : { prefix: o.prefix }),
    concurrency: o.concurrency ?? 1,
  });
  worker.on('error', (err) => logEvent(o.logger, 'queue error', { queue: o.queue }, 'error', { err }));
  worker.on('failed', (job, err) => {
    if (o.onFailed) return void o.onFailed(job, err);
    o.logger.warn(
      { jobId: job?.id, ...(o.includeErrorInFailedLog ? { err } : {}) },
      o.failureMessage ?? `${o.queue} job failed`,
    );
  });
  return {
    waitUntilReady: () => worker.waitUntilReady(),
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
  const qh = openQueue<T>(o.redisUrl, o.queue, { onError: () => o.logger.warn(`${o.label} queue connection failed`) });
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
  workers: ShutdownStep[];
  provider: ShutdownStep;
  steps: ShutdownStep[];
  finalSteps: ShutdownStep[];
  database: ShutdownStep;
  runsTimeoutMs?: number;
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
  o.abort();
  const [runs, others] = [Promise.all(o.workers.map(run)), Promise.all(o.steps.map(run))];
  const runsOk = await waitClose(runs, o.runsTimeoutMs ?? WORKER_RUNS_CLOSE_TIMEOUT_MS);
  const provOk = await run(o.provider);
  const othersOk = await waitClose(others, 5_000);
  let finalOk = true;
  for (const s of o.finalSteps) finalOk = (await waitClose(run(s), 5_000)) && finalOk;
  if (runsOk && provOk && othersOk && finalOk) await waitClose(run(o.database), 2_000);
  return failed ? 1 : 0;
}
