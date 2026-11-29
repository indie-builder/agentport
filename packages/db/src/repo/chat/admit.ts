import { fail, notFound } from '@agentport/core';
import {
  ACTIVE_RUN_STATUSES,
  type AgentDefinition,
  CHAT_AGENT_DISABLED_MESSAGE,
  CONVERSATION_NOT_IN_AGENT_MESSAGE,
  type ExecutionSubject,
  type MessageAttachment,
  REGENERATE_MISSING_MESSAGE,
  type RunTrigger,
} from '@agentport/shared';
import { and, desc, eq, gt, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import {
  agentRuns,
  agents,
  channelAgentBindings,
  channelMessages,
  conversations,
  externalRequestKeys,
  messages,
} from '../../schema.js';
import { getAgentVersion } from '../agent-configs.js';
import { getAgentServerIds } from '../agents.js';
import { channelMemberRole, lockChannelRow } from '../channels.js';
import { definedPatch, existsWhere, isAgentInactive, pickOne } from '../crud.js';
import { assertRunBudget } from '../governance/budgets.js';
import { getDepartmentIdForBusinessId } from '../governance/org.js';
import { lockRunResources } from '../locks.js';
import { selectProviderForModel } from '../model-providers.js';
import {
  consumePolicyApproval,
  getApprovedPolicyApprovalForConversation,
  linkPolicyApprovalToRun,
  linkPolicyEventToRun,
  POLICY_APPROVAL_STALE_MESSAGE,
} from '../security.js';
import {
  createConversation,
  type ExternalRequest,
  resolveExternalRequestTx,
} from './conversations.js';
import {
  type AgentRun,
  appendMessage,
  createRun,
  getLastUserMessage,
  messageText,
} from './messages.js';

export const CHANNEL_CONTEXT_MESSAGE_LIMIT = 20;
export const CHANNEL_CONTEXT_CHAR_LIMIT = 8000;
const CHANNEL_CONTEXT_HEADER = '【频道上下文】\n';
const CHANNEL_CONTEXT_CURRENT = '【当前消息】\n';
const CHANNEL_CONTEXT_OMITTED = '更早的消息已省略\n';

type ChannelContextMessage = Pick<
  typeof channelMessages.$inferSelect,
  'kind' | 'authorBusinessId' | 'agentId' | 'body' | 'attachments'
>;

export interface AdmitChatRunInput {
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
}

export interface AdmitChatRunResult {
  run: AgentRun;
  conversationId: string;
  userMessageUuid: string;
  regenerate?: { replacesRunId: string; forkFromMessageUuid?: string; prompt: string };
  replayed?: true;
}

const attachmentNames = (m: ChannelContextMessage) =>
  m.attachments?.length ? `（附件：${m.attachments.map((a) => a.filename).join('、')}）` : '';

function channelContextLine(m: ChannelContextMessage) {
  if (m.kind === 'human')
    return `成员 ${(m.authorBusinessId ?? '').slice(-6)}：${m.body}${attachmentNames(m)}\n`;
  return m.kind === 'agent' ? `智能体 ${m.agentId ?? ''}：${m.body}\n` : `系统：${m.body}\n`;
}

export function buildChannelContext(rows: ChannelContextMessage[], truncated: boolean) {
  if (rows.length === 0) return null;
  const lines = rows.map(channelContextLine);
  const fixed = CHANNEL_CONTEXT_HEADER.length + CHANNEL_CONTEXT_CURRENT.length;
  if (
    !truncated &&
    fixed + lines.reduce((sum, l) => sum + l.length, 0) <= CHANNEL_CONTEXT_CHAR_LIMIT
  ) {
    return `${CHANNEL_CONTEXT_HEADER}${lines.reverse().join('')}${CHANNEL_CONTEXT_CURRENT}`;
  }
  const budget = CHANNEL_CONTEXT_CHAR_LIMIT - fixed - CHANNEL_CONTEXT_OMITTED.length;
  const included: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length > budget) break;
    included.push(line);
    used += line.length;
  }
  return `${CHANNEL_CONTEXT_HEADER}${CHANNEL_CONTEXT_OMITTED}${included.reverse().join('')}${CHANNEL_CONTEXT_CURRENT}`;
}

