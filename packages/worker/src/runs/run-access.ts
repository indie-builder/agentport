import { type Database, idSuffix, repo, schema } from '@agentport/db';
import {
  agentPermissionAllows,
  type ExecutionSubject,
  type PermissionGrant,
} from '@agentport/shared';
import { and, eq, or } from 'drizzle-orm';
import type { Logger } from 'pino';
import { publishChannelEventSafely, publishRun } from '../runner-client.js';

type RunRow = typeof schema.agentRuns.$inferSelect;
export type RunAccessDenial = {
  reason: 'account_inactive' | 'permission_denied' | 'invalid_subject';
  message: string;
};

export function runExecutionSubject(row: {
  subjectKind: string;
  initiatedBy: string | null;
  serviceId: string | null;
}): ExecutionSubject | null {
  if (row.subjectKind === 'user' && row.initiatedBy !== null && row.serviceId === null)
    return { kind: 'user', businessId: row.initiatedBy };
  if (
    row.subjectKind === 'service' &&
    row.initiatedBy === null &&
    (row.serviceId === 'system' || row.serviceId === 'mcp')
  )
    return { kind: 'service', serviceId: row.serviceId };
  return null;
}

export async function loadUserAgentAccess(
  db: Database,
  input: {
    businessId: string;
    agentId: string;
    permissions: ReadonlyArray<PermissionGrant['permissionId']>;
  },
): Promise<{ denial: RunAccessDenial | null; grants: PermissionGrant[] }> {
  const identity = await repo.accounts.getIdentity(db, input.businessId);
  if (!identity?.accountActive)
    return {
      denial: { reason: 'account_inactive', message: '账户已停用或不存在，运行未启动' },
      grants: [],
    };
  const [access, relation] = await Promise.all([
    repo.access.getUserAccess(db, input.businessId),
    repo.access.getAgentRelation(db, input.agentId, input.businessId),
  ]);
  for (const permissionId of input.permissions) {
    if (!agentPermissionAllows(access.grants, permissionId, relation, input.businessId)) {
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
): Promise<RunAccessDenial | null> => (await loadUserAgentAccess(db, input)).denial;

const objectPermissionAllows = (
  grants: readonly PermissionGrant[],
  permissionId: PermissionGrant['permissionId'],
  ownerBusinessId: string | null,
  businessId: string,
) =>
  grants.some(
    (g) =>
      g.permissionId === permissionId &&
      (g.scope === 'platform' || (g.scope === 'own_data' && ownerBusinessId === businessId)),
  );

export async function checkQueuedAgentActive(
  db: Database,
  agentId: string,
): Promise<RunAccessDenial | null> {
  const [agent] = await db
    .select({ archivedAt: schema.agents.archivedAt, deletedAt: schema.agents.deletedAt })
    .from(schema.agents)
    .where(eq(schema.agents.id, agentId))
    .limit(1);
  if (!agent) return { reason: 'invalid_subject', message: '专家不存在，运行未启动' };
  if (repo.agentLifecycle.isAgentInactive(agent))
    return { reason: 'permission_denied', message: '该专家已归档或删除，运行未启动' };
  return null;
}

type QueuedRunInput = {
  runId: string;
  trigger: RunRow['trigger'];
  agentId: string;
  conversationId: string;
  businessId: string;
  channelId: string | null;
  evalRunId: string | null;
};

type TriggerAccessCtx = {
  db: Database;
  run: QueuedRunInput;
  grants: PermissionGrant[];
  relation: Awaited<ReturnType<typeof repo.access.getAgentRelation>>;
};
const denied = (message = '当前账户没有该操作的权限，运行未启动'): RunAccessDenial => ({
  reason: 'permission_denied',
  message,
});
const mismatch = (): RunAccessDenial => ({
  reason: 'invalid_subject',
  message: '运行来源与数据库记录不一致，未启动',
});

const conversationOwner = async (db: Database, conversationId: string) =>
  (
    await db
      .select({ createdBy: schema.conversations.createdBy })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId))
      .limit(1)
  )[0] ?? null;

const TRIGGER_ACCESS_CHECKS: Partial<
  Record<QueuedRunInput['trigger'], (ctx: TriggerAccessCtx) => Promise<RunAccessDenial | null>>
