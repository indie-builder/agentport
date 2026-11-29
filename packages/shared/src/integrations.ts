import { z } from 'zod';
import { ATTACHMENT_LIMITS } from './attachments.js';
import { runTriggerSchema } from './ops.js';
import { runStatusSchema } from './run-state.js';
import { entityMeta, maxUtf8Bytes, reqStr, trimmedStr } from './schema-helpers.js';
import { hasEmbeddedCredentials, parseUrl } from './url.js';

const messageSchema = z
  .string()
  .min(1, '请输入消息')
  .refine(maxUtf8Bytes(ATTACHMENT_LIMITS.messageBytes), '消息不能超过 64KiB');

export const integrationScopeSchema = z.enum(['runs.create', 'runs.read']);
export type IntegrationScope = z.infer<typeof integrationScopeSchema>;

export const integrationSourceKindSchema = z.enum(['api_token', 'webhook']);
export type IntegrationSourceKind = z.infer<typeof integrationSourceKindSchema>;

export const apiTokenSchema = z.object({
  id: z.string(),
  name: z.string(),
  tokenPrefix: z.string(),
  scopes: z.array(integrationScopeSchema),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type ApiToken = z.infer<typeof apiTokenSchema>;

export const apiTokenCreateInputSchema = z.strictObject({
  name: trimmedStr(100),
  scopes: z
    .array(integrationScopeSchema)
    .min(1, '至少选择一个权限范围')
    .refine((scopes) => new Set(scopes).size === scopes.length, '权限范围不能重复'),
  expiresAt: z.iso.datetime().optional(),
});
export type ApiTokenCreateInput = z.infer<typeof apiTokenCreateInputSchema>;

export const apiTokenCreateResultSchema = apiTokenSchema.extend({ token: z.string() });
export type ApiTokenCreateResult = z.infer<typeof apiTokenCreateResultSchema>;

export const webhookEventTypeSchema = z.enum([
  'run.completed',
  'run.failed',
  'approval.requested',
  'budget.alert',
]);
export type WebhookEventType = z.infer<typeof webhookEventTypeSchema>;

export const webhookDirectionSchema = z.enum(['inbound', 'outbound']);
export type WebhookDirection = z.infer<typeof webhookDirectionSchema>;

export const webhookEndpointSchema = z.object({
  ...entityMeta,
  name: z.string(),
  direction: webhookDirectionSchema,
  agentId: z.string().nullable(),
  agentName: z.string().nullable(),
  url: z.string().nullable(),
  events: z.array(webhookEventTypeSchema),
  enabled: z.boolean(),
});
export type WebhookEndpoint = z.infer<typeof webhookEndpointSchema>;

function validateOutboundUrl(url: string | undefined): string | null {
  if (!url) return '出站端点必须配置 URL';
  const parsed = parseUrl(url);
  if (!parsed) return '请输入合法的 URL';
  if (!/^https?:$/.test(parsed.protocol)) return 'URL 必须使用 http 或 https';
  if (!/^https?:\/\//.test(url) || parsed.hostname === '') return '请输入合法的 URL';
  if (hasEmbeddedCredentials(parsed)) {
    return 'Webhook URL 不能包含账号密码，请移除 URL 中的用户名或密码';
  }
  return null;
}

export const webhookEndpointCreateInputSchema = z
  .strictObject({
    name: trimmedStr(100),
    direction: webhookDirectionSchema,
    agentId: reqStr.optional(),
    url: z
      .string()
      .trim()
      .overwrite((value) => value.replace(/[\t\n\r]/g, ''))
      .optional(),
    events: z.array(webhookEventTypeSchema).optional(),
  })
  .superRefine((input, ctx) => {
    const add = (path: string[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });
    if (input.direction === 'inbound') {
      if (!input.agentId) add(['agentId'], '入站端点必须选择专家');
      if (input.url !== undefined) add(['url'], '入站端点不能配置 URL');
      if (input.events !== undefined && input.events.length > 0) {
        add(['events'], '入站端点不订阅事件');
      }
      return;
    }
    const urlError = validateOutboundUrl(input.url);
    if (urlError) add(['url'], urlError);
    if (!input.events || input.events.length === 0) add(['events'], '至少订阅一个事件');
    if (input.agentId !== undefined) add(['agentId'], '出站端点不能绑定专家');
  });
export type WebhookEndpointCreateInput = z.infer<typeof webhookEndpointCreateInputSchema>;

export const webhookEndpointCreateResultSchema = webhookEndpointSchema.extend({
  secret: z.string(),
});
export type WebhookEndpointCreateResult = z.infer<typeof webhookEndpointCreateResultSchema>;

export const externalRunInputSchema = z.strictObject({
  agentId: reqStr,
  message: messageSchema,
  conversationId: reqStr.optional(),
});

export const externalRunAcceptedSchema = z.object({
  runId: z.string(),
  conversationId: z.string(),
  status: runStatusSchema,
  replayed: z.boolean().optional(),
});

export const externalRunStatusSchema = z.object({
  id: z.string(),
  status: runStatusSchema,
  agentId: z.string(),
  conversationId: z.string(),
  trigger: runTriggerSchema,
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  error: z.string().nullable(),
  costUsd: z.number().nullable(),
  turns: z.number().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
});

export const inboundWebhookPayloadSchema = z.strictObject({
  eventId: reqStr.max(200),
  message: messageSchema,
  conversationId: reqStr.optional(),
});
