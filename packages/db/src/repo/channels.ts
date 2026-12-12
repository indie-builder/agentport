import { fail, messageText } from '@agentport/core';
import * as SH from '@agentport/shared';
import * as D from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { activeAgentWhere } from './agents.js';
import * as C from './crud.js';
import { applyApprovalDecision, lockRunForApproval, type RecheckApproval } from './runs.js';

const { and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, lt, or, sql } = D;
const { channels: ch, channelMembers: cm, channelMessages: chm, channelAgentBindings: cab, channelWakes: cw } = S;
const { agentRuns: ar, agents: ag, approvalRequests: apr, authUsers: au, messages: msg, servers: sv } = S;
const chCrud = C.entityCrud(ch);

export type ChannelAgentBindingRow = typeof cab.$inferSelect;
export type ChannelMessageRow = typeof chm.$inferSelect;
export type ChannelWakeRow = typeof cw.$inferSelect;
export type ControlRun = Pick<typeof ar.$inferSelect, 'id' | 'agentId' | 'status' | 'initiatedBy' | 'startedAt'>;
type AprBase =
  'id' | 'serverId' | 'toolName' | 'argumentsSummary' | 'createdAt' | 'approvedAt' | 'deniedAt' | 'expiresAt';
export type ChannelApprovalItem = Pick<typeof apr.$inferSelect, AprBase> & {
  channelId: string;
  runId: string;
  serverName: string | null;
};

type Subject = { businessId: string };
type WakeClaim = { id: string; claimedAt: Date };
type ChannelAgentKey = { channelId: string; agentId: string };
type ApprovalKey = { channelId: string; approvalId: string; businessId: string };
const runCols = C.pickCols(ar, 'id', 'agentId', 'status', 'initiatedBy', 'startedAt');

const ok = <T extends object>(v: T) => ({ kind: 'ok' as const, ...v });
const nf = <const T extends string>(target: T) => ({ kind: 'not_found' as const, target });
const fb = <const R extends string>(reason: R) => ({ kind: 'forbidden' as const, reason });
const cf = <const R extends string>(reason: R) => ({ kind: 'conflict' as const, reason });

const cmKey = (channelId: string, businessId: string) =>
  and(eq(cm.channelId, channelId), eq(cm.businessId, businessId));
const cabKey = (channelId: string, agentId: string) => and(eq(cab.channelId, channelId), eq(cab.agentId, agentId));
const allows = (role: SH.ChannelRole | null, action: 'read' | 'post' | 'manage') =>
  role !== null &&
  (action === 'read' || (action === 'post' ? role !== 'viewer' : role === 'owner' || role === 'admin'));
const readCond = (businessId: string, channelId: string | D.SQLWrapper) =>
  sql`exists (select 1 from ${cm} where ${cm.channelId} = ${channelId} and ${cm.businessId} = ${businessId})`;
const touchChannel = (tx: Transaction, id: string, extra?: Partial<typeof ch.$inferInsert>) =>
  tx
    .update(ch)
    .set({ ...extra, updatedAt: new Date() })
    .where(eq(ch.id, id));

export const toChannelMessage = (r: ChannelMessageRow): SH.ChannelMessage => ({
  ...r,
  attachments: r.attachments ?? [],
  createdAt: r.createdAt.toISOString(),
});
export const channelMemberRole = async (
  db: DbHandle,
  channelId: string,
  businessId: string,
): Promise<SH.ChannelRole | null> => (await C.val(db, cm, cm.role, cmKey(channelId, businessId))) ?? null;
export { getRunChannelAccess, markChannelWakeEnqueued } from './crud.js';
export const listChannelApproverBusinessIds = (db: DbHandle, channelId: string) =>
  C.pluck(db, cm, cm.businessId, { where: [eq(cm.channelId, channelId), inArray(cm.role, ['owner', 'admin'])] });
export const lockChannelRow = (tx: DbHandle, channelId: string) => C.forUpd(tx, ch, eq(ch.id, channelId));