export async function consumeChannelContext(
  db: DbHandle,
  input: { channelId: string; agentId: string; conversationId: string; channelMessageId: string },
) {
  await db
    .update(channelAgentBindings)
    .set({ contextSeq: sql`greatest(${channelAgentBindings.contextSeq}, ${channelMessages.seq})` })
    .from(channelMessages)
    .where(
      and(
        eq(channelAgentBindings.channelId, input.channelId),
        eq(channelAgentBindings.agentId, input.agentId),
        eq(channelAgentBindings.conversationId, input.conversationId),
        eq(channelMessages.channelId, input.channelId),
        eq(channelMessages.id, input.channelMessageId),
      ),
    );
}

async function resolveChannelContextTx(
  tx: Transaction,
  input: {
    agentId: string;
    message: string;
    title?: string;
    subject: ExecutionSubject;
    channel: NonNullable<AdmitChatRunInput['channel']>;
  },
) {
  const { channelId, channelMessageId, filterContext } = input.channel;
  if (input.subject.kind !== 'user') fail('INVALID_INPUT', '频道触发必须由自然人发起');
  const channel = await lockChannelRow(tx, channelId);
  if (!channel) fail('NOT_FOUND', '频道不存在，可能已被删除');
  if (channel.archivedAt !== null) fail('CONFLICT', '频道已归档，无法触发智能体');
  const role = await channelMemberRole(tx, channelId, input.subject.businessId);
  if (role === null) fail('NOT_FOUND', '频道不存在，可能已被删除');
  if (role === 'viewer') fail('FORBIDDEN', '当前频道角色不能触发智能体');
  const trigger = await pickOne(
    tx,
    channelMessages,
    {
      seq: channelMessages.seq,
      kind: channelMessages.kind,
      authorBusinessId: channelMessages.authorBusinessId,
    },
    and(eq(channelMessages.id, channelMessageId), eq(channelMessages.channelId, channelId)),
  );
  if (!trigger) fail('NOT_FOUND', '触发消息不存在，可能已被删除');
  if (trigger.kind !== 'human' || trigger.authorBusinessId !== input.subject.businessId) {
    fail('FORBIDDEN', '只能从自己发送的频道消息触发智能体');
  }
  const bindingScope = and(
    eq(channelAgentBindings.channelId, channelId),
    eq(channelAgentBindings.agentId, input.agentId),
  );
  const [binding] = await tx
    .select({
      conversationId: channelAgentBindings.conversationId,
      status: channelAgentBindings.status,
      contextSeq: channelAgentBindings.contextSeq,
    })
    .from(channelAgentBindings)
    .where(bindingScope)
    .limit(1)
    .for('update');
  if (!binding) notFound('agent', '该智能体未加入频道，无法触发');
  if (binding.status !== 'active') fail('CONFLICT', '该智能体在频道内已断开，无法触发');
  const contextRows = await tx
    .select({
      kind: channelMessages.kind,
      authorBusinessId: channelMessages.authorBusinessId,
      agentId: channelMessages.agentId,
      body: channelMessages.body,
      attachments: channelMessages.attachments,
    })
    .from(channelMessages)
    .where(
      and(
        eq(channelMessages.channelId, channelId),
        gt(channelMessages.seq, binding.contextSeq),
        lt(channelMessages.seq, trigger.seq),
      ),
    )
    .orderBy(desc(channelMessages.seq))
    .limit(CHANNEL_CONTEXT_MESSAGE_LIMIT + 1);
  const channelContext = buildChannelContext(
    contextRows.slice(0, CHANNEL_CONTEXT_MESSAGE_LIMIT).flatMap((row) => {
      if (filterContext === undefined) return [row];
      const body = filterContext(row.body + attachmentNames(row));
      return body === null ? [] : [{ ...row, body, attachments: null }];
    }),
    contextRows.length > CHANNEL_CONTEXT_MESSAGE_LIMIT,
  );
  let conversationId: string;
  if (binding.conversationId === null) {
    const [existing] = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.channelId, channelId), eq(conversations.agentId, input.agentId)))
      .limit(1)
      .for('update');
    conversationId = existing?.id ?? newId('conversation');
    if (!existing) {
      await createConversation(tx, {
        id: conversationId,
        agentId: input.agentId,
        title: input.title ?? input.message.slice(0, 80),
        subject: input.subject,
        channelId,
      });
    }
    await tx.update(channelAgentBindings).set({ conversationId }).where(bindingScope);
  } else {
    conversationId = binding.conversationId;
    const [lane] = await tx
      .select({ agentId: conversations.agentId, channelId: conversations.channelId })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1)
      .for('update');
    if (lane?.channelId !== channelId || lane.agentId !== input.agentId) {
      fail('INTERNAL_ERROR', '频道智能体会话与绑定不一致，请刷新后重试');
    }
  }
  return { conversationId, channelContext };
}

