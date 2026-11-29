import type { createServiceLogger } from '@agentport/core/logger';
import { type createDb, repo, schema } from '@agentport/db';
import {
  DEFAULT_JOB_RETENTION,
  isActiveJobState,
  KNOWLEDGE_JOB_TIMEOUT_MS,
  KNOWLEDGE_JOBS_QUEUE,
  KNOWLEDGE_SYNC_TRIGGERS_QUEUE,
  type KnowledgeJobQueuePayload,
  type KnowledgeSyncTriggerPayload,
  knowledgeEnqueueOptions,
  knowledgeJobPayloadSchema,
} from '@agentport/shared';
import { createBunRedisClient, Queue, Worker } from 'bullmq';
import { RedisClient } from 'bun';
import { and, eq, gte, inArray, isNull, or } from 'drizzle-orm';
import { queueState, startIntervalTicker, startSingleFlight } from '../queue-runtime.js';

type Logger = ReturnType<typeof createServiceLogger>;
type Db = ReturnType<typeof createDb>['db'];
type JobRow = typeof schema.knowledgeJobs.$inferSelect;

const SCHEDULER_ID_PREFIX = 'knowledge-sync:';
const RECONCILE_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const RUNNING_GRACE_MS = 5 * 60_000;
const KNOWLEDGE_LOST_ERROR = 'knowledge worker lost track of this job';

async function failLostRunningJob(db: Db, logger: Logger, row: JobRow, error: string) {
  try {
    if (
      !(await repo.knowledge.finishJob(db, row.id, {
        fromStatus: 'running',
        status: 'failed',
        error,
      }))
    )
      return;
    if (row.type === 'summary' && row.documentId !== null) {
      const parsed = knowledgeJobPayloadSchema.safeParse(row.payload);
      await repo.knowledge
        .failDocumentSummary(
          db,
          row.documentId,
          error,
          parsed.success && parsed.data.type === 'summary' ? parsed.data.versionId : undefined,
        )
        .catch((err: unknown) =>
          logger.warn(
            { err, documentId: row.documentId },
            'knowledge document summary settle failed',
          ),
        );
    }
    if (row.documentId !== null) {
      await repo.knowledge
        .settleProcessingDocument(db, row.documentId)
        .catch((err: unknown) =>
          logger.warn({ err, documentId: row.documentId }, 'knowledge document settle failed'),
        );
    }
    logger.warn({ jobId: row.id, error }, 'knowledge job reconciled as failed');
  } catch (err) {
    logger.warn({ err, jobId: row.id }, 'knowledge job reconcile finish failed');
  }
}

async function reconcileKnowledgeJobs(
  db: Db,
  logger: Logger,
  queue: Queue<KnowledgeJobQueuePayload>,
  now = Date.now(),
) {
  const rows = await db
    .select()
    .from(schema.knowledgeJobs)
    .where(inArray(schema.knowledgeJobs.status, ['queued', 'running']));
  for (const row of rows) {
    if (
      row.status === 'running' &&
      now - (row.startedAt ?? row.createdAt).getTime() < RUNNING_GRACE_MS
    )
      continue;
    const state = await queueState(queue, row.id).catch(() => undefined);
    if (state === undefined) continue;
    if (row.status === 'running') {
      const timedOut =
        row.startedAt !== null &&
        now - row.startedAt.getTime() > 2 * KNOWLEDGE_JOB_TIMEOUT_MS[row.type];
      if (!timedOut && state !== null && isActiveJobState(state)) {
        if (state !== 'active') await repo.knowledge.requeueKnowledgeJob(db, row.id);
        continue;
      }
      await failLostRunningJob(db, logger, row, timedOut ? '任务超时' : KNOWLEDGE_LOST_ERROR);
      continue;
    }
    if (state !== null && isActiveJobState(state)) continue;
    try {
      if (state !== null) await queue.remove(row.id).catch(() => undefined);
      await queue.add('knowledge', { jobId: row.id }, knowledgeEnqueueOptions(row.id));
      logger.warn({ jobId: row.id }, 'knowledge queued job re-enqueued');
    } catch (err) {
      logger.warn({ err, jobId: row.id }, 'knowledge job re-enqueue failed');
    }
  }
}

