import { z } from 'zod';
import { businessIdSchema, resourceKindSchema } from './access.js';
import { entityMeta, nonNegInt, posInt, reqStr, trimmedStr } from './schema-helpers.js';

export const governanceIdentitySchema = z.object({
  businessId: businessIdSchema,
  name: z.string(),
  accountActive: z.boolean(),
});
export type GovernanceIdentity = z.infer<typeof governanceIdentitySchema>;

export const departmentMemberSchema = governanceIdentitySchema.extend({ isManager: z.boolean() });

export const departmentSchema = z.object({
  ...entityMeta,
  name: z.string(),
  members: z.array(departmentMemberSchema),
});
export type Department = z.infer<typeof departmentSchema>;

export const departmentInputSchema = z.strictObject({ name: trimmedStr(128) });
export type DepartmentInput = z.infer<typeof departmentInputSchema>;

export const departmentMembersInputSchema = z.strictObject({
  members: z.array(z.strictObject({ businessId: businessIdSchema, isManager: z.boolean() })),
});
export type DepartmentMembersInput = z.infer<typeof departmentMembersInputSchema>;

export const budgetScopeKindSchema = z.enum([
  'user',
  'department',
  'agent',
  'knowledge_base',
  'data_domain',
]);
export type BudgetScopeKind = z.infer<typeof budgetScopeKindSchema>;
export const budgetMetricSchema = z.enum(['cost_usd_month', 'documents', 'queries_month']);
export type BudgetMetric = z.infer<typeof budgetMetricSchema>;

export const budgetInputSchema = z.strictObject({
  scopeKind: budgetScopeKindSchema,
  scopeId: reqStr,
  metric: budgetMetricSchema,
  limitValue: z.number().nonnegative(),
  alertRatio: z.number().min(0).max(1).default(0.8),
  enabled: z.boolean().default(true),
});
export type BudgetInput = z.infer<typeof budgetInputSchema>;

export const budgetStatusSchema = z.object({
  id: z.string(),
  scopeKind: budgetScopeKindSchema,
  scopeId: z.string(),
  scopeName: z.string(),
  metric: budgetMetricSchema,
  limitValue: z.number(),
  alertRatio: z.number(),
  enabled: z.boolean(),
  used: z.number(),
  updatedAt: z.string(),
});
export type BudgetStatus = z.infer<typeof budgetStatusSchema>;

export const resourceGrantSchema = z.object({
  resourceKind: resourceKindSchema,
  resourceId: z.string(),
  businessId: businessIdSchema,
  name: z.string(),
  accountActive: z.boolean(),
  canUse: z.boolean(),
  canManage: z.boolean(),
});
export type ResourceGrant = z.infer<typeof resourceGrantSchema>;

export const resourceGrantInputSchema = z
  .strictObject({
    resourceKind: resourceKindSchema,
    resourceId: reqStr,
    businessId: businessIdSchema,
    canUse: z.boolean(),
    canManage: z.boolean(),
  })
  .refine((input) => input.canUse || input.canManage, { message: '至少授予使用或管理权限' });
export type ResourceGrantInput = z.infer<typeof resourceGrantInputSchema>;

export const governanceResourceSchema = z.object({
  resourceKind: resourceKindSchema,
  id: z.string(),
  name: z.string(),
  ownerBusinessId: businessIdSchema.nullable(),
  ownerName: z.string().nullable(),
});
export type GovernanceResource = z.infer<typeof governanceResourceSchema>;

export const handoverItemSchema = z.object({ id: z.string(), name: z.string() });
export const handoverScheduleItemSchema = handoverItemSchema.extend({
  agentName: z.string(),
  agentId: z.string(),
});

export const handoverChecklistSchema = z.object({
  businessId: businessIdSchema,
  name: z.string(),
  status: z.enum(['active', 'disabled', 'deleted']),
  counts: z.object({
    agents: nonNegInt,
    knowledgeBases: nonNegInt,
    dataDomains: nonNegInt,
    skills: nonNegInt,
    servers: nonNegInt,
    plugins: nonNegInt,
    runtimeEnvironments: nonNegInt,
    schedules: nonNegInt,
  }),
  items: z.object({
    agents: z.array(handoverItemSchema),
    knowledgeBases: z.array(handoverItemSchema),
    dataDomains: z.array(handoverItemSchema),
    skills: z.array(handoverItemSchema),
    servers: z.array(handoverItemSchema),
    plugins: z.array(handoverItemSchema),
    runtimeEnvironments: z.array(handoverItemSchema),
    schedules: z.array(handoverScheduleItemSchema),
  }),
  departments: z.array(z.object({ id: z.string(), name: z.string(), isManager: z.boolean() })),
});
export type HandoverChecklist = z.infer<typeof handoverChecklistSchema>;

export const handoverResourceKindSchema = z.enum([
  'agent',
  'schedule',
  'knowledge_base',
  'data_domain',
  'skill',
  'server',
  'plugin',
  'runtime_environment',
]);
export const handoverTransferInputSchema = z.strictObject({ toBusinessId: businessIdSchema });
export const handoverTransferResultSchema = z.object({
  transferred: z.array(z.object({ resourceKind: handoverResourceKindSchema, count: nonNegInt })),
  total: nonNegInt,
});
export type HandoverTransferResult = z.infer<typeof handoverTransferResultSchema>;

export const costGroupBySchema = z.enum(['user', 'department', 'model']);
export type CostGroupBy = z.infer<typeof costGroupBySchema>;
export const costSummarySchema = z.object({
  days: posInt,
  since: z.string(),
  groupBy: costGroupBySchema,
  groups: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      runs: nonNegInt,
      costUsd: z.number(),
      inputTokens: nonNegInt,
      outputTokens: nonNegInt,
    }),
  ),
});
export type CostSummary = z.infer<typeof costSummarySchema>;

export const alertSettingsSchema = z.object({
  runFailures: z.object({ enabled: z.boolean(), threshold: posInt, windowMinutes: posInt }),
  queueFailed: z.object({ enabled: z.boolean(), threshold: posInt }),
  queueWaiting: z.object({ enabled: z.boolean(), threshold: posInt }),
  updatedAt: z.string(),
});
export type AlertSettings = z.infer<typeof alertSettingsSchema>;