const activeRuns = (db: DbHandle, channelId: string, extra?: D.SQL) =>
  db
    .select(runCols)
    .from(ar)
    .where(and(eq(ar.channelId, channelId), inArray(ar.status, [...SH.ACTIVE_RUN_STATUSES]), extra))
    .orderBy(...C.orderPair(ar.createdAt, ar.id, 'asc'));

const withChannel = <T>(
  db: DbHandle,
  businessId: string,
  channelId: string,
  action: 'post' | 'manage' | 'owner',
  body: (tx: Transaction, role: SH.ChannelRole, channel: typeof ch.$inferSelect) => Promise<T>,
) =>
  db.transaction(async (tx) => {
    const channel = await lockChannelRow(tx, channelId);
    const role = channel ? await channelMemberRole(tx, channelId, businessId) : null;
    if (!channel || role === null) return nf('channel');
    if (action === 'owner' ? role !== 'owner' : !allows(role, action))
      return fb(action === 'owner' ? 'owner_only' : 'channel_role');
    return body(tx, role, channel);
  });

const manage = <T>(
  db: DbHandle,
  subject: Subject | string,
  channelId: string,
  body: (tx: Transaction, role: SH.ChannelRole) => Promise<T>,
) => withChannel(db, typeof subject === 'string' ? subject : subject.businessId, channelId, 'manage', body);

async function guardTargetMember(
  tx: Transaction,
  channelId: string,
  businessId: string,
  callerRole: SH.ChannelRole,
  nextRole?: SH.ChannelRole,
) {
  const targetRole = await channelMemberRole(tx, channelId, businessId);
  if (targetRole === null) return nf('member');
  if (callerRole !== 'owner' && (targetRole === 'owner' || nextRole === 'owner')) return fb('owner_only');
  const owners =
    targetRole === 'owner' && nextRole !== 'owner'
      ? await C.countWhere(tx, cm, eq(cm.channelId, channelId), eq(cm.role, 'owner'))
      : 2;
  return owners <= 1 ? cf('last_owner') : null;
}

// ── Channels & Members & Agent bindings ───────────────────────────────────────

const LAST_COLS = ['id', 'seq', 'kind', 'authorBusinessId', 'agentId', 'createdAt'] as const;

