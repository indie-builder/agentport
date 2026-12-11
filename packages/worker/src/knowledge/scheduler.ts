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

const [PREFIX, RECONCILE_MS] = ['knowledge-sync:', 5 * 60_000];
const kr = repo.knowledge;
type Db = ReturnType<typeof createDb>['db'];

async function processSyncTrigger(db: Db, logger: Logger, jobsQueue: Queue<KnowledgeJobQueuePayload>, data: unknown) {
  const sourceId =
    data && typeof data === 'object' && 'sourceId' in data ? (data as { sourceId: unknown }).sourceId : null;
  if (typeof sourceId !== 'string' || !sourceId)
    return logger.warn({ data }, 'skip knowledge sync trigger: invalid payload');
  const source = await kr.getSource(db, sourceId);
  if (source?.status !== 'active' || !source.syncCron) return;
  const created = await kr.createSyncJob(db, source.id);
  if (created.status !== 'created') return;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await jobsQueue.add('knowledge', { jobId: created.job.id }, knowledgeEnqueueOptions(created.job.id));
      return logger.info({ sourceId: source.id, jobId: created.job.id }, 'knowledge sync fired');
    } catch (err) {
      logger.warn({ err, sourceId: source.id, attempt }, 'knowledge sync enqueue failed');
    }
  }
  await kr.finishJob(db, created.job.id, { fromStatus: 'queued', status: 'failed', error: '定时同步入队失败' });
}

async function syncSchedulers(db: Db, logger: Logger, queue: Queue<KnowledgeSyncTriggerPayload>) {
  const t = schema.knowledgeSources;
  const rows = await db.select({ id: t.id, cron: t.syncCron, status: t.status }).from(t);
  const desired = new Map(
    rows.filter((r) => r.status === 'active' && r.cron).map((r) => [`${PREFIX}${r.id}`, r.cron as string]),
  );
  const existing = new Map(
    (await queue.getJobSchedulers()).filter((e) => e.key.startsWith(PREFIX)).map((e) => [e.key, e.pattern ?? null]),
  );

  for (const [id, cron] of desired) {
    if (existing.get(id) === cron) continue;
    const sourceId = id.slice(PREFIX.length);
    let stage = 'remove';
    try {
      if (existing.has(id)) await queue.removeJobScheduler(id);
      stage = 'upsert';
      const opts = { attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, ...DEFAULT_JOB_RETENTION };
      const ok = await queue.upsertJobScheduler(
        id,
        { pattern: cron, tz: 'UTC' },
        { name: 'knowledge-sync', data: { sourceId }, opts },
      );
      if (!ok) throw new Error('scheduler upsert returned no entry');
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

export function startKnowledgeScheduler({ db, logger, redisUrl }: { db: Db; logger: Logger; redisUrl: string }) {
  const logErr = (queue: string) => (err: unknown) => logEvent(logger, 'queue error', { queue }, 'error', { err });
  const qh = openQueue<KnowledgeSyncTriggerPayload>(redisUrl, KNOWLEDGE_SYNC_TRIGGERS_QUEUE, {
    onError: logErr(KNOWLEDGE_SYNC_TRIGGERS_QUEUE),
  });
  const jobsQueue = new Queue<KnowledgeJobQueuePayload>(KNOWLEDGE_JOBS_QUEUE, { connection: qh.connection });
  jobsQueue.on('error', logErr(KNOWLEDGE_JOBS_QUEUE));
  const worker = new Worker<KnowledgeSyncTriggerPayload>(
    KNOWLEDGE_SYNC_TRIGGERS_QUEUE,
    (job) => processSyncTrigger(db, logger, jobsQueue, job.data),
    { connection: qh.connection, concurrency: 1, autorun: false },
  );
  worker.on('error', logErr(KNOWLEDGE_SYNC_TRIGGERS_QUEUE));
  worker.on('failed', (job, err) => logger.error({ jobId: job?.id, err }, 'knowledge sync trigger failed'));

  let closed = false;
  const ready = Promise.all([qh.queue.waitUntilReady(), jobsQueue.waitUntilReady(), worker.waitUntilReady()]).then(
    () => undefined,
  );
  void ready.then(() => {
    if (!closed) worker.run().catch(logErr(KNOWLEDGE_SYNC_TRIGGERS_QUEUE));
  }, logErr(KNOWLEDGE_SYNC_TRIGGERS_QUEUE));

  const syncTask = startSingleFlight(() =>
    ready
      .then(() => syncSchedulers(db, logger, qh.queue))
      .catch((err: unknown) => logger.error({ err }, 'knowledge scheduler sync failed')),
  );
  const stopTicker = startIntervalTicker(syncTask.run, RECONCILE_MS);
  return {
    sync: syncTask.run,
    close: async () => {
      closed = true;
      await stopTicker();
      await syncTask.idle();
      await Promise.allSettled([worker.close(), jobsQueue.close()]);
      await qh.close();
    },
  };
}