async function ensureDailyCleanup(
  db: Db,
  logger: Logger,
  queue: Queue<KnowledgeJobQueuePayload>,
  now = Date.now(),
) {
  const dayStart = new Date(Math.floor(now / DAY_MS) * DAY_MS);
  const [existing] = await db
    .select({ id: schema.knowledgeJobs.id })
    .from(schema.knowledgeJobs)
    .where(
      and(
        eq(schema.knowledgeJobs.type, 'cleanup'),
        isNull(schema.knowledgeJobs.baseId),
        or(
          gte(schema.knowledgeJobs.createdAt, dayStart),
          inArray(schema.knowledgeJobs.status, ['queued', 'running']),
        ),
      ),
    )
    .limit(1);
  if (existing) return;
  const job = await repo.knowledge.createJob(db, {
    type: 'cleanup',
    baseId: null,
    documentId: null,
    sourceId: null,
    payload: { type: 'cleanup' },
  });
  await queue
    .add('knowledge', { jobId: job.id }, knowledgeEnqueueOptions(job.id))
    .catch((err: unknown) =>
      logger.warn({ err, jobId: job.id }, 'knowledge cleanup enqueue failed'),
    );
}

export async function startKnowledgeReconciler(input: {
  db: Db;
  logger: Logger;
  redisUrl: string;
  prefix?: string;
}): Promise<() => Promise<void>> {
  const connection = createBunRedisClient(new RedisClient(input.redisUrl));
  const queue = new Queue<KnowledgeJobQueuePayload>(KNOWLEDGE_JOBS_QUEUE, {
    connection,
    ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
  });
  queue.on('error', () => input.logger.warn('knowledge queue connection failed'));
  await queue.waitUntilReady();
  const stopTicker = startIntervalTicker(
    () =>
      reconcileKnowledgeJobs(input.db, input.logger, queue)
        .then(() => ensureDailyCleanup(input.db, input.logger, queue))
        .catch((err: unknown) => input.logger.error({ err }, 'knowledge reconcile failed')),
    RECONCILE_MS,
  );
  return async () => {
    await stopTicker();
    await queue.close();
    await connection.quit();
  };
}

async function processKnowledgeSyncTrigger(
  input: { db: Db; logger: Logger; queue: Queue<KnowledgeJobQueuePayload> },
  data: unknown,
): Promise<'fired' | 'skipped' | 'duplicate' | 'failed'> {
  const sourceId =
    data && typeof data === 'object' && 'sourceId' in data
      ? (data as { sourceId: unknown }).sourceId
      : null;
  if (typeof sourceId !== 'string' || sourceId === '') {
    input.logger.warn({ data }, 'skip knowledge sync trigger: invalid payload');
    return 'skipped';
  }
  const source = await repo.knowledge.getSource(input.db, sourceId);
  if (source?.status !== 'active' || !source.syncCron) return 'skipped';
  const created = await repo.knowledge.createSyncJob(input.db, source.id);
  if (created.status === 'not_found' || created.status === 'not_active') return 'skipped';
  if (created.status === 'in_progress') return 'duplicate';
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await input.queue.add(
        'knowledge',
        { jobId: created.job.id },
        knowledgeEnqueueOptions(created.job.id),
      );
      input.logger.info({ sourceId: source.id, jobId: created.job.id }, 'knowledge sync fired');
      return 'fired';
    } catch (err) {
      input.logger.warn({ err, sourceId: source.id, attempt }, 'knowledge sync enqueue failed');
    }
  }
  await repo.knowledge.finishJob(input.db, created.job.id, {
    fromStatus: 'queued',
    status: 'failed',
    error: '定时同步入队失败',
  });
  return 'failed';
}

