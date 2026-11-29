import { ACTIVE_RUN_STATUSES, type ChannelRole } from '@agentport/shared';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { agentRuns, channelAgentBindings, channelMembers, channels } from '../schema.js';
import { allows, type ChannelActiveRunRow, channelMemberRole, lockChannelRow } from './channels.js';
import { eqIf, whereAll } from './query-helpers.js';

export type ChannelRunRow = typeof agentRuns.$inferSelect;
export type ControlRun = ChannelActiveRunRow;

type NotFound = { kind: 'not_found'; target: 'channel' | 'run' | 'agent' };
type Forbidden = { kind: 'forbidden'; reason: 'channel_role' | 'run_owner' | 'owner_only' };

const runColumns = {
  id: agentRuns.id,
  agentId: agentRuns.agentId,
  status: agentRuns.status,
  initiatedBy: agentRuns.initiatedBy,
  startedAt: agentRuns.startedAt,
};

function activeRuns(
  db: DbHandle,
  channelId: string,
  options: { agentId?: string } = {},
): Promise<ControlRun[]> {
  return db
    .select(runColumns)
    .from(agentRuns)
    .where(
      whereAll(
        eq(agentRuns.channelId, channelId),
        inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
        eqIf(agentRuns.agentId, options.agentId),
      ),
    )
    .orderBy(asc(agentRuns.createdAt), asc(agentRuns.id));
}

async function withChannelControl<T>(
  db: Database,
  businessId: string,
  channelId: string,
  authorize: (role: ChannelRole) => Forbidden | null,
  body: (
    tx: Transaction,
    ctx: { role: ChannelRole; archivedAt: Date | null },
  ) => Promise<T | NotFound | Forbidden>,
): Promise<T | NotFound | Forbidden> {
  return db.transaction(async (tx) => {
    const channel = await lockChannelRow(tx, channelId);
    if (!channel) return { kind: 'not_found', target: 'channel' };
    const role = await channelMemberRole(tx, channelId, businessId);
    if (role === null) return { kind: 'not_found', target: 'channel' };
    return authorize(role) ?? body(tx, { role, archivedAt: channel.archivedAt });
  });
}

export async function listActiveRuns(
  db: Database,
  businessId: string,
  channelId: string,
): Promise<{ kind: 'ok'; runs: ControlRun[] } | NotFound> {
  if ((await channelMemberRole(db, channelId, businessId)) === null) {
    return { kind: 'not_found', target: 'channel' };
  }
  return { kind: 'ok', runs: await activeRuns(db, channelId) };
}

export function stopRun(
  db: Database,
  businessId: string,
  channelId: string,
  runId: string,
): Promise<{ kind: 'ok'; run: ControlRun } | NotFound | Forbidden> {
  return withChannelControl(
    db,
    businessId,
    channelId,
    (role) => (allows(role, 'post') ? null : { kind: 'forbidden', reason: 'channel_role' }),
    async (tx, { role }) => {
      const [run] = await tx
        .select(runColumns)
        .from(agentRuns)
        .where(and(eq(agentRuns.id, runId), eq(agentRuns.channelId, channelId)))
        .for('update');
      if (!run) return { kind: 'not_found', target: 'run' };
      if (role === 'member' && run.initiatedBy !== businessId) {
        return { kind: 'forbidden', reason: 'run_owner' };
      }
      return { kind: 'ok', run };
    },
  );
}

export function disconnectAgent(
  db: Database,
  businessId: string,
  channelId: string,
  agentId: string,
): Promise<{ kind: 'ok'; runs: ControlRun[] } | NotFound | Forbidden> {
  return withChannelControl(
    db,
    businessId,
    channelId,
    (role) => (allows(role, 'manage') ? null : { kind: 'forbidden', reason: 'channel_role' }),
    async (tx) => {
      const bindingScope = and(
        eq(channelAgentBindings.channelId, channelId),
        eq(channelAgentBindings.agentId, agentId),
      );
      const [binding] = await tx
        .select({ agentId: channelAgentBindings.agentId })
        .from(channelAgentBindings)
        .where(bindingScope)
        .for('update');
      if (!binding) return { kind: 'not_found', target: 'agent' };
      const runs = await activeRuns(tx, channelId, { agentId });
      await tx.update(channelAgentBindings).set({ status: 'disconnected' }).where(bindingScope);
      return { kind: 'ok', runs };
    },
  );
}

export function closeChannel(
  db: Database,
  businessId: string,
  channelId: string,
): Promise<{ kind: 'ok'; archivedAt: Date; runs: ControlRun[] } | NotFound | Forbidden> {
  return withChannelControl(
    db,
    businessId,
    channelId,
    (role) => (role === 'owner' ? null : { kind: 'forbidden', reason: 'owner_only' }),
    async (tx, channel) => {
      const archivedAt = channel.archivedAt ?? new Date();
      if (channel.archivedAt === null) {
        await tx
          .update(channels)
          .set({ archivedAt, updatedAt: new Date() })
          .where(eq(channels.id, channelId));
      }
      return { kind: 'ok', archivedAt, runs: await activeRuns(tx, channelId) };
    },
  );
}

export async function getChannelRunForMember(
  db: Database,
  businessId: string,
  channelId: string,
  runId: string,
): Promise<{ role: ChannelRole; run: ChannelRunRow } | undefined> {
  const [row] = await db
    .select({ role: channelMembers.role, run: agentRuns })
    .from(agentRuns)
    .innerJoin(
      channelMembers,
      and(
        eq(channelMembers.channelId, agentRuns.channelId),
        eq(channelMembers.businessId, businessId),
      ),
    )
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.channelId, channelId)))
    .limit(1);
  return row;
}
