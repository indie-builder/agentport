import { fail, messageText } from '@agentport/core';
import {
  ACTIVE_RUN_STATUSES,
  type AgentDefinition,
  type ChatMessageRole,
  type ExecutionSubject,
  type RunTrigger,
} from '@agentport/shared';
import { and, asc, desc, eq, exists, inArray, isNotNull, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { newId } from '../../id.js';
import { agentRuns, conversations, messages } from '../../schema.js';
import {
  definedPatch,
  existsWhere,
  firstOrNull,
  getById,
  insertRow,
  pickOne,
  updateOne,
} from '../crud.js';
import { cancelPendingRunFailedWebhooks } from '../integrations.js';
import { type CursorPage, keysetBound, keysetQueryPage } from '../pagination.js';
import { neverStartedFailureFilter } from '../run-interactions.js';
import {
  consumePolicyApproval,
  getApprovedPolicyApprovalForConversation,
  linkPolicyApprovalToRun,
  POLICY_APPROVAL_STALE_MESSAGE,
} from '../security.js';
import { conversationSubject, getConversation } from './conversations.js';

export type Message = typeof messages.$inferSelect;
export type AgentRun = typeof agentRuns.$inferSelect;
type RunPatch = Partial<
  Pick<
    AgentRun,
    'status' | 'sessionId' | 'sandboxId' | 'startedAt' | 'endedAt' | 'error' | 'costUsd' | 'turns'
  >
>;

const INSERT_CHUNK = 500;

export { messageText };

export function listMessages(
  db: DbHandle,
  conversationId: string,
  options?: { limit?: number; before?: string } & { before?: never },
): Promise<Message[]>;
export function listMessages(
  db: DbHandle,
  conversationId: string,
  options: { limit?: number; before?: string },
): Promise<Message[] | null>;
export async function listMessages(
  db: DbHandle,
  conversationId: string,
  options: { limit?: number; before?: string } = {},
): Promise<Message[] | null> {
  if (options.limit !== undefined) {
    const page = await listMessagePage(db, conversationId, {
      limit: options.limit,
      cursor: options.before,
    });
    return page?.items.reverse() ?? null;
  }
  const filters: SQL[] = [eq(messages.conversationId, conversationId)];
  if (options.before !== undefined) {
    if (options.before.includes('\u0000')) return null;
    if (!(await existsWhere(db, messages, and(...filters, eq(messages.id, options.before)))))
      return null;
    filters.push(keysetBound(messages, options.before, messages.createdAt, 'desc'));
  }
  return db
    .select()
    .from(messages)
    .where(and(...filters))
    .orderBy(asc(messages.createdAt), asc(messages.id));
}

export async function getRunUserMessageText(db: DbHandle, runId: string) {
  const [row] = await db
    .select({ content: messages.content })
    .from(messages)
    .where(and(eq(messages.runId, runId), eq(messages.role, 'user')))
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(1);
  return messageText(row?.content);
}

export const requeueInfraFailedRun = (
  db: DbHandle,
  runId: string,
  text?: string,
  consumePolicyApprovalId?: string,
) =>
  db.transaction(async (tx) => {
    const [updated] = await tx
      .update(agentRuns)
      .set({ status: 'queued', endedAt: null, error: null, errorKind: null })
      .where(and(eq(agentRuns.id, runId), neverStartedFailureFilter()))
      .returning({ conversationId: agentRuns.conversationId });
    if (updated === undefined) return false;
    if (consumePolicyApprovalId !== undefined) {
      const lockedRoute = await getApprovedPolicyApprovalForConversation(
        tx,
        updated.conversationId,
      );
      const consumed = await consumePolicyApproval(
        tx,
        consumePolicyApprovalId,
        lockedRoute?.destination ?? undefined,
      );
      if (consumed === null || (consumed.runId !== null && consumed.runId !== runId)) {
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

export async function updateRunUserMessageText(db: DbHandle, runId: string, text: string) {
  const queuedRun = db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, 'queued')))
    .for('update');
  const [updated] = await db
    .update(messages)
    .set({ content: { type: 'text', text } })
    .where(and(eq(messages.runId, runId), eq(messages.role, 'user'), exists(queuedRun)))
    .returning({ id: messages.id });
  return updated !== undefined;
}

export async function getLastUserMessage(db: DbHandle, conversationId: string) {
  return firstOrNull(
    await db
      .select({
        id: messages.id,
        content: messages.content,
        runId: messages.runId,
        sdkMessageUuid: messages.sdkMessageUuid,
      })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.role, 'user')))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(1),
  );
}