export function listChannels(db: Database, subject: Subject, o: { cursor?: string | undefined; limit: number }) {
  return C.keysetValuePage(db, {
    table: ch,
    column: ch.updatedAt,
    cursor: o.cursor,
    limit: o.limit,
    where: [readCond(subject.businessId, ch.id)],
    load: async ({ where, limit }) => {
      const page = db.$with('page').as(
        db
          .select({
            ...getTableColumns(ch),
            cursorValue: C.cursorValueSql(ch.updatedAt).as('cursor_value'),
            role: cm.role,
            lastReadSeq: cm.lastReadSeq,
          })
          .from(ch)
          .innerJoin(cm, and(eq(cm.channelId, ch.id), eq(cm.businessId, subject.businessId)))
          .where(where)
          .orderBy(...C.orderPair(ch.updatedAt, ch.id))
          .limit(limit),
      );
      const mc = db.$with('mc').as(
        db
          .select({ channelId: cm.channelId, cnt: sql<number>`count(*)::int`.as('mc_cnt') })
          .from(cm)
          .where(inArray(cm.channelId, db.select({ id: page.id }).from(page)))
          .groupBy(cm.channelId),
      );
      const ac = db.$with('ac').as(
        db
          .select({ channelId: cab.channelId, cnt: sql<number>`count(*)::int`.as('ac_cnt') })
          .from(cab)
          .where(inArray(cab.channelId, db.select({ id: page.id }).from(page)))
          .groupBy(cab.channelId),
      );
      const uc = db.$with('uc').as(
        db
          .select({ channelId: chm.channelId, cnt: sql<number>`count(*)::int`.as('uc_cnt') })
          .from(page)
          .innerJoin(
            chm,
            and(
              eq(chm.channelId, page.id),
              gt(chm.seq, page.lastReadSeq),
              sql`${chm.authorBusinessId} is distinct from ${subject.businessId}`,
            ),
          )
          .groupBy(chm.channelId),
      );
      const last = db
        .select({ ...C.pickCols(chm, ...LAST_COLS), body: sql<string>`left(${chm.body}, 200)`.as('body') })
        .from(chm)
        .where(eq(chm.channelId, page.id))
        .orderBy(desc(chm.seq))
        .limit(1)
        .as('last_message');
      const rows = await db
        .with(page, mc, ac, uc)
        .select({
          ...C.pickCols(page, 'id', 'name', 'createdBy', 'description', 'archivedAt', 'createdAt', 'updatedAt'),
          cursorValue: page.cursorValue,
          role: page.role,
          lastReadSeq: page.lastReadSeq,
          unreadCount: sql<number>`coalesce(${uc.cnt}, 0)::int`,
          memberCount: sql<number>`coalesce(${mc.cnt}, 0)::int`,
          agentCount: sql<number>`coalesce(${ac.cnt}, 0)::int`,
          lastMessage: C.pickCols(last, ...LAST_COLS, 'body'),
        })
        .from(page)
        .leftJoin(mc, eq(mc.channelId, page.id))
        .leftJoin(ac, eq(ac.channelId, page.id))
        .leftJoin(uc, eq(uc.channelId, page.id))
        .leftJoinLateral(last, sql`true`)
        .orderBy(desc(page.updatedAt), desc(page.id));
      return rows.map(({ lastMessage: lm, ...r }) => ({
        ...r,
        lastReadSeq: r.lastReadSeq ?? 0,
        lastMessage:
          lm && lm.id !== null && lm.seq !== null && lm.kind !== null
            ? {
                ...lm,
                id: lm.id,
                seq: lm.seq,
                kind: lm.kind,
                body: lm.body ?? '',
                createdAt: lm.createdAt ?? r.createdAt,
              }
            : null,
      }));
    },
  });
}

export const createChannel = (
  db: DbHandle,
  i: { id: string; name: string; description: string | null; createdBy: string },
) =>
  db.transaction(async (tx) => {
    const channel = await chCrud.insert(tx, i);
    await tx.insert(cm).values({ channelId: channel.id, businessId: i.createdBy, role: 'owner' });
    return channel;
  });

export async function getChannelDetail(db: Database, subject: Subject, channelId: string) {
  const channel = await chCrud.get(db, channelId);
  if (!channel || (await channelMemberRole(db, channelId, subject.businessId)) === null) return nf('channel');
  const [members, agentBindings] = await Promise.all([
    db
      .select({ ...getTableColumns(cm), name: au.name, image: au.image })
      .from(cm)
      .leftJoin(au, eq(au.businessId, cm.businessId))
      .where(eq(cm.channelId, channelId))
      .orderBy(asc(cm.createdAt), asc(cm.businessId)),
    C.listRows(db, cab, { where: [eq(cab.channelId, channelId)], orderBy: [asc(cab.createdAt), asc(cab.agentId)] }),
  ]);
  return { channel, members, agentBindings };
}

export const updateChannel = (
  db: Database,
  subject: Subject,
  channelId: string,
  patch: C.PatchOf<Pick<typeof ch.$inferSelect, 'name' | 'description'>>,
) =>
  manage(db, subject, channelId, async (tx) => {
    const channel = await chCrud.update(tx, channelId, C.patchFields(patch, { updatedAt: new Date() }));
    if (!channel) throw new Error('channel update returned no row');
    return ok({ channel });
  });

