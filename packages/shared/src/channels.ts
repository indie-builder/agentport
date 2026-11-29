import { z } from 'zod';
import { businessIdSchema } from './access.js';
import { errorCodeSchema } from './errors.js';
import { chatAttachmentInputsSchema, messageAttachmentSchema } from './outputs.js';
import type { TerminalRunStatus } from './schema-helpers.js';
import * as h from './schema-helpers.js';

const { terminalRunStatusSchema } = h;

const {
  obj: o,
  strictObj: so,
  str: s,
  bool: b,
  reqStr: rs,
  arr: a,
  en,
  nonNegSafeInt: nni,
  sf,
  nsf,
} = h;
export const channelRoleSchema = en(['owner', 'admin', 'member', 'viewer']);
export type ChannelRole = z.infer<typeof channelRoleSchema>;
export const CHANNEL_MAX_WAKE_AGENTS = 5;
export const channelMessageKindSchema = en(['human', 'agent', 'system']);
export type ChannelMessageKind = z.infer<typeof channelMessageKindSchema>;
export const channelAgentStatusSchema = en(['active', 'disconnected']);
export type ChannelAgentStatus = z.infer<typeof channelAgentStatusSchema>;

const cursorSchema = z.coerce.number().int().nonnegative().safe().default(0);
export const channelSchema = o({
  ...h.entityMeta,
  name: s,
  createdBy: s,
  ...nsf('description archivedAt'),
});
export type Channel = z.infer<typeof channelSchema>;
export const channelMemberSchema = o({
  ...sf('channelId businessId createdAt'),
  ...nsf('name image'),
  role: channelRoleSchema,
  lastReadSeq: nni,
});
export type ChannelMember = z.infer<typeof channelMemberSchema>;
export const channelAgentBindingSchema = o({
  ...sf('channelId agentId addedBy createdAt'),
  conversationId: h.nullStr,
  status: channelAgentStatusSchema,
  autoWakeOnAll: b,
});
export type ChannelAgentBinding = z.infer<typeof channelAgentBindingSchema>;
export const channelMessageSchema = o({
  ...sf('id channelId body createdAt'),
  ...nsf('authorBusinessId agentId runId clientMessageId sourceMessageId'),
  seq: nni,
  kind: channelMessageKindSchema,
  attachments: a(messageAttachmentSchema),
});
export type ChannelMessage = z.infer<typeof channelMessageSchema>;
const channelLastMessageSchema = o({
  id: s,
  seq: nni,
  kind: channelMessageKindSchema,
  body: s.max(200),
  ...nsf('authorBusinessId agentId'),
  createdAt: s,
});
export const channelListItemSchema = channelSchema.extend({
  role: channelRoleSchema.nullable(),
  lastReadSeq: nni,
  unreadCount: nni,
  memberCount: nni,
  agentCount: nni,
  lastMessage: channelLastMessageSchema.nullable(),
});
export type ChannelListItem = z.infer<typeof channelListItemSchema>;
export const channelDetailSchema = channelSchema.extend({
  members: a(channelMemberSchema),
  agentBindings: a(channelAgentBindingSchema),
});
export type ChannelDetail = z.infer<typeof channelDetailSchema>;

export const channelCreateSchema = so({
  name: h.trimmedStr(128),
  description: s.max(2000).nullable().optional(),
});
export const channelUpdateSchema = channelCreateSchema
  .partial()
  .refine((v) => v.name !== undefined || v.description !== undefined, {
    message: '至少提供一项修改',
  });
export const channelMemberInputSchema = so({
  businessId: businessIdSchema,
  role: channelRoleSchema.default('member'),
});
export const channelAgentInputSchema = so({ agentId: rs, autoWakeOnAll: b.default(false) });
export const channelAgentWakeInputSchema = so({ autoWakeOnAll: b });
export const channelMessageInputSchema = so({
  body: rs
    .max(32000)
    .refine((v) => v.trim().length > 0, '消息不能为空')
    .optional(),
  clientMessageId: rs.max(160).optional(),
  mentions: a(rs).max(CHANNEL_MAX_WAKE_AGENTS).optional(),
  mentionAll: b.optional(),
  attachments: chatAttachmentInputsSchema.optional(),
}).refine(
  (v) => (v.body !== undefined && v.body.trim().length > 0) || (v.attachments?.length ?? 0) > 0,
  {
    message: '消息正文和附件至少提供一项',
    path: ['body'],
  },
);
export const channelHandoffInputSchema = so({
  sourceRunId: rs,
  targetAgentId: rs,
  note: s.trim().max(2000).optional(),
});
export const channelMessagesQuerySchema = o({
  after: cursorSchema,
  before: z.coerce.number().int().positive().safe().optional(),
  limit: h.intLimit(1, 200, 50),
}).refine((v) => v.before === undefined || v.after === 0, {
  message: 'before 与 after 不能同时使用',
});
export const channelEventsQuerySchema = o({ after: cursorSchema });
export const channelReadInputSchema = so({ seq: nni });
export const channelReadStateSchema = o({ lastReadSeq: nni });

export const channelEventSchema = z.discriminatedUnion('type', [
  o({ type: h.lit('message.created'), channelId: s, seq: nni, message: channelMessageSchema }),
  o({ type: h.lit('run.started'), ...sf('channelId runId agentId') }),
  o({
    type: h.lit('run.finished'),
    ...sf('channelId runId agentId'),
    status: terminalRunStatusSchema,
  }),
  o({ type: h.lit('approval.requested'), ...sf('channelId runId approvalId toolName') }),
  o({ type: h.lit('error'), code: errorCodeSchema.optional(), message: s }),
]);
export type ChannelEvent = z.infer<typeof channelEventSchema>;
export const channelMessageCreatedEvent = (
  channelId: string,
  message: ChannelMessage,
): ChannelEvent => ({
  type: 'message.created',
  channelId,
  seq: message.seq,
  message,
});
export const channelRunFinishedEvent = (input: {
  channelId: string;
  runId: string;
  agentId: string;
  status: TerminalRunStatus;
}): ChannelEvent => ({ type: 'run.finished', ...input });
export const channelStreamKey = (channelId: string) => `channel:${channelId}:events`;
export const channelEventsConnectionName = (channelId: string) => `channel-events:${channelId}`;
