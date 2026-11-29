import { fail, notFound } from '@agentport/core';
import type {
  AgentDefinition,
  ExecutionSubject,
  MessageAttachment,
  RunTrigger,
} from '@agentport/shared';
import {
  ACTIVE_RUN_STATUSES,
  CHAT_AGENT_DISABLED_MESSAGE,
  CONVERSATION_NOT_IN_AGENT_MESSAGE,
  REGENERATE_MISSING_MESSAGE,
} from '@agentport/shared';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import { agentRuns, agents, conversations, externalRequestKeys, messages } from '../../schema.js';
import { isAgentInactive } from '../agent-lifecycle.js';
import { getAgentVersion } from '../agent-versions.js';
import { getAgentServerIds } from '../agents.js';
import { existsWhere } from '../crud.js';
import { assertRunBudget, getDepartmentIdForBusinessId } from '../governance.js';
import { lockRunResources } from '../locks.js';
import { selectProviderForModel } from '../model-providers.js';
import { definedPatch } from '../query-helpers.js';
import {
  consumePolicyApproval,
  getApprovedPolicyApprovalForConversation,
  linkPolicyApprovalToRun,
  linkPolicyEventToRun,
  POLICY_APPROVAL_STALE_MESSAGE,
} from '../security.js';
import { resolveChannelContextTx } from './channel-context.js';
import { createConversation } from './conversations.js';
import { type ExternalRequest, resolveExternalRequestTx } from './external-requests.js';
import { appendMessage, getLastUserMessage, messageText } from './messages.js';
import { type AgentRun, createRun } from './run-context.js';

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
    if (!conversation || conversation.agentId !== input.agentId) {
      notFound('conversation', CONVERSATION_NOT_IN_AGENT_MESSAGE);
    }
    conversationSdkSessionId = conversation.sdkSessionId;
  }

  const hasActiveRun = await existsWhere(
    tx,
    agentRuns,
    and(
      eq(agentRuns.conversationId, conversationId),
      inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
    ),
  );
  if (hasActiveRun) fail('CONFLICT', '该会话仍有运行未结束，请等待完成或取消后再发送');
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
  if (input.regeneratePrompt !== undefined && input.regeneratePrompt.messageId !== u.id) {
    fail('CONFLICT', '会话最新消息已变化，请重新生成');
  }
  const beforeU = sql`(select b.created_at, b.id from ${messages} b where b.id = ${u.id} and b.conversation_id = ${conversationId})`;
  const msgOp = (op: '<' | '>') =>
    sql`(${messages.createdAt}, ${messages.id}) ${sql.raw(op)} ${beforeU}`;
  const hasLater = await existsWhere(
    tx,
    messages,
    and(
      eq(messages.conversationId, conversationId),
      msgOp('>'),
      sql`${messages.runId} is distinct from ${u.runId}`,
    ),
  );
  if (hasLater) fail('CONFLICT', '只能重新生成最后一轮回复');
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

export async function admitChatRun(
  db: Database,
  input: AdmitChatRunInput,
): Promise<AdmitChatRunResult> {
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
