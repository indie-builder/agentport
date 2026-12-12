import { fail, messageText, notFound } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import * as SH from '@agentport/shared';
import * as D from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { ownerScopeWhere } from './access.js';
import { getAgentServerIds, getAgentVersion, isAgentInactive } from './agents.js';
import { channelMemberRole, lockChannelRow } from './channels.js';
import * as EXT from './chat-external.js';
import * as C from './crud.js';
import { assertRunBudget, getDepartmentIdForBusinessId } from './governance.js';
import { containsPattern } from './like.js';
import { selectProviderForModel } from './platform.js';
import { neverStartedFailureFilter } from './runs.js';
import * as SEC from './security.js';

const { and, asc, desc, eq, exists, gt, inArray, isNotNull, isNull, lt, or, sql } = D;
const { agents: ag, agentRuns: ar, agentServers: asrv, apiTools: at, approvalRequests: apr, servers: sv } = S;
const { channelAgentBindings: cab, channelMessages: chm, conversations: cv, messages: msg, outputShares: os } = S;
const [cvCrud, arCrud, osCrud] = [C.entityCrud(cv), C.entityCrud(ar), C.entityCrud(os)];
const msgAsc = C.orderPair(msg.createdAt, msg.id, 'asc');
const msgDesc = C.orderPair(msg.createdAt, msg.id);
const cvDesc = C.orderPair(cv.lastMessageAt, cv.id);
const msgCrud = C.childCrud(msg, msg.conversationId, msgAsc);

export { messageText };
export { countActiveRunsByOwner, findExternalRequestRun, TOKEN_CONCURRENCY_LIMIT_MESSAGE } from './chat-external.js';
export type { ExternalRequest } from './chat-external.js';
export * from './chat-review.js';

export type Conversation = typeof cv.$inferSelect;
export type Message = typeof msg.$inferSelect;
export type AgentRun = typeof ar.$inferSelect;
export type OutputShareRow = typeof os.$inferSelect;
export type ConversationDeletionInput = { id: string; access: SH.AccessFilter };
export type ConversationDeletionSnapshot = Pick<Conversation, 'id' | 'agentId' | 'createdBy'> & {
  agentSlug: string;
  targets: { conversationId: string; sandboxIds: string[] }[];
};

const uId = (s: SH.ExecutionSubject) => (s.kind === 'user' ? s.businessId : null);
const sId = (s: SH.ExecutionSubject) => (s.kind === 'service' ? s.serviceId : null);
const convSubj = (s: SH.ExecutionSubject) => ({ createdBy: uId(s), serviceId: sId(s) });
const runSubj = (s: SH.ExecutionSubject) => ({ subjectKind: s.kind, initiatedBy: uId(s), serviceId: sId(s) });
const convAccess = (a: SH.AccessFilter) => ownerScopeWhere(cv.createdBy, a);
const activeRun = inArray(ar.status, [...SH.ACTIVE_RUN_STATUSES]);
const hasActiveRun = (db: DbHandle, cid: string) => C.existsWhere(db, ar, eq(ar.conversationId, cid), activeRun);
const nonNull = <T>(xs: (T | null)[]) => xs.filter((x): x is T => x !== null);
const lockAgent = async (tx: Transaction, id: string) => {
  const cols = C.pickCols(ag, 'id', 'slug', 'enabled', 'archivedAt', 'deletedAt', 'model');
  return C.first(await tx.select(cols).from(ag).where(eq(ag.id, id)).limit(1).for('key share'));
};

async function consumeConvPolicyApproval(tx: Transaction, cid: string, approvalId: string, runId?: string) {
  const locked = await SEC.getApprovedPolicyApprovalForConversation(tx, cid);
  const consumed = await SEC.consumePolicyApproval(tx, approvalId, locked?.destination ?? undefined);
  if (!consumed || (runId !== undefined && consumed.runId !== null && consumed.runId !== runId))
    fail('CONTENT_APPROVAL_REQUIRED', SEC.POLICY_APPROVAL_STALE_MESSAGE);
}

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

export const renameConversation = (db: Database, i: { id: string; title: string; access: SH.AccessFilter }) =>
  cvCrud.update(db, i.id, { title: i.title }, convAccess(i.access));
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
const cvAgentJoin = eq(ag.id, cv.agentId);

