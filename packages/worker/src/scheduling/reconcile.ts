import { createConcurrencyLimit, DbError } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Queue } from 'bullmq';
import { and, eq, isNotNull, lt, or, sql } from 'drizzle-orm';

import { startIntervalTicker } from '../interval-ticker.js';
import { queueState } from '../queue-state.js';
import { openQueue } from '../queue-worker.js';
import { finalizeRun, type RunFinishedEvent } from '../run-finish.js';

const RECONCILE_MS = 5 * 60 * 1000;
const GRACE_MS = 5 * 60 * 1000;
const EVAL_STALE_MS = 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 20_000;

const LOST_RUN_ERROR = 'worker lost track of this run';
const EVAL_LOST_ERROR = 'eval run lost';

const LOST_EVENT: RunFinishedEvent = {
  type: 'run_finished',
  status: 'failed',
  error: LOST_RUN_ERROR,
};
const DB_RETRY_DELAYS_MS = [200, 400, 800] as const;
const GONE = new Set(['completed', 'failed', 'unknown']);
const { agentRuns: AR, agents: AG, evalRuns: ER } = schema;

async function withDb<A>(run: () => Promise<A>): Promise<A> {
  let lastCause: unknown;
  for (let i = 0; i <= DB_RETRY_DELAYS_MS.length; i += 1) {
    try {
      return await run();
    } catch (cause) {
      lastCause = cause;
      const delay = DB_RETRY_DELAYS_MS[i];
      if (delay !== undefined) await Bun.sleep(delay);
    }
  }
  throw new DbError(S.errorText(lastCause), lastCause);
}

