import { type Database, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq } from 'drizzle-orm';

export interface RunAccessDenial {
  reason: 'account_inactive' | 'permission_denied' | 'invalid_subject';
  message: string;
}

const INACTIVE: RunAccessDenial = {
  reason: 'account_inactive',
  message: '账户已停用或不存在，运行未启动',
};
const DENIED: RunAccessDenial = {
  reason: 'permission_denied',
  message: '当前账户没有该操作的权限，运行未启动',
};
const MISMATCH: RunAccessDenial = {
  reason: 'invalid_subject',
  message: '运行来源与数据库记录不一致，未启动',
};

export function runExecutionSubject(row: {
  subjectKind: string;
  initiatedBy: string | null;
  serviceId: string | null;
}): S.ExecutionSubject | null {
  if (row.subjectKind === 'user' && row.initiatedBy !== null && row.serviceId === null) {
    return { kind: 'user', businessId: row.initiatedBy };
  }
  if (
    row.subjectKind === 'service' &&
    row.initiatedBy === null &&
    (row.serviceId === 'system' || row.serviceId === 'mcp')
  ) {
    return { kind: 'service', serviceId: row.serviceId };
  }
  return null;
}

export async function loadUserAgentAccess(
  db: Database,
  input: {
    businessId: string;
    agentId: string;
    permissions: ReadonlyArray<S.PermissionGrant['permissionId']>;
  },
): Promise<{ denial: RunAccessDenial | null; grants: S.PermissionGrant[] }> {
  const id = await repo.access.getIdentity(db, input.businessId);
  if (!id?.accountActive) return { denial: INACTIVE, grants: [] };
  const [access, relation] = await Promise.all([
    repo.access.getUserAccess(db, input.businessId),
    repo.access.getAgentRelation(db, input.agentId, input.businessId),
  ]);
  for (const p of input.permissions) {
    if (!S.agentPermissionAllows(access.grants, p, relation, input.businessId)) {
      return {
        denial: {
          reason: 'permission_denied',
          message: '当前账户没有该操作的专家权限，运行未启动',
        },
        grants: access.grants,
      };
    }
  }
  return { denial: null, grants: access.grants };
}

export const checkUserAgentAccess = async (
  db: Database,
  input: Parameters<typeof loadUserAgentAccess>[1],
) => (await loadUserAgentAccess(db, input)).denial;

const objAllows = (
  grants: readonly S.PermissionGrant[],
  pid: S.PermissionGrant['permissionId'],
  owner: string | null,
  bizId: string,
) =>
  grants.some(
    (g) =>
      g.permissionId === pid &&
      (g.scope === 'platform' || (g.scope === 'own_data' && owner === bizId)),
  );

export async function checkQueuedAgentActive(
  db: Database,
  agentId: string,
): Promise<RunAccessDenial | null> {
  const AG = schema.agents;
  const [agent] = await db
    .select({ archivedAt: AG.archivedAt, deletedAt: AG.deletedAt })
    .from(AG)
    .where(eq(AG.id, agentId))
    .limit(1);
  if (!agent) return { reason: 'invalid_subject', message: '专家不存在，运行未启动' };
  return repo.agents.isAgentInactive(agent)
    ? { reason: 'permission_denied', message: '该专家已归档或删除，运行未启动' }
    : null;
}

export async function checkQueuedRunAccess(
  db: Database,
  run: {
    runId: string;
    trigger: 'chat' | 'mcp' | 'schedule' | 'event' | 'review' | 'channel';
    agentId: string;
    conversationId: string;
    businessId: string;
    channelId: string | null;
    evalRunId: string | null;
  },
): Promise<RunAccessDenial | null> {
  const id = await repo.access.getIdentity(db, run.businessId);
  if (!id?.accountActive) return INACTIVE;
  const [access, relation] = await Promise.all([
    repo.access.getUserAccess(db, run.businessId),
    repo.access.getAgentRelation(db, run.agentId, run.businessId),
  ]);
  if (relation.inactive) return DENIED;
  if (
    run.trigger !== 'channel' &&
    !S.agentPermissionAllows(access.grants, 'agents.use', relation, run.businessId)
  )
    return DENIED;

  const { conversations: CV, agentSchedules: AS, evalRuns: ER, memoryReviews: MR } = schema;
  const getCreator = async () =>
    (
      await db
        .select({ createdBy: CV.createdBy })
        .from(CV)
        .where(eq(CV.id, run.conversationId))
        .limit(1)
    )[0];

  switch (run.trigger) {
    case 'channel': {
      if (run.channelId === null) return MISMATCH;
      const lane = await repo.channels.getRunChannelAccess(db, {
        channelId: run.channelId,
        agentId: run.agentId,
        conversationId: run.conversationId,
        businessId: run.businessId,
      });
      if (
        !lane ||
        lane.conversationChannelId !== run.channelId ||
        lane.conversationAgentId !== run.agentId
      )
        return MISMATCH;
      return lane.archivedAt !== null ||
        lane.role === null ||
        lane.role === 'viewer' ||
        lane.bindingStatus !== 'active'
        ? DENIED
        : null;
    }
    case 'chat': {
      const conv = await getCreator();
      return conv &&
        objAllows(access.grants, 'conversations.create', conv.createdBy, run.businessId)
        ? null
        : DENIED;
    }
    case 'schedule': {
      const [sched] = await db
        .select({ id: AS.id })
        .from(AS)
        .where(and(eq(AS.agentId, run.agentId), eq(AS.executeAsBusinessId, run.businessId)))
        .limit(1);
      return sched &&
        S.agentPermissionAllows(access.grants, 'schedules.manage', relation, run.businessId)
        ? null
        : DENIED;
    }
    case 'event': {
      if (run.evalRunId !== null) {
        const [ev] = await db
          .select({ agentId: ER.agentId, createdBy: ER.createdBy, status: ER.status })
          .from(ER)
          .where(eq(ER.id, run.evalRunId))
          .limit(1);
        if (!ev || ev.agentId !== run.agentId || ev.createdBy !== run.businessId) return MISMATCH;
        return ev.status === 'running' &&
          S.agentPermissionAllows(access.grants, 'eval.execute', relation, run.businessId)
          ? null
          : DENIED;
      }
      const conv = await getCreator();
      if (!conv) return MISMATCH;
      return objAllows(access.grants, 'conversations.update', conv.createdBy, run.businessId)
        ? null
        : DENIED;
    }
    case 'review': {
      const [rev] = await db
        .select({ businessId: MR.businessId, modelAgentId: MR.modelAgentId, decision: MR.decision })
        .from(MR)
        .where(eq(MR.runId, run.runId))
        .limit(1);
      if (!rev || rev.businessId !== run.businessId || rev.modelAgentId !== run.agentId)
        return MISMATCH;
      if (rev.decision !== 'pending')
        return { reason: 'permission_denied', message: '审核已拒绝，未执行' };
      return objAllows(access.grants, 'personal_memory.review', run.businessId, run.businessId)
        ? null
        : DENIED;
    }
    default:
      return MISMATCH;
  }
}
