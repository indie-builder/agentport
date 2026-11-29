import type { ChannelRole } from '@agentport/shared';
import { and, asc, count, eq, getTableColumns } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { agents, authUsers, channelAgentBindings, channelMembers, channels } from '../../schema.js';
import { deleteWhere, existsWhere, firstOrThrow, getById, insertOne } from '../crud.js';
import { definedPatch } from '../query-helpers.js';
import {
  type ChannelActiveRunRow,
  type ChannelAgentBindingRow,
  type ChannelMemberRow,
  type ChannelNotFound,
  type ChannelRow,
  type ChannelSubject,
  channelMemberRole,
  listChannelActiveRuns,
  withChannelManage,
} from './access.js';

export type ChannelDetail = {
  channel: ChannelRow;
  members: ChannelMemberRow[];
  agentBindings: ChannelAgentBindingRow[];
};

const memberWhere = (channelId: string, businessId: string) =>
  and(eq(channelMembers.channelId, channelId), eq(channelMembers.businessId, businessId));

const bindingWhere = (channelId: string, agentId: string) =>
  and(eq(channelAgentBindings.channelId, channelId), eq(channelAgentBindings.agentId, agentId));

async function guardOwnerChange(
  tx: Transaction,
  channelId: string,
  callerRole: ChannelRole,
  targetRole: ChannelRole,
  nextRole: ChannelRole | null,
): Promise<
  { kind: 'forbidden'; reason: 'owner_only' } | { kind: 'conflict'; reason: 'last_owner' } | null
> {
  if (callerRole !== 'owner' && (targetRole === 'owner' || nextRole === 'owner')) {
    return { kind: 'forbidden', reason: 'owner_only' };
  }
  if (targetRole === 'owner' && nextRole !== 'owner') {
    const [owners] = await tx
      .select({ total: count() })
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.role, 'owner')));
    if ((owners?.total ?? 0) <= 1) return { kind: 'conflict', reason: 'last_owner' };
  }
  return null;
}

export async function createChannel(
  db: DbHandle,
  input: { id: string; name: string; description: string | null; createdBy: string },
): Promise<ChannelRow> {
  return db.transaction(async (tx) => {
    const channel = insertOne(await tx.insert(channels).values(input).returning(), 'channel');
    await tx
      .insert(channelMembers)
      .values({ channelId: channel.id, businessId: input.createdBy, role: 'owner' });
    return channel;
  });
}

export async function getChannelDetail(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
): Promise<ChannelDetail | ChannelNotFound> {
  const channel = await getById(db, channels, channelId);
  if (!channel || (await channelMemberRole(db, channelId, subject.businessId)) === null) {
    return { kind: 'not_found', target: 'channel' };
  }
  const [members, agentBindings] = await Promise.all([
    db
      .select({
        ...getTableColumns(channelMembers),
        name: authUsers.name,
        image: authUsers.image,
      })
      .from(channelMembers)
      .leftJoin(authUsers, eq(authUsers.businessId, channelMembers.businessId))
      .where(eq(channelMembers.channelId, channelId))
      .orderBy(asc(channelMembers.createdAt), asc(channelMembers.businessId)),
    db
      .select()
      .from(channelAgentBindings)
      .where(eq(channelAgentBindings.channelId, channelId))
      .orderBy(asc(channelAgentBindings.createdAt), asc(channelAgentBindings.agentId)),
  ]);
  return { channel, members, agentBindings };
}

export function updateChannel(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  patch: { name?: string | undefined; description?: string | null | undefined },
): Promise<
  | { kind: 'ok'; channel: ChannelRow }
  | ChannelNotFound
  | { kind: 'forbidden'; reason: 'channel_role' }
> {
  return withChannelManage(db, subject, channelId, async (tx) => ({
    kind: 'ok',
    channel: firstOrThrow(
      await tx
        .update(channels)
        .set({ ...definedPatch(patch), updatedAt: new Date() })
        .where(eq(channels.id, channelId))
        .returning(),
      'channel update',
    ),
  }));
}

export function addMember(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  input: { businessId: string; role: ChannelRole },
): Promise<
  | { kind: 'ok'; member: ChannelMemberRow }
  | ChannelNotFound
  | { kind: 'forbidden'; reason: 'channel_role' | 'owner_only' | 'account_disabled' }
  | { kind: 'conflict'; reason: 'member_exists' }
> {
  return withChannelManage(db, subject, channelId, async (tx, role) => {
    if (input.role === 'owner' && role !== 'owner') {
      return { kind: 'forbidden', reason: 'owner_only' };
    }
    const [account] = await tx
      .select({ disabled: authUsers.disabled, name: authUsers.name, image: authUsers.image })
      .from(authUsers)
      .where(eq(authUsers.businessId, input.businessId))
      .limit(1);
    if (!account) return { kind: 'not_found', target: 'account' };
    if (account.disabled) return { kind: 'forbidden', reason: 'account_disabled' };
    if ((await channelMemberRole(tx, channelId, input.businessId)) !== null) {
      return { kind: 'conflict', reason: 'member_exists' };
    }
    const member = insertOne(
      await tx
        .insert(channelMembers)
        .values({ channelId, businessId: input.businessId, role: input.role })
        .returning(),
      'channel member',
    );
    return { kind: 'ok', member: { ...member, name: account.name, image: account.image } };
  });
}

