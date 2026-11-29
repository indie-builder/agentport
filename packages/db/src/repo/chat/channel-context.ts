import { fail, notFound } from '@agentport/core';
import type { ExecutionSubject, MessageAttachment } from '@agentport/shared';
import { and, desc, eq, gt, lt, sql } from 'drizzle-orm';
import type { DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import { channelAgentBindings, channelMessages, conversations } from '../../schema.js';
import { channelMemberRole, lockChannelRow } from '../channels.js';
import { createConversation } from './conversations.js';

export const CHANNEL_CONTEXT_MESSAGE_LIMIT = 20;
export const CHANNEL_CONTEXT_CHAR_LIMIT = 8000;

const CHANNEL_CONTEXT_HEADER = '【频道上下文】\n';
const CHANNEL_CONTEXT_CURRENT = '【当前消息】\n';
const CHANNEL_CONTEXT_OMITTED = '更早的消息已省略\n';

export interface ChannelContextMessage {
  kind: 'human' | 'agent' | 'system';
  authorBusinessId: string | null;
  agentId: string | null;
  body: string;
  attachments: MessageAttachment[] | null;
}

function attachmentNames(message: ChannelContextMessage): string {
  const names = (message.attachments ?? []).map((attachment) => attachment.filename);
  return names.length === 0 ? '' : `（附件：${names.join('、')}）`;
}

function channelContextLine(message: ChannelContextMessage): string {
  if (message.kind === 'human') {
    return `成员 ${(message.authorBusinessId ?? '').slice(-6)}：${message.body}${attachmentNames(message)}\n`;
  }
  return message.kind === 'agent'
    ? `智能体 ${message.agentId ?? ''}：${message.body}\n`
    : `系统：${message.body}\n`;
}

export function buildChannelContext(
  rows: ChannelContextMessage[],
  truncated: boolean,
): string | null {
  if (rows.length === 0) return null;
  const lines = rows.map(channelContextLine);
  const fixed = CHANNEL_CONTEXT_HEADER.length + CHANNEL_CONTEXT_CURRENT.length;
  const whole = fixed + lines.reduce((sum, line) => sum + line.length, 0);
  if (!truncated && whole <= CHANNEL_CONTEXT_CHAR_LIMIT) {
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
): Promise<void> {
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

export async function resolveChannelContextTx(
  tx: Transaction,
  input: {
    agentId: string;
    message: string;
    title?: string;
    subject: ExecutionSubject;
    channel: {
      channelId: string;
      channelMessageId: string;
      filterContext?: (text: string) => string | null;
    };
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

  const [trigger] = await tx
    .select({
      seq: channelMessages.seq,
      kind: channelMessages.kind,
      authorBusinessId: channelMessages.authorBusinessId,
    })
    .from(channelMessages)
    .where(and(eq(channelMessages.id, channelMessageId), eq(channelMessages.channelId, channelId)))
    .limit(1);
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
