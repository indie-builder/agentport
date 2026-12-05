import {
  AppError,
  fail,
  messageText,
  notFound,
  ORIGINAL_RUN_UNAVAILABLE_MESSAGE,
} from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import {
  ACTIVE_RUN_STATUSES,
  type AccessFilter,
  type AgentDefinition,
  CHAT_AGENT_DISABLED_MESSAGE,
  type ChatMessageRole,
  CONVERSATION_NOT_IN_AGENT_MESSAGE,
  type ExecutionSubject,
  type MessageAttachment,
  messageAttachments,
  REGENERATE_MISSING_MESSAGE,
  type RunTrigger,
} from '@agentport/shared';
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { ownerScopeWhere } from './access.js';
import { getAgentServerIds, getAgentVersion, isAgentInactive } from './agents.js';
import { channelMemberRole, lockChannelRow } from './channels.js';
import * as C from './crud.js';
import { assertRunBudget, getDepartmentIdForBusinessId } from './governance.js';
import { selectProviderForModel } from './platform.js';
import { neverStartedFailureFilter } from './runs.js';
import {
  cancelPendingRunFailedWebhooks,
  consumePolicyApproval,
  getApprovedPolicyApprovalForConversation,
  linkPolicyApprovalToRun,
  linkPolicyEventToRun,
  POLICY_APPROVAL_STALE_MESSAGE,
} from './security.js';

const {
  agents: ag,
  agentRuns: ar,
  agentServers: asrv,
  apiTools: at,
  approvalRequests: apr,
  channelAgentBindings: cab,
  channelMessages: chm,
  conversations: cv,
  externalRequestKeys: erk,
  messages: msg,
  outputShares: os,
  servers: sv,
} = S;

export { messageText };

export type Conversation = typeof cv.$inferSelect;
export type Message = typeof msg.$inferSelect;
export type AgentRun = typeof ar.$inferSelect;
export type OutputShareRow = typeof os.$inferSelect;
export type ExternalRequest = Pick<
  typeof erk.$inferInsert,
  'sourceKind' | 'sourceId' | 'idempotencyKey' | 'requestHash'
>;
export type ConversationDeletionInput = { id: string; access: AccessFilter };
export type ConversationDeletionSnapshot = {
  id: string;
  agentId: string;
  agentSlug: string;
  createdBy: string | null;
  targets: { conversationId: string; sandboxIds: string[] }[];
};

const convSubj = (s: ExecutionSubject) =>
  s.kind === 'user'
    ? { createdBy: s.businessId, serviceId: null }
    : { createdBy: null, serviceId: s.serviceId };
const runSubj = (s: ExecutionSubject) =>
  s.kind === 'user'
    ? { subjectKind: 'user' as const, initiatedBy: s.businessId, serviceId: null }
    : { subjectKind: 'service' as const, initiatedBy: null, serviceId: s.serviceId };
const convAccess = (a: AccessFilter) => ownerScopeWhere(cv.createdBy, a);

// ── Conversations ──

export const agentExists = (db: Database, id: string) => C.existsWhere(db, ag, eq(ag.id, id));
export const agentEnabled = async (db: Database, id: string) =>
  (await C.val(db, ag, ag.enabled, eq(ag.id, id))) ?? false;

export const createConversation = (
  db: DbHandle,
  i: {
    id: string;
    agentId: string;
    title: string;
    subject: ExecutionSubject;
    channelId?: string;
    providerDestination?: string | null;
  },
) =>
  C.insertOne(db, cv, {
    id: i.id,
    agentId: i.agentId,
    title: i.title,
    channelId: i.channelId ?? null,
    providerDestination: i.providerDestination ?? null,
    ...convSubj(i.subject),
  });

export const renameConversation = (
  db: Database,
  i: { id: string; title: string; access: AccessFilter },
) => C.updateOne(db, cv, { title: i.title }, eq(cv.id, i.id), convAccess(i.access));

export async function markConversationDataDomainRestricted(db: DbHandle, id: string) {
  await db.update(cv).set({ dataDomainRestricted: true }).where(eq(cv.id, id));
}
export const isConversationDataDomainRestricted = async (db: DbHandle, id: string) =>
  (await C.val(db, cv, cv.dataDomainRestricted, eq(cv.id, id))) ?? false;
export const getConversation = (db: DbHandle, id: string) =>
  C.getOne(db, cv, eq(cv.id, id), isNull(cv.channelId));

async function readDeletionSnapshot(
  tx: Transaction,
  i: ConversationDeletionInput,
): Promise<ConversationDeletionSnapshot | null> {
  await C.lockAgentBindings(tx);
  const scope = and(eq(cv.id, i.id), convAccess(i.access));
  const agentId = await C.val(tx, cv, cv.agentId, scope);
  if (!agentId) return null;
  await tx.select({ id: ag.id }).from(ag).where(eq(ag.id, agentId)).limit(1).for('key share');
  const locked = await C.forUpd(tx, cv, scope);
  if (!locked) return null;
  if (
    await C.existsWhere(
      tx,
      ar,
      eq(ar.conversationId, i.id),
      inArray(ar.status, [...ACTIVE_RUN_STATUSES]),
    )
  ) {
    fail('CONFLICT', '该会话仍有运行未结束，请等待完成或取消后再删除');
  }
  const slug = await C.val(tx, ag, ag.slug, eq(ag.id, locked.agentId));
  if (!slug) return null;
  const sIds = await C.pluck(tx, ar, ar.sandboxId, {
    where: [eq(ar.conversationId, i.id), isNotNull(ar.sandboxId)],
  });
  return {
    id: locked.id,
    agentId: locked.agentId,
    agentSlug: slug,
    createdBy: locked.createdBy,
    targets: [
      {
        conversationId: i.id,
        sandboxIds: [...new Set(sIds.filter((s): s is string => s !== null))].sort(),
      },
    ],
  };
}

export const prepareConversationDeletion = (db: Database, i: ConversationDeletionInput) =>
  db.transaction((tx) => readDeletionSnapshot(tx, i));

export const deleteConversation = (
  db: Database,
  i: ConversationDeletionInput & { expected: ConversationDeletionSnapshot },
) =>
  db.transaction(async (tx) => {
    const actual = await readDeletionSnapshot(tx, i);
    if (!actual) return false;
    if (!Bun.deepEquals(i.expected, actual, true)) {
      throw new AppError('CONFLICT', '会话在删除期间发生变化，请重试', { retryable: true });
    }
    return C.deleteWhere(tx, cv, eq(cv.id, i.id), convAccess(i.access));
  });

export const listOwnConversationsWithAgent = (db: Database, businessId: string, limit: number) =>
  db
    .select({
      id: cv.id,
      title: cv.title,
      agentId: cv.agentId,
      agentName: ag.name,
      agentSlug: ag.slug,
      updatedAt: cv.lastMessageAt,
    })
    .from(cv)
    .innerJoin(ag, eq(ag.id, cv.agentId))
    .where(and(eq(cv.createdBy, businessId), isNull(cv.channelId)))
    .orderBy(desc(cv.lastMessageAt), desc(cv.id))
    .limit(limit);

