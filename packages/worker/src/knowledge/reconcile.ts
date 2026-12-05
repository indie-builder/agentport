import { type createDb, repo, schema } from '@agentport/db';
import {
  isActiveJobState,
  KNOWLEDGE_JOB_TIMEOUT_MS,
  KNOWLEDGE_JOBS_QUEUE,
  type KnowledgeJobQueuePayload,
  knowledgeEnqueueOptions,
  knowledgeJobPayloadSchema,
} from '@agentport/shared';
import { createBunRedisClient, Queue } from 'bullmq';
import { RedisClient } from 'bun';
import { and, eq, gte, inArray, isNull, or } from 'drizzle-orm';
import type { Logger } from 'pino';
import { startIntervalTicker } from '../interval-ticker.js';
import { queueState } from '../queue-state.js';

const RECONCILE_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const RUNNING_GRACE_MS = 5 * 60_000;
const KNOWLEDGE_LOST_ERROR = 'knowledge worker lost track of this job';
const tJobs = schema.knowledgeJobs;
type Db = ReturnType<typeof createDb>['db'];

async function reconcileKnowledgeJobs(
  db: Db,
  logger: Logger,
  queue: Queue<KnowledgeJobQueuePayload>,
  now = Date.now(),
): Promise<void> {
  const rows = await db
    .select()
    .from(tJobs)
    .where(inArray(tJobs.status, ['queued', 'running']));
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
      const error = timedOut ? '任务超时' : KNOWLEDGE_LOST_ERROR;
      try {
        const finished = await repo.knowledge.finishJob(db, row.id, {
          fromStatus: 'running',
          status: 'failed',
          error,
        });
        if (!finished) continue;
        if (row.type === 'summary' && row.documentId !== null) {
          const p = knowledgeJobPayloadSchema.safeParse(row.payload);
          const vid = p.success && p.data.type === 'summary' ? p.data.versionId : undefined;
          await repo.knowledge
            .failDocumentSummary(db, row.documentId, error, vid)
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

  const dayStart = new Date(Math.floor(now / DAY_MS) * DAY_MS);
  const cleanupWhere = and(
    eq(tJobs.type, 'cleanup'),
    isNull(tJobs.baseId),
    or(gte(tJobs.createdAt, dayStart), inArray(tJobs.status, ['queued', 'running'])),
  );
  if ((await db.select({ id: tJobs.id }).from(tJobs).where(cleanupWhere).limit(1))[0]) return;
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
  const opts = { connection, ...(input.prefix !== undefined ? { prefix: input.prefix } : {}) };
  const queue = new Queue<KnowledgeJobQueuePayload>(KNOWLEDGE_JOBS_QUEUE, opts);
  queue.on('error', () => input.logger.warn('knowledge queue connection failed'));
  await queue.waitUntilReady();
  const stopTicker = startIntervalTicker(
    () =>
      reconcileKnowledgeJobs(input.db, input.logger, queue).catch((err: unknown) =>
        input.logger.error({ err }, 'knowledge reconcile failed'),
      ),
    RECONCILE_MS,
  );
  return async () => {
    await stopTicker();
    await queue.close();
    await connection.quit();
  };
}
