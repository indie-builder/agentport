import { fail } from '@agentport/core';
import * as SH from '@agentport/shared';
import * as D from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import * as S from '../schema.js';
import { ownerScopeWhere } from './access.js';
import * as C from './crud.js';
import { containsPattern } from './like.js';

const { and, eq, inArray, isNotNull, isNull, sql } = D;
const { agents: ag, agentRuns: ar, conversations: cv, messages: msg } = S;

export const cvCrud = C.entityCrud(cv);
export const msgAsc = C.orderPair(msg.createdAt, msg.id, 'asc');
export const msgDesc = C.orderPair(msg.createdAt, msg.id);
const cvDesc = C.orderPair(cv.lastMessageAt, cv.id);
export const msgCrud = C.childCrud(msg, msg.conversationId, msgAsc);

export type Conversation = typeof cv.$inferSelect;
export type Message = typeof msg.$inferSelect;
export type AgentRun = typeof ar.$inferSelect;
export type ConversationDeletionInput = { id: string; access: SH.AccessFilter };
export type ConversationDeletionSnapshot = Pick<Conversation, 'id' | 'agentId' | 'createdBy'> & {
  agentSlug: string;
  targets: { conversationId: string; sandboxIds: string[] }[];
};

export const uId = (s: SH.ExecutionSubject) => (s.kind === 'user' ? s.businessId : null);
const sId = (s: SH.ExecutionSubject) => (s.kind === 'service' ? s.serviceId : null);
export const convSubj = (s: SH.ExecutionSubject) => ({ createdBy: uId(s), serviceId: sId(s) });
export const runSubj = (s: SH.ExecutionSubject) => ({ subjectKind: s.kind, initiatedBy: uId(s), serviceId: sId(s) });
const convAccess = (a: SH.AccessFilter) => ownerScopeWhere(cv.createdBy, a);
export const activeRun = inArray(ar.status, [...SH.ACTIVE_RUN_STATUSES]);
export const hasActiveRun = (db: DbHandle, cid: string) => C.existsWhere(db, ar, eq(ar.conversationId, cid), activeRun);
export const nonNull = <T>(xs: (T | null)[]) => xs.filter((x): x is T => x !== null);
export const lockAgent = async (tx: Transaction, id: string) => {
  const cols = C.pickCols(ag, 'id', 'slug', 'enabled', 'archivedAt', 'deletedAt', 'model');
  return C.first(await tx.select(cols).from(ag).where(eq(ag.id, id)).limit(1).for('key share'));
};

// ── Conversations & Search ──

type CreateConv = Pick<Conversation, 'id' | 'agentId' | 'title'> & {
  subject: SH.ExecutionSubject;
  channelId?: string;
  providerDestination?: string | null;
};
export const createConversation = (db: DbHandle, i: CreateConv) => {
  const { subject, channelId = null, providerDestination = null, ...rest } = i;
  return cvCrud.insert(db, { ...rest, channelId, providerDestination, ...convSubj(subject) });
};

export const renameConversation = (db: DbHandle, i: { id: string; title: string; access: SH.AccessFilter }) =>
  cvCrud.update(db, i.id, { title: i.title }, convAccess(i.access));
export const setConversationPinned = (db: DbHandle, id: string, pinnedAt: Date | null, access?: SH.AccessFilter) =>
  cvCrud.update(db, id, { pinnedAt }, isNull(cv.channelId), access ? convAccess(access) : undefined);

export async function batchDeleteConversations(
  db: DbHandle,
  ids: string[],
  filter: SH.AccessFilter,
): Promise<{ deletedCount: number; deletedIds: string[] }> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return { deletedCount: 0, deletedIds: [] };
  return db.transaction(async (tx) => {
    const scope = and(inArray(cv.id, uniqueIds), convAccess(filter), isNull(cv.channelId));
    const locked = await tx.select({ id: cv.id }).from(cv).where(scope).orderBy(D.asc(cv.id)).for('update');
    if (locked.length === 0) return { deletedCount: 0, deletedIds: [] };
    const lockedIds = locked.map((r) => r.id);
    if (await C.existsWhere(tx, ar, inArray(ar.conversationId, lockedIds), activeRun))
      fail('CONFLICT', '所选会话中仍有运行未结束，请等待完成或取消后再删除');
    const deleted = await tx.delete(cv).where(inArray(cv.id, lockedIds)).returning({ id: cv.id });
    return { deletedCount: deleted.length, deletedIds: deleted.map((r) => r.id) };
  });
}

