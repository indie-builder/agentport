import type { z } from 'zod';
import { runTriggerSchema } from './ops.js';
import { ATTACHMENT_LIMITS } from './outputs.js';
import * as h from './schema-helpers.js';

const { runStatusSchema } = h;

const { obj: o, strictObj: so, str: s, bool: b, num: n, int: i, reqStr: rs } = h;
const { arr: a, en, nonNegInt: nn, nullNum: nm, sf, nsf, nmf } = h;
const messageSchema = s
  .min(1, '请输入消息')
  .refine(h.maxUtf8Bytes(ATTACHMENT_LIMITS.messageBytes), '消息不能超过 64KiB');

export const integrationScopeSchema = en(['runs.create', 'runs.read']);
export type IntegrationScope = z.infer<typeof integrationScopeSchema>;
export const integrationSourceKindSchema = en(['api_token', 'webhook']);
export type IntegrationSourceKind = z.infer<typeof integrationSourceKindSchema>;
export const apiTokenSchema = o({
  ...sf('id name tokenPrefix createdAt'),
  scopes: a(integrationScopeSchema),
  ...nsf('expiresAt revokedAt lastUsedAt'),
});
export type ApiToken = z.infer<typeof apiTokenSchema>;
export const apiTokenCreateInputSchema = so({
  name: h.trimmedStr(100),
  scopes: a(integrationScopeSchema)
    .min(1, '至少选择一个权限范围')
    .refine((v) => new Set(v).size === v.length, '权限范围不能重复'),
  expiresAt: h.isoTimestamp.optional(),
});
export type ApiTokenCreateInput = z.infer<typeof apiTokenCreateInputSchema>;
export const apiTokenCreateResultSchema = apiTokenSchema.extend({ token: s });
export type ApiTokenCreateResult = z.infer<typeof apiTokenCreateResultSchema>;

const webhookEvents = [
  'run.completed',
  'run.failed',
  'approval.requested',
  'budget.alert',
] as const;
export const webhookEventTypeSchema = en(webhookEvents);
export type WebhookEventType = z.infer<typeof webhookEventTypeSchema>;
export const webhookDirectionSchema = en(['inbound', 'outbound']);
export type WebhookDirection = z.infer<typeof webhookDirectionSchema>;
export const webhookEndpointSchema = o({
  ...h.entityMeta,
  name: s,
  direction: webhookDirectionSchema,
  ...nsf('agentId agentName url'),
  events: a(webhookEventTypeSchema),
  enabled: b,
});
export type WebhookEndpoint = z.infer<typeof webhookEndpointSchema>;

