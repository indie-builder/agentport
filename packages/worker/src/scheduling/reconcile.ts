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

const [RECONCILE_MS, GRACE_MS, EVAL_STALE_MS, PROBE_TIMEOUT_MS] = [300_000, 300_000, 3_600_000, 20_000];
const [LOST_RUN_ERROR, EVAL_LOST_ERROR] = ['worker lost track of this run', 'eval run lost'];
const LOST_EVENT: RunFinishedEvent = { type: 'run_finished', status: 'failed', error: LOST_RUN_ERROR };
const DB_RETRY_DELAYS_MS = [200, 400, 800] as const;
const GONE = new Set(['completed', 'failed', 'unknown']);
const { agentRuns: AR, agents: AG, evalRuns: ER } = schema;
const RUNNING_REF = {
  id: AR.id,
  conversationId: AR.conversationId,
  status: AR.status,
  sandboxId: AR.sandboxId,
  pendingFinish: AR.pendingFinish,
};
type ReconcileCleanup = (i: { runId: string; conversationId: string; sandboxId: string }) => Promise<void>;

const each4 = <T, R>(items: T[], fn: (item: T) => Promise<R>) => {
  const lim = createConcurrencyLimit(4);
  return Promise.all(items.map((x) => lim(() => fn(x))));
};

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

async function probeGone(q: Pick<Queue, 'getJob'>, id: string, onWarn: () => void): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const state = await Promise.race([
      queueState(q, id),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error('queue probe failed')), PROBE_TIMEOUT_MS);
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

async function reconcileOrphanedEvalRuns(db: Database, log: Logger, queue: Pick<Queue, 'getJob'>): Promise<number> {
  const cutoff = new Date(Date.now() - EVAL_STALE_MS);
  const candidates = await withDb(() =>
    db
      .select({ id: ER.id })
      .from(ER)
      .where(and(eq(ER.status, 'running'), lt(ER.createdAt, cutoff))),
  );
  const failed = await each4(candidates, async (c) => {
    if (
      !(await probeGone(queue, c.id, () =>
        log.warn({ evalRunId: c.id }, 'eval queue probe failed, keeping running eval run'),
      ))
    )
      return [];
    return withDb(() =>
      db
        .update(ER)
        .set({ status: 'failed', error: EVAL_LOST_ERROR, finishedAt: new Date() })
        .where(and(eq(ER.id, c.id), eq(ER.status, 'running'), lt(ER.createdAt, cutoff)))
        .returning({ id: ER.id }),
    );
  });
  const count = failed.flat().length;
  if (count) log.warn({ count }, 'reconciled orphaned running eval runs');
  return count;
}

async function reconcileOrphanedRuns(
  db: Database,
  log: Logger,
  queue: Pick<Queue, 'getJob'>,
  cleanup: ReconcileCleanup,
): Promise<number> {
  const now = new Date();
  const staleRunning = lt(AR.startedAt, sql`now() - (${AG.timeoutMs} + ${GRACE_MS}) * interval '1 millisecond'`);
  const staleQueued = lt(
    AR.createdAt,
    sql`${now.toISOString()}::timestamptz - (${AG.timeoutMs} + ${GRACE_MS}) * interval '1 millisecond'`,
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

  const [recRunning, recQueued] = await Promise.all([
    each4(running, async (c) => {
      if (
        !(await probeGone(queue, c.id, () => log.warn({ runId: c.id }, 'run queue probe failed, keeping running run')))
      )
        return false;
      const [cur] = await withDb(() => db.select(RUNNING_REF).from(AR).where(eq(AR.id, c.id)).limit(1));
      if (
        cur?.status !== 'running' ||
        cur.sandboxId !== c.sandboxId ||
        (cur.pendingFinish === null) !== (c.pendingFinish === null)
      )
        return false;
      if (cur.sandboxId !== null) {
        try {
          await cleanup({ runId: cur.id, conversationId: cur.conversationId, sandboxId: cur.sandboxId });
        } catch (e) {
          log.warn(
            { runId: cur.id, sandboxId: cur.sandboxId, error: S.errorText(e) },
            'run sandbox cleanup failed, keeping running run',
          );
          return false;
        }
      }
      const event = cur.pendingFinish ?? LOST_EVENT;
      return finalizeRun({
        db,
        logger: log,
        runId: cur.id,
        event,
        pending: cur.pendingFinish === null ? 'absent' : 'required',
        ...(cur.pendingFinish === null ? { values: { error: LOST_RUN_ERROR, errorKind: 'infra' } } : {}),
        audit: { action: 'agent.run.reconciled', status: event.status === 'succeeded' ? 'ok' : 'error' },
      });
    }),
    each4(queued, async (c) => {
      if (
        !(await probeGone(queue, c.id, () => log.warn({ runId: c.id }, 'run queue probe failed, keeping queued run')))
      )
        return false;
      return finalizeRun({
        db,
        logger: log,
        runId: c.id,
        event: LOST_EVENT,
        fromStatus: 'queued',
        queuedBefore: new Date(now.getTime() - c.timeoutMs - GRACE_MS),
        values: { error: LOST_RUN_ERROR, errorKind: 'infra' },
        audit: { action: 'agent.run.reconciled', status: 'error' },
      });
    }),
  ]);
  const count = recRunning.filter(Boolean).length + recQueued.filter(Boolean).length;
  if (count) log.warn({ count }, 'reconciled orphaned runs');
  return count;
}

export function startReconciler(i: {
  db: Database;
  logger: Logger;
  agentTimeoutMs: number;
  redisUrl: string;
  cleanup: ReconcileCleanup;
}): () => Promise<void> {
  const runsQ = openQueue<S.AgentRunJob>(i.redisUrl, S.RUNS_QUEUE, {
    onError: (err) => i.logger.warn({ err }, 'run queue connection failed'),
  });
  const evalQ = openQueue(i.redisUrl, S.EVAL_RUNS_QUEUE, {
    onError: (err) => i.logger.warn({ err }, 'eval queue connection failed'),
  });
  const stop = startIntervalTicker(
    () =>
      Promise.allSettled([
        reconcileOrphanedRuns(i.db, i.logger, runsQ.queue, i.cleanup),
        reconcileOrphanedEvalRuns(i.db, i.logger, evalQ.queue),
      ]).then((res) => {
        const targets = ['runs', 'eval_runs'] as const;
        for (const [idx, r] of res.entries()) {
          if (r.status === 'rejected') i.logger.error({ err: r.reason, target: targets[idx] }, 'reconcile failed');
        }
      }),
    RECONCILE_MS,
  );
  return async () => {
    await stop();
    await Promise.all([runsQ.close(), evalQ.close()]);
  };
}