export async function rewindConversationMessages(
  db: DbHandle,
  conversationId: string,
  messageId: string,
  access?: SH.AccessFilter,
) {
  return db.transaction(async (tx) => {
    const scope = and(eq(cv.id, conversationId), isNull(cv.channelId), access ? convAccess(access) : undefined);
    const conv = await C.forUpd(tx, cv, scope);
    if (!conv) return { status: 'not_found' as const, resource: 'conversation' as const };
    if (await hasActiveRun(tx, conversationId)) fail('CONFLICT', '该会话仍有运行未结束，请等待完成或取消后再回退');
    const target = await C.getOne(tx, msg, eq(msg.id, messageId), eq(msg.conversationId, conversationId));
    if (!target) return { status: 'not_found' as const, resource: 'message' as const };
    const deleted = await tx
      .delete(msg)
      .where(
        and(
          eq(msg.conversationId, conversationId),
          sql`(${msg.createdAt}, ${msg.id}) > (${target.createdAt}, ${target.id})`,
        ),
      )
      .returning({ id: msg.id });
    await tx
      .update(cv)
      .set({ lastMessageAt: target.createdAt, forkFromSdkMessageUuid: target.sdkMessageUuid })
      .where(eq(cv.id, conversationId));
    return {
      status: 'ok' as const,
      conversationId,
      removedCount: deleted.length,
      forkFromSdkMessageUuid: target.sdkMessageUuid,
    };
  });
}
export const markConversationDataDomainRestricted = async (db: DbHandle, id: string) => {
  await db.update(cv).set({ dataDomainRestricted: true }).where(eq(cv.id, id));
};
export const isConversationDataDomainRestricted = async (db: DbHandle, id: string) =>
  (await C.val(db, cv, cv.dataDomainRestricted, eq(cv.id, id))) ?? false;
export const getConversation = (db: DbHandle, id: string) => cvCrud.get(db, id, isNull(cv.channelId));

async function readDeletionSnapshot(tx: Transaction, i: ConversationDeletionInput) {
  await C.lockAgentBindings(tx);
  const scope = and(eq(cv.id, i.id), convAccess(i.access));
  const agentId = await C.val(tx, cv, cv.agentId, scope);
  if (!agentId) return null;
  const agent = await lockAgent(tx, agentId);
  const locked = await C.forUpd(tx, cv, scope);
  if (!locked) return null;
  if (await hasActiveRun(tx, i.id)) fail('CONFLICT', '该会话仍有运行未结束，请等待完成或取消后再删除');
  if (!agent) return null;
  const sIds = await C.pluck(tx, ar, ar.sandboxId, { where: [eq(ar.conversationId, i.id), isNotNull(ar.sandboxId)] });
  return {
    ...C.pickCols(locked, 'id', 'agentId', 'createdBy'),
    agentSlug: agent.slug,
    targets: [{ conversationId: i.id, sandboxIds: [...new Set(nonNull(sIds))].sort() }],
  };
}

export const prepareConversationDeletion = (db: Database, i: ConversationDeletionInput) =>
  db.transaction((tx) => readDeletionSnapshot(tx, i));

type DelExec = ConversationDeletionInput & { expected: ConversationDeletionSnapshot };
export const deleteConversation = (db: Database, i: DelExec) =>
  db.transaction(async (tx) => {
    const actual = await readDeletionSnapshot(tx, i);
    if (!actual) return false;
    if (!Bun.deepEquals(i.expected, actual, true))
      fail('CONFLICT', '会话在删除期间发生变化，请重试', { retryable: true });
    return cvCrud.del(tx, i.id, convAccess(i.access));
  });

const cvCols = { ...C.pickCols(cv, 'id', 'agentId', 'title'), agentName: ag.name };
const cvCur = C.cursorValueSql(cv.lastMessageAt);
const cvPinCur = C.cursorValueSql<string | null>(cv.pinnedAt);
const cvAgentJoin = eq(ag.id, cv.agentId);
const cvPinnedOrder = [sql`${cv.pinnedAt} desc nulls last`, ...cvDesc] as const;