export async function listConversations(
  db: Database,
  o: { agentId?: string; limit?: number; cursor?: string; access: AccessFilter },
) {
  const res = await C.keysetPage(db, {
    table: cv,
    cursor: o.cursor,
    limit: o.limit ?? 50,
    column: cv.lastMessageAt,
    valueCursor: (r: { cursorValue: string }) => r.cursorValue,
    cursorKind: 'timestamp',
    where: [C.optEq(cv.agentId, o.agentId), convAccess(o.access), isNull(cv.channelId)],
    load: ({ where, limit }: C.LoadArgs) => {
      const page = db
        .select({
          id: cv.id,
          agentId: cv.agentId,
          agentName: ag.name,
          title: cv.title,
          createdAt: cv.createdAt,
          cursorValue: C.cursorValueSql(cv.lastMessageAt).as('cursorValue'),
        })
        .from(cv)
        .innerJoin(ag, eq(ag.id, cv.agentId))
        .where(where)
        .orderBy(desc(cv.lastMessageAt), desc(cv.id))
        .limit(limit)
        .as('page');
      const last = db
        .select({
          role: msg.role,
          text: sql<string | null>`left(${msg.content}->>'text', 280)`.as('text'),
          createdAt: msg.createdAt,
        })
        .from(msg)
        .where(eq(msg.conversationId, page.id))
        .orderBy(desc(msg.createdAt), desc(msg.id))
        .limit(1)
        .as('last_message');
      return db
        .select({
          id: page.id,
          agentId: page.agentId,
          agentName: page.agentName,
          title: page.title,
          createdAt: page.createdAt,
          cursorValue: page.cursorValue,
          lastRole: last.role,
          lastText: last.text,
          lastCreatedAt: last.createdAt,
        })
        .from(page)
        .leftJoinLateral(last, sql`true`);
    },
  });
  if (!res) return null;
  return {
    items: res.items.map(({ cursorValue: _, lastRole, lastText, lastCreatedAt, ...r }) => ({
      ...r,
      updatedAt: lastCreatedAt ?? r.createdAt,
      lastMessage:
        lastCreatedAt === null || lastRole === null
          ? null
          : { role: lastRole, text: lastText ?? '', createdAt: lastCreatedAt },
    })),
    nextCursor: res.nextCursor,
  };
}

// ── Messages & Branching ──

export const listMessagePage = (
  db: DbHandle,
  conversationId: string,
  o: { limit: number; cursor?: string | undefined },
): Promise<C.CursorPage<Message> | null> =>
  C.listKeyset(db, msg, {
    where: [eq(msg.conversationId, conversationId)],
    limit: o.limit,
    cursor: o.cursor,
  });

export function listMessages(
  db: DbHandle,
  conversationId: string,
  options?: { limit?: number; before?: never },
): Promise<Message[]>;
export function listMessages(
  db: DbHandle,
  conversationId: string,
  options: { limit?: number; before?: string },
): Promise<Message[] | null>;
export async function listMessages(
  db: DbHandle,
  conversationId: string,
  o: { limit?: number; before?: string } = {},
): Promise<Message[] | null> {
  if (o.limit !== undefined) {
    return (
      (
        await listMessagePage(db, conversationId, { limit: o.limit, cursor: o.before })
      )?.items.reverse() ?? null
    );
  }
  const filters: SQL[] = [eq(msg.conversationId, conversationId)];
  if (o.before !== undefined) {
    if (
      o.before.includes('\u0000') ||
      !(await C.existsWhere(db, msg, ...filters, eq(msg.id, o.before)))
    ) {
      return null;
    }
    filters.push(C.keysetBound(msg, o.before, msg.createdAt, 'desc'));
  }
  return C.listRows(db, msg, { where: filters, orderBy: [asc(msg.createdAt), asc(msg.id)] });
}

export async function getRunUserMessageText(db: DbHandle, runId: string) {
  const [row] = await db
    .select({ content: msg.content })
    .from(msg)
    .where(and(eq(msg.runId, runId), eq(msg.role, 'user')))
    .orderBy(asc(msg.createdAt), asc(msg.id))
    .limit(1);
  return messageText(row?.content);
}

function replaceText(content: unknown, text: string): unknown {
  if (Array.isArray(content)) {
    const idx = content.findIndex((p) => isRecord(p) && p.type === 'text');
    return idx >= 0
      ? content.map((p, i) => (i === idx && isRecord(p) ? { ...p, text } : p))
      : [{ type: 'text', text }, ...content];
  }
  return isRecord(content) && content.type === 'text'
    ? { ...content, text }
    : { type: 'text', text };
}

export const updateRunUserMessageText = (db: DbHandle, runId: string, text: string) =>
  db.transaction(async (tx) => {
    if (!(await C.forUpd(tx, ar, eq(ar.id, runId), eq(ar.status, 'queued')))) return false;
    const [ex] = await tx
      .select({ id: msg.id, content: msg.content })
      .from(msg)
      .where(and(eq(msg.runId, runId), eq(msg.role, 'user')))
      .orderBy(asc(msg.createdAt), asc(msg.id))
      .limit(1)
      .for('update');
    return ex
      ? C.updateExists(tx, msg, { content: replaceText(ex.content, text) }, eq(msg.id, ex.id))
      : false;
  });

export const requeueInfraFailedRun = (
  db: DbHandle,
  runId: string,
  text?: string,
  consumePolicyApprovalId?: string,
) =>
  db.transaction(async (tx) => {
    const updated = await C.updateOne(
      tx,
      ar,
      { status: 'queued', endedAt: null, error: null, errorKind: null },
      eq(ar.id, runId),
      neverStartedFailureFilter(),
    );
    if (!updated) return false;
    if (consumePolicyApprovalId !== undefined) {
      const locked = await getApprovedPolicyApprovalForConversation(tx, updated.conversationId);
      const consumed = await consumePolicyApproval(
        tx,
        consumePolicyApprovalId,
        locked?.destination ?? undefined,
      );
      if (!consumed || (consumed.runId !== null && consumed.runId !== runId)) {
        fail('CONTENT_APPROVAL_REQUIRED', POLICY_APPROVAL_STALE_MESSAGE);
      }
      await linkPolicyApprovalToRun(tx, consumePolicyApprovalId, runId);
    }
    if (text !== undefined && !(await updateRunUserMessageText(tx, runId, text))) {
      throw new Error('requeued run has no user message');
    }
    await cancelPendingRunFailedWebhooks(tx, runId);
    return true;
  });

export const getLastUserMessage = async (db: DbHandle, conversationId: string) =>
  C.first(
    await db
      .select(C.pickCols(msg, 'id', 'content', 'runId', 'sdkMessageUuid'))
      .from(msg)
      .where(and(eq(msg.conversationId, conversationId), eq(msg.role, 'user')))
      .orderBy(desc(msg.createdAt), desc(msg.id))
      .limit(1),
  );

export const insertMessages = (db: DbHandle, rows: (typeof msg.$inferInsert)[]) =>
  C.insertBatched(db, msg, rows);

