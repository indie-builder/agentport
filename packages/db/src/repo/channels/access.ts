import type { ChannelRole } from '@agentport/shared';
import { ACTIVE_RUN_STATUSES } from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import {
  agentRuns,
  channelAgentBindings,
  channelMembers,
  channelMessages,
  channels,
  conversations,
} from '../../schema.js';
import { cursorValueSql, keysetPage } from '../pagination.js';
import { eqIf, whereAll } from '../query-helpers.js';

export type ChannelSubject = { businessId: string };
export type ChannelRow = typeof channels.$inferSelect;
export type ChannelMemberRow = typeof channelMembers.$inferSelect & {
  name: string | null;
  image: string | null;
};
export type ChannelAgentBindingRow = typeof channelAgentBindings.$inferSelect;
export type ChannelMessageRow = typeof channelMessages.$inferSelect;
export type ChannelActiveRunRow = Pick<
  typeof agentRuns.$inferSelect,
  'id' | 'agentId' | 'status' | 'initiatedBy' | 'startedAt'
>;
export type ChannelListItemRow = ChannelRow & {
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
export type ChannelNotFound = {
  kind: 'not_found';
  target: 'channel' | 'member' | 'account' | 'agent';
};

export function allows(role: ChannelRole | null, action: 'read' | 'post' | 'manage') {
  if (role === null) return false;
  if (action === 'read') return true;
  return action === 'post' ? role !== 'viewer' : role === 'owner' || role === 'admin';
}

export async function channelMemberRole(
  db: DbHandle,
  channelId: string,
  businessId: string,
): Promise<ChannelRole | null> {
  const [row] = await db
    .select({ role: channelMembers.role })
    .from(channelMembers)
    .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.businessId, businessId)))
    .limit(1);
  return row?.role ?? null;
}

export async function getRunChannelAccess(
  db: DbHandle,
  input: { channelId: string; agentId: string; conversationId: string; businessId: string },
) {
  const [lane] = await db
    .select({
      role: channelMembers.role,
      archivedAt: channels.archivedAt,
      bindingStatus: channelAgentBindings.status,
      conversationChannelId: conversations.channelId,
      conversationAgentId: conversations.agentId,
    })
    .from(channelAgentBindings)
    .innerJoin(conversations, eq(conversations.id, input.conversationId))
    .innerJoin(channels, eq(channels.id, input.channelId))
    .leftJoin(
      channelMembers,
      and(
        eq(channelMembers.channelId, input.channelId),
        eq(channelMembers.businessId, input.businessId),
      ),
    )
    .where(
      and(
        eq(channelAgentBindings.channelId, input.channelId),
        eq(channelAgentBindings.agentId, input.agentId),
        eq(channelAgentBindings.conversationId, input.conversationId),
      ),
    )
    .limit(1);
  return lane ?? null;
}

export async function listChannelApproverBusinessIds(db: DbHandle, channelId: string) {
  const rows = await db
    .select({ businessId: channelMembers.businessId })
    .from(channelMembers)
    .where(
      and(
        eq(channelMembers.channelId, channelId),
        inArray(channelMembers.role, ['owner', 'admin']),
      ),
    );
  return rows.map((row) => row.businessId);
}

export async function lockChannelRow(tx: DbHandle, channelId: string) {
  const [row] = await tx
    .select({ id: channels.id, archivedAt: channels.archivedAt })
    .from(channels)
    .where(eq(channels.id, channelId))
    .for('update');
  return row;
}

export const lockChannel = async (tx: DbHandle, channelId: string) =>
  (await lockChannelRow(tx, channelId)) !== undefined;

export function withChannelManage<T>(
  db: DbHandle,
  subject: ChannelSubject,
  channelId: string,
  body: (tx: Transaction, role: ChannelRole) => Promise<T>,
): Promise<
  T | { kind: 'not_found'; target: 'channel' } | { kind: 'forbidden'; reason: 'channel_role' }
> {
  return db.transaction(async (tx) => {
    if (!(await lockChannel(tx, channelId))) return { kind: 'not_found', target: 'channel' };
    const role = await channelMemberRole(tx, channelId, subject.businessId);
    if (role === null) return { kind: 'not_found', target: 'channel' };
    return allows(role, 'manage') ? body(tx, role) : { kind: 'forbidden', reason: 'channel_role' };
  });
}