async function resolveConversationTx(tx: Transaction, input: AdmitChatRunInput) {
  let conversationId: string;
  let conversationSdkSessionId: string | null = null;
  let channelContext: string | null = null;
  if (input.channel !== undefined) {
    ({ conversationId, channelContext } = await resolveChannelContextTx(tx, {
      ...input,
      channel: input.channel,
    }));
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
    const [conversation] = await tx
      .select({ agentId: conversations.agentId, sdkSessionId: conversations.sdkSessionId })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1)
      .for('update');
    if (!conversation || conversation.agentId !== input.agentId)
      notFound('conversation', CONVERSATION_NOT_IN_AGENT_MESSAGE);
    conversationSdkSessionId = conversation.sdkSessionId;
  }
  if (
    await existsWhere(
      tx,
      agentRuns,
      and(
        eq(agentRuns.conversationId, conversationId),
        inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
  ) {
    fail('CONFLICT', '该会话仍有运行未结束，请等待完成或取消后再发送');
  }
  return { conversationId, conversationSdkSessionId, channelContext };
}

async function resolveRegenerateTx(
  tx: Transaction,
  input: AdmitChatRunInput,
  conversationId: string,
  conversationSdkSessionId: string | null,
) {
  if (input.regenerate !== true) return { regenerated: undefined, regeneratedUserMessageUuid: '' };
  if (input.conversationId === undefined) fail('INVALID_INPUT', '重新生成需要指定会话');
  const u = await getLastUserMessage(tx, conversationId);
  if (u === null || u.runId === null) fail('CONFLICT', REGENERATE_MISSING_MESSAGE);
  if (input.regeneratePrompt !== undefined && input.regeneratePrompt.messageId !== u.id)
    fail('CONFLICT', '会话最新消息已变化，请重新生成');
  const beforeU = sql`(select b.created_at, b.id from ${messages} b where b.id = ${u.id} and b.conversation_id = ${conversationId})`;
  const msgOp = (op: '<' | '>') =>
    sql`(${messages.createdAt}, ${messages.id}) ${sql.raw(op)} ${beforeU}`;
  if (
    await existsWhere(
      tx,
      messages,
      and(
        eq(messages.conversationId, conversationId),
        msgOp('>'),
        sql`${messages.runId} is distinct from ${u.runId}`,
      ),
    )
  ) {
    fail('CONFLICT', '只能重新生成最后一轮回复');
  }
  let forkFromMessageUuid: string | undefined;
  if (
    await existsWhere(tx, messages, and(eq(messages.conversationId, conversationId), msgOp('<')))
  ) {
    const [p] = await tx
      .select({ sdkMessageUuid: messages.sdkMessageUuid })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.role, 'assistant'),
          isNotNull(messages.sdkMessageUuid),
          sql`${messages.content}->>'parentToolUseId' is null`,
          msgOp('<'),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(1);
    if (conversationSdkSessionId === null || p === undefined || p.sdkMessageUuid === null) {
      fail('CONFLICT', '该会话的历史缺少可用的 SDK 会话记录，无法重新生成；请重新对话后再试');
    }
    forkFromMessageUuid = p.sdkMessageUuid;
  }
  return {
    regeneratedUserMessageUuid: u.sdkMessageUuid ?? '',
    regenerated: {
      replacesRunId: u.runId,
      ...definedPatch({ forkFromMessageUuid }),
      prompt: input.regeneratePrompt?.text ?? messageText(u.content) ?? '',
    },
  };
}