export const listConversationMessageUuids = async (db: DbHandle, conversationId: string) =>
  (
    await C.pluck(db, msg, msg.sdkMessageUuid, {
      where: [eq(msg.conversationId, conversationId), isNotNull(msg.sdkMessageUuid)],
    })
  ).filter((u): u is string => u !== null);

export const branchConversation = (
  db: Database,
  i: {
    id: string;
    conversationId: string;
    fromMessageId?: string;
    title?: string;
    subject: ExecutionSubject;
  },
) =>
  db.transaction(async (tx) => {
    const src = await getConversation(tx, i.conversationId);
    if (!src) return null;
    const rows = await listMessages(tx, src.id);
    const cutoff =
      i.fromMessageId === undefined
        ? rows.length - 1
        : rows.findIndex((r) => r.id === i.fromMessageId);
    if (i.fromMessageId !== undefined && cutoff < 0) return null;
    const copy = rows.slice(0, cutoff + 1);
    if (copy.length > 0 && src.sdkSessionId === null) {
      fail('CONFLICT', '该会话还没有可用的 SDK 会话记录，无法按历史点分支；请重新对话后再试');
    }
    if (copy.length > 0 && !copy.every((r) => r.sdkMessageUuid !== null)) {
      fail(
        'CONFLICT',
        '该会话的历史消息没有 SDK 会话记录（来自旧版本或 SDK 会话已丢失），无法按历史点分支',
      );
    }
    const restricted = (await C.val(tx, cv, cv.dataDomainRestricted, eq(cv.id, src.id))) ?? false;
    const providerDestination =
      src.providerDestination ??
      (await getApprovedPolicyApprovalForConversation(tx, src.id))?.destination ??
      null;
    const conversation = await C.insertOne(tx, cv, {
      id: i.id,
      agentId: src.agentId,
      title: i.title ?? src.title,
      parentId: src.id,
      branchOfMessageId: copy.at(-1)?.id ?? null,
      sdkSessionId: src.sdkSessionId,
      forkFromSdkMessageUuid: copy.at(-1)?.sdkMessageUuid ?? null,
      dataDomainRestricted: src.dataDomainRestricted || restricted,
      providerDestination,
      ...convSubj(i.subject),
    });
    const messageIds: Record<string, string> = {};
    if (copy.length > 0) {
      await insertMessages(
        tx,
        copy.map((r) => {
          const id = newId('message');
          messageIds[r.id] = id;
          return {
            id,
            conversationId: conversation.id,
            ...C.pickCols(
              r,
              'role',
              'senderBusinessId',
              'content',
              'sdkMessageUuid',
              'uiFormat',
              'uiProgram',
              'uiState',
              'createdAt',
            ),
            runId: null,
          };
        }),
      );
    }
    return { conversation, copied: copy.length, messageIds };
  });

export const appendMessage = (
  db: DbHandle,
  i: {
    id: string;
    conversationId: string;
    role: ChatMessageRole;
    content: unknown;
    senderBusinessId?: string | null;
    runId?: string;
    sdkMessageUuid?: string;
    channelMessageId?: string;
  },
) =>
  C.insertOne(db, msg, {
    id: i.id,
    conversationId: i.conversationId,
    role: i.role,
    senderBusinessId: i.senderBusinessId ?? null,
    content: i.content,
    runId: i.runId ?? null,
    channelMessageId: i.channelMessageId ?? null,
    ...(i.sdkMessageUuid === undefined ? {} : { sdkMessageUuid: i.sdkMessageUuid }),
  });

// ── Attachments & Channel Context ──

export async function findConversationAttachment(
  db: Database,
  conversationId: string,
  attachmentId: string,
): Promise<MessageAttachment | null> {
  const content = await C.val(
    db,
    msg,
    msg.content,
    eq(msg.conversationId, conversationId),
    sql`${msg.content}->'attachments' @> ${JSON.stringify([{ id: attachmentId }])}::jsonb`,
  );
  return messageAttachments(content).find((a) => a.id === attachmentId) ?? null;
}

export async function attachmentIdsForMessages(db: Database, ids: string[]) {
  if (ids.length === 0) return [];
  const contents = await C.pluck(db, msg, msg.content, { where: [inArray(msg.id, ids)] });
  return [...new Set(contents.flatMap((c) => messageAttachments(c).map(({ id }) => id)))];
}

export async function consumeChannelContext(
  db: DbHandle,
  i: { channelId: string; agentId: string; conversationId: string; channelMessageId: string },
) {
  await db
    .update(cab)
    .set({ contextSeq: sql`greatest(${cab.contextSeq}, ${chm.seq})` })
    .from(chm)
    .where(
      and(
        eq(cab.channelId, i.channelId),
        eq(cab.agentId, i.agentId),
        eq(cab.conversationId, i.conversationId),
        eq(chm.channelId, i.channelId),
        eq(chm.id, i.channelMessageId),
      ),
    );
}

// ── Run Context & External Requests ──

export const listRunMetrics = (db: Database, runIds: string[]) =>
  runIds.length === 0
    ? Promise.resolve([])
    : db
        .select(
          C.pickCols(
            ar,
            'id',
            'status',
            'turns',
            'latencyMs',
            'inputTokens',
            'outputTokens',
            'costUsd',
            'error',
            'endedAt',
          ),
        )
        .from(ar)
        .where(inArray(ar.id, runIds));

export const getConversationSdkState = async (db: DbHandle, id: string) =>
  C.first(
    await db
      .select(C.pickCols(cv, 'sdkSessionId', 'forkFromSdkMessageUuid'))
      .from(cv)
      .where(eq(cv.id, id))
      .limit(1),
  );

export const createRun = (
  db: DbHandle,
  {
    subject,
    ...rest
  }: {
    id: string;
    conversationId: string;
    agentId: string;
    trigger?: RunTrigger;
    evalRunId?: string;
    agentVersion?: number | null;
    model?: string | null;
    providerId?: string | null;
    departmentId?: string | null;
    definitionSnapshot?: AgentDefinition | null;
    serverIds?: string[];
    subject: ExecutionSubject;
    channelId?: string;
    channelTriggerMessageId?: string;
  },
) =>
  C.insertOne(db, ar, {
    ...C.patchFields(rest),
    id: rest.id,
    conversationId: rest.conversationId,
    agentId: rest.agentId,
    status: 'queued',
    ...runSubj(subject),
  });

export async function saveSdkState(
  db: DbHandle,
  i: {
    conversationId: string;
    sdkSessionId: string;
    uuidMap?: Array<{ from: string; to: string }>;
  },
) {
  await db
    .update(cv)
    .set({ sdkSessionId: i.sdkSessionId, forkFromSdkMessageUuid: null })
    .where(eq(cv.id, i.conversationId));
  if (!i.uuidMap?.length) return;
  const map = sql.join(
    i.uuidMap.map(({ from, to }) => sql`(${from}::text, ${to}::text)`),
    sql`, `,
  );
  await db.execute(sql`
    update ${msg} m set sdk_message_uuid = v.to_uuid from (values ${map}) as v(from_uuid, to_uuid)
    where m.conversation_id = ${i.conversationId} and m.sdk_message_uuid = v.from_uuid
  `);
}

