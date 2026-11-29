import type { z } from 'zod';
import { businessIdSchema, resourceKindSchema } from './access.js';
import { channelRoleSchema } from './channels.js';
import { apiToolApprovalModeSchema } from './mcp.js';
import * as h from './schema-helpers.js';

const { obj: o, strictObj: so, str: s, bool: b, num: n, int: i, reqStr: rs, nullStr: ns } = h;
const { arr: a, en, nonNegInt: nn, posInt: pi, sf, nsf, bf, nnf } = h;

export const governanceIdentitySchema = o({
  businessId: businessIdSchema,
  name: s,
  accountActive: b,
});
export type GovernanceIdentity = z.infer<typeof governanceIdentitySchema>;
export const departmentMemberSchema = governanceIdentitySchema.extend({ isManager: b });
export const departmentSchema = o({ ...h.entityMeta, name: s, members: a(departmentMemberSchema) });
export type Department = z.infer<typeof departmentSchema>;
export const departmentInputSchema = so({ name: h.trimmedStr(128) });
export type DepartmentInput = z.infer<typeof departmentInputSchema>;
export const departmentMembersInputSchema = so({
  members: a(so({ businessId: businessIdSchema, isManager: b })),
});
export type DepartmentMembersInput = z.infer<typeof departmentMembersInputSchema>;

const budgetScopes = ['user', 'department', 'agent', 'knowledge_base', 'data_domain'] as const;
export const budgetScopeKindSchema = en(budgetScopes);
export type BudgetScopeKind = z.infer<typeof budgetScopeKindSchema>;
export const budgetMetricSchema = en(['cost_usd_month', 'documents', 'queries_month']);
export type BudgetMetric = z.infer<typeof budgetMetricSchema>;
export const budgetInputSchema = so({
  scopeKind: budgetScopeKindSchema,
  scopeId: rs,
  metric: budgetMetricSchema,
  limitValue: n.nonnegative(),
  alertRatio: n.min(0).max(1).default(0.8),
  enabled: b.default(true),
});
export type BudgetInput = z.infer<typeof budgetInputSchema>;
export const budgetStatusSchema = o({
  ...sf('id scopeId scopeName updatedAt'),
  scopeKind: budgetScopeKindSchema,
  metric: budgetMetricSchema,
  limitValue: n,
  alertRatio: n,
  enabled: b,
  used: n,
});
export type BudgetStatus = z.infer<typeof budgetStatusSchema>;

export const resourceGrantSchema = o({
  resourceKind: resourceKindSchema,
  ...sf('resourceId name'),
  businessId: businessIdSchema,
  ...bf('accountActive canUse canManage'),
});
export type ResourceGrant = z.infer<typeof resourceGrantSchema>;
export const resourceGrantInputSchema = so({
  resourceKind: resourceKindSchema,
  resourceId: rs,
  businessId: businessIdSchema,
  ...bf('canUse canManage'),
}).refine((v) => v.canUse || v.canManage, { message: '至少授予使用或管理权限' });
export type ResourceGrantInput = z.infer<typeof resourceGrantInputSchema>;
export const governanceResourceSchema = o({
  resourceKind: resourceKindSchema,
  ...sf('id name'),
  ownerBusinessId: businessIdSchema.nullable(),
  ownerName: ns,
});
export type GovernanceResource = z.infer<typeof governanceResourceSchema>;

