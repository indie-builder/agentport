import { agentPermissionAllows } from '@agentport/shared';
import { and, asc, eq, gt, isNotNull, isNull, lte, ne, or, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import { agentRuns, approvalRequests, servers } from '../../schema.js';
import { getAgentRelation, getUserAccess } from '../access.js';
import { getAuthUserForPrincipal } from '../accounts.js';
import { getRunChannelAccess } from '../channels.js';
import { defined, getOneWhere, insertRow, pickOne, whereAll } from '../crud.js';
import { markBySource } from '../platform-misc.js';

type ToolKey = { runId: string; serverId: string; toolName: string };
export type RecheckApproval = (tx: Transaction, input: ToolKey) => Promise<string | null>;

const toolMatch = (input: ToolKey) =>
  and(
    eq(approvalRequests.runId, input.runId),
    eq(approvalRequests.serverId, input.serverId),
    eq(approvalRequests.toolName, input.toolName),
  );
const runToolApprovalScope = (input: ToolKey) =>
  and(toolMatch(input), isNull(approvalRequests.supersededAt));
const undecided = () => [isNull(approvalRequests.approvedAt), isNull(approvalRequests.deniedAt)];

export async function getRunApprovalSubject(db: DbHandle, runId: string) {
  const { agentId, subjectKind, initiatedBy, serviceId, channelId, conversationId, trigger } =
    agentRuns;
  const run = await pickOne(
    db,
    agentRuns,
    { agentId, subjectKind, initiatedBy, serviceId, channelId, conversationId, trigger },
    eq(agentRuns.id, runId),
  );
  if (!run || (run.trigger === 'channel' && run.channelId === null)) return null;
  if (run.subjectKind === 'service') {
    return run.serviceId === 'system' || run.serviceId === 'mcp'
      ? { agentId: run.agentId, subjectKind: run.subjectKind, roles: [`service:${run.serviceId}`] }
      : null;
  }
  if (run.subjectKind !== 'user' || run.initiatedBy === null) return null;
  const userId = run.initiatedBy;
  const [account, access, relation] = await Promise.all([
    getAuthUserForPrincipal(db, userId),
    getUserAccess(db, userId),
    getAgentRelation(db, run.agentId, userId),
  ]);
  if (!account || account.disabled || !relation.exists || relation.inactive) return null;
  const lane =
    run.channelId === null || run.conversationId === null
      ? null
      : await getRunChannelAccess(db, {
          channelId: run.channelId,
          agentId: run.agentId,
          conversationId: run.conversationId,
          businessId: userId,
        });
  if (
    run.channelId === null
      ? !agentPermissionAllows(access.grants, 'agents.use', relation, userId)
      : !lane ||
        lane.conversationChannelId !== run.channelId ||
        lane.conversationAgentId !== run.agentId ||
        lane.archivedAt !== null ||
        lane.role === null ||
        lane.role === 'viewer' ||
        lane.bindingStatus !== 'active'
  ) {
    return null;
  }
  const roles = access.roles.map((role) => `platform:${role.id}`);
  if (relation.ownerBusinessId === userId) roles.push('agent:owner');
  if (relation.canMaintain) roles.push('agent:maintainer');
  if (relation.canUse || relation.canMaintain || relation.organizationVisible || relation.isDefault)
    roles.push('agent:user');
  if (run.channelId !== null && lane?.role != null) roles.push(`channel:${lane.role}`);
  return { agentId: run.agentId, subjectKind: run.subjectKind, roles };
}

export const getCurrentApproval = (db: DbHandle, input: ToolKey & { decisionHash: string }) =>
  getOneWhere(
    db,
    approvalRequests,
    and(runToolApprovalScope(input), eq(approvalRequests.decisionHash, input.decisionHash)),
  );

export const getApprovalById = (db: DbHandle, input: ToolKey & { approvalId: string }) =>
  getOneWhere(
    db,
    approvalRequests,
    and(eq(approvalRequests.id, input.approvalId), toolMatch(input)),
  );

export async function supersedeMismatchedApprovals(
  db: Transaction,
  input: ToolKey & { decisionHash: string | null },
) {
  const rows = await db
    .update(approvalRequests)
    .set({ supersededAt: sql`clock_timestamp()` })
    .where(
      whereAll(
        runToolApprovalScope(input),
        isNotNull(approvalRequests.decisionHash),
        defined(input.decisionHash ?? undefined, (hash) => ne(approvalRequests.decisionHash, hash)),
      ),
    )
    .returning({ id: approvalRequests.id, channelId: approvalRequests.channelId });
  await Promise.all(
    rows.map((r) =>
      markBySource(
        db,
        'approval',
        r.channelId === null ? `approval:${input.runId}:${r.id}` : `channel-approval:${r.id}`,
      ),
    ),
  );
}

export async function lockRunForApproval(tx: Transaction, runId: string) {
  const { channelId, status, initiatedBy } = agentRuns;
  const [run] = await tx
    .select({ channelId, status, initiatedBy })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .for('update');
  return run ?? null;
}

export async function requestApproval(
  tx: Transaction,
  input: ToolKey & {
    decisionHash: string;
    expiresAt?: Date | null;
    argumentsSummary?: Record<string, unknown> | null;
  },
) {
  const run = await lockRunForApproval(tx, input.runId);
  const existing = await getCurrentApproval(tx, input);
  if (existing) {
    if (
      existing.approvedAt !== null ||
      existing.deniedAt !== null ||
      existing.expiresAt === null ||
      existing.expiresAt.getTime() > Date.now()
    ) {
      return existing;
    }
    await tx
      .update(approvalRequests)
      .set({ supersededAt: sql`clock_timestamp()` })
      .where(eq(approvalRequests.id, existing.id));
  }
  return insertRow(
    tx,
    approvalRequests,
    { id: newId('approval'), ...input, channelId: run?.channelId ?? null },
    'approval request',
  );
}

export function expireStaleApprovals(db: DbHandle, now: Date) {
  const { id, runId, serverId, toolName, conversationId, channelId } = approvalRequests;
  return db
    .update(approvalRequests)
    .set({ expiredAt: now })
    .where(
      and(
        ...undecided(),
        isNull(approvalRequests.expiredAt),
        isNotNull(approvalRequests.expiresAt),
        lte(approvalRequests.expiresAt, now),
      ),
    )
    .returning({ id, runId, serverId, toolName, conversationId, channelId });
}

export async function listApprovalRequests(db: Database, runId: string) {
  const rows = await db
    .select({
      id: approvalRequests.id,
      serverId: approvalRequests.serverId,
      serverName: servers.name,
      toolName: approvalRequests.toolName,
      createdAt: approvalRequests.createdAt,
      approvedAt: approvalRequests.approvedAt,
      deniedAt: approvalRequests.deniedAt,
      expiresAt: approvalRequests.expiresAt,
    })
    .from(approvalRequests)
    .leftJoin(servers, eq(servers.id, approvalRequests.serverId))
    .where(
      and(
        eq(approvalRequests.runId, runId),
        isNull(approvalRequests.supersededAt),
        isNotNull(approvalRequests.decisionHash),
      ),
    )
    .orderBy(asc(approvalRequests.createdAt), asc(approvalRequests.id));
  return rows.map((row) => ({ ...row, runId }));
}

export async function applyApprovalDecision(
  tx: Transaction,
  input: ToolKey & {
    approvalId: string;
    decisionHash: string | null;
    supersededAt: Date | null;
    approvedAt?: Date | null;
    decision: 'approve' | 'deny';
    businessId: string;
    scopeWhere: SQL;
  },
  recheck: RecheckApproval,
) {
  if (input.decisionHash === null || input.supersededAt !== null)
    return { kind: 'decision_changed' as const };
  const current = await recheck(tx, input);
  if (current !== input.decisionHash) return { kind: 'decision_changed' as const };
  if (input.decision === 'approve' && input.approvedAt != null)
    return { kind: 'already_approved' as const };
  const [decided] = await tx
    .update(approvalRequests)
    .set(
      input.decision === 'approve'
        ? { approvedAt: sql`clock_timestamp()`, approvedByBusinessId: input.businessId }
        : { deniedAt: sql`clock_timestamp()`, deniedByBusinessId: input.businessId },
    )
    .where(
      and(
        eq(approvalRequests.id, input.approvalId),
        input.scopeWhere,
        eq(approvalRequests.decisionHash, current),
        isNull(approvalRequests.supersededAt),
        ...undecided(),
        or(
          isNull(approvalRequests.expiresAt),
          gt(approvalRequests.expiresAt, sql`clock_timestamp()`),
        ),
      ),
    )
    .returning();
  return decided ? { kind: 'ok' as const, approval: decided } : { kind: 'conflict' as const };
}

export const decideToolApproval = (
  db: Database,
  input: { runId: string; approvalId: string; businessId: string; decision: 'approve' | 'deny' },
  recheck: RecheckApproval,
) =>
  db.transaction(async (tx) => {
    const run = await lockRunForApproval(tx, input.runId);
    const approval = await getOneWhere(
      tx,
      approvalRequests,
      and(eq(approvalRequests.id, input.approvalId), eq(approvalRequests.runId, input.runId)),
    );
    if (!run || run.channelId !== null || !approval) return { kind: 'not_found' as const };
    if (run.status !== 'running') return { kind: 'conflict' as const };
    const result = await applyApprovalDecision(
      tx,
      { ...approval, ...input, scopeWhere: eq(approvalRequests.runId, input.runId) },
      recheck,
    );
    if (result.kind === 'ok')
      return {
        kind: 'ok' as const,
        approval: result.approval,
        waiting: result.approval.expiresAt !== null,
      };
    if (result.kind === 'already_approved') {
      return {
        kind: 'ok' as const,
        approval,
        waiting: approval.expiresAt !== null && approval.expiresAt.getTime() > Date.now(),
      };
    }
    return { kind: 'conflict' as const };
  });
