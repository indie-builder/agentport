import { z } from 'zod';
import { entityMeta, int, nonNegInt, patchSchema, reqStr } from './schema-helpers.js';

export const providerErrorKindSchema = z.enum([
  'network',
  'timeout',
  'rate_limit',
  'auth',
  'upstream',
  'content_blocked',
]);
export type ProviderErrorKind = z.infer<typeof providerErrorKindSchema>;

const STATUS_ERROR_KIND: Record<number, ProviderErrorKind> = {
  401: 'auth',
  403: 'auth',
  429: 'rate_limit',
  408: 'timeout',
};

export function providerErrorKindForStatus(status: number): ProviderErrorKind {
  return STATUS_ERROR_KIND[status] ?? 'upstream';
}

export const PROVIDER_TIMEOUT_MESSAGE = '请求超时';
export const PROVIDER_NETWORK_MESSAGE = '网络错误';

export const modelProviderProtocolSchema = z.literal('anthropic');

const modelProviderCredentialSchema = reqStr
  .max(4096)
  .regex(/^[\x21-\x7E]+$/, '凭证只能包含可见 ASCII 字符');

export const modelProviderHealthSchema = z.object({
  state: z.enum(['unknown', 'healthy', 'unhealthy']),
  checkedAt: z.string().nullable(),
  latencyMs: nonNegInt.nullable(),
  message: z.string().nullable(),
});

export const modelProviderUsageSchema = z.object({
  providerId: z.string(),
  requests: int,
  inputTokens: z.number(),
  outputTokens: z.number(),
  costUsd: z.number(),
  budgetUsd: z.number().nullable(),
  budgetRatio: z.number().nullable(),
});
export type ModelProviderUsage = z.infer<typeof modelProviderUsageSchema>;

export const modelProviderSchema = z.object({
  ...entityMeta,
  name: z.string(),
  protocol: modelProviderProtocolSchema,
  baseUrl: z.string(),
  models: z.array(z.string()),
  priority: int,
  enabled: z.boolean(),
  monthlyBudgetUsd: z.number().nullable(),
  alertRatio: z.number(),
  hasCredential: z.boolean(),
  health: modelProviderHealthSchema,
  usage: modelProviderUsageSchema.omit({ providerId: true, budgetUsd: true, budgetRatio: true }),
  lastError: z.string().nullable(),
  lastErrorAt: z.string().nullable(),
  lastSuccessAt: z.string().nullable(),
});
export type ModelProvider = z.infer<typeof modelProviderSchema>;

export const modelProviderCreateSchema = z.object({
  name: reqStr.max(120),
  protocol: modelProviderProtocolSchema.default('anthropic'),
  baseUrl: z.string().url(),
  credential: modelProviderCredentialSchema,
  models: z.array(reqStr).min(1).max(50),
  priority: int.min(0).max(10000).default(100),
  enabled: z.boolean().default(true),
  monthlyBudgetUsd: z.number().min(0).nullable().default(null),
  alertRatio: z.number().min(0).max(1).default(0.8),
});
export type ModelProviderCreate = z.infer<typeof modelProviderCreateSchema>;

export const modelProviderUpdateSchema = patchSchema(modelProviderCreateSchema);
export type ModelProviderUpdate = z.infer<typeof modelProviderUpdateSchema>;

export const modelProviderTestResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: nonNegInt.nullable(),
  message: z.string(),
  models: z.array(z.string()),
});
export type ModelProviderTestResult = z.infer<typeof modelProviderTestResultSchema>;
