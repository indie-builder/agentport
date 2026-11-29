import { DbError } from '@agentport/core';
import { type createDb, schema } from '@agentport/db';
import { type AgentRunJob, EVAL_RUNS_QUEUE, errorText, RUNS_QUEUE } from '@agentport/shared';
import type { Queue } from 'bullmq';
import { and, eq, isNotNull, lt, or, sql } from 'drizzle-orm';
import { Effect, Result, Schedule } from 'effect';
import type { Logger } from 'pino';
import { queueState, startQueueReconciler } from '../queue-runtime.js';
import { finalizeRun, type RunFinishedEvent } from '../run-finish.js';

const RECONCILE_EVERY_MS = 5 * 60 * 1000;
const GRACE_MS = 5 * 60 * 1000;
export const LOST_RUN_ERROR = 'worker lost track of this run';
export const EVAL_LOST_ERROR = 'eval run lost';
const EVAL_STALE_MS = 60 * 60 * 1000;
const DEFAULT_QUEUE_PROBE_TIMEOUT_MS = 20_000;
const DB_RETRY = Schedule.min([Schedule.exponential('200 millis'), Schedule.recurs(3)]);
const LOST_RUN_EVENT: RunFinishedEvent = {
  type: 'run_finished',
  status: 'failed',
  error: LOST_RUN_ERROR,
};

type Db = ReturnType<typeof createDb>['db'];
type RunRef = { id: string; conversationId: string };
type ReconcileCleanup = (input: {
  runId: string;
  conversationId: string;
  sandboxId: string;
}) => Promise<void>;
const EVAL_REF = { id: schema.evalRuns.id };
const RUN_REF = { id: schema.agentRuns.id, conversationId: schema.agentRuns.conversationId };
const RUNNING_REF = {
  ...RUN_REF,
  status: schema.agentRuns.status,
  sandboxId: schema.agentRuns.sandboxId,
  pendingFinish: schema.agentRuns.pendingFinish,
};
type RunningCandidate = RunRef & {
  status: (typeof schema.agentRuns.$inferSelect)['status'];
  sandboxId: string | null;
  pendingFinish: RunFinishedEvent | null;
};

function withDb<A>(run: () => Promise<A>): Effect.Effect<A, DbError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => new DbError(cause instanceof Error ? cause.message : String(cause), cause),
  }).pipe(Effect.retry(DB_RETRY));
}

function probeJobGone(
  queue: Pick<Queue, 'getJob'>,
  id: string,
  onError: Effect.Effect<void>,
  timeoutMs: number = DEFAULT_QUEUE_PROBE_TIMEOUT_MS,
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const probe = yield* Effect.result(
      Effect.tryPromise({
        try: () => queueState(queue, id),
        catch: () => new Error('queue probe failed'),
      }).pipe(Effect.timeout(timeoutMs)),
    );
    if (Result.isFailure(probe)) {
      yield* onError;
      return false;
    }
    return (
      probe.success === null ||
      probe.success === 'completed' ||
      probe.success === 'failed' ||
      probe.success === 'unknown'
    );
  });
}

export async function reconcileOrphanedEvalRuns(
  db: Db,
  logger: Logger,
  queue: Pick<Queue, 'getJob'>,
): Promise<number> {
  const cutoff = new Date(Date.now() - EVAL_STALE_MS);
  const candidates = await Effect.runPromise(
    withDb(() =>
      db
        .select(EVAL_REF)
        .from(schema.evalRuns)
        .where(and(eq(schema.evalRuns.status, 'running'), lt(schema.evalRuns.createdAt, cutoff))),
    ),
  );
  const failed = await Effect.runPromise(
    Effect.forEach(
      candidates,
      (candidate) =>
        Effect.gen(function* () {
          const gone = yield* probeJobGone(
            queue,
            candidate.id,
            Effect.sync(() =>
              logger.warn(
                { evalRunId: candidate.id },
                'eval queue probe failed, keeping running eval run',
              ),
            ),
          );
          if (!gone) return [];
          return yield* withDb(() =>
            db
              .update(schema.evalRuns)
              .set({ status: 'failed', error: EVAL_LOST_ERROR, finishedAt: new Date() })
              .where(
                and(
                  eq(schema.evalRuns.id, candidate.id),
                  eq(schema.evalRuns.status, 'running'),
                  lt(schema.evalRuns.createdAt, cutoff),
                ),
              )
              .returning(EVAL_REF),
          );
        }),
      { concurrency: 4 },
    ),
  );
  const count = failed.flat().length;
  if (count > 0) logger.warn({ count }, 'reconciled orphaned running eval runs');
  return count;
}

