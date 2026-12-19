import { z } from 'zod';

import { businessIdSchema } from './access.js';
import { httpUrlSchema } from './agent.js';
import {
  idempotencyKeySchema,
  metadataSchema,
  pageQuerySchema,
  runErrorKindSchema,
  runStatusSchema,
  runTriggerSchema,
  type TerminalRunStatus,
} from './base.js';
import { messageAttachmentSchema } from './chat.js';
import { knowledgeTargetKindSchema } from './knowledge.js';
import * as Z from './z.js';

const { T, TS, E, F, arr, du, i, ne, obj, rec, s, sa, safeNn, tr } = Z;
type Inf<T extends z.ZodType> = Z.Inf<T>;

export const channelRoleSchema = E('owner,admin,member,viewer');
export type ChannelRole = Inf<typeof channelRoleSchema>;
export const CHANNEL_MAX_WAKE_AGENTS = 5;
export const channelMessageKindSchema = E('human,agent,system');
export const channelAgentStatusSchema = E('active,disconnected');
const cursorSchema = z.coerce.number().int().nonnegative().safe().default(0);

export const channelSchema = T('id,createdAt,updatedAt,name,createdBy,description:sn,archivedAt:sn');
export type Channel = Inf<typeof channelSchema>;
export const channelMemberSchema = T(
  'channelId,businessId,createdAt,name:sn,image:sn,lastReadSeq:sf,role:e:owner|admin|member|viewer',
);
export type ChannelMember = Inf<typeof channelMemberSchema>;
export const channelAgentBindingSchema = T(
  'channelId,agentId,addedBy,createdAt,conversationId:sn,autoWakeOnAll:b,status:e:active|disconnected',
);
export const channelMessageSchema = T(
  'id,channelId,body,createdAt,authorBusinessId:sn,agentId:sn,runId:sn,clientMessageId:sn,sourceMessageId:sn,seq:sf,kind:e:human|agent|system',
  { attachments: arr(messageAttachmentSchema) },
);
export type ChannelMessage = Inf<typeof channelMessageSchema>;
export const channelListItemSchema = channelSchema.extend({
  role: channelRoleSchema.nullable(),
  ...F('lastReadSeq,unreadCount,memberCount,agentCount', safeNn),
  lastMessage: T('id,createdAt,authorBusinessId:sn,agentId:sn,seq:sf,kind:e:human|agent|system,body:s:200').nullable(),
});
export type ChannelListItem = Inf<typeof channelListItemSchema>;
export const channelDetailSchema = channelSchema.extend({
  members: arr(channelMemberSchema),
  agentBindings: arr(channelAgentBindingSchema),
});
export type ChannelDetail = Inf<typeof channelDetailSchema>;

export const channelCreateSchema = TS('name:tne:128,description:sno:2000');
export const channelUpdateSchema = TS('name:tneo:128,description:sno:2000').refine(
  (v) => v.name !== undefined || v.description !== undefined,
  { message: '至少提供一项修改' },
);
export const channelMemberInputSchema = TS('role:e=member:owner|admin|member|viewer', { businessId: businessIdSchema });
export const channelAgentInputSchema = TS('agentId:ne,autoWakeOnAll:b0');
export const channelAgentWakeInputSchema = TS('autoWakeOnAll:b');
export const channelMessageInputSchema = TS('clientMessageId:neo:160,mentions:neao:5,mentionAll:bo', {
  body: ne
    .max(32000)
    .refine((v) => v.trim().length > 0, '消息不能为空')
    .optional(),
  attachments: Z.chatAttachmentInputsSchema.optional(),
}).refine((v) => (v.body !== undefined && v.body.trim().length > 0) || (v.attachments?.length ?? 0) > 0, {
  message: '消息正文和附件至少提供一项',
  path: ['body'],
});
export const channelHandoffInputSchema = TS('sourceRunId:ne,targetAgentId:ne,note:tro:2000');
export const channelMessagesQuerySchema = T('limit:ci:1..200=50', {
  after: cursorSchema,
  before: z.coerce.number().int().positive().safe().optional(),
}).refine((v) => v.before === undefined || v.after === 0, { message: 'before 与 after 不能同时使用' });
export const channelEventsQuerySchema = obj({ after: cursorSchema });
export const channelReadInputSchema = TS('seq:sf');
export const channelReadStateSchema = T('lastReadSeq:sf');