export const getRun = (db: Database, id: string) => C.getById(db, ar, id);
export const cancelRun = (db: Database, id: string) =>
  C.updateOne(
    db,
    ar,
    { status: 'cancelled', endedAt: new Date() },
    eq(ar.id, id),
    inArray(ar.status, [...ACTIVE_RUN_STATUSES]),
  );

export async function findExternalRequestRun(db: DbHandle, r: ExternalRequest) {
  const [ex] = await db
    .select({ requestHash: erk.requestHash, runId: erk.runId, run: ar })
    .from(erk)
    .leftJoin(ar, eq(ar.id, erk.runId))
    .where(
      and(
        eq(erk.sourceKind, r.sourceKind),
        eq(erk.sourceId, r.sourceId),
        eq(erk.idempotencyKey, r.idempotencyKey),
      ),
    )
    .limit(1);
  if (!ex) return null;
  if (ex.requestHash !== r.requestHash) fail('CONFLICT', '同一幂等键已用于不同的请求');
  if (ex.runId === null) fail('CONFLICT', '同一幂等键的请求仍在处理中，请稍后重试');
  if (ex.run === null) fail('CONFLICT', ORIGINAL_RUN_UNAVAILABLE_MESSAGE);
  return ex.run;
}

// ── Chat Admission ──

type ChCtxMsg = {
  kind: 'human' | 'agent' | 'system';
  authorBusinessId: string | null;
  agentId: string | null;
  body: string;
  attachments: MessageAttachment[] | null;
};

const attachNames = (m: ChCtxMsg) => {
  const names = (m.attachments ?? []).map((a) => a.filename);
  return names.length === 0 ? '' : `（附件：${names.join('、')}）`;
};

function buildChannelContext(rows: ChCtxMsg[], truncated: boolean): string | null {
  if (rows.length === 0) return null;
  const header = '【频道上下文】\n';
  const current = '【当前消息】\n';
  const omitted = '更早的消息已省略\n';
  const lines = rows.map((m) =>
    m.kind === 'human'
      ? `成员 ${(m.authorBusinessId ?? '').slice(-6)}：${m.body}${attachNames(m)}\n`
      : m.kind === 'agent'
        ? `智能体 ${m.agentId ?? ''}：${m.body}\n`
        : `系统：${m.body}\n`,
  );
  const fixed = header.length + current.length;
  if (!truncated && fixed + lines.reduce((s, l) => s + l.length, 0) <= 8000) {
    return `${header}${lines.reverse().join('')}${current}`;
  }
  const budget = 8000 - fixed - omitted.length;
  const inc: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length > budget) break;
    inc.push(line);
    used += line.length;
  }
  return `${header}${omitted}${inc.reverse().join('')}${current}`;
}