export function updateMemberRole(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  businessId: string,
  role: ChannelRole,
): Promise<
  | { kind: 'ok'; member: ChannelMemberRow }
  | ChannelNotFound
  | { kind: 'forbidden'; reason: 'channel_role' | 'owner_only' }
  | { kind: 'conflict'; reason: 'last_owner' }
> {
  return withChannelManage(db, subject, channelId, async (tx, callerRole) => {
    const targetRole = await channelMemberRole(tx, channelId, businessId);
    if (targetRole === null) return { kind: 'not_found', target: 'member' };
    const denied = await guardOwnerChange(tx, channelId, callerRole, targetRole, role);
    if (denied) return denied;
    const member = firstOrThrow(
      await tx
        .update(channelMembers)
        .set({ role })
        .where(memberWhere(channelId, businessId))
        .returning(),
      'channel member update',
    );
    const [account] = await tx
      .select({ name: authUsers.name, image: authUsers.image })
      .from(authUsers)
      .where(eq(authUsers.businessId, businessId))
      .limit(1);
    return {
      kind: 'ok',
      member: { ...member, name: account?.name ?? null, image: account?.image ?? null },
    };
  });
}

export function removeMember(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  businessId: string,
): Promise<
  | { kind: 'ok'; runs: ChannelActiveRunRow[] }
  | ChannelNotFound
  | { kind: 'forbidden'; reason: 'channel_role' | 'owner_only' }
  | { kind: 'conflict'; reason: 'last_owner' }
> {
  return withChannelManage(db, subject, channelId, async (tx, callerRole) => {
    const targetRole = await channelMemberRole(tx, channelId, businessId);
    if (targetRole === null) return { kind: 'not_found', target: 'member' };
    const denied = await guardOwnerChange(tx, channelId, callerRole, targetRole, null);
    if (denied) return denied;
    await tx.delete(channelMembers).where(memberWhere(channelId, businessId));
    return {
      kind: 'ok',
      runs: await listChannelActiveRuns(tx, channelId, { initiatedBy: businessId }),
    };
  });
}

export function addAgentBinding(
  db: DbHandle,
  subject: ChannelSubject,
  channelId: string,
  input: { agentId: string; autoWakeOnAll: boolean },
): Promise<
  | { kind: 'ok'; binding: ChannelAgentBindingRow }
  | ChannelNotFound
  | { kind: 'forbidden'; reason: 'channel_role' }
  | { kind: 'conflict'; reason: 'binding_exists' }
> {
  return withChannelManage(db, subject, channelId, async (tx) => {
    if (!(await existsWhere(tx, agents, eq(agents.id, input.agentId)))) {
      return { kind: 'not_found', target: 'agent' };
    }
    if (await existsWhere(tx, channelAgentBindings, bindingWhere(channelId, input.agentId))) {
      return { kind: 'conflict', reason: 'binding_exists' };
    }
    const binding = insertOne(
      await tx
        .insert(channelAgentBindings)
        .values({
          channelId,
          agentId: input.agentId,
          autoWakeOnAll: input.autoWakeOnAll,
          addedBy: subject.businessId,
        })
        .returning(),
      'channel agent binding',
    );
    return { kind: 'ok', binding };
  });
}

export function updateAgentBinding(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  agentId: string,
  input: { autoWakeOnAll: boolean },
): Promise<
  | { kind: 'ok'; binding: ChannelAgentBindingRow }
  | ChannelNotFound
  | { kind: 'forbidden'; reason: 'channel_role' }
> {
  return withChannelManage(db, subject, channelId, async (tx) => {
    const [binding] = await tx
      .update(channelAgentBindings)
      .set({ autoWakeOnAll: input.autoWakeOnAll })
      .where(bindingWhere(channelId, agentId))
      .returning();
    return binding ? { kind: 'ok', binding } : { kind: 'not_found', target: 'agent' };
  });
}

export function removeAgentBinding(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  agentId: string,
): Promise<
  | { kind: 'ok'; runs: ChannelActiveRunRow[] }
  | ChannelNotFound
  | { kind: 'forbidden'; reason: 'channel_role' }
> {
  return withChannelManage(db, subject, channelId, async (tx) => {
    if (!(await deleteWhere(tx, channelAgentBindings, bindingWhere(channelId, agentId)))) {
      return { kind: 'not_found', target: 'agent' };
    }
    return { kind: 'ok', runs: await listChannelActiveRuns(tx, channelId, { agentId }) };
  });
}
