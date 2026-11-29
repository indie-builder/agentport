import { ACTIVE_RUN_STATUSES, type ChannelRole } from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import * as s from '../../schema.js';
import {
  countWhere,
  deleteWhere,
  eqIf,
  existsWhere,
  getById,
  insertRow,
  pickOne,
  pickVal,
  touchPatch,
  updateById,
  updateOne,
  whereAll,
} from '../crud.js';
import { cursorValueSql, keysetPage } from '../pagination.js';

export type ChannelSubject = { businessId: string };
export type ChannelMessageRow = typeof s.channelMessages.$inferSelect;
export type ChannelActiveRunRow = Pick<
  typeof s.agentRuns.$inferSelect,
  'id' | 'agentId' | 'status' | 'initiatedBy' | 'startedAt'
>;
export type ChannelListItemRow = typeof s.channels.$inferSelect & {
  role: ChannelRole | null;
  lastReadSeq: number;
  unreadCount: number;
  memberCount: number;
  agentCount: number;
  lastMessage: Pick<
    ChannelMessageRow,
    'id' | 'seq' | 'kind' | 'body' | 'authorBusinessId' | 'agentId' | 'createdAt'
  > | null;
};
export type ChannelDetail = {
  channel: typeof s.channels.$inferSelect;
  members: Array<
    typeof s.channelMembers.$inferSelect & { name: string | null; image: string | null }
  >;
  agentBindings: (typeof s.channelAgentBindings.$inferSelect)[];
};

export const nf = <T extends 'channel' | 'member' | 'account' | 'agent'>(target: T) =>
  ({ kind: 'not_found', target }) as const;
export const fb = <R extends 'channel_role' | 'owner_only' | 'account_disabled'>(reason: R) =>
  ({ kind: 'forbidden', reason }) as const;
const cf = <R extends 'last_owner' | 'member_exists' | 'binding_exists'>(reason: R) =>
  ({ kind: 'conflict', reason }) as const;
const memberWhere = (channelId: string, businessId: string) =>
  and(eq(s.channelMembers.channelId, channelId), eq(s.channelMembers.businessId, businessId));
const bindingWhere = (channelId: string, agentId: string) =>
  and(eq(s.channelAgentBindings.channelId, channelId), eq(s.channelAgentBindings.agentId, agentId));
export const readCondition = (subject: ChannelSubject, channelId: string) =>
  sql`exists (select 1 from ${s.channelMembers} where ${s.channelMembers.channelId} = ${channelId} and ${s.channelMembers.businessId} = ${subject.businessId})`;

export const allows = (role: ChannelRole | null, action: 'read' | 'post' | 'manage') =>
  role === null
    ? false
    : action === 'read'
      ? true
      : action === 'post'
        ? role !== 'viewer'
        : role === 'owner' || role === 'admin';

export const channelMemberRole = (db: DbHandle, channelId: string, businessId: string) =>
  pickVal(db, s.channelMembers, s.channelMembers.role, memberWhere(channelId, businessId));

export async function getRunChannelAccess(
  db: DbHandle,
  input: { channelId: string; agentId: string; conversationId: string; businessId: string },
) {
  const [lane] = await db
    .select({
      role: s.channelMembers.role,
      archivedAt: s.channels.archivedAt,
      bindingStatus: s.channelAgentBindings.status,
      conversationChannelId: s.conversations.channelId,
      conversationAgentId: s.conversations.agentId,
    })
    .from(s.channelAgentBindings)
    .innerJoin(s.conversations, eq(s.conversations.id, input.conversationId))
    .innerJoin(s.channels, eq(s.channels.id, input.channelId))
    .leftJoin(s.channelMembers, memberWhere(input.channelId, input.businessId))
    .where(
      and(
        bindingWhere(input.channelId, input.agentId),
        eq(s.channelAgentBindings.conversationId, input.conversationId),
      ),
    )
    .limit(1);
  return lane ?? null;
}

export async function listChannelApproverBusinessIds(db: DbHandle, channelId: string) {
  return (
    await db
      .select({ businessId: s.channelMembers.businessId })
      .from(s.channelMembers)
      .where(
        and(
          eq(s.channelMembers.channelId, channelId),
          inArray(s.channelMembers.role, ['owner', 'admin']),
        ),
      )
  ).map((row) => row.businessId);
}

