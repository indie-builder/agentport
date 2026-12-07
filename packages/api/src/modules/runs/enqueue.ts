import { fail } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import { isActiveJobState, runEnqueueOptions } from '@agentport/shared';
import type { Job } from 'bullmq';

import { getQueue } from '../../queue/producer.js';

type RunsQueue = ReturnType<typeof getQueue>;
type RunJobPayload = Parameters<RunsQueue['add']>[1];
type PeekedJob = { j: Job; st: string };

export function failRunEnqueue(cause?: unknown): never {
  return fail('SERVICE_UNAVAILABLE', '运行入队失败，请稍后重试', cause === undefined ? {} : { cause });
}
const FAIL_O = {
  error: '消息入队失败，请重新发送。',
  errorKind: 'infra' as const,
  includeNeverStarted: false,
};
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

async function peekJob(q: RunsQueue, id: string): Promise<PeekedJob | null> {
  const j = await q.getJob(id);
  return j == null ? null : { j, st: await j.getState() };
}

async function isPermanentlyDoneInDb(db: Database, id: string): Promise<boolean> {
  const row = await repo.chat.getRun(db, id);
  return !row || (row.status !== 'queued' && row.status !== 'running' && !repo.runs.isNeverStartedFailure(row));
}

async function addAndVerifyJob(q: RunsQueue, db: Database, id: string, payload: RunJobPayload) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await q.add('run', payload, runEnqueueOptions(id));
    const after = await peekJob(q, id);
    if (after !== null && isActiveJobState(after.st)) return 'active' as const;
    if (after !== null && (after.st === 'completed' || after.st === 'failed')) {
      if (after.st === 'completed' && (await isPermanentlyDoneInDb(db, id))) return 'done' as const;
      if (attempt === 0) {
        await after.j.remove().catch(() => undefined);
        continue;
      }
    }
    throw new Error(`run job ${id} not active after enqueue (state=${after?.st ?? 'missing'})`);
  }
  throw new Error(`run job ${id} failed post-add verification`);
}

async function rollbackEnqueue(opts: {
  q: RunsQueue;
  db: Database;
  log: Logger;
  runId: string;
  cleanupMessage: string;
  removeJobOnFailure?: boolean | undefined;
  err: unknown;
  onRolledBack?: ((err: unknown) => Promise<void>) | undefined;
}): Promise<'active' | 'done' | 'fail'> {
  const { q, db, log, runId, cleanupMessage, removeJobOnFailure, err, onRolledBack } = opts;
  const check = await peekJob(q, runId).catch(() => undefined);
  if (check === undefined) return 'fail';
  if (check !== null && isActiveJobState(check.st)) return 'active';
  if (check?.st === 'completed') {
    return (await isPermanentlyDoneInDb(db, runId).catch(() => false)) ? 'done' : 'fail';
  }
  const marked = await cleanupQueuedRunEnqueue(db, log, runId, cleanupMessage);
  if (!marked) return 'fail';
  const afterMark = await peekJob(q, runId).catch(() => undefined);
  if (afterMark === undefined) {
    await repo.chat.requeueInfraFailedRun(db, runId).catch((e) => log.warn({ err: e, runId }, cleanupMessage));
    return 'fail';
  }
  if (afterMark !== null && isActiveJobState(afterMark.st)) return 'active';
  if (afterMark?.st === 'completed') {
    await repo.chat.requeueInfraFailedRun(db, runId).catch((e) => log.warn({ err: e, runId }, cleanupMessage));
    return 'fail';
  }
  if (removeJobOnFailure && afterMark !== null) {
    await afterMark.j.remove().catch(() => undefined);
  }
  await onRolledBack?.(err);
  return 'fail';
}

type RollbackOpts = {
  cleanupMessage?: string;
  removeJobOnFailure?: boolean;
  errorMessage?: string;
  onEnqueueError?: (err: unknown) => void;
  onRolledBack?: (err: unknown) => Promise<void>;
};
export async function enqueueRunOrRollback(d: { db: Database; log: Logger }, payload: RunJobPayload, o?: RollbackOpts) {
  const q = getQueue();
  try {
    const outcome = await addAndVerifyJob(q, d.db, payload.runId, payload);
    if (outcome === 'active') await repo.chat.requeueInfraFailedRun(d.db, payload.runId);
    return;
  } catch (err) {
    o?.onEnqueueError?.(err);
    const cleanupMessage = o?.cleanupMessage ?? 'run enqueue failure cleanup failed';
    const rb = await rollbackEnqueue({
      q,
      db: d.db,
      log: d.log,
      runId: payload.runId,
      cleanupMessage,
      removeJobOnFailure: o?.removeJobOnFailure,
      err,
      onRolledBack: o?.onRolledBack,
    });
    if (rb === 'active') {
      await repo.chat.requeueInfraFailedRun(d.db, payload.runId);
      return;
    }
    if (rb === 'done') return;
    if (o?.errorMessage !== undefined) fail('SERVICE_UNAVAILABLE', o.errorMessage, { cause: err });
    failRunEnqueue(err);
  }
}
export async function enqueueRunJob(
  d: { db: Database; log: Logger; requestId: string },
  job: { runId: string; agentId: string; conversationId: string; prompt: string },
  opts?: { fresh?: boolean },
) {
  const [q, id] = [getQueue(), job.runId];
  const recover = () => repo.chat.requeueInfraFailedRun(d.db, id).then(() => {});
  if (!opts?.fresh) {
    const found = await peekJob(q, id).catch((err) => failRunEnqueue(err));
    if (found !== null) {
      if (isActiveJobState(found.st)) return recover();
      if (found.st === 'completed' || found.st === 'failed') {
        if (found.st === 'completed' && (await isPermanentlyDoneInDb(d.db, id))) return;
        const ok = await found.j.remove().then(
          () => true,
          () => false,
        );
        if (!ok) {
          const cur = await peekJob(q, id).catch(() => undefined);
          if (cur === undefined) failRunEnqueue();
          if (cur !== null && isActiveJobState(cur.st)) return recover();
          if (cur?.st === 'completed' && (await isPermanentlyDoneInDb(d.db, id))) return;
          if (cur !== null && cur.st !== 'unknown') failRunEnqueue();
        }
      }
    }
  }
  try {
    const outcome = await addAndVerifyJob(q, d.db, id, { ...job, requestId: d.requestId });
    if (outcome === 'active') await recover();
  } catch (err) {
    const rb = await rollbackEnqueue({
      q,
      db: d.db,
      log: d.log,
      runId: id,
      cleanupMessage: 'chat enqueue failure cleanup failed',
      err,
    });
    if (rb === 'active') {
      await recover();
      return;
    }
    if (rb === 'done') return;
    failRunEnqueue(err);
  }
}