function reconcileRunning(
  db: Db,
  logger: Logger,
  candidate: RunningCandidate,
  queue: Pick<Queue, 'getJob'>,
  cleanup: ReconcileCleanup,
  queueProbeTimeoutMs: number,
): Effect.Effect<boolean, DbError> {
  return Effect.gen(function* () {
    const gone = yield* probeJobGone(
      queue,
      candidate.id,
      Effect.sync(() =>
        logger.warn({ runId: candidate.id }, 'run queue probe failed, keeping running run'),
      ),
      queueProbeTimeoutMs,
    );
    if (!gone) return false;
    const [current] = yield* withDb(() =>
      db
        .select(RUNNING_REF)
        .from(schema.agentRuns)
        .where(eq(schema.agentRuns.id, candidate.id))
        .limit(1),
    );
    if (
      current === undefined ||
      current.status !== 'running' ||
      current.sandboxId !== candidate.sandboxId ||
      (current.pendingFinish === null) !== (candidate.pendingFinish === null)
    ) {
      return false;
    }
    if (current.sandboxId !== null) {
      const sandboxId = current.sandboxId;
      const cleaned = yield* Effect.result(
        Effect.tryPromise({
          try: () =>
            cleanup({ runId: current.id, conversationId: current.conversationId, sandboxId }),
          catch: (err) => new Error(errorText(err)),
        }),
      );
      if (Result.isFailure(cleaned)) {
        logger.warn(
          { runId: current.id, sandboxId, error: cleaned.failure.message },
          'run sandbox cleanup failed, keeping running run',
        );
        return false;
      }
    }
    const event = current.pendingFinish ?? LOST_RUN_EVENT;
    return yield* Effect.promise(() =>
      finalizeRun({
        db,
        logger,
        runId: current.id,
        event,
        pending: current.pendingFinish === null ? 'absent' : 'required',
        ...(current.pendingFinish === null
          ? { values: { error: LOST_RUN_ERROR, errorKind: null } }
          : {}),
        audit: {
          action: 'agent.run.reconciled',
          status: event.status === 'succeeded' ? 'ok' : 'error',
        },
      }),
    );
  });
}

export async function reconcileOrphanedRuns(
  db: Db,
  logger: Logger,
  agentTimeoutMs: number,
  queue: Pick<Queue, 'getJob'>,
  cleanup: ReconcileCleanup,
  options?: { queueProbeTimeoutMs?: number | undefined },
): Promise<number> {
  const queueProbeTimeoutMs = options?.queueProbeTimeoutMs ?? DEFAULT_QUEUE_PROBE_TIMEOUT_MS;
  const cutoff = new Date(Date.now() - agentTimeoutMs - GRACE_MS);
  const [running, queued] = await Effect.runPromise(
    Effect.all(
      [
        withDb(() =>
          db
            .select(RUNNING_REF)
            .from(schema.agentRuns)
            .innerJoin(schema.agents, eq(schema.agentRuns.agentId, schema.agents.id))
            .where(
              and(
                eq(schema.agentRuns.status, 'running'),
                or(
                  isNotNull(schema.agentRuns.pendingFinish),
                  lt(
                    schema.agentRuns.startedAt,
                    sql`now() - (${schema.agents.timeoutMs} + ${GRACE_MS}) * interval '1 millisecond'`,
                  ),
                ),
              ),
            ),
        ),
        withDb(() =>
          db
            .select(RUN_REF)
            .from(schema.agentRuns)
            .where(
              and(eq(schema.agentRuns.status, 'queued'), lt(schema.agentRuns.createdAt, cutoff)),
            ),
        ),
      ],
      { concurrency: 2 },
    ),
  );
  const [reconciledRunning, reconciledQueued] = await Effect.runPromise(
    Effect.all(
      [
        Effect.forEach(
          running,
          (c) => reconcileRunning(db, logger, c, queue, cleanup, queueProbeTimeoutMs),
          { concurrency: 4 },
        ),
        Effect.forEach(
          queued,
          (candidate) =>
            Effect.gen(function* () {
              const gone = yield* probeJobGone(
                queue,
                candidate.id,
                Effect.sync(() =>
                  logger.warn(
                    { runId: candidate.id },
                    'run queue probe failed, keeping queued run',
                  ),
                ),
                queueProbeTimeoutMs,
              );
              if (!gone) return false;
              return yield* Effect.promise(() =>
                finalizeRun({
                  db,
                  logger,
                  runId: candidate.id,
                  event: LOST_RUN_EVENT,
                  fromStatus: 'queued',
                  queuedBefore: cutoff,
                  values: { error: LOST_RUN_ERROR, errorKind: 'infra' },
                  audit: { action: 'agent.run.reconciled', status: 'error' },
                }),
              );
            }),
          { concurrency: 4 },
        ),
      ],
      { concurrency: 2 },
    ),
  );
  const count = reconciledRunning.filter(Boolean).length + reconciledQueued.filter(Boolean).length;
  if (count > 0) logger.warn({ count }, 'reconciled orphaned runs');
  return count;
}

export function startReconciler(input: {
  db: Db;
  logger: Logger;
  agentTimeoutMs: number;
  redisUrl: string;
  cleanup: ReconcileCleanup;
}): () => Promise<void> {
  return startQueueReconciler<{ queue: Queue<AgentRunJob>; evalQueue: Queue }>({
    redisUrl: input.redisUrl,
    logger: input.logger,
    intervalMs: RECONCILE_EVERY_MS,
    queues: {
      queue: { name: RUNS_QUEUE, errorMessage: 'run queue connection failed' },
      evalQueue: { name: EVAL_RUNS_QUEUE, errorMessage: 'eval queue connection failed' },
    },
    run: ({ queue, evalQueue }) =>
      Promise.allSettled([
        reconcileOrphanedRuns(input.db, input.logger, input.agentTimeoutMs, queue, input.cleanup),
        reconcileOrphanedEvalRuns(input.db, input.logger, evalQueue),
      ]).then((results) => {
        if (results.some((r) => r.status === 'rejected')) input.logger.error('reconcile failed');
      }),
  });
}