type ConvScope = { agentId?: string | undefined; access: SH.AccessFilter; limit: number };
const convPage = <T extends { id: string; cursorValue: string }>(
  db: Database,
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

export const listOwnConversationsWithAgent = (db: Database, businessId: string, limit: number) =>
  db
    .select({ ...cvCols, agentSlug: ag.slug, updatedAt: cv.lastMessageAt })
    .from(cv)
    .innerJoin(ag, cvAgentJoin)
    .where(and(eq(cv.createdBy, businessId), isNull(cv.channelId)))
    .orderBy(...cvDesc)
    .limit(limit);

export async function listConversations(
  db: Database,
  o: { agentId?: string; limit?: number; cursor?: string; access: SH.AccessFilter },
) {
  const res = await convPage(db, { ...o, limit: o.limit ?? 50 }, ({ where, limit }) => {
    const pCols = { ...cvCols, createdAt: cv.createdAt, cursorValue: cvCur.as('cursorValue') };
    const page = db
      .select(pCols)
      .from(cv)
      .innerJoin(ag, cvAgentJoin)
      .where(where)
      .orderBy(...cvDesc)
      .limit(limit)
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
      ...C.pickCols(page, 'id', 'agentId', 'agentName', 'title', 'createdAt', 'cursorValue'),
      lastRole: last.role,
      lastText: last.text,
      lastCreatedAt: last.createdAt,
    };
    return db
      .select(out)
      .from(page)
      .leftJoinLateral(last, sql`true`);
  });
  return (
    res && {
      items: res.items.map(({ lastRole, lastText, lastCreatedAt, ...r }) => ({
        ...r,
        updatedAt: lastCreatedAt ?? r.createdAt,
        lastMessage:
          lastCreatedAt && lastRole ? { role: lastRole, text: lastText ?? '', createdAt: lastCreatedAt } : null,
      })),
      nextCursor: res.nextCursor,
    }
  );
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

// ── Messages & Branching ──

export const listMessagePage = (db: DbHandle, cid: string, o: { limit: number; cursor?: string | undefined }) =>
  msgCrud.page(db, { where: [eq(msg.conversationId, cid)], ...o });

type ListMsgsOpts = { limit?: number; before?: string };
export function listMessages(db: DbHandle, cid: string, o?: { limit?: number; before?: never }): Promise<Message[]>;
export function listMessages(db: DbHandle, cid: string, o: ListMsgsOpts): Promise<Message[] | null>;
export async function listMessages(db: DbHandle, cid: string, o: ListMsgsOpts = {}): Promise<Message[] | null> {
  if (o.limit !== undefined)
    return (await listMessagePage(db, cid, { limit: o.limit, cursor: o.before }))?.items.reverse() ?? null;
  const filters: D.SQL[] = [eq(msg.conversationId, cid)];
  if (o.before !== undefined) {
    if (o.before.includes('\u0000') || !(await C.existsWhere(db, msg, ...filters, eq(msg.id, o.before)))) return null;
    filters.push(C.keysetBound(msg, o.before, msg.createdAt, 'desc'));
  }
  return msgCrud.list(db, { where: filters, orderBy: msgAsc });
}

const userMsgOne = (db: DbHandle, cond: D.SQL, order: D.SQL[]) =>
  db
    .select(C.pickCols(msg, 'id', 'content', 'runId', 'sdkMessageUuid'))
    .from(msg)
    .where(and(cond, eq(msg.role, 'user')))
    .orderBy(...order)
    .limit(1);

export const getRunUserMessageText = async (db: DbHandle, runId: string) =>
  messageText((await userMsgOne(db, eq(msg.runId, runId), msgAsc))[0]?.content);

export const getLastUserMessage = async (db: DbHandle, cid: string) =>
  C.first(await userMsgOne(db, eq(msg.conversationId, cid), msgDesc));

function replaceText(c: unknown, text: string): unknown {
  if (!Array.isArray(c)) return isRecord(c) && c.type === 'text' ? { ...c, text } : { type: 'text', text };
  const idx = c.findIndex((p) => isRecord(p) && p.type === 'text');
  return idx >= 0 ? c.map((p, i) => (i === idx && isRecord(p) ? { ...p, text } : p)) : [{ type: 'text', text }, ...c];
}

export const updateRunUserMessageText = (db: DbHandle, runId: string, text: string) =>
  db.transaction(async (tx) => {
    if (!(await arCrud.lock(tx, runId, eq(ar.status, 'queued')))) return false;
    const [ex] = await userMsgOne(tx, eq(msg.runId, runId), msgAsc).for('update');
    return ex ? C.updateExists(tx, msg, { content: replaceText(ex.content, text) }, eq(msg.id, ex.id)) : false;
  });

export const requeueInfraFailedRun = (db: DbHandle, runId: string, text?: string, approvalId?: string) =>
  db.transaction(async (tx) => {
    const patch = { status: 'queued' as const, endedAt: null, error: null, errorKind: null };
    const updated = await arCrud.update(tx, runId, patch, neverStartedFailureFilter());
    if (!updated) return false;
    if (approvalId !== undefined) {
      await consumeConvPolicyApproval(tx, updated.conversationId, approvalId, runId);
      await SEC.linkPolicyApprovalToRun(tx, approvalId, runId);
    }
    if (text !== undefined && !(await updateRunUserMessageText(tx, runId, text)))
      throw new Error('requeued run has no user message');
    await SEC.cancelPendingRunFailedWebhooks(tx, runId);
    return true;
  });

export const insertMessages = (db: DbHandle, rows: (typeof msg.$inferInsert)[]) => C.insertBatched(db, msg, rows);

export const listConversationMessageUuids = async (db: DbHandle, cid: string) => {
  const where = [eq(msg.conversationId, cid), isNotNull(msg.sdkMessageUuid)];
  return nonNull(await C.pluck(db, msg, msg.sdkMessageUuid, { where }));
};

export const branchConversation = (
  db: Database,
  i: { id: string; conversationId: string; fromMessageId?: string; title?: string; subject: SH.ExecutionSubject },
) =>
  db.transaction(async (tx) => {
    const src = await getConversation(tx, i.conversationId);
    if (!src) return null;
    const rows = await listMessages(tx, src.id);
    const cutoff = i.fromMessageId === undefined ? rows.length - 1 : rows.findIndex((r) => r.id === i.fromMessageId);
    if (i.fromMessageId !== undefined && cutoff < 0) return null;
    const copy = rows.slice(0, cutoff + 1);
    if (copy.length > 0 && src.sdkSessionId === null)
      fail('CONFLICT', '该会话还没有可用的 SDK 会话记录，无法按历史点分支；请重新对话后再试');
    if (copy.length > 0 && !copy.every((r) => r.sdkMessageUuid !== null))
      fail('CONFLICT', '该会话的历史消息没有 SDK 会话记录（来自旧版本或 SDK 会话已丢失），无法按历史点分支');
    const last = copy.at(-1);
    const dest =
      src.providerDestination ?? (await SEC.getApprovedPolicyApprovalForConversation(tx, src.id))?.destination ?? null;
    const conversation = await cvCrud.insert(tx, {
      id: i.id,
      agentId: src.agentId,
      title: i.title ?? src.title,
      parentId: src.id,
      branchOfMessageId: last?.id ?? null,
      sdkSessionId: src.sdkSessionId,
      forkFromSdkMessageUuid: last?.sdkMessageUuid ?? null,
      dataDomainRestricted: src.dataDomainRestricted || (await isConversationDataDomainRestricted(tx, src.id)),
      providerDestination: dest,
      ...convSubj(i.subject),
    });
    const messageIds: Record<string, string> = {};
    if (copy.length > 0) {
      const cloned = copy.map((r) => ({
        id: (messageIds[r.id] = newId('message')),
        conversationId: conversation.id,
        ...C.pickCols(r, 'role', 'senderBusinessId', 'content', 'sdkMessageUuid'),
        ...C.pickCols(r, 'uiFormat', 'uiProgram', 'uiState', 'createdAt'),
        runId: null,
      }));
      await insertMessages(tx, cloned);
    }
    return { conversation, copied: copy.length, messageIds };
  });

// ── Attachments, Channel Context & Runs ──

export async function findConversationAttachment(db: Database, cid: string, attachmentId: string) {
  const hasAtt = sql`${msg.content}->'attachments' @> ${JSON.stringify([{ id: attachmentId }])}::text::jsonb`;
  const content = await C.val(db, msg, msg.content, eq(msg.conversationId, cid), hasAtt);
  return SH.messageAttachments(content).find((a) => a.id === attachmentId) ?? null;
}

export async function attachmentIdsForMessages(db: Database, ids: string[]) {
  if (!ids.length) return [];
  const contents = await C.pluck(db, msg, msg.content, { where: [inArray(msg.id, ids)] });
  return [...new Set(contents.flatMap((c) => SH.messageAttachments(c).map(({ id }) => id)))];
}

type ConsumeChCtx = { channelId: string; agentId: string; conversationId: string; channelMessageId: string };
export async function consumeChannelContext(db: DbHandle, i: ConsumeChCtx) {
  const match = and(
    eq(cab.channelId, i.channelId),
    eq(cab.agentId, i.agentId),
    eq(cab.conversationId, i.conversationId),
    eq(chm.channelId, i.channelId),
    eq(chm.id, i.channelMessageId),
  );
  const seq = sql`greatest(${cab.contextSeq}, ${chm.seq})`;
  await db.update(cab).set({ contextSeq: seq }).from(chm).where(match);
}

const metricCols = {
  ...C.pickCols(ar, 'id', 'status', 'turns', 'latencyMs', 'inputTokens'),
  ...C.pickCols(ar, 'outputTokens', 'costUsd', 'error', 'endedAt'),
};
export const listRunMetrics = (db: Database, ids: string[]) =>
  ids.length ? db.select(metricCols).from(ar).where(inArray(ar.id, ids)) : Promise.resolve([]);

export const getConversationSdkState = async (db: DbHandle, id: string) => {
  const cols = C.pickCols(cv, 'sdkSessionId', 'forkFromSdkMessageUuid');
  return C.first(await db.select(cols).from(cv).where(eq(cv.id, id)).limit(1));
};

type SaveSdkIn = { conversationId: string; sdkSessionId: string; uuidMap?: { from: string; to: string }[] };
export async function saveSdkState(db: DbHandle, i: SaveSdkIn) {
  const patch = { sdkSessionId: i.sdkSessionId, forkFromSdkMessageUuid: null };
  await db.update(cv).set(patch).where(eq(cv.id, i.conversationId));
  if (!i.uuidMap?.length) return;
  const pairs = i.uuidMap.map(({ from, to }) => sql`(${from}::text, ${to}::text)`);
  await db.execute(sql`
    update ${msg} m set sdk_message_uuid = v.to_uuid from (values ${sql.join(pairs, sql`, `)}) as v(from_uuid, to_uuid)
    where m.conversation_id = ${i.conversationId} and m.sdk_message_uuid = v.from_uuid`);
}

export const getRun = arCrud.get;
export const cancelRun = (db: Database, id: string) =>
  arCrud.update(db, id, { status: 'cancelled', endedAt: new Date() }, activeRun);

// ── Chat Admission ──

type ChCtxMsg = Pick<typeof chm.$inferSelect, 'kind' | 'authorBusinessId' | 'agentId' | 'body' | 'attachments'>;
type ChAdmit = { channelId: string; channelMessageId: string; filterContext?: (text: string) => string | null };
type RegenPrompt = { messageId: string; text: string };

const attachNames = (m: ChCtxMsg) =>
  m.attachments?.length ? `（附件：${m.attachments.map((a) => a.filename).join('、')}）` : '';

function buildChannelContext(rows: ChCtxMsg[], truncated: boolean) {
  if (!rows.length) return null;
  const [header, current, omitted] = ['【频道上下文】\n', '【当前消息】\n', '更早的消息已省略\n'];
  const lines = rows.map((m) =>
    m.kind === 'human'
      ? `成员 ${(m.authorBusinessId ?? '').slice(-6)}：${m.body}${attachNames(m)}\n`
      : m.kind === 'agent'
        ? `智能体 ${m.agentId ?? ''}：${m.body}\n`
        : `系统：${m.body}\n`,
  );
  const fixed = header.length + current.length;
  if (!truncated && fixed + lines.reduce((s, l) => s + l.length, 0) <= 8000)
    return `${header}${lines.reverse().join('')}${current}`;
  let left = 8000 - fixed - omitted.length;
  const inc = lines.filter((l) => (left -= l.length) >= 0);
  return `${header}${omitted}${inc.reverse().join('')}${current}`;
}

async function resolveChannelAdmission(
  tx: Transaction,
  { channelId, channelMessageId, filterContext }: ChAdmit,
  { agentId, subject }: { agentId: string; subject: SH.ExecutionSubject },
  title: string,
) {
  if (subject.kind !== 'user') fail('INVALID_INPUT', '频道触发必须由自然人发起');
  const ch = await lockChannelRow(tx, channelId);
  if (!ch) fail('NOT_FOUND', '频道不存在，可能已被删除');
  if (ch.archivedAt !== null) fail('CONFLICT', '频道已归档，无法触发智能体');
  const role = await channelMemberRole(tx, channelId, subject.businessId);
  if (role === null) fail('NOT_FOUND', '频道不存在，可能已被删除');
  if (role === 'viewer') fail('FORBIDDEN', '当前频道角色不能触发智能体');
  const trig = await C.getOne(tx, chm, eq(chm.id, channelMessageId), eq(chm.channelId, channelId));
  if (!trig) fail('NOT_FOUND', '触发消息不存在，可能已被删除');
  if (trig.kind !== 'human' || trig.authorBusinessId !== subject.businessId)
    fail('FORBIDDEN', '只能从自己发送的频道消息触发智能体');
  const cabKey = and(eq(cab.channelId, channelId), eq(cab.agentId, agentId));
  const binding = await C.forUpd(tx, cab, cabKey);
  if (!binding) notFound('agent', '该智能体未加入频道，无法触发');
  if (binding.status !== 'active') fail('CONFLICT', '该智能体在频道内已断开，无法触发');
  const ctxWhere = [eq(chm.channelId, channelId), gt(chm.seq, binding.contextSeq), lt(chm.seq, trig.seq)];
  const ctxRows = await C.listRows(tx, chm, { where: ctxWhere, orderBy: [desc(chm.seq)], limit: 21 });
  const ctxList = ctxRows.slice(0, 20).flatMap((r) => {
    if (!filterContext) return [r];
    const body = filterContext(r.body + attachNames(r));
    return body === null ? [] : [{ ...r, body, attachments: null }];
  });
  const channelContext = buildChannelContext(ctxList, ctxRows.length > 20);
  let conversationId = binding.conversationId;
  if (conversationId === null) {
    const ex = await C.forUpd(tx, cv, eq(cv.channelId, channelId), eq(cv.agentId, agentId));
    const convIn = { id: newId('conversation'), agentId, title, subject, channelId };
    conversationId = (ex ?? (await createConversation(tx, convIn))).id;
    await tx.update(cab).set({ conversationId }).where(cabKey);
  } else {
    const lane = await cvCrud.lock(tx, conversationId);
    if (lane?.channelId !== channelId || lane.agentId !== agentId)
      fail('INTERNAL_ERROR', '频道智能体会话与绑定不一致，请刷新后重试');
  }
  return { conversationId, channelContext };
}

async function resolveRegenerate(
  tx: Transaction,
  cid: string,
  sdkSid: string | null,
  hasCid: boolean,
  rp?: RegenPrompt,
) {
  if (!hasCid) fail('INVALID_INPUT', '重新生成需要指定会话');
  const u = await getLastUserMessage(tx, cid);
  if (!u?.runId) fail('CONFLICT', SH.REGENERATE_MISSING_MESSAGE);
  if (rp && rp.messageId !== u.id) fail('CONFLICT', '会话最新消息已变化，请重新生成');
  const inConv = eq(msg.conversationId, cid);
  const pos = sql`(${msg.createdAt}, ${msg.id})`;
  const uPos = sql`(select b.created_at, b.id from ${msg} b where b.id = ${u.id} and b.conversation_id = ${cid})`;
  if (await C.existsWhere(tx, msg, inConv, sql`${pos} > ${uPos}`, sql`${msg.runId} is distinct from ${u.runId}`))
    fail('CONFLICT', '只能重新生成最后一轮回复');
  let forkFromMessageUuid: string | undefined;
  if (await C.existsWhere(tx, msg, inConv, sql`${pos} < ${uPos}`)) {
    const where = [inConv, eq(msg.role, 'assistant'), isNotNull(msg.sdkMessageUuid), sql`${pos} < ${uPos}`];
    where.push(sql`${msg.content}->>'parentToolUseId' is null`);
    const [uuid] = await C.pluck(tx, msg, msg.sdkMessageUuid, { where, orderBy: msgDesc, limit: 1 });
    if (sdkSid === null || !uuid)
      fail('CONFLICT', '该会话的历史缺少可用的 SDK 会话记录，无法重新生成；请重新对话后再试');
    forkFromMessageUuid = uuid;
  }
  return {
    userMessageUuid: u.sdkMessageUuid ?? '',
    regenerated: {
      replacesRunId: u.runId,
      ...(forkFromMessageUuid ? { forkFromMessageUuid } : {}),
      prompt: rp?.text ?? messageText(u.content) ?? '',
    },
  };
}

type AdmitInput = {
  agentId: string;
  message: string;
  conversationId?: string;
  trigger?: SH.RunTrigger;
  evalRunId?: string;
  agentVersion?: number;
  definitionSnapshot?: SH.AgentDefinition | null;
  title?: string;
  userContent?: unknown;
  subject: SH.ExecutionSubject;
  channel?: ChAdmit;
  attachments?: SH.MessageAttachment[];
  budgetExempt?: boolean;
  allowDisabled?: boolean;
  regenerate?: true;
  regeneratePrompt?: RegenPrompt;
  policyEventId?: string;
  consumePolicyApprovalId?: string;
  externalRequest?: EXT.ExternalRequest;
  maxConcurrentRuns?: number | null;
  metadata?: Record<string, string>;
};
type AdmitResult = {
  run: AgentRun;
  conversationId: string;
  userMessageUuid: string;
  regenerate?: { replacesRunId: string; forkFromMessageUuid?: string; prompt: string };
  replayed?: true;
};

export async function admitChatRun(db: Database, i: AdmitInput): Promise<AdmitResult> {
  return db.transaction(async (tx) => {
    const ext = i.externalRequest ? await EXT.claimExternalRequestKey(tx, i.externalRequest) : undefined;
    if (ext && 'replayedRun' in ext) {
      const { replayedRun: run } = ext;
      return { run, conversationId: run.conversationId, userMessageUuid: '', replayed: true };
    }
    const initiatedBy = uId(i.subject);
    if (i.maxConcurrentRuns != null && initiatedBy !== null)
      await EXT.assertOwnerConcurrencyLimit(tx, initiatedBy, i.maxConcurrentRuns);

    const loadDef = () => (i.agentVersion !== undefined ? getAgentVersion(tx, i.agentId, i.agentVersion) : null);
    const def = i.definitionSnapshot ?? (await loadDef())?.definition ?? null;
    await C.lockRunResources(tx, i.agentId, def?.agent.subAgentIds);
    const owner = await lockAgent(tx, i.agentId);
    if (!owner) notFound('agent');
    if (isAgentInactive(owner)) fail('AGENT_DISABLED', '该智能体已归档或删除，无法发起新对话');
    if (!owner.enabled && i.allowDisabled !== true) fail('AGENT_DISABLED', SH.CHAT_AGENT_DISABLED_MESSAGE);
    if (!i.channel && i.trigger === 'channel') fail('INVALID_INPUT', '频道触发必须带频道与来源消息');
    const departmentId = !i.budgetExempt
      ? await assertRunBudget(tx, { agentId: i.agentId, initiatedBy, definition: def })
      : initiatedBy !== null
        ? await getDepartmentIdForBusinessId(tx, initiatedBy)
        : null;
    const title = i.title ?? i.message.slice(0, 80);
    let [cid, convSdkSessionId, chCtx] = ['', null as string | null, null as string | null];
    if (i.channel) {
      ({ conversationId: cid, channelContext: chCtx } = await resolveChannelAdmission(tx, i.channel, i, title));
    } else if (i.conversationId === undefined) {
      const convIn = { id: newId('conversation'), agentId: i.agentId, title, subject: i.subject };
      cid = (await createConversation(tx, convIn)).id;
    } else {
      cid = i.conversationId;
      const conv = await cvCrud.lock(tx, cid);
      if (!conv || conv.agentId !== i.agentId) notFound('conversation', SH.CONVERSATION_NOT_IN_AGENT_MESSAGE);
      convSdkSessionId = conv.sdkSessionId;
    }

    if (await hasActiveRun(tx, cid)) fail('CONFLICT', '该会话仍有运行未结束，请等待完成或取消后再发送');
    const regen = i.regenerate
      ? await resolveRegenerate(tx, cid, convSdkSessionId, i.conversationId !== undefined, i.regeneratePrompt)
      : null;
    if (i.consumePolicyApprovalId !== undefined) await consumeConvPolicyApproval(tx, cid, i.consumePolicyApprovalId);
    const model = def?.agent.model ?? owner.model;
    const trigger = i.channel ? ('channel' as const) : i.trigger;
    const chMeta = { trigger, channelId: i.channel?.channelId, channelTriggerMessageId: i.channel?.channelMessageId };
    const runPatch = C.patchFields({ ...C.pickCols(i, 'evalRunId', 'agentVersion', 'definitionSnapshot'), ...chMeta });
    const providerId = await selectProviderForModel(tx, model ?? null);
    const serverIds = def === null ? await getAgentServerIds(tx, i.agentId) : def.agent.serverIds;
    const runBase = { id: newId('run'), conversationId: cid, agentId: i.agentId, status: 'queued' as const, model };
    const runCtx = { providerId, departmentId, serverIds, metadata: i.metadata ?? {} };
    const run = await arCrud.insert(tx, { ...runPatch, ...runBase, ...runCtx, ...runSubj(i.subject) });
    if (i.consumePolicyApprovalId !== undefined)
      await SEC.linkPolicyApprovalToRun(tx, i.consumePolicyApprovalId, run.id);
    if (i.policyEventId !== undefined) await SEC.linkPolicyEventToRun(tx, i.policyEventId, run.id);

    const userMessageUuid = regen ? regen.userMessageUuid : crypto.randomUUID();
    if (!regen) {
      const attach = i.attachments === undefined ? {} : { attachments: i.attachments };
      const textBody = { type: 'text', text: chCtx === null ? i.message : `${chCtx}${i.message}`, ...attach };
      const content = chCtx === null ? (i.userContent ?? textBody) : textBody;
      const mBase = { id: newId('message'), conversationId: cid, role: 'user' as const, senderBusinessId: initiatedBy };
      const channelMessageId = i.channel?.channelMessageId ?? null;
      await msgCrud.insert(tx, { ...mBase, content, runId: run.id, sdkMessageUuid: userMessageUuid, channelMessageId });
    }
    if (ext) await EXT.linkExternalRequestRun(tx, ext.id, run.id);
    return { run, conversationId: cid, userMessageUuid, ...(regen ? { regenerate: regen.regenerated } : {}) };
  });
}

// ── Output Shares ──

const activeShare = isNull(os.revokedAt);
const shareTriple = (c: string, r: string, p: string) => [eq(os.conversationId, c), eq(os.runId, r), eq(os.path, p)];

export const createOutputShare = (db: DbHandle, i: Omit<typeof os.$inferInsert, 'id' | 'revokedAt' | 'createdAt'>) =>
  osCrud.insert(db, { id: newId('outputShare'), ...i });
export const findActiveOutputShareById = (db: Database, id: string) => osCrud.get(db, id, activeShare);
export const findOutputShareByTriple = async (db: DbHandle, c: string, r: string, p: string) => {
  const where = [...shareTriple(c, r, p), activeShare];
  return C.first(await osCrud.list(db, { where, orderBy: [desc(os.createdAt)], limit: 1 }));
};
export const listOutputSharesByTriple = (db: Database, c: string, r: string, p: string) =>
  osCrud.list(db, { where: shareTriple(c, r, p), orderBy: C.orderPair(os.createdAt, os.id) });
export const revokeOutputShare = (db: Database, id: string) =>
  osCrud.update(db, id, { revokedAt: new Date() }, activeShare);

const shareCols = {
  ...C.pickCols(os, 'id', 'conversationId', 'runId', 'path', 'sha256', 'tokenEncrypted', 'createdAt'),
  conversationTitle: cv.title,
  agentId: cv.agentId,
};
export const listActiveOutputSharesOwnedBy = (
  db: Database,
  o: { businessId: string; cursor?: string; limit: number },
) => {
  const ownedCond = and(eq(cv.id, os.conversationId), eq(cv.createdBy, o.businessId));
  const owned = exists(db.select({ id: cv.id }).from(cv).where(ownedCond));
  return C.keysetPage(db, {
    table: os,
    cursor: o.cursor,
    limit: o.limit,
    where: [activeShare, owned],
    load: ({ where, limit }) =>
      db
        .select(shareCols)
        .from(os)
        .innerJoin(cv, eq(cv.id, os.conversationId))
        .where(where)
        .orderBy(...C.orderPair(os.createdAt, os.id))
        .limit(limit),
  });
};

// ── OpenUI ──

type GenToolInput = Pick<
  typeof at.$inferSelect,
  'id' | 'name' | 'description' | 'method' | 'pathTemplate' | 'paramsIn' | 'inputSchema' | 'approvalMode'
> & { outputSchema?: unknown };
type CatalogTool = Pick<GenToolInput, 'name' | 'description' | 'inputSchema' | 'approvalMode'> &
  Partial<Pick<GenToolInput, 'method' | 'pathTemplate' | 'paramsIn'>> & {
    outputSchema?: Record<string, unknown>;
    toolId?: string;
    baseUrl?: string;
  };
type ToolAgent = { allowedTools: readonly string[]; disallowedTools: readonly string[] };
type ToolServer = Pick<typeof sv.$inferSelect, 'id' | 'name' | 'config'> & {
  kind: string;
  tools?: readonly GenToolInput[];
};

const emptySchema = { type: 'object', properties: {} };
const optOut = (s: unknown) => (isRecord(s) ? { outputSchema: s } : {});
const matchPat = (p: string, tool: string, srv: string) => p === tool || p === `mcp__${srv}` || p === `mcp__${srv}__*`;
const cmpAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const httpTool = (x: unknown): CatalogTool[] => {
  if (!isRecord(x) || typeof x.name !== 'string') return [];
  const description = typeof x.description === 'string' ? x.description : '';
  const inputSchema = isRecord(x.inputSchema) ? x.inputSchema : emptySchema;
  return [{ name: x.name, description, inputSchema, ...optOut(x.outputSchema), approvalMode: 'allow' }];
};

function collectOpenUiTools(agent: ToolAgent, servers: readonly ToolServer[]) {
  const allow = agent.allowedTools.filter((r) => r.startsWith('mcp__'));
  const deny = agent.disallowedTools.filter((r) => r.startsWith('mcp__'));
  return servers.flatMap((s) => {
    if (s.kind !== 'http' && s.kind !== 'generated') return [];
    const baseUrl = typeof s.config.baseUrl === 'string' ? s.config.baseUrl : '';
    const tools: CatalogTool[] =
      s.kind === 'generated'
        ? (s.tools ?? []).map((t) => ({
            ...C.pickCols(t, 'name', 'description', 'inputSchema', 'approvalMode'),
            ...C.pickCols(t, 'method', 'pathTemplate', 'paramsIn'),
            ...optOut(t.outputSchema),
            toolId: t.id,
            baseUrl,
          }))
        : Array.isArray(s.config.toolCatalog)
          ? s.config.toolCatalog.flatMap(httpTool)
          : [];
    return tools.flatMap((t) => {
      const name = `mcp__${s.name}__${t.name}`;
      if (t.approvalMode === 'deny' || deny.some((p) => matchPat(p, name, s.name))) return [];
      if (allow.length && !allow.some((p) => matchPat(p, name, s.name))) return [];
      return [{ serverId: s.id, serverName: s.name, kind: s.kind, ...t, name }];
    });
  });
}

export async function listOpenUiTools(db: Database, agentId: string) {
  const agCols = C.pickCols(ag, 'allowedTools', 'disallowedTools');
  const [agent] = await db.select(agCols).from(ag).where(eq(ag.id, agentId)).limit(1);
  if (!agent) return [];
  const srvWhere = and(eq(asrv.agentId, agentId), inArray(sv.kind, ['http', 'generated'] as const));
  const rows = await db
    .select(C.pickCols(sv, 'id', 'name', 'kind', 'config'))
    .from(asrv)
    .innerJoin(sv, eq(asrv.serverId, sv.id))
    .where(srvWhere)
    .orderBy(...C.orderPair(sv.name, sv.id, 'asc'));
  const genIds = rows.filter((r) => r.kind === 'generated').map((r) => r.id);
  const genOpts = {
    where: [inArray(at.serverId, genIds), eq(at.enabled, true)],
    orderBy: [asc(at.serverId), asc(at.name)],
  };
  const genTools = genIds.length ? await C.listRows(db, at, genOpts) : [];
  const bySrv = Map.groupBy(genTools, (t) => t.serverId);
  return collectOpenUiTools(
    agent,
    rows.map((s) => ({ ...s, tools: bySrv.get(s.id) ?? [] })),
  );
}

export const listOpenUiToolsFromSnapshot = (
  agent: ToolAgent,
  serverRows: readonly SH.AgentDefinition['resources']['servers'][number][],
) => {
  const sorted = serverRows.toSorted((a, b) => cmpAsc(a.name, b.name) || cmpAsc(a.id, b.id));
  const withTools = sorted.map((s) => ({
    ...s,
    tools: (s.tools ?? []).filter((t) => t.enabled).toSorted((a, b) => cmpAsc(a.name, b.name)),
  }));
  return collectOpenUiTools(agent, withTools);
};

type CatalogToolIn = { name: string; title?: string | undefined; description?: string | undefined } & {
  inputSchema?: Record<string, unknown> | undefined;
  outputSchema?: Record<string, unknown> | undefined;
};
export async function cacheServerToolCatalog(db: Database, serverId: string, tools: CatalogToolIn[]) {
  const catalog = tools.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    inputSchema: t.inputSchema ?? emptySchema,
    ...optOut(t.outputSchema),
  }));
  const config = sql`jsonb_set(${sv.config}, '{toolCatalog}', ${JSON.stringify(catalog)}::text::jsonb, true)`;
  await db.update(sv).set({ config }).where(eq(sv.id, serverId));
}