export const handoverItemSchema = o(sf('id name'));
export const handoverScheduleItemSchema = handoverItemSchema.extend(sf('agentName agentId'));
export const handoverChecklistSchema = o({
  businessId: businessIdSchema,
  name: s,
  status: en(['active', 'disabled', 'deleted']),
  counts: o(
    nnf('agents knowledgeBases dataDomains skills servers plugins runtimeEnvironments schedules'),
  ),
  items: o({
    agents: a(handoverItemSchema),
    knowledgeBases: a(handoverItemSchema),
    dataDomains: a(handoverItemSchema),
    skills: a(handoverItemSchema),
    servers: a(handoverItemSchema),
    plugins: a(handoverItemSchema),
    runtimeEnvironments: a(handoverItemSchema),
    schedules: a(handoverScheduleItemSchema),
  }),
  departments: a(o({ id: s, name: s, isManager: b })),
});
export type HandoverChecklist = z.infer<typeof handoverChecklistSchema>;
const hrkA = ['agent', 'schedule', 'knowledge_base', 'data_domain'] as const;
const hrkB = ['skill', 'server', 'plugin', 'runtime_environment'] as const;
export const handoverResourceKindSchema = en([...hrkA, ...hrkB]);
export const handoverTransferInputSchema = so({ toBusinessId: businessIdSchema });
export const handoverTransferResultSchema = o({
  transferred: a(o({ resourceKind: handoverResourceKindSchema, count: nn })),
  total: nn,
});
export type HandoverTransferResult = z.infer<typeof handoverTransferResultSchema>;

export const costGroupBySchema = en(['user', 'department', 'model']);
export type CostGroupBy = z.infer<typeof costGroupBySchema>;
export const costSummarySchema = o({
  days: pi,
  since: s,
  groupBy: costGroupBySchema,
  groups: a(o({ ...sf('key label'), ...nnf('runs inputTokens outputTokens'), costUsd: n })),
});
export type CostSummary = z.infer<typeof costSummarySchema>;
export const alertSettingsSchema = o({
  runFailures: o({ enabled: b, threshold: pi, windowMinutes: pi }),
  queueFailed: o({ enabled: b, threshold: pi }),
  queueWaiting: o({ enabled: b, threshold: pi }),
  updatedAt: s,
});
export type AlertSettings = z.infer<typeof alertSettingsSchema>;

export const contentPolicyDirectionSchema = en(['inbound', 'outbound']);
export type ContentPolicyDirection = z.infer<typeof contentPolicyDirectionSchema>;
export const contentPolicyActionSchema = en(['block', 'redact', 'require_approval']);
export type ContentPolicyAction = z.infer<typeof contentPolicyActionSchema>;
export const contentPolicyMatchTypeSchema = en(['keyword', 'regex', 'secret', 'pii']);
export type ContentPolicyMatchType = z.infer<typeof contentPolicyMatchTypeSchema>;
export const contentPolicySchema = o({
  ...h.entityMeta,
  ...sf('name description pattern'),
  direction: contentPolicyDirectionSchema,
  action: contentPolicyActionSchema,
  matchType: contentPolicyMatchTypeSchema,
  ...bf('caseSensitive enabled'),
  agentId: ns,
  priority: i,
  version: i,
});
export type ContentPolicy = z.infer<typeof contentPolicySchema>;
export const contentPolicyCreateSchema = o({
  name: rs.max(120),
  description: s.max(500).default(''),
  direction: contentPolicyDirectionSchema,
  action: contentPolicyActionSchema,
  matchType: contentPolicyMatchTypeSchema,
  pattern: rs.max(1000),
  caseSensitive: h.bF,
  agentId: h.ns0,
  priority: i.min(0).max(10000).default(100),
  enabled: h.bT,
});
export type ContentPolicyCreate = z.infer<typeof contentPolicyCreateSchema>;
export const contentPolicyUpdateSchema = h.patchSchema(contentPolicyCreateSchema);
export type ContentPolicyUpdate = z.infer<typeof contentPolicyUpdateSchema>;

