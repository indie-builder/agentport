import { fail, messageText, notFound } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import * as SH from '@agentport/shared';
import * as D from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { getAgentServerIds, getAgentVersion, isAgentInactive } from './agents.js';
import { channelMemberRole, lockChannelRow } from './channels.js';
import {
  activeRun,
  type AgentRun,
  convSubj,
  createConversation,
  cvCrud,
  getConversation,
  hasActiveRun,
  isConversationDataDomainRestricted,
  lockAgent,
  type Message,
  msgAsc,
  msgCrud,
  msgDesc,
  nonNull,
  runSubj,
  uId,
} from './chat-conversations.js';
import * as EXT from './chat-external.js';
import * as C from './crud.js';
import { assertRunBudget, getDepartmentIdForBusinessId } from './governance.js';
import { selectProviderForModel } from './platform.js';
import { neverStartedFailureFilter } from './runs.js';
import * as SEC from './security.js';

export { messageText };
export {
  batchDeleteConversations,
  createConversation,
  deleteConversation,
  getConversation,
  isConversationDataDomainRestricted,
  listConversations,
  listOwnConversationsWithAgent,
  markConversationDataDomainRestricted,
  prepareConversationDeletion,
  renameConversation,
  rewindConversationMessages,
  searchConversations,
  setConversationPinned,
} from './chat-conversations.js';
export type {
  AgentRun,
  Conversation,
  ConversationDeletionInput,
  ConversationDeletionSnapshot,
  Message,
} from './chat-conversations.js';
export { countActiveRunsByOwner, findExternalRequestRun, TOKEN_CONCURRENCY_LIMIT_MESSAGE } from './chat-external.js';
export type { ExternalRequest } from './chat-external.js';
export * from './chat-openui.js';
export * from './chat-output-shares.js';
export * from './chat-review.js';

const { and, desc, eq, gt, inArray, isNotNull, lt, sql } = D;
const { agentRuns: ar, channelAgentBindings: cab, channelMessages: chm, conversations: cv, messages: msg } = S;
const arCrud = C.entityCrud(ar);

async function consumeConvPolicyApproval(tx: Transaction, cid: string, approvalId: string, runId?: string) {
  const locked = await SEC.getApprovedPolicyApprovalForConversation(tx, cid);
  const consumed = await SEC.consumePolicyApproval(tx, approvalId, locked?.destination ?? undefined);
  if (!consumed || (runId !== undefined && consumed.runId !== null && consumed.runId !== runId))
    fail('CONTENT_APPROVAL_REQUIRED', SEC.POLICY_APPROVAL_STALE_MESSAGE);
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
    const conversation = await cvCrud.insert(tx, {
      id: i.id,
      agentId: src.agentId,
      title: i.title ?? src.title,
      parentId: src.id,
      branchOfMessageId: last?.id ?? null,
      sdkSessionId: src.sdkSessionId,
      forkFromSdkMessageUuid: last?.sdkMessageUuid ?? null,
      dataDomainRestricted: src.dataDomainRestricted || (await isConversationDataDomainRestricted(tx, src.id)),
      providerDestination: src.providerDestination,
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

    let def = i.definitionSnapshot ?? null;
    if (def === null && i.agentVersion !== undefined) {
      const ver = await getAgentVersion(tx, i.agentId, i.agentVersion);
      if (!ver) fail('CONFLICT', '智能体发布版本不存在，请重新发布后再试');
      def = ver.definition;
    }
    await C.lockRunResources(tx, i.agentId, def?.agent.subAgentIds);
    const owner = await lockAgent(tx, i.agentId);
    if (!owner) notFound('agent');
    if (isAgentInactive(owner)) fail('AGENT_DISABLED', '该智能体已归档或删除，无法发起新对话');
    if (!owner.enabled && i.allowDisabled !== true) fail('AGENT_DISABLED', SH.CHAT_AGENT_DISABLED_MESSAGE);
    if (!i.channel && i.trigger === 'channel') fail('INVALID_INPUT', '频道触发必须带频道与来源消息');
    const departmentId = !i.budgetExempt
      ? await assertRunBudget(tx, { agentId: i.agentId, initiatedBy })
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