export const getMessageInConversation = msgCrud.getByParent;

export async function getRunDefinitionSnapshotForMessage(
  db: Database,
  cid: string,
  m: { runId: string | null; sdkMessageUuid: string | null },
): Promise<SH.AgentDefinition | null> {
  if (m.runId === null && m.sdkMessageUuid === null) return null;
  const defSql = sql`select coalesce(r.definition_snapshot, v.definition) as def`;
  const joinVer = sql`left join ${S.agentVersions} v on v.agent_id = r.agent_id and v.version = r.agent_version`;
  const query =
    m.runId !== null
      ? sql`${defSql} from ${ar} r ${joinVer} where r.id = ${m.runId} limit 1`
      : sql`with recursive anc as (
          select c.parent_id as id, 1 as depth, array[c.id, c.parent_id] as path
          from ${cv} c where c.id = ${cid} and c.parent_id is not null and c.parent_id <> c.id
          union all
          select p.parent_id, a.depth + 1, a.path || p.parent_id from anc a join ${cv} p on p.id = a.id
          where a.depth < 16 and p.parent_id is not null and not (p.parent_id = any(a.path))
        ) ${defSql} from anc a
        join ${msg} m on m.conversation_id = a.id and m.sdk_message_uuid = ${m.sdkMessageUuid}
          and m.role = 'assistant' and m.ui_format = 'openui' and m.run_id is not null
        join ${ar} r on r.id = m.run_id ${joinVer} order by a.depth asc, m.id asc limit 1`;
  const [row] = await db.execute<{ def: SH.AgentDefinition | string | null }>(query);
  return typeof row?.def === 'string' ? (JSON.parse(row.def) as SH.AgentDefinition) : (row?.def ?? null);
}