export const listMessagePage = (
  db: DbHandle,
  conversationId: string,
  options: { limit: number; cursor?: string | undefined },
): Promise<CursorPage<Message> | null> =>
  keysetQueryPage(db, {
    table: messages,
    cursor: options.cursor,
    limit: options.limit,
    where: [eq(messages.conversationId, conversationId)],
  });

export async function insertMessages(db: DbHandle, rows: Array<typeof messages.$inferInsert>) {
  for (let i = 0; i < rows.length; i += INSERT_CHUNK)
    await db.insert(messages).values(rows.slice(i, i + INSERT_CHUNK));
}

export async function listConversationMessageUuids(db: DbHandle, conversationId: string) {
  const rows = await db
    .select({ uuid: messages.sdkMessageUuid })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), isNotNull(messages.sdkMessageUuid)));
  return rows.flatMap((row) => (row.uuid === null ? [] : [row.uuid]));
}

export const branchConversation = (
  db: Database,
  input: {
    id: string;
    conversationId: string;
    fromMessageId?: string;
    title?: string;
    subject: ExecutionSubject;
  },
) =>
  db.transaction(async (tx) => {
    const source = await getConversation(tx, input.conversationId);
    if (!source) return null;
    const rows = await listMessages(tx, source.id);
    let cutoffIndex = rows.length - 1;
    if (input.fromMessageId !== undefined) {
      cutoffIndex = rows.findIndex((row) => row.id === input.fromMessageId);
      if (cutoffIndex < 0) return null;
    }
    const copy = rows.slice(0, cutoffIndex + 1);
    const forkPoint = copy.at(-1)?.sdkMessageUuid ?? null;
    if (copy.length > 0 && source.sdkSessionId === null) {
      fail('CONFLICT', '该会话还没有可用的 SDK 会话记录，无法按历史点分支；请重新对话后再试');
    }
    if (copy.length > 0 && !copy.every((row) => row.sdkMessageUuid !== null)) {
      fail(
        'CONFLICT',
        '该会话的历史消息没有 SDK 会话记录（来自旧版本或 SDK 会话已丢失），无法按历史点分支',
      );
    }
    const restriction = await pickOne(
      tx,
      conversations,
      { restricted: conversations.dataDomainRestricted },
      eq(conversations.id, source.id),
    );
    const providerDestination =
      source.providerDestination ??
      (await getApprovedPolicyApprovalForConversation(tx, source.id))?.destination ??
      null;
    const conversation = await insertRow(
      tx,
      conversations,
      {
        id: input.id,
        agentId: source.agentId,
        title: input.title ?? source.title,
        parentId: source.id,
        branchOfMessageId: copy.at(-1)?.id ?? null,
        sdkSessionId: source.sdkSessionId,
        forkFromSdkMessageUuid: forkPoint,
        dataDomainRestricted: source.dataDomainRestricted || (restriction?.restricted ?? false),
        providerDestination,
        ...conversationSubject(input.subject),
      },
      'conversation',
    );
    const messageIds: Record<string, string> = {};
    if (copy.length > 0) {
      await insertMessages(
        tx,
        copy.map((row) => {
          const id = newId('message');
          messageIds[row.id] = id;
          return {
            id,
            conversationId: conversation.id,
            role: row.role,
            senderBusinessId: row.senderBusinessId,
            content: row.content,
            runId: null,
            sdkMessageUuid: row.sdkMessageUuid,
            uiFormat: row.uiFormat,
            uiProgram: row.uiProgram,
            uiState: row.uiState,
            createdAt: row.createdAt,
          };
        }),
      );
    }
    return { conversation, copied: copy.length, messageIds };
  });