export async function admitChatRun(
  db: Database,
  input: {
    agentId: string;
    message: string;
    conversationId?: string;
    trigger?: RunTrigger;
    evalRunId?: string;
    agentVersion?: number;
    definitionSnapshot?: AgentDefinition | null;
    title?: string;
    userContent?: unknown;
    subject: ExecutionSubject;
    channel?: {
      channelId: string;
      channelMessageId: string;
      filterContext?: (text: string) => string | null;
    };
    attachments?: MessageAttachment[];
    budgetExempt?: boolean;
    allowDisabled?: boolean;
    regenerate?: true;
    regeneratePrompt?: { messageId: string; text: string };
    policyEventId?: string;
    consumePolicyApprovalId?: string;
    externalRequest?: ExternalRequest;
  },
): Promise<{
  run: AgentRun;
  conversationId: string;
  userMessageUuid: string;
  regenerate?: { replacesRunId: string; forkFromMessageUuid?: string; prompt: string };
  replayed?: true;
}> {
  return db.transaction(async (tx) => {
    let externalRequestId: string | undefined;
    if (input.externalRequest) {
      const ins = await C.insertIgnore(tx, erk, {
        id: newId('externalRequest'),
        ...input.externalRequest,
      });
      if (ins) externalRequestId = ins.id;
      else {
        const ex = await findExternalRequestRun(tx, input.externalRequest);
        if (!ex) fail('CONFLICT', '同一幂等键已用于不同的请求');
        return { run: ex, conversationId: ex.conversationId, userMessageUuid: '', replayed: true };
      }
    }

    const def =
      input.definitionSnapshot ??
      (input.agentVersion === undefined
        ? null
        : ((await getAgentVersion(tx, input.agentId, input.agentVersion))?.definition ?? null));
    await C.lockRunResources(tx, input.agentId, def?.agent.subAgentIds);
    const [owner] = await tx
      .select(C.pickCols(ag, 'id', 'enabled', 'archivedAt', 'deletedAt', 'model'))
      .from(ag)
      .where(eq(ag.id, input.agentId))
      .limit(1)
      .for('key share');
    if (!owner) notFound('agent');
    if (isAgentInactive(owner)) fail('AGENT_DISABLED', '该智能体已归档或删除，无法发起新对话');
    if (!owner.enabled && input.allowDisabled !== true)
      fail('AGENT_DISABLED', CHAT_AGENT_DISABLED_MESSAGE);
    if (!input.channel && input.trigger === 'channel')
      fail('INVALID_INPUT', '频道触发必须带频道与来源消息');
    if (!input.budgetExempt) {
      await assertRunBudget(tx, {
        agentId: input.agentId,
        initiatedBy: input.subject.kind === 'user' ? input.subject.businessId : null,
        definition: def,
      });
    }

    let conversationId: string;
    let convSdkSessionId: string | null = null;
    let channelContext: string | null = null;
    if (input.channel) {
      const { channelId, channelMessageId } = input.channel;
      if (input.subject.kind !== 'user') fail('INVALID_INPUT', '频道触发必须由自然人发起');
      const ch = await lockChannelRow(tx, channelId);
      if (!ch) fail('NOT_FOUND', '频道不存在，可能已被删除');
      if (ch.archivedAt !== null) fail('CONFLICT', '频道已归档，无法触发智能体');
      const role = await channelMemberRole(tx, channelId, input.subject.businessId);
      if (role === null) fail('NOT_FOUND', '频道不存在，可能已被删除');
      if (role === 'viewer') fail('FORBIDDEN', '当前频道角色不能触发智能体');
      const [trig] = await tx
        .select(C.pickCols(chm, 'seq', 'kind', 'authorBusinessId'))
        .from(chm)
        .where(and(eq(chm.id, channelMessageId), eq(chm.channelId, channelId)))
        .limit(1);
      if (!trig) fail('NOT_FOUND', '触发消息不存在，可能已被删除');
      if (trig.kind !== 'human' || trig.authorBusinessId !== input.subject.businessId) {
        fail('FORBIDDEN', '只能从自己发送的频道消息触发智能体');
      }
      const binding = await C.forUpd(
        tx,
        cab,
        eq(cab.channelId, channelId),
        eq(cab.agentId, input.agentId),
      );
      if (!binding) notFound('agent', '该智能体未加入频道，无法触发');
      if (binding.status !== 'active') fail('CONFLICT', '该智能体在频道内已断开，无法触发');
      const ctxRows = await tx
        .select(C.pickCols(chm, 'kind', 'authorBusinessId', 'agentId', 'body', 'attachments'))
        .from(chm)
        .where(
          and(eq(chm.channelId, channelId), gt(chm.seq, binding.contextSeq), lt(chm.seq, trig.seq)),
        )
        .orderBy(desc(chm.seq))
        .limit(21);
      channelContext = buildChannelContext(
        ctxRows.slice(0, 20).flatMap((r) => {
          const filter = input.channel?.filterContext;
          if (!filter) return [r];
          const body = filter(r.body + attachNames(r));
          return body === null ? [] : [{ ...r, body, attachments: null }];
        }),
        ctxRows.length > 20,
      );
      if (binding.conversationId === null) {
        const ex = await C.forUpd(
          tx,
          cv,
          eq(cv.channelId, channelId),
          eq(cv.agentId, input.agentId),
        );
        if (ex) conversationId = ex.id;
        else {
          conversationId = newId('conversation');
          await createConversation(tx, {
            id: conversationId,
            agentId: input.agentId,
            title: input.title ?? input.message.slice(0, 80),
            subject: input.subject,
            channelId,
          });
        }
        await tx
          .update(cab)
          .set({ conversationId })
          .where(and(eq(cab.channelId, channelId), eq(cab.agentId, input.agentId)));
      } else {
        conversationId = binding.conversationId;
        const lane = await C.forUpd(tx, cv, eq(cv.id, conversationId));
        if (lane?.channelId !== channelId || lane.agentId !== input.agentId) {
          fail('INTERNAL_ERROR', '频道智能体会话与绑定不一致，请刷新后重试');
        }
      }
    } else if (input.conversationId === undefined) {
      conversationId = newId('conversation');
      await createConversation(tx, {
        id: conversationId,
        agentId: input.agentId,
        title: input.title ?? input.message.slice(0, 80),
        subject: input.subject,
      });
    } else {
      conversationId = input.conversationId;
      const conv = await C.forUpd(tx, cv, eq(cv.id, conversationId));
      if (!conv || conv.agentId !== input.agentId)
        notFound('conversation', CONVERSATION_NOT_IN_AGENT_MESSAGE);
      convSdkSessionId = conv.sdkSessionId;
    }

    if (
      await C.existsWhere(
        tx,
        ar,
        eq(ar.conversationId, conversationId),
        inArray(ar.status, [...ACTIVE_RUN_STATUSES]),
      )
    ) {
      fail('CONFLICT', '该会话仍有运行未结束，请等待完成或取消后再发送');
    }

    let regenerated:
      | { replacesRunId: string; forkFromMessageUuid?: string; prompt: string }
      | undefined;
    let regenUserUuid = '';
    if (input.regenerate === true) {
      if (input.conversationId === undefined) fail('INVALID_INPUT', '重新生成需要指定会话');
      const u = await getLastUserMessage(tx, conversationId);
      if (!u?.runId) fail('CONFLICT', REGENERATE_MISSING_MESSAGE);
      if (input.regeneratePrompt && input.regeneratePrompt.messageId !== u.id) {
        fail('CONFLICT', '会话最新消息已变化，请重新生成');
      }
      const beforeU = sql`(select b.created_at, b.id from ${msg} b where b.id = ${u.id} and b.conversation_id = ${conversationId})`;
      if (
        await C.existsWhere(
          tx,
          msg,
          eq(msg.conversationId, conversationId),
          sql`(${msg.createdAt}, ${msg.id}) > ${beforeU}`,
          sql`${msg.runId} is distinct from ${u.runId}`,
        )
      ) {
        fail('CONFLICT', '只能重新生成最后一轮回复');
      }
      let forkFromMessageUuid: string | undefined;
      if (
        await C.existsWhere(
          tx,
          msg,
          eq(msg.conversationId, conversationId),
          sql`(${msg.createdAt}, ${msg.id}) < ${beforeU}`,
        )
      ) {
        const [p] = await tx
          .select({ uuid: msg.sdkMessageUuid })
          .from(msg)
          .where(
            and(
              eq(msg.conversationId, conversationId),
              eq(msg.role, 'assistant'),
              isNotNull(msg.sdkMessageUuid),
              sql`${msg.content}->>'parentToolUseId' is null`,
              sql`(${msg.createdAt}, ${msg.id}) < ${beforeU}`,
            ),
          )
          .orderBy(desc(msg.createdAt), desc(msg.id))
          .limit(1);
        if (convSdkSessionId === null || !p?.uuid) {
          fail('CONFLICT', '该会话的历史缺少可用的 SDK 会话记录，无法重新生成；请重新对话后再试');
        }
        forkFromMessageUuid = p.uuid;
      }
      regenUserUuid = u.sdkMessageUuid ?? '';
      regenerated = {
        replacesRunId: u.runId,
        ...(forkFromMessageUuid ? { forkFromMessageUuid } : {}),
        prompt: input.regeneratePrompt?.text ?? messageText(u.content) ?? '',
      };
    }

    if (input.consumePolicyApprovalId !== undefined) {
      const locked = await getApprovedPolicyApprovalForConversation(tx, conversationId);
      const consumed = await consumePolicyApproval(
        tx,
        input.consumePolicyApprovalId,
        locked?.destination ?? undefined,
      );
      if (!consumed) fail('CONTENT_APPROVAL_REQUIRED', POLICY_APPROVAL_STALE_MESSAGE);
    }
    const model = def?.agent.model ?? owner.model;
    const run = await createRun(tx, {
      id: newId('run'),
      conversationId,
      agentId: input.agentId,
      ...(input.evalRunId === undefined ? {} : { evalRunId: input.evalRunId }),
      model,
      providerId: await selectProviderForModel(tx, model ?? null),
      departmentId:
        input.subject.kind === 'user'
          ? await getDepartmentIdForBusinessId(tx, input.subject.businessId)
          : null,
      serverIds: def === null ? await getAgentServerIds(tx, input.agentId) : def.agent.serverIds,
      subject: input.subject,
      ...(input.channel
        ? {
            trigger: 'channel' as const,
            channelId: input.channel.channelId,
            channelTriggerMessageId: input.channel.channelMessageId,
          }
        : input.trigger === undefined
          ? {}
          : { trigger: input.trigger }),
      ...(input.agentVersion === undefined ? {} : { agentVersion: input.agentVersion }),
      ...(input.definitionSnapshot === undefined
        ? {}
        : { definitionSnapshot: input.definitionSnapshot }),
    });
    if (input.consumePolicyApprovalId !== undefined)
      await linkPolicyApprovalToRun(tx, input.consumePolicyApprovalId, run.id);
    if (input.policyEventId !== undefined)
      await linkPolicyEventToRun(tx, input.policyEventId, run.id);

    const userMessageUuid = regenerated ? regenUserUuid : crypto.randomUUID();
    if (!regenerated) {
      const attach = input.attachments === undefined ? {} : { attachments: input.attachments };
      await appendMessage(tx, {
        id: newId('message'),
        conversationId,
        role: 'user',
        senderBusinessId: input.subject.kind === 'user' ? input.subject.businessId : null,
        content:
          channelContext === null
            ? (input.userContent ?? { type: 'text', text: input.message, ...attach })
            : { type: 'text', text: `${channelContext}${input.message}`, ...attach },
        runId: run.id,
        sdkMessageUuid: userMessageUuid,
        ...(input.channel ? { channelMessageId: input.channel.channelMessageId } : {}),
      });
    }
    if (externalRequestId)
      await tx.update(erk).set({ runId: run.id }).where(eq(erk.id, externalRequestId));
    return {
      run,
      conversationId,
      userMessageUuid,
      ...(regenerated ? { regenerate: regenerated } : {}),
    };
  });
}

