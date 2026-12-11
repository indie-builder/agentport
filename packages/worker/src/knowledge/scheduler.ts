import { logEvent, type Logger } from '@agentport/core/logger';
import { type createDb, repo, schema } from '@agentport/db';
import {
  DEFAULT_JOB_RETENTION,
  KNOWLEDGE_JOBS_QUEUE,
  KNOWLEDGE_SYNC_TRIGGERS_QUEUE,
  knowledgeEnqueueOptions,
  type KnowledgeJobQueuePayload,
  type KnowledgeSyncTriggerPayload,
} from '@agentport/shared';
import { Queue, Worker } from 'bullmq';

import { startIntervalTicker } from '../interval-ticker.js';
import { openQueue } from '../queue-worker.js';
import { startSingleFlight } from '../scheduling/single-flight.js';

const SCHEDULER_ID_PREFIX = 'knowledge-sync:';
const [RECONCILE_MS, ENQUEUE_ATTEMPTS] = [5 * 60_000, 3];
type Db = ReturnType<typeof createDb>['db'];

async function processSyncTrigger(db: Db, logger: Logger, jobsQueue: Queue<KnowledgeJobQueuePayload>, data: unknown) {
  const sourceId =
    data && typeof data === 'object' && 'sourceId' in data ? (data as { sourceId: unknown }).sourceId : null;
  if (typeof sourceId !== 'string' || !sourceId) {
    logger.warn({ data }, 'skip knowledge sync trigger: invalid payload');
    return;
  }
  const source = await repo.knowledge.getSource(db, sourceId);
  if (source?.status !== 'active' || !source.syncCron) return;
  const created = await repo.knowledge.createSyncJob(db, source.id);
  if (created.status !== 'created') return;

  for (let attempt = 1; attempt <= ENQUEUE_ATTEMPTS; attempt += 1) {
    try {
      await jobsQueue.add('knowledge', { jobId: created.job.id }, knowledgeEnqueueOptions(created.job.id));
      logger.info({ sourceId: source.id, jobId: created.job.id }, 'knowledge sync fired');
      return;
    } catch (err) {
      logger.warn({ err, sourceId: source.id, attempt }, 'knowledge sync enqueue failed');
    }
  }
  await repo.knowledge.finishJob(db, created.job.id, {
    fromStatus: 'queued',
    status: 'failed',
    error: '定时同步入队失败',
  });
}

async function syncSchedulers(db: Db, logger: Logger, queue: Queue<KnowledgeSyncTriggerPayload>) {
  const t = schema.knowledgeSources;
  const rows = await db.select({ id: t.id, cron: t.syncCron, status: t.status }).from(t);
  const desired = new Map(
    rows.filter((r) => r.status === 'active' && r.cron).map((r) => [`${SCHEDULER_ID_PREFIX}${r.id}`, r.cron as string]),
  );
  const existing = new Map(
    (await queue.getJobSchedulers())
      .filter((e) => e.key.startsWith(SCHEDULER_ID_PREFIX))
      .map((e) => [e.key, e.pattern ?? null]),
  );

  for (const [id, cron] of desired) {
    if (existing.get(id) === cron) continue;
    const sourceId = id.slice(SCHEDULER_ID_PREFIX.length);
    let stage = 'remove';
    try {
      if (existing.has(id)) await queue.removeJobScheduler(id);
      stage = 'upsert';
      const opts = { attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, ...DEFAULT_JOB_RETENTION };
      if (
        !(await queue.upsertJobScheduler(
          id,
          { pattern: cron, tz: 'UTC' },
          { name: 'knowledge-sync', data: { sourceId }, opts },
        ))
      )
        throw new Error('scheduler upsert returned no entry');
    } catch (err) {
      logger.warn({ err, sourceId, stage, pattern: cron }, 'knowledge scheduler update failed');
    }
  }
  for (const id of existing.keys())
    if (!desired.has(id))
      await queue
        .removeJobScheduler(id)
        .catch((err: unknown) => logger.warn({ err, schedulerId: id }, 'knowledge scheduler removal failed'));
}

export function startKnowledgeScheduler(input: { db: Db; logger: Logger; redisUrl: string; prefix?: string }): {
  sync: () => Promise<void>;
  waitUntilReady: () => Promise<void>;
  close: () => Promise<void>;
} {
  const logQErr = (q: string) => (err: unknown) =>
    logEvent(input.logger, 'queue error', { queue: q }, 'error', { err });
  const qh = openQueue<KnowledgeSyncTriggerPayload>(input.redisUrl, KNOWLEDGE_SYNC_TRIGGERS_QUEUE, {
    ...(input.prefix !== undefined ? { prefix: input.prefix } : {}),
    onError: logQErr(KNOWLEDGE_SYNC_TRIGGERS_QUEUE),
  });
  const options = { connection: qh.connection, ...(input.prefix !== undefined ? { prefix: input.prefix } : {}) };
  const jobsQueue = new Queue<KnowledgeJobQueuePayload>(KNOWLEDGE_JOBS_QUEUE, options);
  jobsQueue.on('error', logQErr(KNOWLEDGE_JOBS_QUEUE));
  const worker = new Worker<KnowledgeSyncTriggerPayload>(
    KNOWLEDGE_SYNC_TRIGGERS_QUEUE,
    (job) => processSyncTrigger(input.db, input.logger, jobsQueue, job.data),
    { ...options, concurrency: 1, autorun: false },
  );
  worker.on('error', logQErr(KNOWLEDGE_SYNC_TRIGGERS_QUEUE));
  worker.on('failed', (job, err) => input.logger.error({ jobId: job?.id, err }, 'knowledge sync trigger failed'));

  let closed = false;
  const ready = Promise.all([qh.queue.waitUntilReady(), jobsQueue.waitUntilReady(), worker.waitUntilReady()]).then(
    () => undefined,
  );
  void ready.then(() => {
    if (!closed) worker.run().catch(logQErr(KNOWLEDGE_SYNC_TRIGGERS_QUEUE));
  }, logQErr(KNOWLEDGE_SYNC_TRIGGERS_QUEUE));

  const syncTask = startSingleFlight(() =>
    ready
      .then(() => syncSchedulers(input.db, input.logger, qh.queue))
      .catch((err: unknown) => input.logger.error({ err }, 'knowledge scheduler sync failed')),
  );
  const stopTicker = startIntervalTicker(syncTask.run, RECONCILE_MS);
  return {
    sync: syncTask.run,
    waitUntilReady: () => ready,
    close: async () => {
      closed = true;
      await stopTicker();
      await syncTask.idle();
      await Promise.allSettled([worker.close(), jobsQueue.close()]);
      await qh.close();
    },
  };
}