function decodePinnedConvCursor(raw: string): { p: string; v: string; id: string } | null {
  const p = C.decodeJsonCursor(raw);
  if (!p || typeof p.p !== 'string' || typeof p.v !== 'string' || typeof p.id !== 'string' || !p.id) return null;
  if (p.p.includes('\u0000') || p.v.includes('\u0000') || p.id.includes('\u0000')) return null;
  if (!C.isCanonicalTimestamp(p.v)) return null;
  if (p.p !== '' && !C.isCanonicalTimestamp(p.p)) return null;
  return { p: p.p, v: p.v, id: p.id };
}

type ConvScope = { agentId?: string | undefined; access: SH.AccessFilter; limit: number };
const convPage = <T extends { id: string; cursorValue: string }>(
  db: DbHandle,
  o: ConvScope & { cursor?: string | undefined },
  load: (a: C.LoadArgs) => Promise<T[]>,
  extra?: D.SQL,
) =>
  C.keysetValuePage(db, {
    table: cv,
    column: cv.lastMessageAt,
    cursor: o.cursor,
    limit: o.limit,
    where: [C.optEq(cv.agentId, o.agentId), convAccess(o.access), isNull(cv.channelId), extra],
    load,
  });

export const listOwnConversationsWithAgent = (db: DbHandle, businessId: string, limit: number) =>
  db
    .select({ ...cvCols, agentSlug: ag.slug, updatedAt: cv.lastMessageAt, pinnedAt: cv.pinnedAt })
    .from(cv)
    .innerJoin(ag, cvAgentJoin)
    .where(and(eq(cv.createdBy, businessId), isNull(cv.channelId)))
    .orderBy(...cvPinnedOrder)
    .limit(limit);

export async function listConversations(
  db: DbHandle,
  o: { agentId?: string; limit?: number; cursor?: string; access: SH.AccessFilter },
) {
  const limit = o.limit ?? 50;
  const filters: D.SQL[] = [C.optEq(cv.agentId, o.agentId), convAccess(o.access), isNull(cv.channelId)].filter(
    (c): c is D.SQL => c !== undefined,
  );
  if (o.cursor !== undefined) {
    const decoded = decodePinnedConvCursor(o.cursor);
    if (!decoded) return null;
    if (!(await C.existsWhere(db, cv, ...filters, eq(cv.id, decoded.id)))) return null;
    filters.push(
      decoded.p !== ''
        ? sql`(${cv.pinnedAt} is null or (${cv.pinnedAt}, ${cv.lastMessageAt}, ${cv.id}) < (${decoded.p}::timestamptz, ${decoded.v}::timestamptz, ${decoded.id}))`
        : sql`(${cv.pinnedAt} is null and (${cv.lastMessageAt}, ${cv.id}) < (${decoded.v}::timestamptz, ${decoded.id}))`,
    );
  }
  const pCols = {
    ...cvCols,
    createdAt: cv.createdAt,
    pinnedAt: cv.pinnedAt,
    cursorValue: cvCur.as('cursorValue'),
    pinCursorValue: cvPinCur.as('pinCursorValue'),
  };
  const page = db
    .select(pCols)
    .from(cv)
    .innerJoin(ag, cvAgentJoin)
    .where(and(...filters))
    .orderBy(...cvPinnedOrder)
    .limit(limit + 1)
    .as('page');
  const lastCols = {
    role: msg.role,
    text: sql<string | null>`left(${msg.content}->>'text', 280)`.as('text'),
    createdAt: msg.createdAt,
  };
  const last = db
    .select(lastCols)
    .from(msg)
    .where(eq(msg.conversationId, page.id))
    .orderBy(...msgDesc)
    .limit(1)
    .as('last_message');
  const out = {
    ...C.pickCols(
      page,
      'id',
      'agentId',
      'agentName',
      'title',
      'createdAt',
      'pinnedAt',
      'cursorValue',
      'pinCursorValue',
    ),
    lastRole: last.role,
    lastText: last.text,
    lastCreatedAt: last.createdAt,
  };
  const rows = await db
    .select(out)
    .from(page)
    .leftJoinLateral(last, sql`true`);
  const res = C.paginate(rows, limit, (r) =>
    C.encodeJsonCursor({ p: r.pinCursorValue ?? '', v: r.cursorValue, id: r.id }),
  );
  return {
    items: res.items.map(({ lastRole, lastText, lastCreatedAt, cursorValue: _cv, pinCursorValue: _pv, ...r }) => ({
      ...r,
      updatedAt: lastCreatedAt ?? r.createdAt,
      lastMessage:
        lastCreatedAt && lastRole ? { role: lastRole, text: lastText ?? '', createdAt: lastCreatedAt } : null,
    })),
    nextCursor: res.nextCursor,
  };
}

