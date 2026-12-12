import { fail } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import { isActiveJobState, runEnqueueOptions } from '@agentport/shared';

import { enqueueWithCompensation, getQueue, publishRun, requestRunCancel } from '../../queue/producer.js';

type RunJobPayload = Parameters<ReturnType<typeof getQueue>['add']>[1];
type RollbackOpts = {
  cleanupMessage?: string;
  removeJobOnFailure?: boolean;
  errorMessage?: string;
  onEnqueueError?: (err: unknown) => void;
  onRolledBack?: (err: unknown) => Promise<void>;
};
const FAIL_O = { error: '消息入队失败，请重新发送。', errorKind: 'infra' as const, includeNeverStarted: false };

export function failRunEnqueue(cause?: unknown): never {
  return fail('SERVICE_UNAVAILABLE', '运行入队失败，请稍后重试', cause === undefined ? {} : { cause });
}
export async function cleanupQueuedRunEnqueue(
  db: Database,
  log: Logger,
  runId: string,
  msg: string,
  extra?: Record<string, unknown>,
) {
  try {
    const row = await repo.runs.failUnstartedRun(db, runId, FAIL_O, async (tx, r) => {
      if (r.channelId !== null)
        await repo.runs.requeueUndeliveredInstructionWakes(tx, { runId: r.id, agentId: r.agentId });
    });
    return row !== undefined;
  } catch (err) {
    log.warn({ err, runId, ...extra }, msg);
    return false;
  }
}
async function isPermanentlyDoneInDb(db: Database, id: string): Promise<boolean> {
  const row = await repo.chat.getRun(db, id);
  return !row || (row.status !== 'queued' && row.status !== 'running' && !repo.runs.isNeverStartedFailure(row));
}
async function enqueueRun(
  d: { db: Database; log: Logger },
  payload: RunJobPayload,
  opts?: RollbackOpts & { fresh?: boolean | undefined },
) {
  const [q, id] = [getQueue(), payload.runId];
  if (!opts?.fresh && (await isPermanentlyDoneInDb(d.db, id))) return;
  const cleanupMsg = opts?.cleanupMessage ?? 'run enqueue failure cleanup failed';
  const peek = () => q.getJob(id).then(async (j) => (j ? { j, st: await j.getState() } : null));
  const isLiveOrDone = (p: { st: string } | null | undefined) =>
    p === undefined || (p !== null && (isActiveJobState(p.st) || p.st === 'completed'));
  await enqueueWithCompensation({
    queue: q,
    jobName: 'run',
    jobId: id,
    payload,
    jobOptions: runEnqueueOptions(id),
    verifyActive: !opts?.fresh,
    isProgressedInDb: () => isPermanentlyDoneInDb(d.db, id),
    ...(opts?.onEnqueueError && { onError: opts.onEnqueueError }),
    failureMessage: opts?.errorMessage ?? '运行入队失败，请稍后重试',
    compensate: async (err) => {
      if (isLiveOrDone(await peek().catch(() => undefined))) return;
      if (!(await cleanupQueuedRunEnqueue(d.db, d.log, id, cleanupMsg))) return;
      const after = await peek().catch(() => undefined);
      if (isLiveOrDone(after)) {
        await repo.chat.requeueInfraFailedRun(d.db, id).catch((e) => d.log.warn({ err: e, runId: id }, cleanupMsg));
        return;
      }
      if (opts?.removeJobOnFailure && after) await after.j.remove().catch(() => undefined);
      await opts?.onRolledBack?.(err);
    },
  });
  if (!opts?.fresh) await repo.chat.requeueInfraFailedRun(d.db, id);
}
export const enqueueRunOrRollback = (d: { db: Database; log: Logger }, payload: RunJobPayload, o?: RollbackOpts) =>
  enqueueRun(d, payload, { ...o, fresh: true });
export const enqueueRunJob = (
  d: { db: Database; log: Logger; requestId: string },
  job: { runId: string; agentId: string; conversationId: string; prompt: string },
  opts?: { fresh?: boolean },
) =>
  enqueueRun(
    d,
    { ...job, requestId: d.requestId },
    { fresh: opts?.fresh, cleanupMessage: 'chat enqueue failure cleanup failed' },
  );

export type CancelAgentRunResult = 'queued' | 'running' | null;
export async function cancelAgentRun(c: { db: Database }, id: string): Promise<CancelAgentRunResult> {
  if (await repo.runs.cancelQueuedRun(c.db, id)) {
    await publishRun(id, { type: 'run_finished', status: 'cancelled' });
    await getQueue()
      .getJob(id)
      .then((j) => j?.remove())
      .catch(() => undefined);
    return 'queued';
  }
  return (await repo.chat.getRun(c.db, id))?.status === 'running' && (await requestRunCancel(id)) ? 'running' : null;
}
