import { z } from 'zod';
import { businessIdSchema } from './access.js';
import { chatAttachmentInputsSchema, messageAttachmentSchema } from './attachments.js';
import { errorCodeSchema } from './errors.js';
import { type TerminalRunStatus, terminalRunStatusSchema } from './run-state.js';
import { entityMeta, nonNegSafeInt, reqStr, trimmedStr } from './schema-helpers.js';

export const channelRoleSchema = z.enum(['owner', 'admin', 'member', 'viewer']);
export type ChannelRole = z.infer<typeof channelRoleSchema>;

export const CHANNEL_MAX_WAKE_AGENTS = 5;

export const channelMessageKindSchema = z.enum(['human', 'agent', 'system']);
export type ChannelMessageKind = z.infer<typeof channelMessageKindSchema>;
export const channelAgentStatusSchema = z.enum(['active', 'disconnected']);
export type ChannelAgentStatus = z.infer<typeof channelAgentStatusSchema>;

const seqSchema = nonNegSafeInt;
const cursorSchema = z.coerce.number().int().nonnegative().safe().default(0);

export const channelSchema = z.object({
  ...entityMeta,
  name: z.string(),
  description: z.string().nullable(),
  createdBy: z.string(),
  archivedAt: z.string().nullable(),
});
export type Channel = z.infer<typeof channelSchema>;

export const channelMemberSchema = z.object({
  channelId: z.string(),
  businessId: z.string(),
  role: channelRoleSchema,
  lastReadSeq: seqSchema,
  name: z.string().nullable(),
  image: z.string().nullable(),
  createdAt: z.string(),
});
export type ChannelMember = z.infer<typeof channelMemberSchema>;

export const channelAgentBindingSchema = z.object({
  channelId: z.string(),
  agentId: z.string(),
  conversationId: z.string().nullable(),
  status: channelAgentStatusSchema,
  autoWakeOnAll: z.boolean(),
  addedBy: z.string(),
  createdAt: z.string(),
});
export type ChannelAgentBinding = z.infer<typeof channelAgentBindingSchema>;

export const channelMessageSchema = z.object({
  id: z.string(),
  channelId: z.string(),
  seq: seqSchema,
  kind: channelMessageKindSchema,
  authorBusinessId: z.string().nullable(),
  agentId: z.string().nullable(),
  runId: z.string().nullable(),
  body: z.string(),
  clientMessageId: z.string().nullable(),
  sourceMessageId: z.string().nullable(),
  attachments: z.array(messageAttachmentSchema),
  createdAt: z.string(),
});
export type ChannelMessage = z.infer<typeof channelMessageSchema>;

const channelLastMessageSchema = z.object({
  id: z.string(),
  seq: seqSchema,
  kind: channelMessageKindSchema,
  body: z.string().max(200),
  authorBusinessId: z.string().nullable(),
  agentId: z.string().nullable(),
  createdAt: z.string(),
});

export const channelListItemSchema = channelSchema.extend({
  role: channelRoleSchema.nullable(),
  lastReadSeq: seqSchema,
  unreadCount: nonNegSafeInt,
  memberCount: nonNegSafeInt,
  agentCount: nonNegSafeInt,
  lastMessage: channelLastMessageSchema.nullable(),
});
export type ChannelListItem = z.infer<typeof channelListItemSchema>;

export const channelDetailSchema = channelSchema.extend({
  members: z.array(channelMemberSchema),
  agentBindings: z.array(channelAgentBindingSchema),
});
export type ChannelDetail = z.infer<typeof channelDetailSchema>;

export const channelCreateSchema = z.strictObject({
  name: trimmedStr(128),
  description: z.string().max(2000).nullable().optional(),
});

export const channelUpdateSchema = channelCreateSchema
  .partial()
  .refine((value) => value.name !== undefined || value.description !== undefined, {
    message: '至少提供一项修改',
  });

export const channelMemberInputSchema = z.strictObject({
  businessId: businessIdSchema,
  role: channelRoleSchema.default('member'),
});

export const channelAgentInputSchema = z.strictObject({
  agentId: reqStr,
  autoWakeOnAll: z.boolean().default(false),
});

export const channelAgentWakeInputSchema = z.strictObject({ autoWakeOnAll: z.boolean() });

export const channelMessageInputSchema = z
  .strictObject({
    body: reqStr
      .max(32000)
      .refine((body) => body.trim().length > 0, '消息不能为空')
      .optional(),
    clientMessageId: reqStr.max(160).optional(),
    mentions: z.array(reqStr).max(CHANNEL_MAX_WAKE_AGENTS).optional(),
    mentionAll: z.boolean().optional(),
    attachments: chatAttachmentInputsSchema.optional(),
  })
  .refine(
    (value) =>
      (value.body !== undefined && value.body.trim().length > 0) ||
      (value.attachments?.length ?? 0) > 0,
    { message: '消息正文和附件至少提供一项', path: ['body'] },
  );

export const channelHandoffInputSchema = z.strictObject({
  sourceRunId: reqStr,
  targetAgentId: reqStr,
  note: z.string().trim().max(2000).optional(),
});

export const channelMessagesQuerySchema = z
  .object({
    after: cursorSchema,
    before: z.coerce.number().int().positive().safe().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .refine((value) => value.before === undefined || value.after === 0, {
    message: 'before 与 after 不能同时使用',
  });

export const channelEventsQuerySchema = z.object({ after: cursorSchema });
export const channelReadInputSchema = z.strictObject({ seq: seqSchema });
export const channelReadStateSchema = z.object({ lastReadSeq: seqSchema });

export const channelEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message.created'),
    channelId: z.string(),
    seq: seqSchema,
    message: channelMessageSchema,
  }),
  z.object({
    type: z.literal('run.started'),
    channelId: z.string(),
    runId: z.string(),
    agentId: z.string(),
  }),
  z.object({
    type: z.literal('run.finished'),
    channelId: z.string(),
    runId: z.string(),
    agentId: z.string(),
    status: terminalRunStatusSchema,
  }),
  z.object({
    type: z.literal('approval.requested'),
    channelId: z.string(),
    runId: z.string(),
    approvalId: z.string(),
    toolName: z.string(),
  }),
  z.object({ type: z.literal('error'), code: errorCodeSchema.optional(), message: z.string() }),
]);
export type ChannelEvent = z.infer<typeof channelEventSchema>;

export function channelMessageCreatedEvent(
  channelId: string,
  message: ChannelMessage,
): ChannelEvent {
  return { type: 'message.created', channelId, seq: message.seq, message };
}

export function channelRunFinishedEvent(input: {
  channelId: string;
  runId: string;
  agentId: string;
  status: TerminalRunStatus;
}): ChannelEvent {
  return { type: 'run.finished', ...input };
}

export function channelStreamKey(channelId: string): string {
  return `channel:${channelId}:events`;
}

export function channelEventsConnectionName(channelId: string): string {
  return `channel-events:${channelId}`;
}
