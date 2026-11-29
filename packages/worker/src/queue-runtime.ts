import { createBunRedisClient, type Processor, Queue, Worker } from 'bullmq';
import { RedisClient } from 'bun';
import type { Logger } from 'pino';

export function startIntervalTicker(
  run: () => Promise<void>,
  intervalMs: number,
): () => Promise<void> {
  let busy = false;
  let inFlight: Promise<void> = Promise.resolve();
  const tick = (): void => {
    if (busy) return;
    busy = true;
    inFlight = run().finally(() => {
      busy = false;
    });
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await inFlight;
  };
}

export function startSingleFlight(run: () => Promise<void>): {
  run: () => Promise<void>;
  idle: () => Promise<void>;
} {
  let inFlight: Promise<void> | null = null;
  const runOnce = (): Promise<void> => {
    if (inFlight === null) {
      inFlight = run().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };
  return {
    run: runOnce,
    idle: async () => {
      await inFlight;
    },
  };
}

export async function queueState(
  queue: { getJob: (id: string) => Promise<{ getState: () => Promise<string> } | undefined> },
  id: string,
): Promise<string | null> {
  const job = await queue.getJob(id);
  return job ? job.getState() : null;
}

export function startQueueReconciler<Queues extends Record<string, Queue>>(input: {
  redisUrl: string;
  logger: Logger;
  intervalMs: number;
  prefix?: string;
  queues: { [K in keyof Queues]: { name: string; errorMessage: string } };
  run: (queues: Queues) => Promise<void>;
}): () => Promise<void> {
  const connection = createBunRedisClient(new RedisClient(input.redisUrl));
  const opts = { connection, ...(input.prefix === undefined ? {} : { prefix: input.prefix }) };
  const queues = Object.fromEntries(
    Object.entries(input.queues).map(([key, def]) => {
      const queue = new Queue(def.name, opts);
      queue.on('error', () => input.logger.warn(def.errorMessage));
      return [key, queue];
    }),
  ) as Queues;
  const stopTicker = startIntervalTicker(() => input.run(queues), input.intervalMs);
  return async () => {
    await stopTicker();
    await Promise.all(Object.values(queues).map((queue) => queue.close()));
    await connection.quit();
  };
}

export function startRedisWorker<Data>(options: {
  queue: string;
  redisUrl: string;
  logger: Logger;
  failureMessage: string;
  processor: (signal: AbortSignal) => Processor<Data>;
  prefix?: string;
  externalSignal?: AbortSignal;
  includeErrorInFailedLog?: boolean;
  concurrency?: number;
}): { close: () => Promise<void> } {
  const closing = new AbortController();
  const onExternalAbort = () => closing.abort();
  options.externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  if (options.externalSignal?.aborted) closing.abort();
  const connection = createBunRedisClient(new RedisClient(options.redisUrl));
  const worker = new Worker<Data>(options.queue, options.processor(closing.signal), {
    connection,
    ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
    concurrency: options.concurrency ?? 1,
  });
  worker.on('failed', (job, err) => {
    options.logger.warn(
      { jobId: job?.id, ...(options.includeErrorInFailedLog === true ? { err } : {}) },
      options.failureMessage,
    );
  });
  return {
    close: async () => {
      closing.abort();
      options.externalSignal?.removeEventListener('abort', onExternalAbort);
      await worker.close().finally(() => connection.quit());
    },
  };
}
