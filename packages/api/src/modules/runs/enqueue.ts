import { fail } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import { isActiveJobState, runEnqueueOptions } from '@agentport/shared';
import type { Logger } from 'pino';

import { getQueue } from '../../queue/producer.js';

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
type RollbackOpts = {
  cleanupMessage?: string;
  removeJobOnFailure?: boolean;
  errorMessage?: string;
  onEnqueueError?: (err: unknown) => void;
  onRolledBack?: (err: unknown) => Promise<void>;
};
export async function enqueueRunOrRollback(
  d: { db: Database; log: Logger },
  payload: Parameters<ReturnType<typeof getQueue>['add']>[1],
  o?: RollbackOpts,
) {
  const q = getQueue();
  try {
    await q.add('run', payload, runEnqueueOptions(payload.runId));
  } catch (err) {
    o?.onEnqueueError?.(err);
    const msg = o?.cleanupMessage ?? 'run enqueue failure cleanup failed';
    if (await cleanupQueuedRunEnqueue(d.db, d.log, payload.runId, msg)) {
      if (o?.removeJobOnFailure)
        await q
          .getJob(payload.runId)
          .then((j) => j?.remove())
          .catch(() => {});
      await o?.onRolledBack?.(err);
    }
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
  const markFail = () => cleanupQueuedRunEnqueue(d.db, d.log, id, 'chat enqueue failure cleanup failed');
  const abort = async (): Promise<never> => {
    await markFail();
    return failRunEnqueue();
  };
  const recover = () => repo.chat.requeueInfraFailedRun(d.db, id).then(() => {});
  const peek = async () => {
    const j = await q.getJob(id);
    return j == null ? null : { j, st: await j.getState() };
  };
  const load = () => peek().catch(abort);
  if (!opts?.fresh) {
    const found = await load();
    if (found) {
      if (isActiveJobState(found.st)) return recover();
      if (found.st === 'completed' || found.st === 'failed') {
        const ok = await found.j.remove().then(
          () => true,
          () => false,
        );
        if (!ok) {
          const cur = await load();
          if (cur) return isActiveJobState(cur.st) ? recover() : abort();
        }
      }
    }
  }
  try {
    await q.add('run', { ...job, requestId: d.requestId }, runEnqueueOptions(id));
    if (opts?.fresh) return;
  } catch {
    const active = () => peek().then((r) => r != null && isActiveJobState(r.st));
    const raced = await active().catch(() => null);
    if (raced === null) return abort();
    if (!raced) {
      await markFail();
      if (!(await active().catch(() => false))) failRunEnqueue();
    }
  }
  await recover();
}