const normWs = (v: D.SQLWrapper) => sql<string>`regexp_replace(replace(${v}, chr(160), ' '), '\\s+', ' ', 'g')`;
const normMsgText = normWs(sql<string | null>`case
  when jsonb_typeof(${msg.content}) = 'object' and ${msg.content}->>'type' = 'text' then ${msg.content}->>'text'
  when jsonb_typeof(${msg.content}) = 'array' then (
    select string_agg(elem->>'text', E'\\n') from jsonb_array_elements(${msg.content}) as elem where elem->>'type' = 'text'
  ) end`);

type SearchMatch = 'id' | 'title' | 'message';
type SearchOpts = ConvScope & { q: string; before?: string | undefined };
type SearchItem = Pick<Conversation, 'id' | 'agentId' | 'title'> & {
  agentName: string;
  updatedAt: Date;
  match: { kind: SearchMatch; excerpt: string | null } | null;
};
type SearchPage = { items: SearchItem[]; nextBefore: string | null };

export function searchConversations(db: Database, o: SearchOpts & { before?: never }): Promise<SearchPage>;
export function searchConversations(db: Database, o: SearchOpts): Promise<SearchPage | null>;
export async function searchConversations(db: Database, o: SearchOpts): Promise<SearchPage | null> {
  const normQ = o.q === '' ? null : o.q.replaceAll('\u00a0', ' ').replace(/\s+/g, ' ');
  const needle = normQ === null ? null : sql<string>`lower(${normQ}::text)`;
  const idMatch = sql`strpos(lower(${cv.id}), ${needle}) > 0`;
  const titleMatch = sql`strpos(lower(${normWs(cv.title)}), ${needle}) > 0`;
  const userOrAsst = sql`${msg.role} in ('user', 'assistant')`;
  const msgMatch = normQ
    ? and(
        isNotNull(msg.searchText),
        Array.from(normQ).length >= 3
          ? sql`${msg.searchText} like lower(${containsPattern(normQ)})`
          : sql`strpos(${msg.searchText}, ${needle}) > 0`,
      )
    : undefined;
  const matchKind = sql<SearchMatch | null>`case when ${needle}::text is null then null when ${idMatch} then 'id' when ${titleMatch} then 'title' else 'message' end`;
  const extra = msgMatch
    ? sql`(${idMatch} or ${titleMatch} or exists (select 1 from ${msg} where ${msg.conversationId} = ${cv.id} and ${userOrAsst} and ${msgMatch}))`
    : undefined;
  const sCols = { ...cvCols, updatedAt: cv.lastMessageAt, cursorValue: cvCur, matchKind };
  const res = await convPage(
    db,
    { agentId: o.agentId, access: o.access, limit: o.limit, cursor: o.before },
    ({ where, limit }) =>
      db
        .select(sCols)
        .from(cv)
        .innerJoin(ag, cvAgentJoin)
        .where(where)
        .orderBy(...cvDesc)
        .limit(limit),
    extra,
  );
  if (!res) return null;
  const hitIds = res.items.filter((r) => r.matchKind === 'message').map((r) => r.id);
  const rows =
    needle && msgMatch && hitIds.length
      ? await db.execute<{ cid: string; excerpt: string | null }>(sql`
          select distinct on (${msg.conversationId}) ${msg.conversationId} as cid,
            substr(n.body, greatest(1, strpos(lower(n.body), ${needle}) - ((240 - char_length(${needle})) / 2)::int), 240) as excerpt
          from ${msg} cross join lateral (select ${normMsgText} as body) n
          where ${inArray(msg.conversationId, hitIds)} and ${userOrAsst} and ${msgMatch}
          order by ${msg.conversationId}, ${msg.createdAt} desc, ${msg.id} desc`)
      : [];
  const excerpts = new Map(rows.map((r) => [r.cid, r.excerpt]));
  return {
    items: res.items.map(({ matchKind: kind, ...r }) => ({
      ...r,
      match: kind ? { kind, excerpt: kind === 'message' ? (excerpts.get(r.id) ?? null) : null } : null,
    })),
    nextBefore: res.nextCursor,
  };
}