> = {
  channel: async ({ db, run }) => {
    if (run.channelId === null) return mismatch();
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
      return mismatch();
    return lane.archivedAt !== null ||
      lane.role === null ||
      lane.role === 'viewer' ||
      lane.bindingStatus !== 'active'
      ? denied()
      : null;
  },
  chat: async ({ db, run, grants }) => {
    const conv = await conversationOwner(db, run.conversationId);
    return conv &&
      objectPermissionAllows(grants, 'conversations.create', conv.createdBy, run.businessId)
      ? null
      : denied();
  },
  schedule: async ({ db, run, grants, relation }) => {
    const [schedule] = await db
      .select({ id: schema.agentSchedules.id })
      .from(schema.agentSchedules)
      .where(
        and(
          eq(schema.agentSchedules.agentId, run.agentId),
          eq(schema.agentSchedules.executeAsBusinessId, run.businessId),
        ),
      )
      .limit(1);
    return schedule && agentPermissionAllows(grants, 'schedules.manage', relation, run.businessId)
      ? null
      : denied();
  },
  event: async ({ db, run, grants, relation }) => {
    if (run.evalRunId !== null) {
      const [evalRun] = await db
        .select({
          agentId: schema.evalRuns.agentId,
          createdBy: schema.evalRuns.createdBy,
          status: schema.evalRuns.status,
        })
        .from(schema.evalRuns)
        .where(eq(schema.evalRuns.id, run.evalRunId))
        .limit(1);
      if (!evalRun || evalRun.agentId !== run.agentId || evalRun.createdBy !== run.businessId)
        return mismatch();
      return evalRun.status === 'running' &&
        agentPermissionAllows(grants, 'eval.execute', relation, run.businessId)
        ? null
        : denied();
    }
    const conv = await conversationOwner(db, run.conversationId);
    if (!conv) return mismatch();
    return objectPermissionAllows(grants, 'conversations.update', conv.createdBy, run.businessId)
      ? null
      : denied();
  },
  review: async ({ db, run, grants }) => {
    const [review] = await db
      .select({
        businessId: schema.memoryReviews.businessId,
        modelAgentId: schema.memoryReviews.modelAgentId,
        decision: schema.memoryReviews.decision,
      })
      .from(schema.memoryReviews)
      .where(eq(schema.memoryReviews.runId, run.runId))
      .limit(1);
    if (!review || review.businessId !== run.businessId || review.modelAgentId !== run.agentId)
      return mismatch();
    if (review.decision !== 'pending') return denied('审核已拒绝，未执行');
    return objectPermissionAllows(grants, 'personal_memory.review', run.businessId, run.businessId)
      ? null
      : denied();
  },
};

export async function checkQueuedRunAccess(
  db: Database,
  run: QueuedRunInput,
): Promise<RunAccessDenial | null> {
  const identity = await repo.accounts.getIdentity(db, run.businessId);
  if (!identity?.accountActive)
    return { reason: 'account_inactive', message: '账户已停用或不存在，运行未启动' };
  const [access, relation] = await Promise.all([
    repo.access.getUserAccess(db, run.businessId),
    repo.access.getAgentRelation(db, run.agentId, run.businessId),
  ]);
  if (relation.inactive) return denied();
  if (
    run.trigger !== 'channel' &&
    !agentPermissionAllows(access.grants, 'agents.use', relation, run.businessId)
  )
    return denied();
  const check = TRIGGER_ACCESS_CHECKS[run.trigger];
  return check ? check({ db, run, grants: access.grants, relation }) : mismatch();
}

export function claimRunForExecution(
  db: Database,
  runId: string,
  trigger: RunRow['trigger'],
): Promise<'claimed' | 'review_rejected' | 'not_claimable'> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({
        status: schema.agentRuns.status,
        errorKind: schema.agentRuns.errorKind,
        startedAt: schema.agentRuns.startedAt,
      })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, runId))
      .limit(1)
      .for('update');
    if (
      current === undefined ||
      (current.status !== 'queued' && !repo.runPredicates.isNeverStartedFailure(current))
    )
      return 'not_claimable';
    if (trigger === 'review') {
      const [review] = await tx
        .select({ decision: schema.memoryReviews.decision })
        .from(schema.memoryReviews)
        .where(eq(schema.memoryReviews.runId, runId))
        .limit(1)
        .for('update');
      if (review?.decision !== 'pending') return 'review_rejected';
    }
    if (current.status === 'failed')
      await repo.integrations.cancelPendingRunFailedWebhooks(tx, runId);
    const updated = await tx
      .update(schema.agentRuns)
      .set({
        status: 'running',
        startedAt: new Date(),
        endedAt: null,
        error: null,
        errorKind: null,
      })
      .where(
        and(
          eq(schema.agentRuns.id, runId),
          or(eq(schema.agentRuns.status, 'queued'), repo.runPredicates.neverStartedFailureFilter()),
        ),
      )
      .returning({ id: schema.agentRuns.id });
    return updated.length > 0 ? 'claimed' : 'not_claimable';
  });
}

export function requeueRunningRun(
  db: Database,
  runId: string,
  options: { resetInstructions?: boolean } = {},
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(schema.agentRuns)
      .set({ status: 'queued', startedAt: null })
      .where(and(eq(schema.agentRuns.id, runId), eq(schema.agentRuns.status, 'running')))
      .returning({ id: schema.agentRuns.id });
    if (rows.length > 0 && options.resetInstructions)
      await repo.runInstructions.resetInstructionDeliveryForRun(tx, runId);
    return rows.length > 0;
  });
}

export async function publishRunStarted(input: {
  db: Database;
  runId: string;
  conversationId: string;
  agentId: string;
  channelId: string | null;
  runLog: Logger;
}): Promise<void> {
  try {
    await publishRun(
      input.runId,
      { type: 'run_started', runId: input.runId, conversationId: input.conversationId },
      input.runLog,
    );
  } catch (err) {
    await requeueRunningRun(input.db, input.runId).catch((revertError) =>
      input.runLog.error({ err: revertError }, 'failed to requeue after publish failure'),
    );
    throw err;
  }
  await repo.audit.writeAudit(input.db, input.runLog, {
    actor: 'worker',
    actorKind: 'service',
    action: 'agent.run.started',
    target: input.runId,
    status: 'ok',
    dedupeKey: `aud_started_${idSuffix(input.runId)}`,
  });
  if (input.channelId !== null) {
    await publishChannelEventSafely(
      input.channelId,
      {
        type: 'run.started',
        channelId: input.channelId,
        runId: input.runId,
        agentId: input.agentId,
      },
      input.runLog,
      { runId: input.runId },
    );
  }
}