export async function getChannelManageAccess(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
): Promise<{ kind: 'ok' } | ChannelNotFound | { kind: 'forbidden'; reason: 'channel_role' }> {
  const [row] = await db
    .select({ role: channelMembers.role })
    .from(channels)
    .leftJoin(
      channelMembers,
      and(
        eq(channelMembers.channelId, channels.id),
        eq(channelMembers.businessId, subject.businessId),
      ),
    )
    .where(eq(channels.id, channelId))
    .limit(1);
  if (!row || row.role === null) return { kind: 'not_found', target: 'channel' };
  return allows(row.role, 'manage')
    ? { kind: 'ok' }
    : { kind: 'forbidden', reason: 'channel_role' };
}

export const readCondition = (subject: ChannelSubject, channelId: string) =>
  sql`exists (select 1 from ${channelMembers} where ${channelMembers.channelId} = ${channelId} and ${channelMembers.businessId} = ${subject.businessId})`;

export async function getChannelReadAccess(
  db: Database,
  subject: ChannelSubject,
  channelId: string,
): Promise<{ createdBy: string; maxSeq: number } | undefined> {
  const [channel] = await db
    .select({
      createdBy: channels.createdBy,
      maxSeq:
        sql<number>`coalesce((select max(m.seq) from ${channelMessages} m where m.channel_id = ${channelId}), 0)`.mapWith(
          Number,
        ),
    })
    .from(channels)
    .where(and(eq(channels.id, channelId), readCondition(subject, channelId)))
    .limit(1);
  return channel;
}

export function listChannelActiveRuns(
  tx: DbHandle,
  channelId: string,
  filter: { initiatedBy?: string; agentId?: string },
): Promise<ChannelActiveRunRow[]> {
  const { id, agentId, status, initiatedBy, startedAt } = agentRuns;
  return tx
    .select({ id, agentId, status, initiatedBy, startedAt })
    .from(agentRuns)
    .where(
      whereAll(
        eq(agentRuns.channelId, channelId),
        eqIf(agentRuns.initiatedBy, filter.initiatedBy),
        eqIf(agentRuns.agentId, filter.agentId),
        inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
    .orderBy(asc(agentRuns.createdAt), asc(agentRuns.id));
}

export function listChannels(
  db: Database,
  subject: ChannelSubject,
  options: { cursor?: string | undefined; limit: number },
) {
  const last = db
    .select({
      id: channelMessages.id,
      seq: channelMessages.seq,
      kind: channelMessages.kind,
      body: sql<string>`left(${channelMessages.body}, 200)`.as('body'),
      authorBusinessId: channelMessages.authorBusinessId,
      agentId: channelMessages.agentId,
      createdAt: channelMessages.createdAt,
    })
    .from(channelMessages)
    .where(eq(channelMessages.channelId, channels.id))
    .orderBy(desc(channelMessages.seq))
    .limit(1)
    .as('last_message');

  return keysetPage(db, {
    table: channels,
    column: channels.updatedAt,
    direction: 'desc',
    cursor: options.cursor,
    limit: options.limit,
    cursorKind: 'timestamp',
    stripCursorValue: true,
    where: [
      sql`exists (select 1 from ${channelMembers} where ${channelMembers.channelId} = ${channels.id} and ${channelMembers.businessId} = ${subject.businessId})`,
    ],
    load: async ({ where, limit }) => {
      const rows = await db
        .select({
          ...getTableColumns(channels),
          cursorValue: cursorValueSql(channels.updatedAt),
          role: channelMembers.role,
          lastReadSeq: channelMembers.lastReadSeq,
          unreadCount: sql<number>`(select count(*)::int from ${channelMessages} m where m.channel_id = ${sql.raw('"channels"."id"')} and m.seq > coalesce(${channelMembers.lastReadSeq}, 0) and m.author_business_id is distinct from ${subject.businessId})`,
          memberCount:
            sql<number>`(select count(*)::int from ${channelMembers} cm where cm.channel_id = ${sql.raw('"channels"."id"')})`.mapWith(
              Number,
            ),
          agentCount:
            sql<number>`(select count(*)::int from ${channelAgentBindings} cab where cab.channel_id = ${sql.raw('"channels"."id"')})`.mapWith(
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
        .from(channels)
        .leftJoin(
          channelMembers,
          and(
            eq(channelMembers.channelId, channels.id),
            eq(channelMembers.businessId, subject.businessId),
          ),
        )
        .leftJoinLateral(last, sql`true`)
        .where(where)
        .orderBy(desc(channels.updatedAt), desc(channels.id))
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