export const addMember = (
  db: Database,
  subject: Subject,
  channelId: string,
  i: { businessId: string; role: SH.ChannelRole },
) =>
  manage(db, subject, channelId, async (tx, role) => {
    if (i.role === 'owner' && role !== 'owner') return fb('owner_only');
    const account = await C.getOne(tx, au, eq(au.businessId, i.businessId));
    if (!account) return nf('account');
    if (account.disabled) return fb('account_disabled');
    if ((await channelMemberRole(tx, channelId, i.businessId)) !== null) return cf('member_exists');
    const member = await C.insertOne(tx, cm, { channelId, ...i });
    return ok({ member: { ...member, name: account.name, image: account.image } });
  });

export const updateMemberRole = (
  db: Database,
  subject: Subject,
  channelId: string,
  businessId: string,
  role: SH.ChannelRole,
) =>
  manage(db, subject, channelId, async (tx, callerRole) => {
    const err = await guardTargetMember(tx, channelId, businessId, callerRole, role);
    if (err) return err;
    const member = await C.updateOne(tx, cm, { role }, cmKey(channelId, businessId));
    if (!member) throw new Error('channel member update returned no row');
    const account = await C.getOne(tx, au, eq(au.businessId, businessId));
    return ok({ member: { ...member, name: account?.name ?? null, image: account?.image ?? null } });
  });

export const removeMember = (db: Database, subject: Subject, channelId: string, businessId: string) =>
  manage(db, subject, channelId, async (tx, callerRole) => {
    const err = await guardTargetMember(tx, channelId, businessId, callerRole);
    if (err) return err;
    await tx.delete(cm).where(cmKey(channelId, businessId));
    return ok({ runs: await activeRuns(tx, channelId, eq(ar.initiatedBy, businessId)) });
  });

export async function getChannelManageAccess(db: Database, subject: Subject, channelId: string) {
  const role = await channelMemberRole(db, channelId, subject.businessId);
  return role === null ? nf('channel') : allows(role, 'manage') ? { kind: 'ok' as const } : fb('channel_role');
}

export const addAgentBinding = (
  db: DbHandle,
  subject: Subject,
  channelId: string,
  i: { agentId: string; autoWakeOnAll: boolean },
) =>
  manage(db, subject, channelId, async (tx) => {
    if (!(await C.existsWhere(tx, ag, eq(ag.id, i.agentId)))) return nf('agent');
    if (await C.existsWhere(tx, cab, cabKey(channelId, i.agentId))) return cf('binding_exists');
    return ok({ binding: await C.insertOne(tx, cab, { channelId, ...i, addedBy: subject.businessId }) });
  });

export const updateAgentBinding = (
  db: Database,
  subject: Subject,
  channelId: string,
  agentId: string,
  i: { autoWakeOnAll: boolean },
) =>
  manage(db, subject, channelId, async (tx) => {
    const binding = await C.updateOne(tx, cab, i, cabKey(channelId, agentId));
    return binding ? ok({ binding }) : nf('agent');
  });

export const removeAgentBinding = (db: Database, subject: Subject, channelId: string, agentId: string) =>
  manage(db, subject, channelId, async (tx) => {
    if (!(await C.deleteWhere(tx, cab, cabKey(channelId, agentId)))) return nf('agent');
    return ok({ runs: await activeRuns(tx, channelId, eq(ar.agentId, agentId)) });
  });

// ── Channel messages & read cursor ────────────────────────────────────────────