async function finalizeAdmittedRunTx(
  tx: Transaction,
  input: AdmitChatRunInput,
  ctx: {
    conversationId: string;
    channelContext: string | null;
    definition: AgentDefinition | null;
    ownerModel: string;
    regenerated: AdmitChatRunResult['regenerate'];
    regeneratedUserMessageUuid: string;
    externalRequestId: string | undefined;
  },
) {
  if (input.consumePolicyApprovalId !== undefined) {
    const lockedRoute = await getApprovedPolicyApprovalForConversation(tx, ctx.conversationId);
    const consumed = await consumePolicyApproval(
      tx,
      input.consumePolicyApprovalId,
      lockedRoute?.destination ?? undefined,
    );
    if (consumed === null) fail('CONTENT_APPROVAL_REQUIRED', POLICY_APPROVAL_STALE_MESSAGE);
  }
  const model = ctx.definition?.agent.model ?? ctx.ownerModel;
  const run = await createRun(tx, {
    id: newId('run'),
    conversationId: ctx.conversationId,
    agentId: input.agentId,
    model,
    providerId: await selectProviderForModel(tx, model ?? null),
    departmentId:
      input.subject.kind === 'user'
        ? await getDepartmentIdForBusinessId(tx, input.subject.businessId)
        : null,
    serverIds:
      ctx.definition === null
        ? await getAgentServerIds(tx, input.agentId)
        : ctx.definition.agent.serverIds,
    subject: input.subject,
    ...definedPatch({
      evalRunId: input.evalRunId,
      trigger: input.channel !== undefined ? ('channel' as const) : input.trigger,
      channelId: input.channel?.channelId,
      channelTriggerMessageId: input.channel?.channelMessageId,
      agentVersion: input.agentVersion,
      definitionSnapshot: input.definitionSnapshot,
    }),
  });
  if (input.consumePolicyApprovalId !== undefined)
    await linkPolicyApprovalToRun(tx, input.consumePolicyApprovalId, run.id);
  if (input.policyEventId !== undefined)
    await linkPolicyEventToRun(tx, input.policyEventId, run.id);
  let userMessageUuid = ctx.regeneratedUserMessageUuid;
  if (ctx.regenerated === undefined) {
    userMessageUuid = crypto.randomUUID();
    const textContent = {
      type: 'text',
      text: ctx.channelContext === null ? input.message : `${ctx.channelContext}${input.message}`,
      ...definedPatch({ attachments: input.attachments }),
    };
    await appendMessage(tx, {
      id: newId('message'),
      conversationId: ctx.conversationId,
      role: 'user',
      senderBusinessId: input.subject.kind === 'user' ? input.subject.businessId : null,
      content: ctx.channelContext === null ? (input.userContent ?? textContent) : textContent,
      runId: run.id,
      sdkMessageUuid: userMessageUuid,
      ...definedPatch({ channelMessageId: input.channel?.channelMessageId }),
    });
  }
  if (ctx.externalRequestId !== undefined) {
    await tx
      .update(externalRequestKeys)
      .set({ runId: run.id })
      .where(eq(externalRequestKeys.id, ctx.externalRequestId));
  }
  return {
    run,
    conversationId: ctx.conversationId,
    userMessageUuid,
    ...definedPatch({ regenerate: ctx.regenerated }),
  };
}

export function admitChatRun(db: Database, input: AdmitChatRunInput): Promise<AdmitChatRunResult> {
  return db.transaction(async (tx) => {
    const ext = await resolveExternalRequestTx(tx, input.externalRequest);
    if (ext.replayed !== null) return ext.replayed;
    const definition =
      input.definitionSnapshot ??
      (input.agentVersion === undefined
        ? null
        : ((await getAgentVersion(tx, input.agentId, input.agentVersion))?.definition ?? null));
    await lockRunResources(tx, input.agentId, definition?.agent.subAgentIds);
    const { id, enabled, archivedAt, deletedAt, model } = agents;
    const [owner] = await tx
      .select({ id, enabled, archivedAt, deletedAt, model })
      .from(agents)
      .where(eq(agents.id, input.agentId))
      .limit(1)
      .for('key share');
    if (!owner) notFound('agent');
    if (isAgentInactive(owner)) fail('AGENT_DISABLED', '该智能体已归档或删除，无法发起新对话');
    if (!owner.enabled && input.allowDisabled !== true)
      fail('AGENT_DISABLED', CHAT_AGENT_DISABLED_MESSAGE);
    if (input.channel === undefined && input.trigger === 'channel')
      fail('INVALID_INPUT', '频道触发必须带频道与来源消息');
    if (!input.budgetExempt) {
      await assertRunBudget(tx, {
        agentId: input.agentId,
        initiatedBy: input.subject.kind === 'user' ? input.subject.businessId : null,
        definition,
      });
    }
    const conv = await resolveConversationTx(tx, input);
    const regen = await resolveRegenerateTx(
      tx,
      input,
      conv.conversationId,
      conv.conversationSdkSessionId,
    );
    return finalizeAdmittedRunTx(tx, input, {
      ...conv,
      ...regen,
      definition,
      ownerModel: owner.model,
      externalRequestId: ext.externalRequestId,
    });
  });
}
