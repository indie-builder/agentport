import { createBunRedisClient, Queue } from 'bullmq';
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