export const patchMessageUiState = (
  db: Database,
  cid: string,
  mid: string,
  blockKey: string,
  state: Record<string, unknown>,
  maxTotalBytes: number,
): Promise<'ok' | 'not_found' | 'too_large'> =>
  db.transaction(async (tx) => {
    const cond = and(eq(msg.conversationId, cid), eq(msg.role, 'assistant'), eq(msg.uiFormat, 'openui'));
    const row = await msgCrud.lock(tx, mid, cond);
    if (!row) return 'not_found';
    const ui = row.uiState;
    const existing = isRecord(ui) && ui.version === 1 && isRecord(ui.blocks) ? ui.blocks : {};
    const next = { version: 1, blocks: { ...existing, [blockKey]: state } };
    if (Buffer.byteLength(JSON.stringify(next), 'utf8') > maxTotalBytes) return 'too_large';
    await tx.update(msg).set({ uiState: next }).where(eq(msg.id, mid));
    return 'ok';
  });

const now = sql`now()`;
const aprCols = C.pickCols(apr, 'id', 'approvedAt', 'authorizationExpiresAt');
const aprResetA = { approvedAt: null, approvedByBusinessId: null, deniedAt: null, deniedByBusinessId: null };
const aprResetB = { expiredAt: null, supersededAt: null, authorizationExpiresAt: null };
const selectApr = (db: Database, where: D.SQL | undefined) => db.select(aprCols).from(apr).where(where).limit(1);
const openuiKey = (c: string, s: string, t: string, h: string) =>
  and(eq(apr.conversationId, c), eq(apr.serverId, s), eq(apr.toolName, t), eq(apr.decisionHash, h), isNull(apr.runId));