const policySourceKinds = [
  'run_prompt',
  'channel_message',
  'model_request',
  'assistant_output',
] as const;
export const policySourceKindSchema = en(policySourceKinds);
export type PolicySourceKind = z.infer<typeof policySourceKindSchema>;
export const policyEventSchema = o({
  ...sf('id policyName sourceId snippet createdAt'),
  ...nsf('policyId runId channelId actor destination'),
  policyVersion: i,
  direction: contentPolicyDirectionSchema,
  action: contentPolicyActionSchema,
  sourceKind: policySourceKindSchema,
});
export type PolicyEvent = z.infer<typeof policyEventSchema>;
export const policyApprovalStatusSchema = en(['pending', 'approved', 'rejected', 'expired']);
export type PolicyApprovalStatus = z.infer<typeof policyApprovalStatusSchema>;
export const policyApprovalSchema = o({
  ...sf('id policyName sourceId payloadHash requestedBy requestedAt expiresAt'),
  ...nsf('policyId runId channelId destination decidedBy decidedAt note consumedAt'),
  policyVersion: i,
  sourceKind: policySourceKindSchema,
  status: policyApprovalStatusSchema,
});
export type PolicyApproval = z.infer<typeof policyApprovalSchema>;
export const policyApprovalDecisionSchema = o({
  decision: h.decisionSchema,
  note: s.max(500).optional(),
});
export type PolicyApprovalDecision = z.infer<typeof policyApprovalDecisionSchema>;

export const violationCaseStatusSchema = en(['open', 'investigating', 'resolved', 'dismissed']);
export type ViolationCaseStatus = z.infer<typeof violationCaseStatusSchema>;
export const violationSeveritySchema = en(['low', 'medium', 'high']);
export const violationSubjectKindSchema = en(['user', 'agent', 'channel']);
export type ViolationSeverity = z.infer<typeof violationSeveritySchema>;
export const violationCaseSchema = o({
  ...h.entityMeta,
  ...sf('policyName subjectId summary'),
  ...nsf('policyId eventId runId assigneeBusinessId resolution'),
  subjectKind: violationSubjectKindSchema,
  severity: violationSeveritySchema,
  status: violationCaseStatusSchema,
});
export type ViolationCase = z.infer<typeof violationCaseSchema>;
export const violationCaseUpdateSchema = o({
  status: violationCaseStatusSchema.optional(),
  assigneeBusinessId: ns.optional(),
  resolution: s.max(1000).nullable().optional(),
});
export type ViolationCaseUpdate = z.infer<typeof violationCaseUpdateSchema>;

const toolApprovalRoleSchema = s.regex(
  new RegExp(
    `^(platform:[A-Za-z0-9_]+|agent:(owner|maintainer|user)|channel:(${channelRoleSchema.options.join('|')})|service:(system|mcp))$`,
  ),
);
export const toolApprovalMethodSchema = h.httpMethodSchema;
export type ToolApprovalMethod = z.infer<typeof toolApprovalMethodSchema>;
export const toolApprovalPolicySchema = o({
  ...h.entityMeta,
  ...sf('createdBy updatedBy'),
  ...nsf('agentId serverId toolId pathTemplate'),
  role: toolApprovalRoleSchema.nullable(),
  httpMethod: toolApprovalMethodSchema.nullable(),
  approvalMode: apiToolApprovalModeSchema,
  enabled: b,
  version: i,
});
export type ToolApprovalPolicy = z.infer<typeof toolApprovalPolicySchema>;
export const toolApprovalPolicyCreateSchema = o({
  agentId: rs.nullable().default(null),
  serverId: rs.nullable().default(null),
  toolId: rs.nullable().default(null),
  role: toolApprovalRoleSchema.nullable().default(null),
  httpMethod: toolApprovalMethodSchema.nullable().default(null),
  pathTemplate: rs.max(500).nullable().default(null),
  approvalMode: apiToolApprovalModeSchema,
  enabled: h.bT,
});
export type ToolApprovalPolicyCreate = z.infer<typeof toolApprovalPolicyCreateSchema>;
export const toolApprovalPolicyUpdateSchema = h.patchSchema(toolApprovalPolicyCreateSchema);
export type ToolApprovalPolicyUpdate = z.infer<typeof toolApprovalPolicyUpdateSchema>;