function validateOutboundUrl(url: string | undefined) {
  if (!url) return '出站端点必须配置 URL';
  const parsed = h.parseUrl(url);
  if (!parsed || !/^https?:\/\//.test(url) || parsed.hostname === '') return '请输入合法的 URL';
  if (!/^https?:$/.test(parsed.protocol)) return 'URL 必须使用 http 或 https';
  return h.hasEmbeddedCredentials(parsed)
    ? 'Webhook URL 不能包含账号密码，请移除 URL 中的用户名或密码'
    : null;
}

export const webhookEndpointCreateInputSchema = so({
  name: h.trimmedStr(100),
  direction: webhookDirectionSchema,
  agentId: rs.optional(),
  url: s
    .trim()
    .overwrite((v) => v.replace(/[\t\n\r]/g, ''))
    .optional(),
  events: a(webhookEventTypeSchema).optional(),
}).superRefine((input, ctx) => {
  const add = (path: string[], message: string) => ctx.addIssue({ code: 'custom', path, message });
  if (input.direction === 'inbound') {
    if (!input.agentId) add(['agentId'], '入站端点必须选择专家');
    if (input.url !== undefined) add(['url'], '入站端点不能配置 URL');
    if (input.events !== undefined && input.events.length > 0)
      add(['events'], '入站端点不订阅事件');
    return;
  }
  const urlError = validateOutboundUrl(input.url);
  if (urlError) add(['url'], urlError);
  if (!input.events || input.events.length === 0) add(['events'], '至少订阅一个事件');
  if (input.agentId !== undefined) add(['agentId'], '出站端点不能绑定专家');
});
export type WebhookEndpointCreateInput = z.infer<typeof webhookEndpointCreateInputSchema>;
export const webhookEndpointCreateResultSchema = webhookEndpointSchema.extend({ secret: s });
export type WebhookEndpointCreateResult = z.infer<typeof webhookEndpointCreateResultSchema>;

export const externalRunInputSchema = so({
  agentId: rs,
  message: messageSchema,
  conversationId: rs.optional(),
});
export const externalRunAcceptedSchema = o({
  ...sf('runId conversationId'),
  status: runStatusSchema,
  replayed: b.optional(),
});
export const externalRunStatusSchema = o({
  ...sf('id agentId conversationId createdAt'),
  status: runStatusSchema,
  trigger: runTriggerSchema,
  ...nsf('startedAt endedAt error'),
  ...nmf('costUsd turns inputTokens outputTokens'),
});
export const inboundWebhookPayloadSchema = so({
  eventId: rs.max(200),
  message: messageSchema,
  conversationId: rs.optional(),
});

const peA = ['network', 'timeout', 'rate_limit'] as const;
const peB = ['auth', 'upstream', 'content_blocked'] as const;
export const providerErrorKindSchema = en([...peA, ...peB]);
export type ProviderErrorKind = z.infer<typeof providerErrorKindSchema>;
const STATUS_ERROR_KIND: Record<number, ProviderErrorKind> = {
  401: 'auth',
  403: 'auth',
  429: 'rate_limit',
  408: 'timeout',
};
export const providerErrorKindForStatus = (status: number): ProviderErrorKind =>
  STATUS_ERROR_KIND[status] ?? 'upstream';
export const PROVIDER_TIMEOUT_MESSAGE = '请求超时';
export const PROVIDER_NETWORK_MESSAGE = '网络错误';
export const modelProviderProtocolSchema = h.lit('anthropic');
const modelProviderCredentialSchema = rs
  .max(4096)
  .regex(/^[\x21-\x7E]+$/, '凭证只能包含可见 ASCII 字符');
export const modelProviderHealthSchema = o({
  state: en(['unknown', 'healthy', 'unhealthy']),
  ...nsf('checkedAt message'),
  latencyMs: nn.nullable(),
});
export const modelProviderUsageSchema = o({
  providerId: s,
  requests: i,
  ...h.nf('inputTokens outputTokens costUsd'),
  ...nmf('budgetUsd budgetRatio'),
});
export type ModelProviderUsage = z.infer<typeof modelProviderUsageSchema>;
export const modelProviderSchema = o({
  ...h.entityMeta,
  ...sf('name baseUrl'),
  protocol: modelProviderProtocolSchema,
  models: h.strList,
  priority: i,
  ...h.bf('enabled hasCredential'),
  monthlyBudgetUsd: nm,
  alertRatio: n,
  health: modelProviderHealthSchema,
  usage: modelProviderUsageSchema.omit(h.keysMask('providerId budgetUsd budgetRatio')),
  ...nsf('lastError lastErrorAt lastSuccessAt'),
});
export type ModelProvider = z.infer<typeof modelProviderSchema>;
export const modelProviderCreateSchema = o({
  name: rs.max(120),
  protocol: modelProviderProtocolSchema.default('anthropic'),
  baseUrl: s.url(),
  credential: modelProviderCredentialSchema,
  models: a(rs).min(1).max(50),
  priority: i.min(0).max(10000).default(100),
  enabled: h.bT,
  monthlyBudgetUsd: n.min(0).nullable().default(null),
  alertRatio: n.min(0).max(1).default(0.8),
});
export type ModelProviderCreate = z.infer<typeof modelProviderCreateSchema>;
export const modelProviderUpdateSchema = h.patchSchema(modelProviderCreateSchema);
export type ModelProviderUpdate = z.infer<typeof modelProviderUpdateSchema>;
export const modelProviderTestResultSchema = o({
  ok: b,
  latencyMs: nn.nullable(),
  message: s,
  models: h.strList,
});
export type ModelProviderTestResult = z.infer<typeof modelProviderTestResultSchema>;
