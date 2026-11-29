import { ACTIVE_RUN_STATUSES, type ChannelRole, isActiveRunStatus } from '@agentport/shared';
import { and, asc, eq, gt, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import * as s from '../schema.js';
import { allows, type ChannelActiveRunRow, channelMemberRole, lockChannelRow } from './channels.js';
import { eqIf, whereAll } from './crud.js';
import { applyApprovalDecision, lockRunForApproval, type RecheckApproval } from './runs.js';

export type ControlRun = ChannelActiveRunRow;

const nf = <T extends 'channel' | 'run' | 'agent'>(target: T) =>
  ({ kind: 'not_found', target }) as const;
const fb = <R extends 'channel_role' | 'run_owner' | 'owner_only'>(reason: R) =>
  ({ kind: 'forbidden', reason }) as const;
const cf = <R extends 'decided' | 'expired' | 'run_inactive' | 'decision_changed'>(reason: R) =>
  ({ kind: 'conflict', reason }) as const;

const ar = s.agentRuns;
const runColumns = {
  id: ar.id,
  agentId: ar.agentId,
  status: ar.status,
  initiatedBy: ar.initiatedBy,
  startedAt: ar.startedAt,
};

function activeRuns(
  db: DbHandle,
  channelId: string,
  options: { agentId?: string } = {},
): Promise<ControlRun[]> {
  return db
    .select(runColumns)
    .from(ar)
    .where(
      whereAll(
        eq(ar.channelId, channelId),
        inArray(ar.status, [...ACTIVE_RUN_STATUSES]),
        eqIf(ar.agentId, options.agentId),
      ),
    )
    .orderBy(asc(ar.createdAt), asc(ar.id));
}

function withChannelControl<T>(
  db: Database,
  businessId: string,
  channelId: string,
  authorize: (role: ChannelRole) => ReturnType<typeof fb> | null,
  body: (tx: Transaction, ctx: { role: ChannelRole; archivedAt: Date | null }) => Promise<T>,
) {
  return db.transaction(async (tx) => {
    const channel = await lockChannelRow(tx, channelId);
    if (!channel) return nf('channel');
    const role = await channelMemberRole(tx, channelId, businessId);
    if (role === null) return nf('channel');
    return authorize(role) ?? body(tx, { role, archivedAt: channel.archivedAt });
  });
}

export async function listActiveRuns(db: Database, businessId: string, channelId: string) {
  if ((await channelMemberRole(db, channelId, businessId)) === null) return nf('channel');
  return { kind: 'ok' as const, runs: await activeRuns(db, channelId) };
}

export function stopRun(db: Database, businessId: string, channelId: string, runId: string) {
  return withChannelControl(
    db,
    businessId,
    channelId,
    (role) => (allows(role, 'post') ? null : fb('channel_role')),
    async (tx, { role }) => {
      const [run] = await tx
        .select(runColumns)
        .from(ar)
        .where(and(eq(ar.id, runId), eq(ar.channelId, channelId)))
        .for('update');
      if (!run) return nf('run');
      if (role === 'member' && run.initiatedBy !== businessId) return fb('run_owner');
      return { kind: 'ok' as const, run };
    },
  );
}

export function disconnectAgent(
  db: Database,
  businessId: string,
  channelId: string,
  agentId: string,
) {
  return withChannelControl(
    db,
    businessId,
    channelId,
    (role) => (allows(role, 'manage') ? null : fb('channel_role')),
    async (tx) => {
      const bindingScope = and(
        eq(s.channelAgentBindings.channelId, channelId),
        eq(s.channelAgentBindings.agentId, agentId),
      );
      const [binding] = await tx
        .select({ agentId: s.channelAgentBindings.agentId })
        .from(s.channelAgentBindings)
        .where(bindingScope)
        .for('update');
      if (!binding) return nf('agent');
      const runs = await activeRuns(tx, channelId, { agentId });
      await tx.update(s.channelAgentBindings).set({ status: 'disconnected' }).where(bindingScope);
      return { kind: 'ok' as const, runs };
    },
  );
}

export function closeChannel(db: Database, businessId: string, channelId: string) {
  return withChannelControl(
    db,
    businessId,
    channelId,
    (role) => (role === 'owner' ? null : fb('owner_only')),
    async (tx, channel) => {
      const archivedAt = channel.archivedAt ?? new Date();
      if (channel.archivedAt === null) {
        await tx
          .update(s.channels)
          .set({ archivedAt, updatedAt: new Date() })
          .where(eq(s.channels.id, channelId));
      }
      return { kind: 'ok' as const, archivedAt, runs: await activeRuns(tx, channelId) };
    },
  );
}

export async function getChannelRunForMember(
  db: Database,
  businessId: string,
  channelId: string,
  runId: string,
) {
  const [row] = await db
    .select({ role: s.channelMembers.role, run: ar })
    .from(ar)
    .innerJoin(
      s.channelMembers,
      and(
        eq(s.channelMembers.channelId, ar.channelId),
        eq(s.channelMembers.businessId, businessId),
      ),
    )
    .where(and(eq(ar.id, runId), eq(ar.channelId, channelId)))
    .limit(1);
  return row;
}

interface ChannelApprovalItem {
  id: string;
  channelId: string;
  runId: string;
  serverId: string;
  serverName: string | null;
  toolName: string;
  argumentsSummary: Record<string, unknown> | null;
  createdAt: Date;
  approvedAt: Date | null;
  deniedAt: Date | null;
  expiresAt: Date | null;
}

const ap = s.approvalRequests;
const approvalSelect = {
  id: ap.id,
  channelId: ap.channelId,
  runId: ap.runId,
  serverId: ap.serverId,
  serverName: s.servers.name,
  toolName: ap.toolName,
  argumentsSummary: ap.argumentsSummary,
  createdAt: ap.createdAt,
  approvedAt: ap.approvedAt,
  deniedAt: ap.deniedAt,
  expiresAt: ap.expiresAt,
};

async function listChannelApprovals(
  db: Database,
  input: { channelId: string; businessId: string },
) {
  if ((await channelMemberRole(db, input.channelId, input.businessId)) === null)
    return { kind: 'not_found' as const };
  const rows = await db
    .select(approvalSelect)
    .from(ap)
    .innerJoin(ar, eq(ar.id, ap.runId))
    .leftJoin(s.servers, eq(s.servers.id, ap.serverId))
    .where(
      and(
        eq(ap.channelId, input.channelId),
        eq(ar.channelId, input.channelId),
        inArray(ar.status, [...ACTIVE_RUN_STATUSES]),
        isNull(ap.approvedAt),
        isNull(ap.deniedAt),
        isNull(ap.supersededAt),
        isNotNull(ap.decisionHash),
        or(isNull(ap.expiresAt), gt(ap.expiresAt, new Date())),
      ),
    )
    .orderBy(asc(ap.createdAt), asc(ap.id));
  return {
    kind: 'ok' as const,
    items: rows.flatMap((r): ChannelApprovalItem[] =>
      r.channelId === null || r.runId === null
        ? []
        : [{ ...r, channelId: r.channelId, runId: r.runId }],
    ),
  };
}

function decideChannelApproval(
  db: Database,
  input: { channelId: string; approvalId: string; businessId: string },
  decision: 'approve' | 'deny',
  recheck: RecheckApproval,
) {
  return db.transaction(async (tx) => {
    const role = await channelMemberRole(tx, input.channelId, input.businessId);
    if (role === null) return { kind: 'not_found' as const };
    if (!allows(role, 'post')) return fb('channel_role');
    const [approval] = await tx
      .select({
        ...approvalSelect,
        decisionHash: ap.decisionHash,
        supersededAt: ap.supersededAt,
      })
      .from(ap)
      .leftJoin(s.servers, eq(s.servers.id, ap.serverId))
      .where(and(eq(ap.id, input.approvalId), eq(ap.channelId, input.channelId)))
      .limit(1);
    if (!approval || approval.runId === null) return { kind: 'not_found' as const };
    const run = await lockRunForApproval(tx, approval.runId);
    if (!run || run.channelId !== input.channelId) return { kind: 'not_found' as const };
    if (role === 'member' && run.initiatedBy !== input.businessId) return fb('channel_role');
    if (!isActiveRunStatus(run.status)) return cf('run_inactive');
    if (approval.approvedAt !== null || approval.deniedAt !== null) return cf('decided');
    if (approval.expiresAt !== null && approval.expiresAt.getTime() <= Date.now())
      return cf('expired');
    const result = await applyApprovalDecision(
      tx,
      {
        approvalId: input.approvalId,
        runId: approval.runId,
        serverId: approval.serverId,
        toolName: approval.toolName,
        decisionHash: approval.decisionHash,
        supersededAt: approval.supersededAt,
        decision,
        businessId: input.businessId,
        scopeWhere: eq(ap.channelId, input.channelId),
      },
      recheck,
    );
    if (result.kind === 'decision_changed') return cf('decision_changed');
    if (result.kind !== 'ok') return cf('decided');
    const decided = result.approval;
    const decidedByBusinessId =
      decision === 'approve' ? decided.approvedByBusinessId : decided.deniedByBusinessId;
    if (decided.runId === null || decidedByBusinessId == null) return cf('decided');
    return {
      kind: 'ok' as const,
      approval: {
        id: decided.id,
        channelId: decided.channelId ?? input.channelId,
        runId: decided.runId,
        serverId: decided.serverId,
        serverName: approval.serverName,
        toolName: decided.toolName,
        argumentsSummary: decided.argumentsSummary,
        createdAt: decided.createdAt,
        approvedAt: decided.approvedAt,
        deniedAt: decided.deniedAt,
        expiresAt: decided.expiresAt,
      },
      decidedByBusinessId,
    };
  });
}

export const channelApprovals = {
  listChannelApprovals,
  async approveChannelApproval(
    db: Database,
    input: { channelId: string; approvalId: string; businessId: string },
    recheck: RecheckApproval,
  ) {
    const result = await decideChannelApproval(db, input, 'approve', recheck);
    return result.kind === 'ok'
      ? {
          kind: 'ok' as const,
          approval: { ...result.approval, approvedByBusinessId: result.decidedByBusinessId },
        }
      : result;
  },
  async denyChannelApproval(
    db: Database,
    input: { channelId: string; approvalId: string; businessId: string },
    recheck: RecheckApproval,
  ) {
    const result = await decideChannelApproval(db, input, 'deny', recheck);
    return result.kind === 'ok'
      ? {
          kind: 'ok' as const,
          approval: { ...result.approval, deniedByBusinessId: result.decidedByBusinessId },
        }
      : result;
  },
};
