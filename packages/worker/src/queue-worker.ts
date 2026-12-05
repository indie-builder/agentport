import { createBunRedisClient, type Job, type Processor, Queue, Worker } from 'bullmq';
import { RedisClient } from 'bun';
import type { Logger } from 'pino';

export function openQueue<T = unknown>(
  redisUrl: string,
  name: string,
  opts?: { prefix?: string; onError?: (err: Error) => void },
) {
  const connection = createBunRedisClient(new RedisClient(redisUrl));
  const queue = new Queue<T>(name, {
    connection,
    ...(opts?.prefix === undefined ? {} : { prefix: opts.prefix }),
  });
  if (opts?.onError) queue.on('error', opts.onError);
  return {
    queue,
    connection,
    close: async () => {
      await queue.close().catch(() => undefined);
      await connection.quit().catch(() => undefined);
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
    return await fn(h.queue);
  } finally {
    await h.close();
  }
}

export function startRedisWorker<Data>(opts: {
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
  opts.externalSignal?.addEventListener('abort', onAbort, { once: true });
  if (opts.externalSignal?.aborted) closing.abort();
  const connection = createBunRedisClient(new RedisClient(opts.redisUrl));
  const worker = new Worker<Data>(opts.queue, opts.processor(closing.signal), {
    connection,
    ...(opts.prefix === undefined ? {} : { prefix: opts.prefix }),
    concurrency: opts.concurrency ?? 1,
  });
  worker.on('failed', (job, err) => {
    if (opts.onFailed) return void opts.onFailed(job, err);
    const meta = { jobId: job?.id, ...(opts.includeErrorInFailedLog ? { err } : {}) };
    opts.logger.warn(meta, opts.failureMessage ?? `${opts.queue} job failed`);
  });
  return {
    close: async () => {
      closing.abort();
      opts.externalSignal?.removeEventListener('abort', onAbort);
      await worker.close().finally(() => connection.quit());
    },
  };
}

export async function waitClose(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), ms);
    timer.unref();
  });
  return Promise.race([promise.then(() => true), timeout]).finally(() => clearTimeout(timer));
}

export type ShutdownStep = [label: string, close: () => Promise<unknown>];

export async function runShutdown(opts: {
  abort: () => void;
  logError: (label: string, err: unknown) => void;
  workers: ShutdownStep[];
  provider: ShutdownStep;
  steps: ShutdownStep[];
  finalSteps: ShutdownStep[];
  database: ShutdownStep;
}): Promise<number> {
  let failed = false;
  const run = async ([label, close]: ShutdownStep) => {
    try {
      await close();
      return true;
    } catch (err) {
      failed = true;
      opts.logError(label, err);
      return false;
    }
  };
  opts.abort();
  const [runs, others] = [Promise.all(opts.workers.map(run)), Promise.all(opts.steps.map(run))];
  const runsOk = await waitClose(runs, 10_000);
  const provOk = await run(opts.provider);
  const othersOk = await waitClose(others, 5_000);
  let finalOk = true;
  for (const s of opts.finalSteps) finalOk = (await waitClose(run(s), 5_000)) && finalOk;
  if (runsOk && provOk && othersOk && finalOk) await waitClose(run(opts.database), 2_000);
  return failed ? 1 : 0;
}
