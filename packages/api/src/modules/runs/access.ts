import { fail, notFound } from '@agentport/core';
import { repo } from '@agentport/db';
import type * as S from '@agentport/shared';
import { accessFilter, authorizeObject, requireUser } from '../../http/access.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { cursorOption } from '../../http/pagination.js';

export const RUN_MISSING = '运行记录不存在，可能已被清理；请刷新运行列表';
type RunPerm =
  | 'runs.read'
  | 'runs.approve'
  | 'runs.cancel'
  | 'runs.export'
  | 'runs.feedback'
  | 'runs.questions.answer';
const authPriv = (c: Ctx, r: { id: string; initiatedBy: string | null }, p: RunPerm) => {
  const res = { objectId: r.id, createdBy: r.initiatedBy, privateContent: true };
  return authorizeObject(c, p, res, RUN_MISSING, 'run');
};
export async function authorizeRun(c: Ctx, runId: string, perm: RunPerm) {
  const run = await repo.chat.getRun(c.db, runId);
  if (!run || run.channelId !== null) notFound('run');
  await authPriv(c, run, perm);
  return run;
}
export async function authorizeRunFeedback(
  c: Ctx,
  runId: string,
  perm: 'runs.read' | 'runs.feedback',
) {
  const run = await repo.chat.getRun(c.db, runId);
  if (!run) notFound('run', RUN_MISSING);
  if (run.channelId === null) {
    await authPriv(c, run, perm);
    return { run, channelRole: null };
  }
  const uid = requireUser(c).businessId;
  const acc = await repo.channels.getChannelRunForMember(c.db, uid, run.channelId, run.id);
  if (!acc) notFound('run', RUN_MISSING);
  if (perm === 'runs.feedback' && acc.role === 'viewer') fail('FORBIDDEN', '当前频道角色无权验收');
  return { run, channelRole: acc.role };
}
type ListBase = Omit<Parameters<typeof repo.runs.listRuns>[1], 'access' | 'since'>;
type ListIn = { [K in keyof ListBase]?: ListBase[K] | undefined } & {
  limit: number;
  since?: string | undefined;
};
export const runListOpts = (c: Ctx, q: ListIn, perm: S.PermissionId) => {
  const { agentId, status, trigger, since, cursor, limit } = q;
  const f1 = {
    ...(agentId && { agentId }),
    ...(status && { status }),
    ...(trigger && { trigger }),
  };
  const f2 = { ...(since && { since: new Date(since) }), ...cursorOption(cursor), limit };
  return { ...f1, ...f2, access: accessFilter(c, perm) };
};