// ── Conversation Search ──

const normWs = (v: SQLWrapper) =>
  sql<string>`regexp_replace(replace(${v}, chr(160), ' '), '\\s+', ' ', 'g')`;
const normMsgText = () =>
  normWs(sql<string | null>`case
    when jsonb_typeof(${msg.content}) = 'object' and ${msg.content}->>'type' = 'text' then ${msg.content}->>'text'
    when jsonb_typeof(${msg.content}) = 'array' then (
      select string_agg(elem->>'text', E'\\n') from jsonb_array_elements(${msg.content}) as elem where elem->>'type' = 'text'
    ) end`);

type SearchOpts = {
  q: string;
  agentId?: string | undefined;
  limit: number;
  before?: string | undefined;
  access: AccessFilter;
};
type SearchRow = {
  id: string;
  agentId: string;
  agentName: string;
  title: string;
  updatedAt: Date;
  match: { kind: 'id' | 'title' | 'message'; excerpt: string | null } | null;
};

export function searchConversations(
  db: Database,
  options: SearchOpts & { before?: never },
): Promise<{ items: SearchRow[]; nextBefore: string | null }>;
export function searchConversations(
  db: Database,
  options: SearchOpts,
): Promise<{ items: SearchRow[]; nextBefore: string | null } | null>;
export async function searchConversations(
  db: Database,
  o: SearchOpts,
): Promise<{ items: SearchRow[]; nextBefore: string | null } | null> {
  const needle = o.q === '' ? null : sql<string>`lower(${normWs(sql`${o.q}::text`)})`;
  const idMatch = sql`strpos(lower(${normWs(cv.id)}), ${needle}) > 0`;
  const titleMatch = sql`strpos(lower(${normWs(cv.title)}), ${needle}) > 0`;
  const res = await C.keysetPage(db, {
    table: cv,
    cursor: o.before,
    limit: o.limit,
    column: cv.lastMessageAt,
    valueCursor: (r: { cursorValue: string }) => r.cursorValue,
    cursorKind: 'timestamp',
    where: [
      C.optEq(cv.agentId, o.agentId),
      convAccess(o.access),
      isNull(cv.channelId),
      needle === null
        ? undefined
        : sql`(${idMatch} or ${titleMatch} or exists (select 1 from ${msg} where ${msg.conversationId} = ${cv.id} and ${msg.role} in ('user', 'assistant') and strpos(lower(${normMsgText()}), ${needle}) > 0))`,
    ],
    load: ({ where, limit }: C.LoadArgs) =>
      db
        .select({
          id: cv.id,
          agentId: cv.agentId,
          agentName: ag.name,
          title: cv.title,
          updatedAt: cv.lastMessageAt,
          cursorValue: C.cursorValueSql(cv.lastMessageAt),
          matchKind: sql<
            'id' | 'title' | 'message' | null
          >`case when ${idMatch} then 'id' when ${titleMatch} then 'title' when ${needle}::text is not null then 'message' end`,
        })
        .from(cv)
        .innerJoin(ag, eq(ag.id, cv.agentId))
        .where(where)
        .orderBy(desc(cv.lastMessageAt), desc(cv.id))
        .limit(limit),
  });
  if (!res) return null;
  const excerptById = new Map<string, string | null>();
  if (needle !== null && res.items.length > 0) {
    const rows = await db.execute<{ conversationId: string; excerpt: string | null }>(sql`
      select distinct on (${msg.conversationId}) ${msg.conversationId} as "conversationId",
        substr(normalized.body, greatest(1, strpos(lower(normalized.body), ${needle}) - ((240 - char_length(${needle})) / 2)::int), 240) as excerpt
      from ${msg} cross join lateral (select ${normMsgText()} as body) normalized
      where ${msg.conversationId} in (${sql.join(
        res.items.map((r) => sql`${r.id}`),
        sql`, `,
      )})
        and ${msg.role} in ('user', 'assistant') and strpos(lower(normalized.body), ${needle}) > 0
      order by ${msg.conversationId}, ${msg.createdAt} desc, ${msg.id} desc
    `);
    for (const r of rows) excerptById.set(r.conversationId, r.excerpt);
  }
  return {
    items: res.items.map(({ cursorValue: _, matchKind, ...r }) => ({
      ...r,
      match:
        needle === null
          ? null
          : matchKind === 'id' || matchKind === 'title'
            ? { kind: matchKind, excerpt: null }
            : { kind: 'message' as const, excerpt: excerptById.get(r.id) ?? null },
    })),
    nextBefore: res.nextCursor,
  };
}

// ── Output Shares ──

const activeShare = isNull(os.revokedAt);

export const createOutputShare = (
  db: DbHandle,
  i: Omit<typeof os.$inferInsert, 'id' | 'revokedAt' | 'createdAt'>,
) => C.insertOne(db, os, { id: newId('outputShare'), ...i });
export const findActiveOutputShareById = (db: Database, id: string) =>
  C.getById(db, os, id, activeShare);
export const findOutputShareByTriple = async (
  db: DbHandle,
  cId: string,
  rId: string,
  path: string,
) =>
  C.first(
    await C.listRows(db, os, {
      where: [eq(os.conversationId, cId), eq(os.runId, rId), eq(os.path, path), activeShare],
      orderBy: [desc(os.createdAt)],
      limit: 1,
    }),
  );
export const listOutputSharesByTriple = (db: Database, cId: string, rId: string, path: string) =>
  C.listRows(db, os, {
    where: [eq(os.conversationId, cId), eq(os.runId, rId), eq(os.path, path)],
    orderBy: [desc(os.createdAt), desc(os.id)],
  });
export const revokeOutputShare = (db: Database, id: string) =>
  C.updateById(db, os, id, { revokedAt: new Date() }, activeShare);