export const channelEventSchema = du('type', [
  T('type:l:message.created,channelId,seq:sf', { message: channelMessageSchema }),
  T('type:l:run.started,channelId,runId,agentId'),
  T('type:l:run.finished,channelId,runId,agentId', { status: Z.terminalRunStatusSchema }),
  T('type:l:approval.requested,channelId,runId,approvalId,toolName'),
  T('type:l:error,message', { code: Z.errorCodeSchema.optional() }),
]);
export type ChannelEvent = Inf<typeof channelEventSchema>;
export const channelMessageCreatedEvent = (channelId: string, message: ChannelMessage): ChannelEvent => ({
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
export const channelStreamKey = (channelId: string): string => `channel:${channelId}:events`;
export const channelEventsConnectionName = (channelId: string): string => `channel-events:${channelId}`;

const extMsgSchema = s
  .min(1, '请输入消息')
  .refine((v) => Z.utf8Bytes(v) <= Z.ATTACHMENT_LIMITS.messageBytes, '消息不能超过 64KiB');
const gracePeriodHoursSchema = i.min(0).max(168).default(24);
export const integrationScopeSchema = E(
  'agents.read,runs.create,runs.read,runs.cancel,mcp.invoke,knowledge.read,knowledge.write',
);
export type IntegrationScope = Inf<typeof integrationScopeSchema>;
export const integrationSourceKindSchema = E('api_token,webhook');
export type IntegrationSourceKind = Inf<typeof integrationSourceKindSchema>;
export const apiTokenSchema = T(
  'id,name,tokenPrefix,createdAt,expiresAt:sn,revokedAt:sn,lastUsedAt:sn,previousTokenExpiresAt:sn',
  {
    scopes: arr(integrationScopeSchema),
    allowedAgentIds: sa.nullable(),
    allowedKnowledgeBaseIds: sa.nullable().default(null),
    maxConcurrentRuns: i.nullable(),
  },
);
export type ApiToken = Inf<typeof apiTokenSchema>;
export const apiTokenCreateInputSchema = TS('name:tne:100,expiresAt:isoo', {
  scopes: arr(integrationScopeSchema)
    .min(1, '至少选择一个权限范围')
    .refine((v) => new Set(v).size === v.length, '权限范围不能重复'),
  allowedAgentIds: arr(ne)
    .max(100, '最多指定 100 个允许访问的专家')
    .refine((v) => new Set(v).size === v.length, '允许访问的专家列表不能重复')
    .nullable()
    .optional(),
  allowedKnowledgeBaseIds: arr(ne)
    .max(100, '最多指定 100 个允许访问的知识库')
    .refine((v) => new Set(v).size === v.length, '允许访问的知识库列表不能重复')
    .nullable()
    .optional(),
  maxConcurrentRuns: i.min(1).max(100).nullable().optional(),
});
export const apiTokenCreateResultSchema = apiTokenSchema.extend({ token: s });
export type ApiTokenCreateResult = Inf<typeof apiTokenCreateResultSchema>;
export const apiTokenRotateInputSchema = TS('', { gracePeriodHours: gracePeriodHoursSchema });
export const webhookEventTypeSchema = E(
  'run.completed,run.failed,run.cancelled,run.timeout,approval.requested,budget.alert,webhook.test',
);
export type WebhookEventType = Inf<typeof webhookEventTypeSchema>;
export const webhookDirectionSchema = E('inbound,outbound');
export type WebhookDirection = Inf<typeof webhookDirectionSchema>;
export const webhookEndpointSchema = T(
  'id,createdAt,updatedAt,name,agentId:sn,agentName:sn,url:sn,enabled:b,direction:e:inbound|outbound,previousSecretExpiresAt:sn,consecutiveFailures:ni,disabledReason:sn',
  { events: arr(webhookEventTypeSchema) },
);
export type WebhookEndpoint = Inf<typeof webhookEndpointSchema>;
const webhookUrlSchema = tr.overwrite((v) => v.replace(/[\t\n\r]/g, ''));
const validateWebhookUrl = (url: string, addIssue: (path: string, message: string) => void) => {
  const p = Z.parseUrl(url);
  if (!p || !/^https?:\/\//.test(url) || p.hostname === '')
    addIssue('url', p && !/^https?:$/.test(p.protocol) ? 'URL 必须使用 http 或 https' : '请输入合法的 URL');
  else if (Z.hasEmbeddedCredentials(p)) addIssue('url', 'Webhook URL 不能包含账号密码，请移除 URL 中的用户名或密码');
};
export const webhookEndpointCreateInputSchema = TS('name:tne:100,direction:e:inbound|outbound,agentId:neo', {
  events: arr(webhookEventTypeSchema).optional(),
  url: webhookUrlSchema.optional(),
}).superRefine((input, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (input.direction === 'inbound') {
    if (!input.agentId) issue('agentId', '入站端点必须选择专家');
    if (input.url !== undefined) issue('url', '入站端点不能配置 URL');
    if (input.events?.length) issue('events', '入站端点不订阅事件');
    return;
  }
  if (!input.url) issue('url', '出站端点必须配置 URL');
  else validateWebhookUrl(input.url, issue);
  if (!input.events?.length) issue('events', '至少订阅一个事件');
  if (input.agentId !== undefined) issue('agentId', '出站端点不能绑定专家');
});
export const webhookEndpointUpdateInputSchema = TS('name:tneo:100,enabled:bo', {
  url: webhookUrlSchema.optional(),
  events: arr(webhookEventTypeSchema).min(1, '至少订阅一个事件').optional(),
}).superRefine((input, ctx) => {
  if (
    input.name === undefined &&
    input.enabled === undefined &&
    input.url === undefined &&
    input.events === undefined
  ) {
    ctx.addIssue({ code: 'custom', message: '至少提供一项修改' });
    return;
  }
  if (input.url !== undefined)
    validateWebhookUrl(input.url, (path, message) => ctx.addIssue({ code: 'custom', path: [path], message }));
});
export type WebhookEndpointUpdateInput = Inf<typeof webhookEndpointUpdateInputSchema>;
export const webhookEndpointCreateResultSchema = webhookEndpointSchema.extend({ secret: s });
export type WebhookEndpointCreateResult = Inf<typeof webhookEndpointCreateResultSchema>;
export const webhookRotateSecretInputSchema = TS('', { gracePeriodHours: gracePeriodHoursSchema });
export const webhookRotateSecretResultSchema = webhookEndpointSchema.extend({ secret: s });
const webhookDeliveryStatusSchema = E('pending,delivering,succeeded,failed');
export type WebhookDeliveryStatus = Inf<typeof webhookDeliveryStatusSchema>;
export const webhookDeliverySchema = T(
  'id,endpointId,eventId,sourceId,attempts:ni,nextAttemptAt,lastError:sn,responseBody:sn,createdAt,updatedAt,deliveredAt:sn,httpStatus:in,latencyMs:in',
  { eventType: webhookEventTypeSchema, status: webhookDeliveryStatusSchema },
);
export const webhookDeliveryListQuerySchema = pageQuerySchema.extend({
  status: webhookDeliveryStatusSchema.optional(),
});
export const webhookEventEnvelopeSchema = T('id,object:l:event,apiVersion,createdAt', {
  type: webhookEventTypeSchema,
  data: rec(),
});
export type WebhookEventEnvelope = Inf<typeof webhookEventEnvelopeSchema>;
export const externalAgentSchema = T('id,slug,name,description,role,updatedAt');
export type ExternalAgent = Inf<typeof externalAgentSchema>;
export const externalRunInputSchema = TS('agentId:ne,conversationId:neo', {
  message: extMsgSchema,
  metadata: metadataSchema.optional(),
});
export type ExternalRunInput = z.input<typeof externalRunInputSchema>;
export const externalRunAcceptedSchema = T('runId,conversationId', {
  status: runStatusSchema,
  metadata: metadataSchema.default({}),
});
export type ExternalRunAccepted = z.output<typeof externalRunAcceptedSchema>;
const runPendingActionSchema = T('type:e:tool_approval|question,count:pi');
export type RunPendingAction = Inf<typeof runPendingActionSchema>;
export const externalRunStatusSchema = T(
  'id,agentId,conversationId,createdAt,startedAt:sn,endedAt:sn,error:sn,outputText:sn,costUsd:nn,turns:nn,inputTokens:nn,outputTokens:nn',
  {
    status: runStatusSchema,
    trigger: runTriggerSchema,
    errorKind: runErrorKindSchema.nullable(),
    pendingAction: runPendingActionSchema.nullable(),
    metadata: metadataSchema,
    outputs: arr(T('path,mediaType,size:ni,sha256')).optional(),
    messages: arr(T('id,role,text:sn,createdAt')).optional(),
  },
);
export type ExternalRunStatus = Inf<typeof externalRunStatusSchema>;
export const externalRunListQuerySchema = pageQuerySchema.extend({
  agentId: ne.optional(),
  conversationId: ne.optional(),
  status: runStatusSchema.optional(),
});
export type ExternalRunListQuery = Inf<typeof externalRunListQuerySchema>;
export const externalRunGetQuerySchema = obj({ expand: z.union([s, sa]).optional() });
export const externalRunCancelResultSchema = T('id,cancelled:b', { status: runStatusSchema });
export type ExternalRunCancelResult = Inf<typeof externalRunCancelResultSchema>;
export const externalRunInstructionInputSchema = TS('', { content: extMsgSchema });
export const externalRunInstructionResultSchema = T('id,runId,createdAt');
export type ExternalRunInstructionResult = Inf<typeof externalRunInstructionResultSchema>;
export const inboundWebhookPayloadSchema = TS('conversationId:neo', {
  eventId: idempotencyKeySchema,
  message: extMsgSchema,
  metadata: metadataSchema.optional(),
});
export const liveWebhookEventSchema = T('eventId,endpointId:sn,payload,timestamp:i', {
  eventType: webhookEventTypeSchema,
});
export type LiveWebhookEvent = Inf<typeof liveWebhookEventSchema>;

export const embedChannelThemeSchema = E('light,dark,system');
export type EmbedChannelTheme = Inf<typeof embedChannelThemeSchema>;
export const embedChannelSchema = T(
  'id,agentId,agentName:sn0,name,publicToken,enabled:b,allowedOrigins:sa,welcomeMessage:sn,theme:e:light|dark|system,rateLimitPerMinute:pi,rateLimitPerDay:pi,createdBy,createdAt,updatedAt',
);
export type EmbedChannel = Inf<typeof embedChannelSchema>;
export const embedChannelCreateInputSchema = TS(
  'agentId:ne,name:tne:120,enabled:b1,welcomeMessage:sn0:2000,theme:e=system:light|dark|system,rateLimitPerMinute:id:1..600=20,rateLimitPerDay:id:1..100000=500',
  { allowedOrigins: arr(ne.max(255)).max(50).default([]) },
);
export type EmbedChannelCreateInput = Inf<typeof embedChannelCreateInputSchema>;
export const embedChannelUpdateInputSchema = Z.patchOf(embedChannelCreateInputSchema.omit({ agentId: true })).refine(
  (v) => Object.keys(v).length > 0,
  { message: '至少提供一项修改' },
);
export type EmbedChannelUpdateInput = Inf<typeof embedChannelUpdateInputSchema>;

export const imPlatformSchema = E('feishu,wecom,dingtalk,slack');
export type ImPlatform = Inf<typeof imPlatformSchema>;
export const imSessionModeSchema = E('user,thread,channel');
export type ImSessionMode = Inf<typeof imSessionModeSchema>;
export const imChannelConfigSchema = TS(
  'appId:tneo:200,corpId:tneo:200,agentId:tneo:200,encryptKey:tneo:256,verificationToken:tneo:256,botUserId:tneo:200',
  { baseUrl: httpUrlSchema.optional() },
);
export type ImChannelConfig = Inf<typeof imChannelConfigSchema>;
export const imChannelSecretsInputSchema = TS(
  'appSecret:tneo:1024,corpSecret:tneo:1024,token:tneo:1024,encodingAesKey:tneo:1024,signingSecret:tneo:1024,botToken:tneo:1024',
);
export type ImChannelSecretsInput = Inf<typeof imChannelSecretsInputSchema>;
export const imChannelSchema = T(
  'id,agentId,agentName:sn0,name,enabled:b,hasSecrets:b,callbackPath,welcomeMessage:sn,createdBy,createdAt,updatedAt',
  {
    platform: imPlatformSchema,
    sessionMode: imSessionModeSchema,
    config: imChannelConfigSchema,
  },
);
export type ImChannel = Inf<typeof imChannelSchema>;
export const imChannelCreateInputSchema = TS('agentId:ne,name:tne:120,enabled:b1,welcomeMessage:sn0:2000', {
  platform: imPlatformSchema,
  sessionMode: imSessionModeSchema.default('user'),
  config: imChannelConfigSchema.default({}),
  secrets: imChannelSecretsInputSchema.optional(),
});
export type ImChannelCreateInput = Inf<typeof imChannelCreateInputSchema>;
export const imChannelUpdateInputSchema = Z.patchOf(
  imChannelCreateInputSchema.omit({ agentId: true, platform: true }),
).refine((v) => Object.keys(v).length > 0, { message: '至少提供一项修改' });
export type ImChannelUpdateInput = Inf<typeof imChannelUpdateInputSchema>;
export const imChannelTestResultSchema = T('ok:b,message,latencyMs:nio');
export type ImChannelTestResult = Inf<typeof imChannelTestResultSchema>;

export const externalKnowledgeBaseSchema = T('id,slug,name,description,status:e:active|disabled,updatedAt');
export type ExternalKnowledgeBase = Inf<typeof externalKnowledgeBaseSchema>;
export const externalKnowledgeDocumentSchema = T(
  'id,baseId,folderId:sn,title,contentKind:e:document|faq|wiki,status:e:pending|processing|ready|failed|disabled,tags:sa,createdAt,updatedAt',
);
export type ExternalKnowledgeDocument = Inf<typeof externalKnowledgeDocumentSchema>;
export const externalKnowledgeCreateDocumentInputSchema = TS('title:tne:300,content:ne:200000,folderId:nen0', {
  tags: arr(Z.tne.max(64)).max(50).default([]),
});
export type ExternalKnowledgeCreateDocumentInput = Inf<typeof externalKnowledgeCreateDocumentInputSchema>;
export const externalKnowledgeSearchInputSchema = TS('query:tne:500', {
  topK: i.min(1).max(50).optional(),
  kinds: arr(knowledgeTargetKindSchema).min(1).optional(),
  rerank: Z.b.optional(),
  minVectorScore: z.number().min(-1).max(1).optional(),
  onlyRecommended: Z.b.optional(),
  faqPriority: Z.b.optional(),
  faqDirectAnswerThreshold: z.number().min(-1).max(1).optional(),
});
export type ExternalKnowledgeSearchInput = Inf<typeof externalKnowledgeSearchInputSchema>;
export const externalKnowledgeSearchAllInputSchema = externalKnowledgeSearchInputSchema.extend({
  baseIds: arr(ne).max(50).optional(),
});
export type ExternalKnowledgeSearchAllInput = Inf<typeof externalKnowledgeSearchAllInputSchema>;