async function probeGone(
  q: Pick<Queue, 'getJob'>,
  id: string,
  onWarn: () => void,
  ms = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const state = await Promise.race([
      queueState(q, id),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('queue probe failed')), ms);
      }),
    ]);
    return state === null || GONE.has(state);
  } catch {
    onWarn();
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function reconcileOrphanedEvalRuns(db: Database, logger: Logger, queue: Pick<Queue, 'getJob'>): Promise<number> {
  const cutoff = new Date(Date.now() - EVAL_STALE_MS);
  const candidates = await withDb(() =>
    db
      .select({ id: ER.id })
      .from(ER)
      .where(and(eq(ER.status, 'running'), lt(ER.createdAt, cutoff))),
  );
  const limit = createConcurrencyLimit(4);
  const failed = await Promise.all(
    candidates.map((c) =>
      limit(async () => {
        const warn = () => logger.warn({ evalRunId: c.id }, 'eval queue probe failed, keeping running eval run');
        if (!(await probeGone(queue, c.id, warn))) return [];
        return withDb(() =>
          db
            .update(ER)
            .set({ status: 'failed', error: EVAL_LOST_ERROR, finishedAt: new Date() })
            .where(and(eq(ER.id, c.id), eq(ER.status, 'running'), lt(ER.createdAt, cutoff)))
            .returning({ id: ER.id }),
        );
      }),
    ),
  );
  const count = failed.flat().length;
  if (count) logger.warn({ count }, 'reconciled orphaned running eval runs');
  return count;
}

type ReconcileCleanup = (input: { runId: string; conversationId: string; sandboxId: string }) => Promise<void>;
const RUNNING_REF = {
  id: AR.id,
  conversationId: AR.conversationId,
  status: AR.status,
  sandboxId: AR.sandboxId,
  pendingFinish: AR.pendingFinish,
};

async function reconcileOrphanedRuns(
  db: Database,
  logger: Logger,
  _agentTimeoutMs: number,
  queue: Pick<Queue, 'getJob'>,
  cleanup: ReconcileCleanup,
  options?: { queueProbeTimeoutMs?: number | undefined },
): Promise<number> {
  const probeMs = options?.queueProbeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const now = new Date();
  const nowIso = now.toISOString();
  const staleRunning = lt(AR.startedAt, sql`now() - (${AG.timeoutMs} + ${GRACE_MS}) * interval '1 millisecond'`);
  const staleQueued = lt(
    AR.createdAt,
    sql`${nowIso}::timestamptz - (${AG.timeoutMs} + ${GRACE_MS}) * interval '1 millisecond'`,
  );
  const [running, queued] = await Promise.all([
    withDb(() =>
      db
        .select(RUNNING_REF)
        .from(AR)
        .innerJoin(AG, eq(AR.agentId, AG.id))
        .where(and(eq(AR.status, 'running'), or(isNotNull(AR.pendingFinish), staleRunning))),
    ),
    withDb(() =>
      db
        .select({ id: AR.id, conversationId: AR.conversationId, timeoutMs: AG.timeoutMs })
        .from(AR)
        .innerJoin(AG, eq(AR.agentId, AG.id))
        .where(and(eq(AR.status, 'queued'), staleQueued)),
    ),
  ]);

  const limitRunning = createConcurrencyLimit(4);
  const limitQueued = createConcurrencyLimit(4);
  const [recRunning, recQueued] = await Promise.all([
    Promise.all(
      running.map((c) =>
        limitRunning(async () => {
          const warn = () => logger.warn({ runId: c.id }, 'run queue probe failed, keeping running run');
          if (!(await probeGone(queue, c.id, warn, probeMs))) return false;
          const [cur] = await withDb(() => db.select(RUNNING_REF).from(AR).where(eq(AR.id, c.id)).limit(1));
          const changed =
            cur?.status !== 'running' ||
            cur.sandboxId !== c.sandboxId ||
            (cur.pendingFinish === null) !== (c.pendingFinish === null);
          if (changed) return false;
          if (cur.sandboxId !== null) {
            const sandboxId = cur.sandboxId;
            try {
              await cleanup({ runId: cur.id, conversationId: cur.conversationId, sandboxId });
            } catch (e) {
              logger.warn(
                { runId: cur.id, sandboxId, error: S.errorText(e) },
                'run sandbox cleanup failed, keeping running run',
              );
              return false;
            }
          }
          const event = cur.pendingFinish ?? LOST_EVENT;
          return finalizeRun({
            db,
            logger,
            runId: cur.id,
            event,
            pending: cur.pendingFinish === null ? 'absent' : 'required',
            ...(cur.pendingFinish === null ? { values: { error: LOST_RUN_ERROR, errorKind: 'infra' } } : {}),
            audit: {
              action: 'agent.run.reconciled',
              status: event.status === 'succeeded' ? 'ok' : 'error',
            },
          });
        }),
      ),
    ),
    Promise.all(
      queued.map((c) =>
        limitQueued(async () => {
          const warn = () => logger.warn({ runId: c.id }, 'run queue probe failed, keeping queued run');
          if (!(await probeGone(queue, c.id, warn, probeMs))) return false;
          return finalizeRun({
            db,
            logger,
            runId: c.id,
            event: LOST_EVENT,
            fromStatus: 'queued',
            queuedBefore: new Date(now.getTime() - c.timeoutMs - GRACE_MS),
            values: { error: LOST_RUN_ERROR, errorKind: 'infra' },
            audit: { action: 'agent.run.reconciled', status: 'error' },
          });
        }),
      ),
    ),
  ]);

  const count = recRunning.filter(Boolean).length + recQueued.filter(Boolean).length;
  if (count) logger.warn({ count }, 'reconciled orphaned runs');
  return count;
}

export function startReconciler(input: {
  db: Database;
  logger: Logger;
  agentTimeoutMs: number;
  redisUrl: string;
  cleanup: ReconcileCleanup;
}): () => Promise<void> {
  const runsQ = openQueue<S.AgentRunJob>(input.redisUrl, S.RUNS_QUEUE, {
    onError: () => input.logger.warn('run queue connection failed'),
  });
  const evalQ = openQueue(input.redisUrl, S.EVAL_RUNS_QUEUE, {
    onError: () => input.logger.warn('eval queue connection failed'),
  });
  const stopTicker = startIntervalTicker(
    () =>
      Promise.allSettled([
        reconcileOrphanedRuns(input.db, input.logger, input.agentTimeoutMs, runsQ.queue, input.cleanup),
        reconcileOrphanedEvalRuns(input.db, input.logger, evalQ.queue),
      ]).then((res) => {
        if (res.some((r) => r.status === 'rejected')) input.logger.error('reconcile failed');
      }),
    RECONCILE_MS,
  );
  return async () => {
    await stopTicker();
    await Promise.all([runsQ.close(), evalQ.close()]);
  };
}