export const listActiveOutputSharesOwnedBy = (
  db: Database,
  o: { businessId: string; cursor?: string; limit: number },
) =>
  C.keysetPage(db, {
    table: os,
    cursor: o.cursor,
    limit: o.limit,
    where: [
      activeShare,
      exists(
        db
          .select({ id: cv.id })
          .from(cv)
          .where(and(eq(cv.id, os.conversationId), eq(cv.createdBy, o.businessId))),
      ),
    ],
    load: ({ where, limit }) =>
      db
        .select({
          ...C.pickCols(
            os,
            'id',
            'conversationId',
            'runId',
            'path',
            'sha256',
            'tokenEncrypted',
            'createdAt',
          ),
          conversationTitle: cv.title,
          agentId: cv.agentId,
        })
        .from(os)
        .innerJoin(cv, eq(cv.id, os.conversationId))
        .where(where)
        .orderBy(desc(os.createdAt), desc(os.id))
        .limit(limit),
  });

export const findOwnedOutputShareById = async (db: Database, businessId: string, id: string) =>
  C.first(
    await db
      .select(C.pickCols(os, 'id', 'conversationId', 'runId', 'path', 'revokedAt'))
      .from(os)
      .innerJoin(cv, eq(cv.id, os.conversationId))
      .where(and(eq(os.id, id), eq(cv.createdBy, businessId)))
      .limit(1),
  );

export const revokeOwnedOutputShare = (db: Database, businessId: string, id: string) =>
  C.updateById(
    db,
    os,
    id,
    { revokedAt: new Date() },
    activeShare,
    sql`exists (select 1 from ${cv} where ${cv.id} = ${os.conversationId} and ${cv.createdBy} = ${businessId})`,
  );

// ── OpenUI ──

type CatalogTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  approvalMode: 'allow' | 'ask' | 'deny';
  toolId?: string;
  method?: string;
  pathTemplate?: string;
  paramsIn?: string;
  baseUrl?: string;
};

const matchPat = (p: string, tool: string, srv: string) =>
  p === tool || p === `mcp__${srv}` || p === `mcp__${srv}__*`;
const cmpAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function readHttpCatalog(config: Record<string, unknown>): CatalogTool[] {
  if (!Array.isArray(config.toolCatalog)) return [];
  return config.toolCatalog.flatMap((item) => {
    if (!isRecord(item) || typeof item.name !== 'string') return [];
    return [
      {
        name: item.name,
        description: typeof item.description === 'string' ? item.description : '',
        inputSchema: isRecord(item.inputSchema)
          ? item.inputSchema
          : { type: 'object', properties: {} },
        ...(isRecord(item.outputSchema) ? { outputSchema: item.outputSchema } : {}),
        approvalMode: 'allow' as const,
      },
    ];
  });
}

function collectOpenUiTools(
  agent: { allowedTools: readonly string[]; disallowedTools: readonly string[] },
  entries: ReadonlyArray<{
    serverId: string;
    serverName: string;
    kind: 'http' | 'generated';
    tools: readonly CatalogTool[];
  }>,
) {
  const allow = agent.allowedTools.filter((r) => r.startsWith('mcp__'));
  const deny = agent.disallowedTools.filter((r) => r.startsWith('mcp__'));
  return entries.flatMap((s) =>
    s.tools.flatMap((t) => {
      const name = `mcp__${s.serverName}__${t.name}`;
      if (deny.some((p) => matchPat(p, name, s.serverName))) return [];
      if (allow.length > 0 && !allow.some((p) => matchPat(p, name, s.serverName))) return [];
      return [{ serverId: s.serverId, serverName: s.serverName, kind: s.kind, ...t, name }];
    }),
  );
}

const mapGenTool = (
  t: {
    id: string;
    name: string;
    description: string;
    method: string;
    pathTemplate: string;
    paramsIn: string;
    inputSchema: Record<string, unknown>;
    outputSchema?: unknown;
    approvalMode: 'allow' | 'ask' | 'deny';
  },
  baseUrl: string,
): CatalogTool => ({
  name: t.name,
  description: t.description,
  inputSchema: t.inputSchema,
  ...(isRecord(t.outputSchema) ? { outputSchema: t.outputSchema } : {}),
  approvalMode: t.approvalMode,
  toolId: t.id,
  method: t.method,
  pathTemplate: t.pathTemplate,
  paramsIn: t.paramsIn,
  baseUrl,
});

export async function listOpenUiTools(db: Database, agentId: string) {
  const [agent] = await db
    .select(C.pickCols(ag, 'allowedTools', 'disallowedTools'))
    .from(ag)
    .where(eq(ag.id, agentId))
    .limit(1);
  if (!agent) return [];
  const rows = await db
    .select({ serverId: sv.id, serverName: sv.name, kind: sv.kind, config: sv.config })
    .from(asrv)
    .innerJoin(sv, eq(asrv.serverId, sv.id))
    .where(and(eq(asrv.agentId, agentId), inArray(sv.kind, ['http', 'generated'] as const)))
    .orderBy(asc(sv.name), asc(sv.id));
  const genIds = rows.filter((r) => r.kind === 'generated').map((r) => r.serverId);
  const genTools = genIds.length
    ? await db
        .select(
          C.pickCols(
            at,
            'id',
            'serverId',
            'name',
            'description',
            'method',
            'pathTemplate',
            'paramsIn',
            'inputSchema',
            'outputSchema',
            'approvalMode',
          ),
        )
        .from(at)
        .where(and(inArray(at.serverId, genIds), eq(at.enabled, true)))
        .orderBy(asc(at.serverId), asc(at.name))
    : [];
  const bySrv = Map.groupBy(genTools, (t) => t.serverId);
  return collectOpenUiTools(
    agent,
    rows.flatMap((s) => {
      if (s.kind !== 'http' && s.kind !== 'generated') return [];
      const baseUrl = typeof s.config.baseUrl === 'string' ? s.config.baseUrl : '';
      const tools =
        s.kind === 'generated'
          ? (bySrv.get(s.serverId) ?? []).map((t) => mapGenTool(t, baseUrl))
          : readHttpCatalog(s.config);
      return [{ serverId: s.serverId, serverName: s.serverName, kind: s.kind, tools }];
    }),
  );
}

export function listOpenUiToolsFromSnapshot(
  agent: { allowedTools: readonly string[]; disallowedTools: readonly string[] },
  serverRows: readonly AgentDefinition['resources']['servers'][number][],
) {
  const ordered = serverRows
    .filter(
      (s): s is AgentDefinition['resources']['servers'][number] & { kind: 'http' | 'generated' } =>
        s.kind === 'http' || s.kind === 'generated',
    )
    .toSorted((a, b) => cmpAsc(a.name, b.name) || cmpAsc(a.id, b.id));
  return collectOpenUiTools(
    agent,
    ordered.map((s) => {
      const baseUrl = typeof s.config.baseUrl === 'string' ? s.config.baseUrl : '';
      const tools =
        s.kind === 'generated'
          ? (s.tools ?? [])
              .filter((t) => t.enabled)
              .toSorted((a, b) => cmpAsc(a.name, b.name))
              .map((t) => mapGenTool(t, baseUrl))
          : readHttpCatalog(s.config);
      return { serverId: s.id, serverName: s.name, kind: s.kind, tools };
    }),
  );
}