export const appendMessage = (
  db: DbHandle,
  input: {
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
  insertRow(
    db,
    messages,
    {
      id: input.id,
      conversationId: input.conversationId,
      role: input.role,
      senderBusinessId: input.senderBusinessId ?? null,
      content: input.content,
      runId: input.runId ?? null,
      channelMessageId: input.channelMessageId ?? null,
      ...definedPatch({ sdkMessageUuid: input.sdkMessageUuid }),
    },
    'message',
  );

const runSubject = (subject: ExecutionSubject) =>
  subject.kind === 'user'
    ? { subjectKind: 'user' as const, initiatedBy: subject.businessId, serviceId: null }
    : { subjectKind: 'service' as const, initiatedBy: null, serviceId: subject.serviceId };

export function listRunMetrics(db: Database, runIds: string[]) {
  if (runIds.length === 0) return Promise.resolve([]);
  const { id, status, turns, latencyMs, inputTokens, outputTokens, costUsd, error, endedAt } =
    agentRuns;
  return db
    .select({ id, status, turns, latencyMs, inputTokens, outputTokens, costUsd, error, endedAt })
    .from(agentRuns)
    .where(inArray(agentRuns.id, runIds));
}

export const getConversationSdkState = (db: DbHandle, conversationId: string) =>
  pickOne(
    db,
    conversations,
    {
      sdkSessionId: conversations.sdkSessionId,
      forkFromSdkMessageUuid: conversations.forkFromSdkMessageUuid,
    },
    eq(conversations.id, conversationId),
  );

export const createRun = (
  db: DbHandle,
  input: {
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
  insertRow(
    db,
    agentRuns,
    {
      id: input.id,
      conversationId: input.conversationId,
      agentId: input.agentId,
      status: 'queued',
      ...runSubject(input.subject),
      ...definedPatch({
        evalRunId: input.evalRunId,
        trigger: input.trigger,
        agentVersion: input.agentVersion,
        model: input.model,
        providerId: input.providerId,
        departmentId: input.departmentId,
        definitionSnapshot: input.definitionSnapshot,
        serverIds: input.serverIds,
        channelId: input.channelId,
        channelTriggerMessageId: input.channelTriggerMessageId,
      }),
    },
    'agent run',
  );

export async function saveSdkState(
  db: DbHandle,
  input: {
    conversationId: string;
    sdkSessionId: string;
    uuidMap?: Array<{ from: string; to: string }>;
  },
) {
  await db
    .update(conversations)
    .set({ sdkSessionId: input.sdkSessionId, forkFromSdkMessageUuid: null })
    .where(eq(conversations.id, input.conversationId));
  if (!input.uuidMap?.length) return;
  const map = sql.join(
    input.uuidMap.map(({ from, to }) => sql`(${from}::text, ${to}::text)`),
    sql`, `,
  );
  await db.execute(sql`
    update ${messages} m set sdk_message_uuid = v.to_uuid from (values ${map}) as v(from_uuid, to_uuid)
    where m.conversation_id = ${input.conversationId} and m.sdk_message_uuid = v.from_uuid
  `);
}

export const getRun = (db: Database, runId: string) => getById(db, agentRuns, runId);

export const updateRun = (db: Database, runId: string, patch: RunPatch) =>
  Object.keys(patch).length === 0
    ? getRun(db, runId)
    : updateOne(db, agentRuns, eq(agentRuns.id, runId), patch);

export const cancelRun = (db: Database, runId: string) =>
  updateOne(
    db,
    agentRuns,
    and(eq(agentRuns.id, runId), inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES])),
    { status: 'cancelled', endedAt: new Date() },
  );
