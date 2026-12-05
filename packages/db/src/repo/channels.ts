import { fail, messageText } from '@agentport/core';
import {
  ACTIVE_RUN_STATUSES,
  CHANNEL_MAX_WAKE_AGENTS,
  type ChannelMessage,
  type ChannelRole,
  isActiveRunStatus,
  type MessageAttachment,
} from '@agentport/shared';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { activeAgentWhere } from './agents.js';
import * as C from './crud.js';
import { type CursorPage, cursorValueSql, keysetPage, type LoadArgs } from './crud.js';
import { applyApprovalDecision, lockRunForApproval, type RecheckApproval } from './runs.js';

const {
  agentRuns: ar,
  agents: ag,
  approvalRequests: apr,
  authUsers: au,
  channelAgentBindings: cab,
  channelMembers: cm,
  channelMessages: chm,
  channels: ch,
  channelWakes: cw,
  messages: msg,
  servers: sv,
} = S;

export type ChannelRow = typeof ch.$inferSelect;
export type ChannelMemberRow = typeof cm.$inferSelect & {
  name: string | null;
  image: string | null;
};
export type ChannelAgentBindingRow = typeof cab.$inferSelect;
export type ChannelMessageRow = typeof chm.$inferSelect;
export type ChannelWakeRow = typeof cw.$inferSelect;
export type ControlRun = Pick<
  typeof ar.$inferSelect,
  'id' | 'agentId' | 'status' | 'initiatedBy' | 'startedAt'
>;

export type ChannelListItemRow = ChannelRow & {
  role: ChannelRole | null;
  lastReadSeq: number;
  unreadCount: number;
  memberCount: number;
  agentCount: number;
  lastMessage: {
    id: string;
    seq: number;
    kind: ChannelMessageRow['kind'];
    body: string;
    authorBusinessId: string | null;
    agentId: string | null;
    createdAt: Date;
  } | null;
};

export type ChannelDetail = {
  channel: ChannelRow;
  members: ChannelMemberRow[];
  agentBindings: ChannelAgentBindingRow[];
};

export type ChannelApprovalItem = {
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
};

type Subject = { businessId: string };
type NotFound = { kind: 'not_found'; target: 'channel' | 'member' | 'account' | 'agent' | 'run' };
const runCols = C.pickCols(ar, 'id', 'agentId', 'status', 'initiatedBy', 'startedAt');

export const toChannelMessage = (r: ChannelMessageRow): ChannelMessage => ({
  ...r,
  attachments: r.attachments ?? [],
  createdAt: r.createdAt.toISOString(),
});

export const allows = (role: ChannelRole | null, action: 'read' | 'post' | 'manage') =>
  role !== null &&
  (action === 'read' ||
    (action === 'post' ? role !== 'viewer' : role === 'owner' || role === 'admin'));

export const channelMemberRole = async (
  db: DbHandle,
  channelId: string,
  businessId: string,
): Promise<ChannelRole | null> =>
  (await C.getOne(db, cm, eq(cm.channelId, channelId), eq(cm.businessId, businessId)))?.role ??
  null;

export { getRunChannelAccess, markChannelWakeEnqueued } from './crud.js';

export async function listChannelApproverBusinessIds(db: DbHandle, channelId: string) {
  return (
    await db
      .select({ businessId: cm.businessId })
      .from(cm)
      .where(and(eq(cm.channelId, channelId), inArray(cm.role, ['owner', 'admin'])))
  ).map((r) => r.businessId);
}

export const lockChannelRow = (tx: DbHandle, channelId: string) =>
  C.forUpd(tx, ch, eq(ch.id, channelId));

function activeRuns(db: DbHandle, channelId: string, extra?: SQL) {
  return db
    .select(runCols)
    .from(ar)
    .where(and(eq(ar.channelId, channelId), inArray(ar.status, [...ACTIVE_RUN_STATUSES]), extra))
    .orderBy(asc(ar.createdAt), asc(ar.id));
}

function withChannelManage<T>(
  db: DbHandle,
  subject: Subject,
  channelId: string,
  body: (tx: Transaction, role: ChannelRole) => Promise<T>,
) {
  return db.transaction(async (tx) => {
    if (!(await lockChannelRow(tx, channelId)))
      return { kind: 'not_found' as const, target: 'channel' as const };
    const role = await channelMemberRole(tx, channelId, subject.businessId);
    if (role === null) return { kind: 'not_found' as const, target: 'channel' as const };
    if (!allows(role, 'manage'))
      return { kind: 'forbidden' as const, reason: 'channel_role' as const };
    return body(tx, role);
  });
}