export async function getChannelReadAccess(db: Database, subject: Subject, channelId: string) {
  const [row] = await db
    .select({
      createdBy: ch.createdBy,
      maxSeq: sql<number>`coalesce((select max(m.seq) from ${chm} m where m.channel_id = ${channelId}), 0)`.mapWith(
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
  if (!channel) return nf('channel');
  const seqCond = o.before === undefined ? gt(chm.seq, o.after ?? 0) : lt(chm.seq, o.before);
  const rows = await C.listRows(db, chm, {
    where: [eq(chm.channelId, channelId), seqCond, readCond(subject.businessId, channelId)],
    orderBy: [o.before === undefined ? asc(chm.seq) : desc(chm.seq)],
    limit: o.limit,
  });
  const items = o.before === undefined ? rows : rows.reverse();
  return items.length === 0 && !(await getChannelReadAccess(db, subject, channelId))
    ? nf('channel')
    : ok({ items, ...channel });
}

export const getMessageForMember = (db: Database, businessId: string, channelId: string, messageId: string) =>
  C.getOne(db, chm, eq(chm.id, messageId), eq(chm.channelId, channelId), readCond(businessId, channelId));

async function resolveWakeAgents(tx: DbHandle, channelId: string, i: { mentions?: string[]; mentionAll?: boolean }) {
  const wake = new Set<string>();
  const queryBound = (extra: D.SQL) =>
    tx
      .select({ agentId: cab.agentId })
      .from(cab)
      .innerJoin(ag, eq(ag.id, cab.agentId))
      .where(
        and(eq(cab.channelId, channelId), eq(cab.status, 'active'), eq(ag.enabled, true), activeAgentWhere, extra),
      );
  const explicit = [...new Set(i.mentions ?? [])];
  if (explicit.length > 0) {
    const rows = await queryBound(inArray(cab.agentId, explicit));
    if (rows.length !== explicit.length) return null;
    for (const r of rows) wake.add(r.agentId);
  }
  if (i.mentionAll) for (const r of await queryBound(eq(cab.autoWakeOnAll, true))) wake.add(r.agentId);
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
    attachments?: SH.MessageAttachment[];
  },
) =>
  withChannel(db, subject.businessId, channelId, 'post', async (tx, _role, channel) => {
    if (channel.archivedAt !== null) fail('CONFLICT', '频道已关闭，不能发送消息');
    const findReplay = () =>
      i.clientMessageId === undefined
        ? null
        : C.getOne(tx, chm, eq(chm.channelId, channelId), eq(chm.clientMessageId, i.clientMessageId));
    const replayed = await findReplay();
    if (replayed) return ok({ message: replayed, duplicate: true, wakeAgentIds: [] as string[] });
    const wakeAgentIds = (i.mentions?.length ?? 0) > 0 || i.mentionAll ? await resolveWakeAgents(tx, channelId, i) : [];
    if (wakeAgentIds === null) return { kind: 'invalid_mentions' as const };
    if (wakeAgentIds.length > SH.CHANNEL_MAX_WAKE_AGENTS) return { kind: 'too_many_wakes' as const };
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
      await touchChannel(tx, channelId);
      const wakes = wakeAgentIds.map((agentId) => ({
        id: `${inserted.id}:${agentId}`,
        channelId,
        channelMessageId: inserted.id,
        agentId,
      }));
      if (wakes.length > 0) await tx.insert(cw).values(wakes).onConflictDoNothing();
      return ok({ message: inserted, duplicate: false, wakeAgentIds });
    }
    const existing = i.clientMessageId !== undefined ? await findReplay() : null;
    if (!existing)
      throw new Error(
        i.clientMessageId === undefined
          ? 'channel message insert returned no row'
          : 'channel message conflict without existing row',
      );
    return ok({ message: existing, duplicate: true, wakeAgentIds: [] as string[] });
  });

export const postSystemMessage = (
  db: DbHandle,
  i: { channelId: string; agentId: string; body: string; runId?: string; allowArchived?: boolean },
) =>
  db.transaction(async (tx) => {
    const channel = await lockChannelRow(tx, i.channelId);
    if (!channel) fail('NOT_FOUND', '频道不存在，可能已被删除');
    if (channel.archivedAt !== null && !i.allowArchived) return null;
    const dup =
      i.runId !== undefined &&
      (await C.existsWhere(tx, chm, eq(chm.channelId, i.channelId), eq(chm.runId, i.runId), eq(chm.kind, 'system')));
    if (dup) return null;
    const inserted = await C.insertOne(tx, chm, {
      id: newId('channelMessage'),
      channelId: i.channelId,
      kind: 'system',
      agentId: i.agentId,
      runId: i.runId ?? null,
      body: i.body,
    });
    await touchChannel(tx, i.channelId);
    return inserted;
  });

export const markRead = (db: Database, subject: Subject, channelId: string, seq: number) =>
  db.transaction(async (tx) => {
    if ((await channelMemberRole(tx, channelId, subject.businessId)) === null) return nf('channel');
    const [latest] = await tx
      .select({ max: sql<string | number | null>`max(${chm.seq})` })
      .from(chm)
      .where(eq(chm.channelId, channelId));
    const target = Math.min(seq, Number(latest?.max ?? 0));
    const [updated] = await tx
      .update(cm)
      .set({ lastReadSeq: sql`greatest(${cm.lastReadSeq}, ${target})` })
      .where(cmKey(channelId, subject.businessId))
      .returning({ lastReadSeq: cm.lastReadSeq });
    return updated ? ok({ lastReadSeq: updated.lastReadSeq }) : nf('channel');
  });

// ── Channel control ───────────────────────────────────────────────────────────

export const listActiveRuns = async (db: Database, businessId: string, channelId: string) =>
  (await channelMemberRole(db, channelId, businessId)) === null
    ? nf('channel')
    : ok({ runs: await activeRuns(db, channelId) });

export const stopRun = (db: Database, businessId: string, channelId: string, runId: string) =>
  withChannel(db, businessId, channelId, 'post', async (tx, role) => {
    const [run] = await tx
      .select(runCols)
      .from(ar)
      .where(and(eq(ar.id, runId), eq(ar.channelId, channelId)))
      .for('update');
    if (!run) return nf('run');
    return role === 'member' && run.initiatedBy !== businessId ? fb('run_owner') : ok({ run });
  });

export const disconnectAgent = (db: Database, businessId: string, channelId: string, agentId: string) =>
  manage(db, businessId, channelId, async (tx) => {
    if (!(await C.forUpd(tx, cab, cabKey(channelId, agentId)))) return nf('agent');
    const runs = await activeRuns(tx, channelId, eq(ar.agentId, agentId));
    await tx.update(cab).set({ status: 'disconnected' }).where(cabKey(channelId, agentId));
    return ok({ runs });
  });

export const closeChannel = (db: Database, businessId: string, channelId: string) =>
  withChannel(db, businessId, channelId, 'owner', async (tx, _role, channel) => {
    const archivedAt = channel.archivedAt ?? new Date();
    if (channel.archivedAt === null) await touchChannel(tx, channelId, { archivedAt });
    return ok({ archivedAt, runs: await activeRuns(tx, channelId) });
  });

export async function getChannelRunForMember(db: Database, businessId: string, channelId: string, runId: string) {
  const [row] = await db
    .select({ role: cm.role, run: ar })
    .from(ar)
    .innerJoin(cm, and(eq(cm.channelId, ar.channelId), eq(cm.businessId, businessId)))
    .where(and(eq(ar.id, runId), eq(ar.channelId, channelId)))
    .limit(1);
  return row;
}

// ── Channel approvals ─────────────────────────────────────────────────────────

const pickApr = <T extends Record<AprBase, unknown>>(t: T) => ({
  ...C.pickCols(t, 'id', 'serverId', 'toolName', 'argumentsSummary'),
  ...C.pickCols(t, 'createdAt', 'approvedAt', 'deniedAt', 'expiresAt'),
});
const approvalViewCols = { ...pickApr(apr), channelId: apr.channelId, runId: apr.runId, serverName: sv.name };

export async function listChannelApprovals(db: Database, i: { channelId: string; businessId: string }) {
  if ((await channelMemberRole(db, i.channelId, i.businessId)) === null) return { kind: 'not_found' as const };
  const rows = await db
    .select(approvalViewCols)
    .from(apr)
    .innerJoin(ar, eq(ar.id, apr.runId))
    .leftJoin(sv, eq(sv.id, apr.serverId))
    .where(
      and(
        eq(apr.channelId, i.channelId),
        eq(ar.channelId, i.channelId),
        inArray(ar.status, [...SH.ACTIVE_RUN_STATUSES]),
        isNull(apr.approvedAt),
        isNull(apr.deniedAt),
        isNull(apr.supersededAt),
        isNotNull(apr.decisionHash),
        or(isNull(apr.expiresAt), gt(apr.expiresAt, new Date())),
      ),
    )
    .orderBy(...C.orderPair(apr.createdAt, apr.id, 'asc'));
  const items = rows.flatMap((r): ChannelApprovalItem[] =>
    r.channelId && r.runId ? [{ ...r, channelId: r.channelId, runId: r.runId }] : [],
  );
  return ok({ items });
}

const decideChannelApproval = (db: Database, i: ApprovalKey, decision: 'approve' | 'deny', recheck: RecheckApproval) =>
  db.transaction(async (tx) => {
    const role = await channelMemberRole(tx, i.channelId, i.businessId);
    if (role === null) return { kind: 'not_found' as const };
    if (!allows(role, 'post')) return fb('channel_role');
    const [approval] = await tx
      .select({ ...approvalViewCols, decisionHash: apr.decisionHash, supersededAt: apr.supersededAt })
      .from(apr)
      .leftJoin(sv, eq(sv.id, apr.serverId))
      .where(and(eq(apr.id, i.approvalId), eq(apr.channelId, i.channelId)))
      .limit(1);
    const run = approval?.runId ? await lockRunForApproval(tx, approval.runId) : null;
    if (!approval || approval.runId === null || !run || run.channelId !== i.channelId)
      return { kind: 'not_found' as const };
    if (role === 'member' && run.initiatedBy !== i.businessId) return fb('channel_role');
    if (!SH.isActiveRunStatus(run.status)) return cf('run_inactive');
    if (approval.approvedAt !== null || approval.deniedAt !== null) return cf('decided');
    if (approval.expiresAt !== null && approval.expiresAt.getTime() <= Date.now()) return cf('expired');
    const target = {
      ...C.pickCols(approval, 'serverId', 'toolName', 'decisionHash', 'supersededAt'),
      approvalId: i.approvalId,
      runId: approval.runId,
      decision,
      businessId: i.businessId,
      scopeWhere: eq(apr.channelId, i.channelId),
    };
    const res = await applyApprovalDecision(tx, target, recheck);
    if (res.kind !== 'ok') return cf(res.kind === 'decision_changed' ? 'decision_changed' : 'decided');
    const d = res.approval;
    const decidedBy = decision === 'approve' ? d.approvedByBusinessId : d.deniedByBusinessId;
    if (d.runId === null || decidedBy == null) return cf('decided');
    return ok({
      approval: {
        ...pickApr(d),
        channelId: d.channelId ?? i.channelId,
        runId: d.runId,
        serverName: approval.serverName,
      },
      decidedBy,
    });
  });

export const approveChannelApproval = async (db: Database, i: ApprovalKey, recheck: RecheckApproval) => {
  const r = await decideChannelApproval(db, i, 'approve', recheck);
  return r.kind === 'ok' ? ok({ approval: { ...r.approval, approvedByBusinessId: r.decidedBy } }) : r;
};
export const denyChannelApproval = async (db: Database, i: ApprovalKey, recheck: RecheckApproval) => {
  const r = await decideChannelApproval(db, i, 'deny', recheck);
  return r.kind === 'ok' ? ok({ approval: { ...r.approval, deniedByBusinessId: r.decidedBy } }) : r;
};

// ── Channel wakes ─────────────────────────────────────────────────────────────

const agoMs = (ms: number) => sql`now() - make_interval(secs => ${ms}::double precision / 1000)`;

export const claimChannelWakes = (
  db: Database,
  i: { limit: number; minAgeMs: number; leaseMs: number; channelMessageId?: string },
) =>
  db.transaction(async (tx) => {
    const now = new Date();
    const due = or(
      and(eq(cw.status, 'pending'), sql`${cw.nextAttemptAt} <= now()`, sql`${cw.createdAt} <= ${agoMs(i.minAgeMs)}`),
      and(eq(cw.status, 'dispatching'), sql`${cw.claimedAt} < ${agoMs(i.leaseMs)}`),
    );
    const rows = await tx
      .select({ id: cw.id })
      .from(cw)
      .where(and(C.optEq(cw.channelMessageId, i.channelMessageId), due))
      .orderBy(asc(cw.createdAt))
      .limit(i.limit)
      .for('update', { skipLocked: true });
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    return tx
      .update(cw)
      .set({ status: 'dispatching', claimedAt: now, attempts: sql`${cw.attempts} + 1`, updatedAt: now })
      .where(inArray(cw.id, ids))
      .returning();
  });

const updateWake = (db: DbHandle, c: WakeClaim, patch: Partial<typeof cw.$inferInsert>) =>
  C.updateExists(
    db,
    cw,
    { ...patch, updatedAt: new Date() },
    eq(cw.id, c.id),
    eq(cw.status, 'dispatching'),
    eq(cw.claimedAt, c.claimedAt),
  );

export const markChannelWakeSkipped = (db: DbHandle, i: WakeClaim) => updateWake(db, i, { status: 'skipped' });
export const markChannelWakeFailed = (db: DbHandle, i: WakeClaim & { lastError?: string }) =>
  updateWake(db, i, { status: 'failed', lastError: i.lastError ?? null });
export const markChannelWakeRetry = (db: DbHandle, i: WakeClaim & { lastError: string; nextAttemptAt: Date }) =>
  updateWake(db, i, { status: 'pending', claimedAt: null, lastError: i.lastError, nextAttemptAt: i.nextAttemptAt });

export async function findChannelRunByTrigger(db: Database, i: ChannelAgentKey & { channelMessageId: string }) {
  const [r] = await db
    .select({ id: ar.id, status: ar.status, conversationId: ar.conversationId, content: msg.content })
    .from(ar)
    .leftJoin(msg, and(eq(msg.runId, ar.id), eq(msg.role, 'user')))
    .where(
      and(eq(ar.channelId, i.channelId), eq(ar.channelTriggerMessageId, i.channelMessageId), eq(ar.agentId, i.agentId)),
    )
    .limit(1);
  if (!r) return null;
  const { content, ...rest } = r;
  return { ...rest, prompt: messageText(content) ?? '' };
}

export const getChannelWakeBindingStatus = async (db: Database, i: ChannelAgentKey) =>
  C.first(
    await db
      .select({ status: cab.status, conversationId: cab.conversationId })
      .from(cab)
      .where(cabKey(i.channelId, i.agentId))
      .limit(1),
  );

export async function getChannelWakeMessage(db: Database, channelMessageId: string) {
  const cols = {
    ...C.pickCols(chm, 'id', 'channelId', 'body', 'authorBusinessId', 'attachments'),
    channelArchivedAt: ch.archivedAt,
  };
  const [m] = await db
    .select(cols)
    .from(chm)
    .innerJoin(ch, eq(ch.id, chm.channelId))
    .where(eq(chm.id, channelMessageId))
    .limit(1);
  return m ? { ...m, attachments: m.attachments ?? [] } : null;
}

export const findActiveChannelRunForAgent = async (db: Database, i: ChannelAgentKey) =>
  C.first(
    await db
      .select({ id: ar.id, conversationId: ar.conversationId, status: ar.status })
      .from(ar)
      .where(
        and(eq(ar.channelId, i.channelId), eq(ar.agentId, i.agentId), inArray(ar.status, [...SH.ACTIVE_RUN_STATUSES])),
      )
      .orderBy(asc(ar.createdAt))
      .limit(1),
  );
