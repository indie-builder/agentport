import { type Database, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq } from 'drizzle-orm';

export interface RunAccessDenial {
  reason: 'account_inactive' | 'permission_denied' | 'invalid_subject';
  message: string;
}

type PermId = S.PermissionGrant['permissionId'];
const deny = (reason: RunAccessDenial['reason'], message: string): RunAccessDenial => ({ reason, message });
const INACTIVE = deny('account_inactive', '账户已停用或不存在，运行未启动');
const DENIED = deny('permission_denied', '当前账户没有该操作的权限，运行未启动');
const MISMATCH = deny('invalid_subject', '运行来源与数据库记录不一致，未启动');

const objAllows = (grants: readonly S.PermissionGrant[], pid: PermId, owner: string | null, bizId: string) =>
  grants.some((g) => g.permissionId === pid && (g.scope === 'platform' || (g.scope === 'own_data' && owner === bizId)));

async function loadAccess(db: Database, businessId: string, agentId: string) {
  const [identity, access, relation] = await Promise.all([
    repo.access.getIdentity(db, businessId),
    repo.access.getUserAccess(db, businessId),
    repo.access.getAgentRelation(db, agentId, businessId),
  ]);
  if (!identity?.accountActive) return null;
  return { grants: access.grants, relation };
}

export function runExecutionSubject(row: {
  subjectKind: string;
  initiatedBy: string | null;
  serviceId: string | null;
}): S.ExecutionSubject | null {
  const { subjectKind, initiatedBy, serviceId } = row;
  if (subjectKind === 'user' && initiatedBy !== null && serviceId === null)
    return { kind: 'user', businessId: initiatedBy };
  if (subjectKind === 'service' && initiatedBy === null && (serviceId === 'system' || serviceId === 'mcp'))
    return { kind: 'service', serviceId };
  return null;
}

export async function loadUserAgentAccess(
  db: Database,
  input: { businessId: string; agentId: string; permissions: ReadonlyArray<PermId> },
): Promise<{ denial: RunAccessDenial | null; grants: S.PermissionGrant[] }> {
  const { businessId, agentId, permissions } = input;
  const loaded = await loadAccess(db, businessId, agentId);
  if (!loaded) return { denial: INACTIVE, grants: [] };
  const denied = permissions.some((p) => !S.agentPermissionAllows(loaded.grants, p, loaded.relation, businessId));
  return {
    denial: denied ? deny('permission_denied', '当前账户没有该操作的专家权限，运行未启动') : null,
    grants: loaded.grants,
  };
}

export const checkUserAgentAccess = async (db: Database, input: Parameters<typeof loadUserAgentAccess>[1]) =>
  (await loadUserAgentAccess(db, input)).denial;

export async function checkQueuedAgentActive(db: Database, agentId: string): Promise<RunAccessDenial | null> {
  const AG = schema.agents;
  const q = db.select({ archivedAt: AG.archivedAt, deletedAt: AG.deletedAt }).from(AG);
  const [agent] = await q.where(eq(AG.id, agentId)).limit(1);
  if (!agent) return deny('invalid_subject', '专家不存在，运行未启动');
  return repo.agents.isAgentInactive(agent) ? deny('permission_denied', '该专家已归档或删除，运行未启动') : null;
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
  const { runId, trigger, agentId, conversationId, businessId, channelId, evalRunId } = run;
  const { conversations: CV, agentSchedules: AS, evalRuns: ER, memoryReviews: MR } = schema;
  const getCreator = async () =>
    (await db.select({ createdBy: CV.createdBy }).from(CV).where(eq(CV.id, conversationId)).limit(1))[0];
  const needsCreator = trigger === 'chat' || (trigger === 'event' && evalRunId === null);
  const [loaded, prefetchedConv, prefetchedLane] = await Promise.all([
    loadAccess(db, businessId, agentId),
    needsCreator ? getCreator() : Promise.resolve(undefined),
    trigger === 'channel' && channelId !== null
      ? repo.channels.getRunChannelAccess(db, { channelId, agentId, conversationId, businessId })
      : Promise.resolve(undefined),
  ]);
  if (!loaded) return INACTIVE;
  const { grants, relation } = loaded;
  const allowAgent = (p: PermId) => S.agentPermissionAllows(grants, p, relation, businessId);
  const allowObj = (p: PermId, owner: string | null) => objAllows(grants, p, owner, businessId);
  if (relation.inactive || (trigger !== 'channel' && !allowAgent('agents.use'))) return DENIED;

  switch (trigger) {
    case 'channel': {
      if (channelId === null) return MISMATCH;
      const lane = prefetchedLane;
      if (!lane || lane.conversationChannelId !== channelId || lane.conversationAgentId !== agentId) return MISMATCH;
      return lane.archivedAt !== null || lane.role === null || lane.role === 'viewer' || lane.bindingStatus !== 'active'
        ? DENIED
        : null;
    }
    case 'chat': {
      const conv = prefetchedConv;
      return conv && allowObj('conversations.create', conv.createdBy) ? null : DENIED;
    }
    case 'schedule': {
      const q = db.select({ id: AS.id }).from(AS);
      const [sched] = await q.where(and(eq(AS.agentId, agentId), eq(AS.executeAsBusinessId, businessId))).limit(1);
      return sched && allowAgent('schedules.manage') ? null : DENIED;
    }
    case 'event': {
      if (evalRunId !== null) {
        const q = db.select({ agentId: ER.agentId, createdBy: ER.createdBy, status: ER.status }).from(ER);
        const [ev] = await q.where(eq(ER.id, evalRunId)).limit(1);
        if (!ev || ev.agentId !== agentId || ev.createdBy !== businessId) return MISMATCH;
        return ev.status === 'running' && allowAgent('eval.execute') ? null : DENIED;
      }
      const conv = prefetchedConv;
      return !conv ? MISMATCH : allowObj('conversations.update', conv.createdBy) ? null : DENIED;
    }
    case 'review': {
      const q = db.select({ businessId: MR.businessId, modelAgentId: MR.modelAgentId, decision: MR.decision }).from(MR);
      const [rev] = await q.where(eq(MR.runId, runId)).limit(1);
      if (!rev || rev.businessId !== businessId || rev.modelAgentId !== agentId) return MISMATCH;
      if (rev.decision !== 'pending') return deny('permission_denied', '审核已拒绝，未执行');
      return allowObj('personal_memory.review', businessId) ? null : DENIED;
    }
    case 'mcp':
    default:
      return MISMATCH;
  }
}