async function syncKnowledgeSchedulers(input: {
  db: Db;
  logger: Logger;
  queue: Queue<KnowledgeSyncTriggerPayload>;
}) {
  const rows = await input.db
    .select({
      id: schema.knowledgeSources.id,
      cron: schema.knowledgeSources.syncCron,
      status: schema.knowledgeSources.status,
    })
    .from(schema.knowledgeSources);
  const desired = new Map<string, string>(
    rows.flatMap((row) =>
      row.status === 'active' && row.cron
        ? [[`${SCHEDULER_ID_PREFIX}${row.id}`, row.cron] as const]
        : [],
    ),
  );
  const existing = new Map(
    (await input.queue.getJobSchedulers())
      .filter((entry) => entry.key.startsWith(SCHEDULER_ID_PREFIX))
      .map((entry) => [entry.key, entry.pattern ?? null]),
  );
  for (const [id, cron] of desired) {
    if (existing.get(id) === cron) continue;
    const sourceId = id.slice(SCHEDULER_ID_PREFIX.length);
    let stage = 'remove';
    try {
      if (existing.has(id)) await input.queue.removeJobScheduler(id);
      stage = 'upsert';
      const entry = await input.queue.upsertJobScheduler(
        id,
        { pattern: cron, tz: 'UTC' },
        {
          name: 'knowledge-sync',
          data: { sourceId },
          opts: {
            attempts: 3,
            backoff: { type: 'exponential', delay: 5_000 },
            ...DEFAULT_JOB_RETENTION,
          },
        },
      );
      if (entry === undefined || entry === null)
        throw new Error('scheduler upsert returned no entry');
    } catch (err) {
      input.logger.warn(
        { err, sourceId, stage, pattern: cron },
        'knowledge scheduler update failed',
      );
    }
  }
  for (const id of existing.keys()) {
    if (!desired.has(id)) {
      await input.queue
        .removeJobScheduler(id)
        .catch((err: unknown) =>
          input.logger.warn({ err, schedulerId: id }, 'knowledge scheduler removal failed'),
        );
    }
  }
}

export function startKnowledgeScheduler(input: {
  db: Db;
  logger: Logger;
  redisUrl: string;
  prefix?: string;
}): { sync: () => Promise<void>; close: () => Promise<void> } {
  const connection = createBunRedisClient(new RedisClient(input.redisUrl));
  const options = { connection, ...(input.prefix === undefined ? {} : { prefix: input.prefix }) };
  const queue = new Queue<KnowledgeSyncTriggerPayload>(KNOWLEDGE_SYNC_TRIGGERS_QUEUE, options);
  const jobsQueue = new Queue<KnowledgeJobQueuePayload>(KNOWLEDGE_JOBS_QUEUE, options);
  const worker = new Worker<KnowledgeSyncTriggerPayload>(
    KNOWLEDGE_SYNC_TRIGGERS_QUEUE,
    (job) =>
      processKnowledgeSyncTrigger(
        { db: input.db, logger: input.logger, queue: jobsQueue },
        job.data,
      ),
    { ...options, concurrency: 1 },
  );
  worker.on('failed', (job, err) =>
    input.logger.error({ jobId: job?.id, err }, 'knowledge sync trigger failed'),
  );
  queue.on('error', (err) => input.logger.error({ err }, 'knowledge sync queue error'));
  const syncTask = startSingleFlight(() =>
    syncKnowledgeSchedulers({ db: input.db, logger: input.logger, queue }).catch((err: unknown) =>
      input.logger.error({ err }, 'knowledge scheduler sync failed'),
    ),
  );
  const stopTicker = startIntervalTicker(syncTask.run, RECONCILE_MS);
  return {
    sync: syncTask.run,
    close: async () => {
      await stopTicker();
      await syncTask.idle();
      await worker.close();
      await jobsQueue.close();
      await queue.close();
      await connection.quit();
    },
  };
}
