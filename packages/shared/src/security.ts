import { z } from 'zod';
import { channelRoleSchema } from './channels.js';
import { apiToolApprovalModeSchema } from './mcp.js';
import {
  decisionSchema,
  entityMeta,
  httpMethodSchema,
  int,
  nullStr,
  patchSchema,
  reqStr,
} from './schema-helpers.js';

export const contentPolicyDirectionSchema = z.enum(['inbound', 'outbound']);
export type ContentPolicyDirection = z.infer<typeof contentPolicyDirectionSchema>;

export const contentPolicyActionSchema = z.enum(['block', 'redact', 'require_approval']);
export type ContentPolicyAction = z.infer<typeof contentPolicyActionSchema>;

export const contentPolicyMatchTypeSchema = z.enum(['keyword', 'regex', 'secret', 'pii']);
export type ContentPolicyMatchType = z.infer<typeof contentPolicyMatchTypeSchema>;

export const contentPolicySchema = z.object({
  ...entityMeta,
  name: z.string(),
  description: z.string(),
  direction: contentPolicyDirectionSchema,
  action: contentPolicyActionSchema,
  matchType: contentPolicyMatchTypeSchema,
  pattern: z.string(),
  caseSensitive: z.boolean(),
  agentId: nullStr,
  priority: int,
  enabled: z.boolean(),
  version: int,
});
export type ContentPolicy = z.infer<typeof contentPolicySchema>;

export const contentPolicyCreateSchema = z.object({
  name: reqStr.max(120),
  description: z.string().max(500).default(''),
  direction: contentPolicyDirectionSchema,
  action: contentPolicyActionSchema,
  matchType: contentPolicyMatchTypeSchema,
  pattern: reqStr.max(1000),
  caseSensitive: z.boolean().default(false),
  agentId: nullStr.default(null),
  priority: int.min(0).max(10000).default(100),
  enabled: z.boolean().default(true),
});
export type ContentPolicyCreate = z.infer<typeof contentPolicyCreateSchema>;

export const contentPolicyUpdateSchema = patchSchema(contentPolicyCreateSchema);
export type ContentPolicyUpdate = z.infer<typeof contentPolicyUpdateSchema>;

export const policySourceKindSchema = z.enum([
  'run_prompt',
  'channel_message',
  'model_request',
  'assistant_output',
]);
export type PolicySourceKind = z.infer<typeof policySourceKindSchema>;

export const policyEventSchema = z.object({
  id: z.string(),
  policyId: nullStr,
  policyName: z.string(),
  policyVersion: int,
  direction: contentPolicyDirectionSchema,
  action: contentPolicyActionSchema,
  sourceKind: policySourceKindSchema,
  sourceId: z.string(),
  runId: nullStr,
  channelId: nullStr,
  actor: nullStr,
  snippet: z.string(),
  destination: nullStr,
  createdAt: z.string(),
});
export type PolicyEvent = z.infer<typeof policyEventSchema>;

export const policyApprovalStatusSchema = z.enum(['pending', 'approved', 'rejected', 'expired']);
export type PolicyApprovalStatus = z.infer<typeof policyApprovalStatusSchema>;

export const policyApprovalSchema = z.object({
  id: z.string(),
  policyId: nullStr,
  policyName: z.string(),
  policyVersion: int,
  sourceKind: policySourceKindSchema,
  sourceId: z.string(),
  runId: nullStr,
  channelId: nullStr,
  payloadHash: z.string(),
  destination: nullStr,
  status: policyApprovalStatusSchema,
  requestedBy: z.string(),
  requestedAt: z.string(),
  decidedBy: nullStr,
  decidedAt: nullStr,
  expiresAt: z.string(),
  note: nullStr,
  consumedAt: nullStr,
});
export type PolicyApproval = z.infer<typeof policyApprovalSchema>;

export const policyApprovalDecisionSchema = z.object({
  decision: decisionSchema,
  note: z.string().max(500).optional(),
});
export type PolicyApprovalDecision = z.infer<typeof policyApprovalDecisionSchema>;

export const violationCaseStatusSchema = z.enum(['open', 'investigating', 'resolved', 'dismissed']);
export type ViolationCaseStatus = z.infer<typeof violationCaseStatusSchema>;

export const violationSeveritySchema = z.enum(['low', 'medium', 'high']);
export const violationSubjectKindSchema = z.enum(['user', 'agent', 'channel']);
export type ViolationSeverity = z.infer<typeof violationSeveritySchema>;

export const violationCaseSchema = z.object({
  ...entityMeta,
  policyId: nullStr,
  policyName: z.string(),
  eventId: nullStr,
  runId: nullStr,
  subjectKind: violationSubjectKindSchema,
  subjectId: z.string(),
  severity: violationSeveritySchema,
  status: violationCaseStatusSchema,
  assigneeBusinessId: nullStr,
  summary: z.string(),
  resolution: nullStr,
});
export type ViolationCase = z.infer<typeof violationCaseSchema>;

export const violationCaseUpdateSchema = z.object({
  status: violationCaseStatusSchema.optional(),
  assigneeBusinessId: z.string().nullable().optional(),
  resolution: z.string().max(1000).nullable().optional(),
});
export type ViolationCaseUpdate = z.infer<typeof violationCaseUpdateSchema>;

const toolApprovalRolePattern = new RegExp(
  `^(platform:[A-Za-z0-9_]+|agent:(owner|maintainer|user)|channel:(${channelRoleSchema.options.join('|')})|service:(system|mcp))$`,
);
const toolApprovalRoleSchema = z.string().regex(toolApprovalRolePattern);

export const toolApprovalMethodSchema = httpMethodSchema;
export type ToolApprovalMethod = z.infer<typeof toolApprovalMethodSchema>;

export const toolApprovalPolicySchema = z.object({
  ...entityMeta,
  agentId: z.string().nullable(),
  serverId: z.string().nullable(),
  toolId: z.string().nullable(),
  role: toolApprovalRoleSchema.nullable(),
  httpMethod: toolApprovalMethodSchema.nullable(),
  pathTemplate: z.string().nullable(),
  approvalMode: apiToolApprovalModeSchema,
  enabled: z.boolean(),
  version: int,
  createdBy: z.string(),
  updatedBy: z.string(),
});
export type ToolApprovalPolicy = z.infer<typeof toolApprovalPolicySchema>;

export const toolApprovalPolicyCreateSchema = z.object({
  agentId: reqStr.nullable().default(null),
  serverId: reqStr.nullable().default(null),
  toolId: reqStr.nullable().default(null),
  role: toolApprovalRoleSchema.nullable().default(null),
  httpMethod: toolApprovalMethodSchema.nullable().default(null),
  pathTemplate: reqStr.max(500).nullable().default(null),
  approvalMode: apiToolApprovalModeSchema,
  enabled: z.boolean().default(true),
});
export type ToolApprovalPolicyCreate = z.infer<typeof toolApprovalPolicyCreateSchema>;

export const toolApprovalPolicyUpdateSchema = patchSchema(toolApprovalPolicyCreateSchema);
export type ToolApprovalPolicyUpdate = z.infer<typeof toolApprovalPolicyUpdateSchema>;
