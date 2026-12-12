import { SHORT_JOB_RETENTION } from '@agentport/shared';
import { createBunRedisClient, Queue, QueueEvents } from 'bullmq';
import { RedisClient } from 'bun';

export interface RunQueueJobAndWaitInput {
  redisUrl: string;
  queueName: string;
  jobName: string;
  payload: unknown;
  timeoutMs: number;
  logger: { warn: (obj: object, msg: string) => void };
}

export type QueueJobOutcome =
  | { status: 'completed'; value: unknown }
  | { status: 'failed'; message: string }
  | { status: 'timeout' }
  | { status: 'error'; error: unknown };

type Waiter = (outcome: QueueJobOutcome) => void;
type QueueWaiterEntry = {
  queue: Queue<unknown>;
  events: QueueEvents;
  queueConn: ReturnType<typeof createBunRedisClient>;
  eventsConn: ReturnType<typeof createBunRedisClient>;
  waiters: Map<string, Waiter>;
  ready: Promise<void>;
  log: RunQueueJobAndWaitInput['logger'];
};

const entries = new Map<string, QueueWaiterEntry>();

async function disposeEntry(entry: QueueWaiterEntry): Promise<void> {
  const err = new Error('queue waiter closed');
  for (const resolve of entry.waiters.values()) resolve({ status: 'error', error: err });
  entry.waiters.clear();
  entry.events.removeAllListeners('completed');
  entry.events.removeAllListeners('failed');
  await Promise.allSettled([entry.queue.close(), entry.events.close()]);
  await Promise.allSettled([entry.queueConn.quit(), entry.eventsConn.quit()]);
}

function evictEntry(key: string, target: QueueWaiterEntry): void {
  if (entries.get(key) !== target) return;
  entries.delete(key);
  void disposeEntry(target);
}

function getOrCreateWaiter(
  redisUrl: string,
  queueName: string,
  logger: RunQueueJobAndWaitInput['logger'],
): QueueWaiterEntry {
  const key = `${redisUrl}\0${queueName}`;
  const existing = entries.get(key);
  if (existing && existing.queueConn.status !== 'end' && existing.eventsConn.status !== 'end') {
    existing.log = logger;
    return existing;
  }
  if (existing) evictEntry(key, existing);

  const clientOpts = { autoReconnect: false, enableOfflineQueue: false, connectionTimeout: 3_000 };
  const queueConn = createBunRedisClient(new RedisClient(redisUrl, clientOpts));
  const eventsConn = createBunRedisClient(new RedisClient(redisUrl, clientOpts));
  const queue = new Queue<unknown>(queueName, { connection: queueConn });
  const events = new QueueEvents(queueName, { connection: eventsConn, lastEventId: '$' });
  const waiters = new Map<string, Waiter>();
  const entry: QueueWaiterEntry = {
    queue,
    events,
    queueConn,
    eventsConn,
    waiters,
    ready: Promise.resolve(),
    log: logger,
  };
  const onError = (error: Error) => entry.log.warn({ err: error }, 'queue error');
  queueConn.on('error', onError);
  eventsConn.on('error', onError);
  queue.on('error', onError);
  events.on('error', onError);
  events.on('completed', (e) => {
    const resolve = waiters.get(e.jobId);
    if (!resolve) return;
    waiters.delete(e.jobId);
    resolve({ status: 'completed', value: e.returnvalue });
  });
  events.on('failed', (e) => {
    const resolve = waiters.get(e.jobId);
    if (!resolve) return;
    waiters.delete(e.jobId);
    resolve({ status: 'failed', message: e.failedReason });
  });
  entry.ready = Promise.all([queue.waitUntilReady(), events.waitUntilReady()]).then(
    () => undefined,
    (err) => {
      evictEntry(key, entry);
      throw err;
    },
  );
  entries.set(key, entry);
  return entry;
}

export async function runQueueJobAndWait(input: RunQueueJobAndWaitInput): Promise<QueueJobOutcome> {
  const { redisUrl, queueName, jobName, payload, timeoutMs, logger } = input;
  const key = `${redisUrl}\0${queueName}`;
  const entry = getOrCreateWaiter(redisUrl, queueName, logger);

  const outcome = Promise.withResolvers<QueueJobOutcome>();
  let timedOut = false;
  let jobId: string | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    outcome.resolve({ status: 'timeout' });
  }, timeoutMs);

  void (async () => {
    await entry.ready;
    if (timedOut) return;
    const job = await entry.queue.add(jobName, payload, { attempts: 1, ...SHORT_JOB_RETENTION });
    jobId = job.id;
    if (timedOut || !jobId) return;
    entry.waiters.set(jobId, (res) => outcome.resolve(res));
    const state = await entry.queue.getBackend().isFinished(jobId, true);
    if (!timedOut && typeof state !== 'number' && state[0] !== 0) {
      entry.waiters.delete(jobId);
      outcome.resolve(
        state[0] === -1 || state[0] === 2
          ? { status: 'failed', message: state[1] }
          : { status: 'completed', value: JSON.parse(state[1]) as unknown },
      );
    }
  })().catch((error: unknown) => {
    if (entry.queueConn.status !== 'ready' || entry.eventsConn.status !== 'ready') evictEntry(key, entry);
    outcome.resolve({ status: 'error', error });
  });

  try {
    return await outcome.promise;
  } finally {
    clearTimeout(timer);
    timedOut = true;
    if (jobId) entry.waiters.delete(jobId);
  }
}

export async function closeJobWaiters(): Promise<void> {
  const open = [...entries.values()];
  entries.clear();
  await Promise.allSettled(open.map(disposeEntry));
}
