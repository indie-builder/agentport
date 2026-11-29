import type { createServiceLogger } from '@agentport/core/logger';
import { type createDb, repo, schema } from '@agentport/db';
import {
  DEFAULT_JOB_RETENTION,
  KNOWLEDGE_JOBS_QUEUE,
  KNOWLEDGE_SYNC_TRIGGERS_QUEUE,
  type KnowledgeJobQueuePayload,
  type KnowledgeSyncTriggerPayload,
  knowledgeEnqueueOptions,
} from '@agentport/shared';
import { createBunRedisClient, Queue, Worker } from 'bullmq';
import { RedisClient } from 'bun';
import { startIntervalTicker } from '../interval-ticker.js';
import { startSingleFlight } from '../scheduling/single-flight.js';

type Logger = ReturnType<typeof createServiceLogger>;

const SCHEDULER_ID_PREFIX = 'knowledge-sync:';
const RECONCILE_MS = 5 * 60_000;
const ENQUEUE_ATTEMPTS = 3;

type Db = ReturnType<typeof createDb>['db'];

interface KnowledgeJobsQueueLike {
  add: (
    name: 'knowledge',
    data: KnowledgeJobQueuePayload,
    opts: ReturnType<typeof knowledgeEnqueueOptions>,
  ) => Promise<unknown>;
}

const schedulerId = (sourceId: string): string => `${SCHEDULER_ID_PREFIX}${sourceId}`;

async function processKnowledgeSyncTrigger(
  input: { db: Db; logger: Logger; queue: KnowledgeJobsQueueLike },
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

  for (let attempt = 1; attempt <= ENQUEUE_ATTEMPTS; attempt += 1) {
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

interface KnowledgeSchedulerQueue {
  getJobSchedulers(): Promise<Array<{ key: string; pattern?: string | null | undefined }>>;
  upsertJobScheduler(
    id: string,
    repeat: { pattern: string; tz: 'UTC' },
    template: {
      name: string;
      data: KnowledgeSyncTriggerPayload;
      opts: {
        attempts: number;
        backoff: { type: 'exponential'; delay: number };
        removeOnComplete: number;
        removeOnFail: number;
      };
    },
  ): Promise<unknown>;
  removeJobScheduler(id: string): Promise<unknown>;
}

async function syncKnowledgeSchedulers(input: {
  db: Db;
  logger: Logger;
  queue: KnowledgeSchedulerQueue;
}): Promise<void> {
  const rows = await input.db
    .select({
      id: schema.knowledgeSources.id,
      cron: schema.knowledgeSources.syncCron,
      status: schema.knowledgeSources.status,
    })
    .from(schema.knowledgeSources);
  const desired = new Map(
    rows.flatMap((row) =>
      row.status === 'active' && row.cron ? [[schedulerId(row.id), row.cron] as const] : [],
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
      if (entry === undefined || entry === null) {
        throw new Error('scheduler upsert returned no entry');
      }
    } catch (err) {
      input.logger.warn(
        { err, sourceId, stage, pattern: cron },
        'knowledge scheduler update failed',
      );
    }
  }
  for (const id of existing.keys()) {
    if (desired.has(id)) continue;
    await input.queue
      .removeJobScheduler(id)
      .catch((err: unknown) =>
        input.logger.warn({ err, schedulerId: id }, 'knowledge scheduler removal failed'),
      );
  }
}

export function startKnowledgeScheduler(input: {
  db: Db;
  logger: Logger;
  redisUrl: string;
  prefix?: string;
}): { sync: () => Promise<void>; close: () => Promise<void> } {
  const connection = createBunRedisClient(new RedisClient(input.redisUrl));
  const options = {
    connection,
    ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
  };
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
  worker.on('failed', (job, err) => {
    input.logger.error({ jobId: job?.id, err }, 'knowledge sync trigger failed');
  });
  queue.on('error', (err) => input.logger.error({ err }, 'knowledge sync queue error'));

  const syncTask = startSingleFlight(() =>
    syncKnowledgeSchedulers({ db: input.db, logger: input.logger, queue }).catch((err: unknown) => {
      input.logger.error({ err }, 'knowledge scheduler sync failed');
    }),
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
