import type { Logger } from '@agentport/core/logger';
import { type createDb, repo, schema } from '@agentport/db';
import {
  isActiveJobState,
  KNOWLEDGE_JOB_TIMEOUT_MS,
  KNOWLEDGE_JOBS_QUEUE,
  knowledgeEnqueueOptions,
  knowledgeJobPayloadSchema,
  type KnowledgeJobQueuePayload,
} from '@agentport/shared';
import type { Queue } from 'bullmq';
import { and, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';

import { queueState } from '../queue-state.js';
import { startQueueReconciler } from '../queue-worker.js';

const [RECONCILE_MS, DAY_MS, GRACE_MS] = [5 * 60_000, 24 * 60 * 60_000, 5 * 60_000];
const [kr, tJobs] = [repo.knowledge, schema.knowledgeJobs];
type Db = ReturnType<typeof createDb>['db'];

async function reconcileKnowledgeJobs(db: Db, logger: Logger, queue: Queue<KnowledgeJobQueuePayload>): Promise<void> {
  const now = Date.now();
  for (const row of await db
    .select()
    .from(tJobs)
    .where(inArray(tJobs.status, ['queued', 'running']))) {
    if (row.status === 'running' && now - (row.startedAt ?? row.createdAt).getTime() < GRACE_MS) continue;
    const state = await queueState(queue, row.id).catch(() => undefined);
    if (state === undefined) continue;

    if (row.status === 'running') {
      const timedOut = row.startedAt !== null && now - row.startedAt.getTime() > 2 * KNOWLEDGE_JOB_TIMEOUT_MS[row.type];
      if (!timedOut && state !== null && isActiveJobState(state)) {
        if (state !== 'active') await kr.requeueKnowledgeJob(db, row.id);
        continue;
      }
      const error = timedOut ? '任务超时' : 'knowledge worker lost track of this job';
      try {
        if (!(await kr.finishJob(db, row.id, { fromStatus: 'running', status: 'failed', error }))) continue;
        if (row.type === 'summary' && row.documentId !== null) {
          const p = knowledgeJobPayloadSchema.safeParse(row.payload);
          const vid = p.success && p.data.type === 'summary' ? p.data.versionId : undefined;
          await kr
            .failDocumentSummary(db, row.documentId, error, vid)
            .catch((err: unknown) =>
              logger.warn({ err, documentId: row.documentId }, 'knowledge document summary settle failed'),
            );
        }
        if (row.documentId !== null)
          await kr
            .settleProcessingDocument(db, row.documentId)
            .catch((err: unknown) =>
              logger.warn({ err, documentId: row.documentId }, 'knowledge document settle failed'),
            );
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

  const dayBucket = Math.floor(now / DAY_MS);
  const dayStart = new Date(dayBucket * DAY_MS);
  const cleanupLockKey = `agentport.knowledge-cleanup:${dayBucket}`;
  const job = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${cleanupLockKey}, 0))`);
    const cleanupWhere = and(
      eq(tJobs.type, 'cleanup'),
      isNull(tJobs.baseId),
      or(gte(tJobs.createdAt, dayStart), inArray(tJobs.status, ['queued', 'running'])),
    );
    if ((await tx.select({ id: tJobs.id }).from(tJobs).where(cleanupWhere).limit(1))[0]) return null;
    return kr.createJob(tx, {
      type: 'cleanup',
      baseId: null,
      documentId: null,
      sourceId: null,
      payload: { type: 'cleanup' },
    });
  });
  if (!job) return;
  await queue
    .add('knowledge', { jobId: job.id }, knowledgeEnqueueOptions(job.id))
    .catch((err: unknown) => logger.warn({ err, jobId: job.id }, 'knowledge cleanup enqueue failed'));
}

export const startKnowledgeReconciler = (input: { db: Db; logger: Logger; redisUrl: string }) =>
  Promise.resolve(
    startQueueReconciler<KnowledgeJobQueuePayload>({
      redisUrl: input.redisUrl,
      queue: KNOWLEDGE_JOBS_QUEUE,
      intervalMs: RECONCILE_MS,
      logger: input.logger,
      label: 'knowledge',
      tick: (queue) => reconcileKnowledgeJobs(input.db, input.logger, queue),
    }),
  );