export async function lockChannelRow(tx: DbHandle, channelId: string) {
  const [row] = await tx
    .select({ id: s.channels.id, archivedAt: s.channels.archivedAt })
    .from(s.channels)
    .where(eq(s.channels.id, channelId))
    .for('update');
  return row;
}

export const lockChannel = async (tx: DbHandle, channelId: string) =>
  (await lockChannelRow(tx, channelId)) !== undefined;

export const withChannelManage = <T>(
  db: DbHandle,
  subject: ChannelSubject,
  channelId: string,
  body: (tx: Transaction, role: ChannelRole) => Promise<T>,
) =>
  db.transaction(async (tx) => {
    if (!(await lockChannel(tx, channelId))) return nf('channel');
    const role = await channelMemberRole(tx, channelId, subject.businessId);
    if (role === null) return nf('channel');
    return allows(role, 'manage') ? body(tx, role) : fb('channel_role');
  });

export async function getChannelManageAccess(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
) {
  const [row] = await db
    .select({ role: s.channelMembers.role })
    .from(s.channels)
    .leftJoin(
      s.channelMembers,
      and(
        eq(s.channelMembers.channelId, s.channels.id),
        eq(s.channelMembers.businessId, subject.businessId),
      ),
    )
    .where(eq(s.channels.id, channelId))
    .limit(1);
  if (!row || row.role === null) return nf('channel');
  return allows(row.role, 'manage') ? ({ kind: 'ok' } as const) : fb('channel_role');
}

export async function getChannelReadAccess(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
) {
  const [channel] = await db
    .select({
      createdBy: s.channels.createdBy,
      maxSeq:
        sql<number>`coalesce((select max(m.seq) from ${s.channelMessages} m where m.channel_id = ${channelId}), 0)`.mapWith(
          Number,
        ),
    })
    .from(s.channels)
    .where(and(eq(s.channels.id, channelId), readCondition(subject, channelId)))
    .limit(1);
  return channel;
}