const openuiLive = (...w: (D.SQL | undefined)[]) =>
  and(...w, isNull(apr.deniedAt), isNull(apr.expiredAt), isNull(apr.supersededAt));

export async function requestOpenUiApproval(
  db: Database,
  i: { conversationId: string; messageId: string; serverId: string; toolName: string; decisionHash: string },
) {
  const expiresAt = sql`now() + interval '1 hour'`;
  const setWhere = sql`${apr.approvedAt} is null or ${apr.supersededAt} is not null or ${apr.authorizationExpiresAt} is null or ${apr.authorizationExpiresAt} <= now()`;
  const [row] = await db
    .insert(apr)
    .values({ id: newId('approval'), runId: null, source: 'openui', ...i, expiresAt })
    .onConflictDoUpdate({
      target: [apr.conversationId, apr.serverId, apr.toolName, apr.decisionHash],
      targetWhere: isNull(apr.runId),
      set: { messageId: i.messageId, createdAt: now, ...aprResetA, ...aprResetB, expiresAt },
      setWhere,
    })
    .returning(aprCols);
  const key = openuiKey(i.conversationId, i.serverId, i.toolName, i.decisionHash);
  return row ?? C.mustFirst(await selectApr(db, key), 'approval insert');
}

export async function approveOpenUiApproval(db: Database, cid: string, id: string, by: string | null = null) {
  const scope = and(eq(apr.id, id), eq(apr.conversationId, cid), isNull(apr.runId));
  const patch = { approvedAt: now, approvedByBusinessId: by, authorizationExpiresAt: sql`now() + interval '8 hours'` };
  const ready = openuiLive(scope, isNull(apr.approvedAt), or(isNull(apr.expiresAt), gt(apr.expiresAt, now)));
  const [row] = await db.update(apr).set(patch).where(ready).returning(aprCols);
  if (row) return row;
  const exCols = {
    ...aprCols,
    ...C.pickCols(apr, 'deniedAt', 'expiredAt', 'supersededAt'),
    valid: sql<boolean>`${apr.authorizationExpiresAt} > now()`,
  };
  const [ex] = await db.select(exCols).from(apr).where(scope).limit(1);
  if (!ex) return null;
  if (!ex.supersededAt && !ex.deniedAt && ex.approvedAt && !ex.expiredAt && ex.valid)
    return C.pickCols(ex, 'id', 'approvedAt', 'authorizationExpiresAt');
  const reason = ex.supersededAt
    ? '该审批请求已失效，不能再批准'
    : ex.deniedAt
      ? '该审批请求已拒绝，不能再批准'
      : '该批准已过期，不能直接重新批准';
  fail('CONFLICT', `${reason}；请重新发起工具调用生成新的待批准记录`);
}

export const getOpenUiApproval = async (db: Database, c: string, s: string, t: string, h: string) => {
  const w = openuiLive(openuiKey(c, s, t, h), isNotNull(apr.approvedAt), gt(apr.authorizationExpiresAt, now));
  return C.first(await selectApr(db, w));
};

export const outputShares = { create: createOutputShare, findByTriple: findOutputShareByTriple };
export const openui = { getOpenUiApproval };