// ── Channels & Members & Agent bindings ───────────────────────────────────────

export async function listChannels(
  db: Database,
  subject: Subject,
  o: { cursor?: string | undefined; limit: number },
): Promise<CursorPage<ChannelListItemRow> | null> {
  const last = db
    .select({
      id: chm.id,
      seq: chm.seq,
      kind: chm.kind,
      body: sql<string>`left(${chm.body}, 200)`.as('body'),
      authorBusinessId: chm.authorBusinessId,
      agentId: chm.agentId,
      createdAt: chm.createdAt,
    })
    .from(chm)
    .where(eq(chm.channelId, ch.id))
    .orderBy(desc(chm.seq))
    .limit(1)
    .as('last_message');
  const membership = sql`exists (select 1 from ${cm} where ${cm.channelId} = ${ch.id} and ${cm.businessId} = ${subject.businessId})`;
  const page = await keysetPage(db, {
    table: ch,
    column: ch.updatedAt,
    direction: 'desc',
    cursor: o.cursor,
    limit: o.limit,
    valueCursor: (r) => r.cursorValue,
    cursorKind: 'timestamp',
    where: [membership],
    load: async ({ where, limit }: LoadArgs) =>
      (
        await db
          .select({
            ...getTableColumns(ch),
            cursorValue: cursorValueSql(ch.updatedAt),
            role: cm.role,
            lastReadSeq: cm.lastReadSeq,
            unreadCount: sql<number>`(select count(*)::int from ${chm} m where m.channel_id = ${sql.raw('"channels"."id"')} and m.seq > coalesce(${cm.lastReadSeq}, 0) and m.author_business_id is distinct from ${subject.businessId})`,
            memberCount:
              sql<number>`(select count(*)::int from ${cm} x where x.channel_id = ${sql.raw('"channels"."id"')})`.mapWith(
                Number,
              ),
            agentCount:
              sql<number>`(select count(*)::int from ${cab} x where x.channel_id = ${sql.raw('"channels"."id"')})`.mapWith(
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
          .from(ch)
          .leftJoin(cm, and(eq(cm.channelId, ch.id), eq(cm.businessId, subject.businessId)))
          .leftJoinLateral(last, sql`true`)
          .where(where)
          .orderBy(desc(ch.updatedAt), desc(ch.id))
          .limit(limit)
      ).map(
        ({
          lastId,
          lastSeq,
          lastKind,
          lastBody,
          lastAuthorBusinessId,
          lastAgentId,
          lastCreatedAt,
          ...r
        }) => ({
          ...r,
          lastReadSeq: r.lastReadSeq ?? 0,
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
                  createdAt: lastCreatedAt ?? r.createdAt,
                },
        }),
      ),
  });
  return (
    page && { items: page.items.map(({ cursorValue: _, ...r }) => r), nextCursor: page.nextCursor }
  );
}

export const createChannel = (
  db: DbHandle,
  i: { id: string; name: string; description: string | null; createdBy: string },
) =>
  db.transaction(async (tx) => {
    const channel = await C.insertOne(tx, ch, i);
    await tx.insert(cm).values({ channelId: channel.id, businessId: i.createdBy, role: 'owner' });
    return channel;
  });

export async function getChannelDetail(
  db: Database,
  subject: Subject,
  channelId: string,
): Promise<ChannelDetail | NotFound> {
  const channel = await C.getById(db, ch, channelId);
  if (!channel || (await channelMemberRole(db, channelId, subject.businessId)) === null)
    return { kind: 'not_found', target: 'channel' };
  const [members, agentBindings] = await Promise.all([
    db
      .select({ ...getTableColumns(cm), name: au.name, image: au.image })
      .from(cm)
      .leftJoin(au, eq(au.businessId, cm.businessId))
      .where(eq(cm.channelId, channelId))
      .orderBy(asc(cm.createdAt), asc(cm.businessId)),
    C.listRows(db, cab, {
      where: [eq(cab.channelId, channelId)],
      orderBy: [asc(cab.createdAt), asc(cab.agentId)],
    }),
  ]);
  return { channel, members, agentBindings };
}

export const updateChannel = (
  db: Database,
  subject: Subject,
  channelId: string,
  patch: { name?: string | undefined; description?: string | null | undefined },
) =>
  withChannelManage(db, subject, channelId, async (tx) => {
    const channel = await C.updateById(
      tx,
      ch,
      channelId,
      C.patchFields(patch, { updatedAt: new Date() }),
    );
    if (!channel) throw new Error('channel update returned no row');
    return { kind: 'ok' as const, channel };
  });

export const addMember = (
  db: Database,
  subject: Subject,
  channelId: string,
  i: { businessId: string; role: ChannelRole },
) =>
  withChannelManage(db, subject, channelId, async (tx, role) => {
    if (i.role === 'owner' && role !== 'owner')
      return { kind: 'forbidden' as const, reason: 'owner_only' as const };
    const account = await C.getOne(tx, au, eq(au.businessId, i.businessId));
    if (!account) return { kind: 'not_found' as const, target: 'account' as const };
    if (account.disabled)
      return { kind: 'forbidden' as const, reason: 'account_disabled' as const };
    if ((await channelMemberRole(tx, channelId, i.businessId)) !== null)
      return { kind: 'conflict' as const, reason: 'member_exists' as const };
    const member = await C.insertOne(tx, cm, { channelId, businessId: i.businessId, role: i.role });
    return { kind: 'ok' as const, member: { ...member, name: account.name, image: account.image } };
  });

export const updateMemberRole = (
  db: Database,
  subject: Subject,
  channelId: string,
  businessId: string,
  role: ChannelRole,
) =>
  withChannelManage(db, subject, channelId, async (tx, callerRole) => {
    const targetRole = await channelMemberRole(tx, channelId, businessId);
    if (targetRole === null) return { kind: 'not_found' as const, target: 'member' as const };
    if (callerRole !== 'owner' && (targetRole === 'owner' || role === 'owner'))
      return { kind: 'forbidden' as const, reason: 'owner_only' as const };
    if (
      targetRole === 'owner' &&
      role !== 'owner' &&
      (await C.countWhere(tx, cm, eq(cm.channelId, channelId), eq(cm.role, 'owner'))) <= 1
    )
      return { kind: 'conflict' as const, reason: 'last_owner' as const };
    const member = await C.updateOne(
      tx,
      cm,
      { role },
      eq(cm.channelId, channelId),
      eq(cm.businessId, businessId),
    );
    if (!member) throw new Error('channel member update returned no row');
    const account = await C.getOne(tx, au, eq(au.businessId, businessId));
    return {
      kind: 'ok' as const,
      member: { ...member, name: account?.name ?? null, image: account?.image ?? null },
    };
  });

export const removeMember = (
  db: Database,
  subject: Subject,
  channelId: string,
  businessId: string,
) =>
  withChannelManage(db, subject, channelId, async (tx, role) => {
    const targetRole = await channelMemberRole(tx, channelId, businessId);
    if (targetRole === null) return { kind: 'not_found' as const, target: 'member' as const };
    if (targetRole === 'owner' && role !== 'owner')
      return { kind: 'forbidden' as const, reason: 'owner_only' as const };
    if (
      targetRole === 'owner' &&
      (await C.countWhere(tx, cm, eq(cm.channelId, channelId), eq(cm.role, 'owner'))) <= 1
    )
      return { kind: 'conflict' as const, reason: 'last_owner' as const };
    await tx.delete(cm).where(and(eq(cm.channelId, channelId), eq(cm.businessId, businessId)));
    return {
      kind: 'ok' as const,
      runs: await activeRuns(tx, channelId, eq(ar.initiatedBy, businessId)),
    };
  });

export async function getChannelManageAccess(db: Database, subject: Subject, channelId: string) {
  const [r] = await db
    .select({ role: cm.role })
    .from(ch)
    .leftJoin(cm, and(eq(cm.channelId, ch.id), eq(cm.businessId, subject.businessId)))
    .where(eq(ch.id, channelId))
    .limit(1);
  if (!r || r.role === null) return { kind: 'not_found' as const, target: 'channel' as const };
  return allows(r.role, 'manage')
    ? { kind: 'ok' as const }
    : { kind: 'forbidden' as const, reason: 'channel_role' as const };
}

export const addAgentBinding = (
  db: DbHandle,
  subject: Subject,
  channelId: string,
  i: { agentId: string; autoWakeOnAll: boolean },
) =>
  withChannelManage(db, subject, channelId, async (tx) => {
    if (!(await C.existsWhere(tx, ag, eq(ag.id, i.agentId))))
      return { kind: 'not_found' as const, target: 'agent' as const };
    if (await C.existsWhere(tx, cab, eq(cab.channelId, channelId), eq(cab.agentId, i.agentId)))
      return { kind: 'conflict' as const, reason: 'binding_exists' as const };
    return {
      kind: 'ok' as const,
      binding: await C.insertOne(tx, cab, {
        channelId,
        agentId: i.agentId,
        autoWakeOnAll: i.autoWakeOnAll,
        addedBy: subject.businessId,
      }),
    };
  });

export const updateAgentBinding = (
  db: Database,
  subject: Subject,
  channelId: string,
  agentId: string,
  i: { autoWakeOnAll: boolean },
) =>
  withChannelManage(db, subject, channelId, async (tx) => {
    const binding = await C.updateOne(
      tx,
      cab,
      { autoWakeOnAll: i.autoWakeOnAll },
      eq(cab.channelId, channelId),
      eq(cab.agentId, agentId),
    );
    return binding
      ? { kind: 'ok' as const, binding }
      : { kind: 'not_found' as const, target: 'agent' as const };
  });

export const removeAgentBinding = (
  db: Database,
  subject: Subject,
  channelId: string,
  agentId: string,
) =>
  withChannelManage(db, subject, channelId, async (tx) => {
    if (!(await C.deleteWhere(tx, cab, eq(cab.channelId, channelId), eq(cab.agentId, agentId))))
      return { kind: 'not_found' as const, target: 'agent' as const };
    return { kind: 'ok' as const, runs: await activeRuns(tx, channelId, eq(ar.agentId, agentId)) };
  });

// ── Channel messages & read cursor ────────────────────────────────────────────

const readCond = (businessId: string, channelId: string) =>
  sql`exists (select 1 from ${cm} where ${cm.channelId} = ${channelId} and ${cm.businessId} = ${businessId})`;

export async function getChannelReadAccess(db: Database, subject: Subject, channelId: string) {
  const [row] = await db
    .select({
      createdBy: ch.createdBy,
      maxSeq:
        sql<number>`coalesce((select max(m.seq) from ${chm} m where m.channel_id = ${channelId}), 0)`.mapWith(
          Number,
        ),
    })
    .from(ch)
    .where(and(eq(ch.id, channelId), readCond(subject.businessId, channelId)))
    .limit(1);
  return row;
}

export async function listMessages(
  db: Database,
  subject: Subject,
  channelId: string,
  o: { after?: number; before?: number; limit: number },
) {
  const channel = await getChannelReadAccess(db, subject, channelId);
  if (!channel) return { kind: 'not_found' as const, target: 'channel' as const };
  const rows = await C.listRows(db, chm, {
    where: [
      eq(chm.channelId, channelId),
      o.before === undefined ? gt(chm.seq, o.after ?? 0) : lt(chm.seq, o.before),
      readCond(subject.businessId, channelId),
    ],
    orderBy: [o.before === undefined ? asc(chm.seq) : desc(chm.seq)],
    limit: o.limit,
  });
  const items = o.before === undefined ? rows : rows.reverse();
  if (items.length === 0 && !(await getChannelReadAccess(db, subject, channelId)))
    return { kind: 'not_found' as const, target: 'channel' as const };
  return { kind: 'ok' as const, items, ...channel };
}

export const getMessageForMember = (
  db: Database,
  businessId: string,
  channelId: string,
  messageId: string,
) =>
  C.getOne(
    db,
    chm,
    eq(chm.id, messageId),
    eq(chm.channelId, channelId),
    readCond(businessId, channelId),
  );

async function resolveWakeAgents(
  tx: DbHandle,
  channelId: string,
  i: { mentions?: string[]; mentionAll?: boolean },
) {
  const wake = new Set<string>();
  const queryBound = (extra: SQL) =>
    tx
      .select({ agentId: cab.agentId })
      .from(cab)
      .innerJoin(ag, eq(ag.id, cab.agentId))
      .where(
        and(
          eq(cab.channelId, channelId),
          eq(cab.status, 'active'),
          eq(ag.enabled, true),
          activeAgentWhere,
          extra,
        ),
      );
  const explicit = [...new Set(i.mentions ?? [])];
  if (explicit.length > 0) {
    const rows = await queryBound(inArray(cab.agentId, explicit));
    if (rows.length !== explicit.length) return null;
    for (const r of rows) wake.add(r.agentId);
  }
  if (i.mentionAll)
    for (const r of await queryBound(eq(cab.autoWakeOnAll, true))) wake.add(r.agentId);
  return [...wake];
}

export const postMessage = (
  db: DbHandle,
  subject: Subject,
  channelId: string,
  i: {
    id: string;
    body: string;
    clientMessageId?: string;
    mentions?: string[];
    mentionAll?: boolean;
    attachments?: MessageAttachment[];
  },
) =>
  db.transaction(async (tx) => {
    const channel = await lockChannelRow(tx, channelId);
    if (!channel) return { kind: 'not_found' as const, target: 'channel' as const };
    const role = await channelMemberRole(tx, channelId, subject.businessId);
    if (role === null) return { kind: 'not_found' as const, target: 'channel' as const };
    if (!allows(role, 'post'))
      return { kind: 'forbidden' as const, reason: 'channel_role' as const };
    if (channel.archivedAt !== null) fail('CONFLICT', '频道已关闭，不能发送消息');
    if (i.clientMessageId !== undefined) {
      const replayed = await C.getOne(
        tx,
        chm,
        eq(chm.channelId, channelId),
        eq(chm.clientMessageId, i.clientMessageId),
      );
      if (replayed)
        return {
          kind: 'ok' as const,
          message: replayed,
          duplicate: true,
          wakeAgentIds: [] as string[],
        };
    }
    let wakeAgentIds: string[] = [];
    if ((i.mentions?.length ?? 0) > 0 || i.mentionAll) {
      const resolved = await resolveWakeAgents(tx, channelId, i);
      if (resolved === null) return { kind: 'invalid_mentions' as const };
      if (resolved.length > CHANNEL_MAX_WAKE_AGENTS) return { kind: 'too_many_wakes' as const };
      wakeAgentIds = resolved;
    }
    const inserted = await C.insertIgnore(tx, chm, {
      id: i.id,
      channelId,
      kind: 'human',
      authorBusinessId: subject.businessId,
      body: i.body,
      clientMessageId: i.clientMessageId ?? null,
      ...(i.attachments !== undefined ? { attachments: i.attachments } : {}),
    });
    if (inserted) {
      await tx.update(ch).set({ updatedAt: new Date() }).where(eq(ch.id, channelId));
      await createChannelWakes(tx, {
        channelId,
        channelMessageId: inserted.id,
        agentIds: wakeAgentIds,
      });
      return { kind: 'ok' as const, message: inserted, duplicate: false, wakeAgentIds };
    }
    if (i.clientMessageId === undefined) throw new Error('channel message insert returned no row');
    const existing = await C.getOne(
      tx,
      chm,
      eq(chm.channelId, channelId),
      eq(chm.clientMessageId, i.clientMessageId),
    );
    if (!existing) throw new Error('channel message conflict without existing row');
    return {
      kind: 'ok' as const,
      message: existing,
      duplicate: true,
      wakeAgentIds: [] as string[],
    };
  });

export const postSystemMessage = (
  db: DbHandle,
  i: { channelId: string; agentId: string; body: string; runId?: string; allowArchived?: boolean },
) =>
  db.transaction(async (tx) => {
    const channel = await lockChannelRow(tx, i.channelId);
    if (!channel) fail('NOT_FOUND', '频道不存在，可能已被删除');
    if (channel.archivedAt !== null && !i.allowArchived) return null;
    if (
      i.runId !== undefined &&
      (await C.existsWhere(
        tx,
        chm,
        eq(chm.channelId, i.channelId),
        eq(chm.runId, i.runId),
        eq(chm.kind, 'system'),
      ))
    )
      return null;
    const inserted = await C.insertOne(tx, chm, {
      id: newId('channelMessage'),
      channelId: i.channelId,
      kind: 'system',
      agentId: i.agentId,
      runId: i.runId ?? null,
      body: i.body,
    });
    await tx.update(ch).set({ updatedAt: new Date() }).where(eq(ch.id, i.channelId));
    return inserted;
  });

export const markRead = (db: Database, subject: Subject, channelId: string, seq: number) =>
  db.transaction(async (tx) => {
    if (!(await C.existsWhere(tx, ch, eq(ch.id, channelId))))
      return { kind: 'not_found' as const, target: 'channel' as const };
    if ((await channelMemberRole(tx, channelId, subject.businessId)) === null)
      return { kind: 'not_found' as const, target: 'channel' as const };
    const [latest] = await tx
      .select({ max: sql<string | number | null>`max(${chm.seq})` })
      .from(chm)
      .where(eq(chm.channelId, channelId));
    const target = Math.min(seq, Number(latest?.max ?? 0));
    const [updated] = await tx
      .update(cm)
      .set({ lastReadSeq: sql`greatest(${cm.lastReadSeq}, ${target})` })
      .where(and(eq(cm.channelId, channelId), eq(cm.businessId, subject.businessId)))
      .returning({ lastReadSeq: cm.lastReadSeq });
    return updated
      ? { kind: 'ok' as const, lastReadSeq: updated.lastReadSeq }
      : { kind: 'not_found' as const, target: 'channel' as const };
  });

// ── Channel control ───────────────────────────────────────────────────────────

export async function listActiveRuns(db: Database, businessId: string, channelId: string) {
  if ((await channelMemberRole(db, channelId, businessId)) === null)
    return { kind: 'not_found' as const, target: 'channel' as const };
  return { kind: 'ok' as const, runs: await activeRuns(db, channelId) };
}

export const stopRun = (db: Database, businessId: string, channelId: string, runId: string) =>
  db.transaction(async (tx) => {
    if (!(await lockChannelRow(tx, channelId)))
      return { kind: 'not_found' as const, target: 'channel' as const };
    const role = await channelMemberRole(tx, channelId, businessId);
    if (role === null) return { kind: 'not_found' as const, target: 'channel' as const };
    if (!allows(role, 'post'))
      return { kind: 'forbidden' as const, reason: 'channel_role' as const };
    const [run] = await tx
      .select(runCols)
      .from(ar)
      .where(and(eq(ar.id, runId), eq(ar.channelId, channelId)))
      .for('update');
    if (!run) return { kind: 'not_found' as const, target: 'run' as const };
    if (role === 'member' && run.initiatedBy !== businessId)
      return { kind: 'forbidden' as const, reason: 'run_owner' as const };
    return { kind: 'ok' as const, run };
  });

export const disconnectAgent = (
  db: Database,
  businessId: string,
  channelId: string,
  agentId: string,
) =>
  withChannelManage(db, { businessId }, channelId, async (tx) => {
    if (!(await C.forUpd(tx, cab, eq(cab.channelId, channelId), eq(cab.agentId, agentId))))
      return { kind: 'not_found' as const, target: 'agent' as const };
    const runs = await activeRuns(tx, channelId, eq(ar.agentId, agentId));
    await tx
      .update(cab)
      .set({ status: 'disconnected' })
      .where(and(eq(cab.channelId, channelId), eq(cab.agentId, agentId)));
    return { kind: 'ok' as const, runs };
  });

export const closeChannel = (db: Database, businessId: string, channelId: string) =>
  db.transaction(async (tx) => {
    const channel = await lockChannelRow(tx, channelId);
    if (!channel) return { kind: 'not_found' as const, target: 'channel' as const };
    const role = await channelMemberRole(tx, channelId, businessId);
    if (role === null) return { kind: 'not_found' as const, target: 'channel' as const };
    if (role !== 'owner') return { kind: 'forbidden' as const, reason: 'owner_only' as const };
    const archivedAt = channel.archivedAt ?? new Date();
    if (channel.archivedAt === null)
      await tx.update(ch).set({ archivedAt, updatedAt: new Date() }).where(eq(ch.id, channelId));
    return { kind: 'ok' as const, archivedAt, runs: await activeRuns(tx, channelId) };
  });

export async function getChannelRunForMember(
  db: Database,
  businessId: string,
  channelId: string,
  runId: string,
) {
  const [row] = await db
    .select({ role: cm.role, run: ar })
    .from(ar)
    .innerJoin(cm, and(eq(cm.channelId, ar.channelId), eq(cm.businessId, businessId)))
    .where(and(eq(ar.id, runId), eq(ar.channelId, channelId)))
    .limit(1);
  return row;
}

// ── Channel approvals ─────────────────────────────────────────────────────────

export async function listChannelApprovals(
  db: Database,
  i: { channelId: string; businessId: string },
) {
  if ((await channelMemberRole(db, i.channelId, i.businessId)) === null)
    return { kind: 'not_found' as const };
  const rows = await db
    .select({
      ...C.pickCols(
        apr,
        'id',
        'channelId',
        'runId',
        'serverId',
        'toolName',
        'argumentsSummary',
        'createdAt',
        'approvedAt',
        'deniedAt',
        'expiresAt',
      ),
      serverName: sv.name,
    })
    .from(apr)
    .innerJoin(ar, eq(ar.id, apr.runId))
    .leftJoin(sv, eq(sv.id, apr.serverId))
    .where(
      and(
        eq(apr.channelId, i.channelId),
        eq(ar.channelId, i.channelId),
        inArray(ar.status, [...ACTIVE_RUN_STATUSES]),
        isNull(apr.approvedAt),
        isNull(apr.deniedAt),
        isNull(apr.supersededAt),
        isNotNull(apr.decisionHash),
        or(isNull(apr.expiresAt), gt(apr.expiresAt, new Date())),
      ),
    )
    .orderBy(asc(apr.createdAt), asc(apr.id));
  return {
    kind: 'ok' as const,
    items: rows.flatMap((r): ChannelApprovalItem[] =>
      r.channelId && r.runId ? [{ ...r, channelId: r.channelId, runId: r.runId }] : [],
    ),
  };
}

function decideChannelApproval(
  db: Database,
  i: { channelId: string; approvalId: string; businessId: string },
  decision: 'approve' | 'deny',
  recheck: RecheckApproval,
) {
  return db.transaction(async (tx) => {
    const role = await channelMemberRole(tx, i.channelId, i.businessId);
    if (role === null) return { kind: 'not_found' as const };
    if (!allows(role, 'post'))
      return { kind: 'forbidden' as const, reason: 'channel_role' as const };
    const [approval] = await tx
      .select({
        ...C.pickCols(
          apr,
          'runId',
          'serverId',
          'toolName',
          'argumentsSummary',
          'decisionHash',
          'supersededAt',
          'createdAt',
          'approvedAt',
          'deniedAt',
          'expiresAt',
        ),
        serverName: sv.name,
      })
      .from(apr)
      .leftJoin(sv, eq(sv.id, apr.serverId))
      .where(and(eq(apr.id, i.approvalId), eq(apr.channelId, i.channelId)))
      .limit(1);
    if (!approval || approval.runId === null) return { kind: 'not_found' as const };
    const run = await lockRunForApproval(tx, approval.runId);
    if (!run || run.channelId !== i.channelId) return { kind: 'not_found' as const };
    if (role === 'member' && run.initiatedBy !== i.businessId)
      return { kind: 'forbidden' as const, reason: 'channel_role' as const };
    if (!isActiveRunStatus(run.status))
      return { kind: 'conflict' as const, reason: 'run_inactive' as const };
    if (approval.approvedAt !== null || approval.deniedAt !== null)
      return { kind: 'conflict' as const, reason: 'decided' as const };
    if (approval.expiresAt !== null && approval.expiresAt.getTime() <= Date.now())
      return { kind: 'conflict' as const, reason: 'expired' as const };
    const res = await applyApprovalDecision(
      tx,
      {
        approvalId: i.approvalId,
        runId: approval.runId,
        serverId: approval.serverId,
        toolName: approval.toolName,
        decisionHash: approval.decisionHash,
        supersededAt: approval.supersededAt,
        decision,
        businessId: i.businessId,
        scopeWhere: eq(apr.channelId, i.channelId),
      },
      recheck,
    );
    if (res.kind === 'decision_changed')
      return { kind: 'conflict' as const, reason: 'decision_changed' as const };
    if (res.kind !== 'ok') return { kind: 'conflict' as const, reason: 'decided' as const };
    const d = res.approval;
    const decidedBy = decision === 'approve' ? d.approvedByBusinessId : d.deniedByBusinessId;
    if (d.runId === null || decidedBy == null)
      return { kind: 'conflict' as const, reason: 'decided' as const };
    return {
      kind: 'ok' as const,
      approval: {
        id: d.id,
        channelId: d.channelId ?? i.channelId,
        runId: d.runId,
        serverId: d.serverId,
        serverName: approval.serverName,
        toolName: d.toolName,
        argumentsSummary: d.argumentsSummary,
        createdAt: d.createdAt,
        approvedAt: d.approvedAt,
        deniedAt: d.deniedAt,
        expiresAt: d.expiresAt,
      },
      decidedBy,
    };
  });
}

export async function approveChannelApproval(
  db: Database,
  i: { channelId: string; approvalId: string; businessId: string },
  recheck: RecheckApproval,
) {
  const r = await decideChannelApproval(db, i, 'approve', recheck);
  return r.kind === 'ok'
    ? { kind: 'ok' as const, approval: { ...r.approval, approvedByBusinessId: r.decidedBy } }
    : r;
}

export async function denyChannelApproval(
  db: Database,
  i: { channelId: string; approvalId: string; businessId: string },
  recheck: RecheckApproval,
) {
  const r = await decideChannelApproval(db, i, 'deny', recheck);
  return r.kind === 'ok'
    ? { kind: 'ok' as const, approval: { ...r.approval, deniedByBusinessId: r.decidedBy } }
    : r;
}

// ── Channel wakes ─────────────────────────────────────────────────────────────

export async function createChannelWakes(
  tx: DbHandle,
  i: { channelId: string; channelMessageId: string; agentIds: string[] },
) {
  if (i.agentIds.length === 0) return;
  await tx
    .insert(cw)
    .values(
      i.agentIds.map((agentId) => ({
        id: `${i.channelMessageId}:${agentId}`,
        channelId: i.channelId,
        channelMessageId: i.channelMessageId,
        agentId,
      })),
    )
    .onConflictDoNothing();
}

export const claimChannelWakes = (
  db: Database,
  i: { limit: number; minAgeMs: number; leaseMs: number; channelMessageId?: string },
) =>
  db.transaction(async (tx) => {
    const now = new Date();
    const rows = await tx
      .select()
      .from(cw)
      .where(
        and(
          C.optEq(cw.channelMessageId, i.channelMessageId),
          or(
            and(
              eq(cw.status, 'pending'),
              sql`${cw.nextAttemptAt} <= now()`,
              sql`${cw.createdAt} <= now() - make_interval(secs => ${i.minAgeMs}::double precision / 1000)`,
            ),
            and(
              eq(cw.status, 'dispatching'),
              sql`${cw.claimedAt} < now() - make_interval(secs => ${i.leaseMs}::double precision / 1000)`,
            ),
          ),
        ),
      )
      .orderBy(asc(cw.createdAt))
      .limit(i.limit)
      .for('update', { skipLocked: true });
    if (rows.length === 0) return [];
    return tx
      .update(cw)
      .set({
        status: 'dispatching',
        claimedAt: now,
        attempts: sql`${cw.attempts} + 1`,
        updatedAt: now,
      })
      .where(
        inArray(
          cw.id,
          rows.map((r) => r.id),
        ),
      )
      .returning();
  });

const updateWake = (
  db: DbHandle,
  id: string,
  claimedAt: Date,
  patch: Partial<typeof cw.$inferInsert>,
) =>
  C.updateExists(
    db,
    cw,
    { ...patch, updatedAt: new Date() },
    eq(cw.id, id),
    eq(cw.status, 'dispatching'),
    eq(cw.claimedAt, claimedAt),
  );

export const markChannelWakeSkipped = (db: DbHandle, i: { id: string; claimedAt: Date }) =>
  updateWake(db, i.id, i.claimedAt, { status: 'skipped' });
export const markChannelWakeFailed = (
  db: DbHandle,
  i: { id: string; claimedAt: Date; lastError?: string },
) => updateWake(db, i.id, i.claimedAt, { status: 'failed', lastError: i.lastError ?? null });
export const markChannelWakeRetry = (
  db: DbHandle,
  i: { id: string; claimedAt: Date; lastError: string; nextAttemptAt: Date },
) =>
  updateWake(db, i.id, i.claimedAt, {
    status: 'pending',
    claimedAt: null,
    lastError: i.lastError,
    nextAttemptAt: i.nextAttemptAt,
  });

export async function findChannelRunByTrigger(
  db: Database,
  i: { channelId: string; channelMessageId: string; agentId: string },
) {
  const [r] = await db
    .select({
      id: ar.id,
      status: ar.status,
      conversationId: ar.conversationId,
      content: msg.content,
    })
    .from(ar)
    .leftJoin(msg, and(eq(msg.runId, ar.id), eq(msg.role, 'user')))
    .where(
      and(
        eq(ar.channelId, i.channelId),
        eq(ar.channelTriggerMessageId, i.channelMessageId),
        eq(ar.agentId, i.agentId),
      ),
    )
    .limit(1);
  if (!r) return null;
  const { content, ...rest } = r;
  return { ...rest, prompt: messageText(content) ?? '' };
}

export const getChannelWakeBindingStatus = async (
  db: Database,
  i: { channelId: string; agentId: string },
) =>
  C.first(
    await db
      .select({ status: cab.status, conversationId: cab.conversationId })
      .from(cab)
      .where(and(eq(cab.channelId, i.channelId), eq(cab.agentId, i.agentId)))
      .limit(1),
  );

export async function getChannelWakeMessage(db: Database, channelMessageId: string) {
  const [m] = await db
    .select({
      ...C.pickCols(chm, 'id', 'channelId', 'body', 'authorBusinessId', 'attachments'),
      channelArchivedAt: ch.archivedAt,
    })
    .from(chm)
    .innerJoin(ch, eq(ch.id, chm.channelId))
    .where(eq(chm.id, channelMessageId))
    .limit(1);
  return m ? { ...m, attachments: m.attachments ?? [] } : null;
}

export const findActiveChannelRunForAgent = async (
  db: Database,
  i: { channelId: string; agentId: string },
) =>
  C.first(
    await db
      .select({ id: ar.id, conversationId: ar.conversationId, status: ar.status })
      .from(ar)
      .where(
        and(
          eq(ar.channelId, i.channelId),
          eq(ar.agentId, i.agentId),
          inArray(ar.status, [...ACTIVE_RUN_STATUSES]),
        ),
      )
      .orderBy(asc(ar.createdAt))
      .limit(1),
  );