export function listChannelActiveRuns(
  tx: DbHandle,
  channelId: string,
  filter: { initiatedBy?: string; agentId?: string },
): Promise<ChannelActiveRunRow[]> {
  const { id, agentId, status, initiatedBy, startedAt } = s.agentRuns;
  return tx
    .select({ id, agentId, status, initiatedBy, startedAt })
    .from(s.agentRuns)
    .where(
      whereAll(
        eq(s.agentRuns.channelId, channelId),
        eqIf(s.agentRuns.initiatedBy, filter.initiatedBy),
        eqIf(s.agentRuns.agentId, filter.agentId),
        inArray(s.agentRuns.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
    .orderBy(asc(s.agentRuns.createdAt), asc(s.agentRuns.id));
}

export function listChannels(
  db: Database,
  subject: ChannelSubject,
  options: { cursor?: string | undefined; limit: number },
) {
  const cm = s.channelMessages;
  const last = db
    .select({
      id: cm.id,
      seq: cm.seq,
      kind: cm.kind,
      body: sql<string>`left(${cm.body}, 200)`.as('body'),
      authorBusinessId: cm.authorBusinessId,
      agentId: cm.agentId,
      createdAt: cm.createdAt,
    })
    .from(cm)
    .where(eq(cm.channelId, s.channels.id))
    .orderBy(desc(cm.seq))
    .limit(1)
    .as('last_message');
  return keysetPage(db, {
    table: s.channels,
    column: s.channels.updatedAt,
    direction: 'desc',
    cursor: options.cursor,
    limit: options.limit,
    cursorKind: 'timestamp',
    stripCursorValue: true,
    where: [
      sql`exists (select 1 from ${s.channelMembers} where ${s.channelMembers.channelId} = ${s.channels.id} and ${s.channelMembers.businessId} = ${subject.businessId})`,
    ],
    load: async ({ where, limit }) => {
      const chId = sql.raw('"channels"."id"');
      const rows = await db
        .select({
          ...getTableColumns(s.channels),
          cursorValue: cursorValueSql(s.channels.updatedAt),
          role: s.channelMembers.role,
          lastReadSeq: s.channelMembers.lastReadSeq,
          unreadCount: sql<number>`(select count(*)::int from ${cm} m where m.channel_id = ${chId} and m.seq > coalesce(${s.channelMembers.lastReadSeq}, 0) and m.author_business_id is distinct from ${subject.businessId})`,
          memberCount:
            sql<number>`(select count(*)::int from ${s.channelMembers} cm where cm.channel_id = ${chId})`.mapWith(
              Number,
            ),
          agentCount:
            sql<number>`(select count(*)::int from ${s.channelAgentBindings} cab where cab.channel_id = ${chId})`.mapWith(
              Number,
            ),
          lastId: last.id,
          lastSeq: last.seq,
          lastKind: last.kind,
          lastBody: last.body,
          lastAuthorBusinessId: last.authorBusinessId,
          lastAgentId: last.agentId,
          lastCreatedAt: last.createdAt,
        })
        .from(s.channels)
        .leftJoin(
          s.channelMembers,
          and(
            eq(s.channelMembers.channelId, s.channels.id),
            eq(s.channelMembers.businessId, subject.businessId),
          ),
        )
        .leftJoinLateral(last, sql`true`)
        .where(where)
        .orderBy(desc(s.channels.updatedAt), desc(s.channels.id))
        .limit(limit);
      return rows.map(
        ({
          lastId,
          lastSeq,
          lastKind,
          lastBody,
          lastAuthorBusinessId,
          lastAgentId,
          lastCreatedAt,
          ...row
        }) => ({
          ...row,
          lastReadSeq: row.lastReadSeq ?? 0,
          lastMessage:
            lastId === null || lastSeq === null || lastKind === null
              ? null
              : {
                  id: lastId,
                  seq: lastSeq,
                  kind: lastKind,
                  body: lastBody ?? '',
                  authorBusinessId: lastAuthorBusinessId,
                  agentId: lastAgentId,
                  createdAt: lastCreatedAt ?? row.createdAt,
                },
        }),
      );
    },
  });
}

const withMemberGuard = <T>(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  businessId: string,
  nextRole: ChannelRole | null,
  body: (tx: Transaction) => Promise<T>,
) =>
  withChannelManage(db, subject, channelId, async (tx, callerRole) => {
    const targetRole = await channelMemberRole(tx, channelId, businessId);
    if (targetRole === null) return nf('member');
    if (callerRole !== 'owner' && (targetRole === 'owner' || nextRole === 'owner'))
      return fb('owner_only');
    if (
      targetRole === 'owner' &&
      nextRole !== 'owner' &&
      (await countWhere(
        tx,
        s.channelMembers,
        and(eq(s.channelMembers.channelId, channelId), eq(s.channelMembers.role, 'owner')),
      )) <= 1
    ) {
      return cf('last_owner');
    }
    return body(tx);
  });

export const createChannel = (
  db: DbHandle,
  input: { id: string; name: string; description: string | null; createdBy: string },
) =>
  db.transaction(async (tx) => {
    const channel = await insertRow(tx, s.channels, input, 'channel');
    await tx
      .insert(s.channelMembers)
      .values({ channelId: channel.id, businessId: input.createdBy, role: 'owner' });
    return channel;
  });

export async function getChannelDetail(db: Database, subject: ChannelSubject, channelId: string) {
  const channel = await getById(db, s.channels, channelId);
  if (!channel || (await channelMemberRole(db, channelId, subject.businessId)) === null)
    return nf('channel');
  const [members, agentBindings] = await Promise.all([
    db
      .select({
        ...getTableColumns(s.channelMembers),
        name: s.authUsers.name,
        image: s.authUsers.image,
      })
      .from(s.channelMembers)
      .leftJoin(s.authUsers, eq(s.authUsers.businessId, s.channelMembers.businessId))
      .where(eq(s.channelMembers.channelId, channelId))
      .orderBy(asc(s.channelMembers.createdAt), asc(s.channelMembers.businessId)),
    db
      .select()
      .from(s.channelAgentBindings)
      .where(eq(s.channelAgentBindings.channelId, channelId))
      .orderBy(asc(s.channelAgentBindings.createdAt), asc(s.channelAgentBindings.agentId)),
  ]);
  return { channel, members, agentBindings };
}

export const updateChannel = (
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  patch: { name?: string | undefined; description?: string | null | undefined },
) =>
  withChannelManage(db, subject, channelId, async (tx) => {
    const channel = await updateById(tx, s.channels, channelId, touchPatch(patch));
    if (!channel) throw new Error('channel update returned no row');
    return { kind: 'ok' as const, channel };
  });

export const addMember = (
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  input: { businessId: string; role: ChannelRole },
) =>
  withChannelManage(db, subject, channelId, async (tx, role) => {
    if (input.role === 'owner' && role !== 'owner') return fb('owner_only');
    const account = await pickOne(
      tx,
      s.authUsers,
      { disabled: s.authUsers.disabled, name: s.authUsers.name, image: s.authUsers.image },
      eq(s.authUsers.businessId, input.businessId),
    );
    if (!account) return nf('account');
    if (account.disabled) return fb('account_disabled');
    if ((await channelMemberRole(tx, channelId, input.businessId)) !== null)
      return cf('member_exists');
    const member = await insertRow(
      tx,
      s.channelMembers,
      { channelId, businessId: input.businessId, role: input.role },
      'channel member',
    );
    return { kind: 'ok' as const, member: { ...member, name: account.name, image: account.image } };
  });

export const updateMemberRole = (
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  businessId: string,
  role: ChannelRole,
) =>
  withMemberGuard(db, subject, channelId, businessId, role, async (tx) => {
    const member = await updateOne(tx, s.channelMembers, memberWhere(channelId, businessId), {
      role,
    });
    if (!member) throw new Error('channel member update returned no row');
    const account = await pickOne(
      tx,
      s.authUsers,
      { name: s.authUsers.name, image: s.authUsers.image },
      eq(s.authUsers.businessId, businessId),
    );
    return {
      kind: 'ok' as const,
      member: { ...member, name: account?.name ?? null, image: account?.image ?? null },
    };
  });

export const removeMember = (
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  businessId: string,
) =>
  withMemberGuard(db, subject, channelId, businessId, null, async (tx) => {
    await tx.delete(s.channelMembers).where(memberWhere(channelId, businessId));
    return {
      kind: 'ok' as const,
      runs: await listChannelActiveRuns(tx, channelId, { initiatedBy: businessId }),
    };
  });

export const addAgentBinding = (
  db: DbHandle,
  subject: ChannelSubject,
  channelId: string,
  input: { agentId: string; autoWakeOnAll: boolean },
) =>
  withChannelManage(db, subject, channelId, async (tx) => {
    if (!(await existsWhere(tx, s.agents, eq(s.agents.id, input.agentId)))) return nf('agent');
    if (await existsWhere(tx, s.channelAgentBindings, bindingWhere(channelId, input.agentId)))
      return cf('binding_exists');
    const binding = await insertRow(
      tx,
      s.channelAgentBindings,
      {
        channelId,
        agentId: input.agentId,
        autoWakeOnAll: input.autoWakeOnAll,
        addedBy: subject.businessId,
      },
      'channel agent binding',
    );
    return { kind: 'ok' as const, binding };
  });

export const updateAgentBinding = (
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  agentId: string,
  input: { autoWakeOnAll: boolean },
) =>
  withChannelManage(db, subject, channelId, async (tx) => {
    const binding = await updateOne(tx, s.channelAgentBindings, bindingWhere(channelId, agentId), {
      autoWakeOnAll: input.autoWakeOnAll,
    });
    return binding ? { kind: 'ok' as const, binding } : nf('agent');
  });

export const removeAgentBinding = (
  db: Database,
  subject: ChannelSubject,
  channelId: string,
  agentId: string,
) =>
  withChannelManage(db, subject, channelId, async (tx) => {
    if (!(await deleteWhere(tx, s.channelAgentBindings, bindingWhere(channelId, agentId))))
      return nf('agent');
    return { kind: 'ok' as const, runs: await listChannelActiveRuns(tx, channelId, { agentId }) };
  });