export async function cacheServerToolCatalog(
  db: Database,
  serverId: string,
  tools: Array<{
    name: string;
    title?: string | undefined;
    description?: string | undefined;
    inputSchema?: Record<string, unknown> | undefined;
    outputSchema?: Record<string, unknown> | undefined;
  }>,
) {
  const catalog = tools.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
    ...(isRecord(t.outputSchema) ? { outputSchema: t.outputSchema } : {}),
  }));
  await db
    .update(sv)
    .set({
      config: sql`jsonb_set(${sv.config}, '{toolCatalog}', ${JSON.stringify(catalog)}::jsonb, true)`,
    })
    .where(eq(sv.id, serverId));
}

export const getMessageInConversation = async (
  db: Database,
  conversationId: string,
  messageId: string,
) =>
  C.first(
    await db
      .select(
        C.pickCols(
          msg,
          'id',
          'role',
          'uiFormat',
          'content',
          'uiProgram',
          'uiState',
          'runId',
          'sdkMessageUuid',
        ),
      )
      .from(msg)
      .where(and(eq(msg.id, messageId), eq(msg.conversationId, conversationId)))
      .limit(1),
  );

async function getRunDefSnapshot(db: Database, runId: string): Promise<AgentDefinition | null> {
  const [run] = await db
    .select(C.pickCols(ar, 'agentId', 'agentVersion', 'definitionSnapshot'))
    .from(ar)
    .where(eq(ar.id, runId))
    .limit(1);
  if (!run) return null;
  if (run.definitionSnapshot !== null) return run.definitionSnapshot;
  return run.agentVersion === null
    ? null
    : ((await getAgentVersion(db, run.agentId, run.agentVersion))?.definition ?? null);
}

export async function getRunDefinitionSnapshotForMessage(
  db: Database,
  conversationId: string,
  message: { runId: string | null; sdkMessageUuid: string | null },
): Promise<AgentDefinition | null> {
  if (message.runId !== null) return getRunDefSnapshot(db, message.runId);
  if (message.sdkMessageUuid === null) return null;
  let curId = conversationId;
  const visited = new Set([conversationId]);
  for (let depth = 0; depth < 16; depth += 1) {
    const parentId = await C.val(db, cv, cv.parentId, eq(cv.id, curId));
    if (!parentId || visited.has(parentId)) return null;
    visited.add(parentId);
    curId = parentId;
    const runId = await C.val(
      db,
      msg,
      msg.runId,
      eq(msg.conversationId, curId),
      eq(msg.sdkMessageUuid, message.sdkMessageUuid),
      eq(msg.role, 'assistant'),
      eq(msg.uiFormat, 'openui'),
      isNotNull(msg.runId),
    );
    if (runId) return getRunDefSnapshot(db, runId);
  }
  return null;
}

export const patchMessageUiState = (
  db: Database,
  conversationId: string,
  messageId: string,
  blockKey: string,
  state: Record<string, unknown>,
  maxTotalBytes: number,
): Promise<'ok' | 'not_found' | 'too_large'> =>
  db.transaction(async (tx) => {
    const row = await C.forUpd(
      tx,
      msg,
      eq(msg.id, messageId),
      eq(msg.conversationId, conversationId),
      eq(msg.role, 'assistant'),
      eq(msg.uiFormat, 'openui'),
    );
    if (!row) return 'not_found';
    const existing =
      isRecord(row.uiState) && row.uiState.version === 1 && isRecord(row.uiState.blocks)
        ? row.uiState.blocks
        : {};
    const next = { version: 1, blocks: { ...existing, [blockKey]: state } };
    if (Buffer.byteLength(JSON.stringify(next), 'utf8') > maxTotalBytes) return 'too_large';
    await tx.update(msg).set({ uiState: next }).where(eq(msg.id, messageId));
    return 'ok';
  });

const aprCols = () => C.pickCols(apr, 'id', 'approvedAt', 'authorizationExpiresAt');

export async function requestOpenUiApproval(
  db: Database,
  i: {
    conversationId: string;
    messageId: string;
    serverId: string;
    toolName: string;
    decisionHash: string;
  },
) {
  const [row] = await db
    .insert(apr)
    .values({ id: newId('approval'), runId: null, source: 'openui', ...i })
    .onConflictDoUpdate({
      target: [apr.conversationId, apr.serverId, apr.toolName, apr.decisionHash],
      targetWhere: isNull(apr.runId),
      set: {
        messageId: i.messageId,
        approvedAt: null,
        approvedByBusinessId: null,
        authorizationExpiresAt: null,
      },
      setWhere: sql`${apr.approvedAt} is null or ${apr.authorizationExpiresAt} is null or ${apr.authorizationExpiresAt} <= now()`,
    })
    .returning(aprCols());
  if (row) return row;
  return C.mustFirst(
    await db
      .select(aprCols())
      .from(apr)
      .where(
        and(
          eq(apr.conversationId, i.conversationId),
          isNull(apr.runId),
          eq(apr.serverId, i.serverId),
          eq(apr.toolName, i.toolName),
          eq(apr.decisionHash, i.decisionHash),
        ),
      )
      .limit(1),
    'approval insert',
  );
}

export async function approveOpenUiApproval(
  db: Database,
  conversationId: string,
  approvalId: string,
  approvedByBusinessId: string | null = null,
) {
  const [row] = await db
    .update(apr)
    .set({
      approvedAt: sql`now()`,
      approvedByBusinessId,
      authorizationExpiresAt: sql`now() + interval '8 hours'`,
    })
    .where(
      and(
        eq(apr.id, approvalId),
        eq(apr.conversationId, conversationId),
        isNull(apr.runId),
        isNull(apr.approvedAt),
      ),
    )
    .returning(aprCols());
  if (row) return row;
  const [ex] = await db
    .select({ ...aprCols(), valid: sql<boolean>`${apr.authorizationExpiresAt} > now()` })
    .from(apr)
    .where(and(eq(apr.id, approvalId), eq(apr.conversationId, conversationId), isNull(apr.runId)))
    .limit(1);
  if (!ex) return null;
  if (ex.valid === true) {
    return {
      id: ex.id,
      approvedAt: ex.approvedAt,
      authorizationExpiresAt: ex.authorizationExpiresAt,
    };
  }
  throw new AppError(
    'CONFLICT',
    '该批准已过期，不能直接重新批准；请重新发起工具调用生成新的待批准记录',
  );
}

export const getOpenUiApproval = async (
  db: Database,
  conversationId: string,
  serverId: string,
  toolName: string,
  decisionHash: string,
) =>
  C.first(
    await db
      .select(aprCols())
      .from(apr)
      .where(
        and(
          eq(apr.conversationId, conversationId),
          eq(apr.serverId, serverId),
          eq(apr.toolName, toolName),
          eq(apr.decisionHash, decisionHash),
          isNull(apr.runId),
          gt(apr.authorizationExpiresAt, sql`now()`),
        ),
      )
      .limit(1),
  );

export const outputShares = { create: createOutputShare, findByTriple: findOutputShareByTriple };
export const openui = { getOpenUiApproval };
