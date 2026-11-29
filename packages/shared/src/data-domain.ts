import { z } from 'zod';
import { cursorPageSchema, pageQuerySchema } from './pagination.js';
import { slugSchema } from './params.js';
import {
  decisionSchema,
  entityMeta,
  int,
  jobEnqueueOptions,
  patchSchema,
  reqStr,
  timestamps,
  trimmedStr,
} from './schema-helpers.js';

export const DATA_DOMAIN_BUILDS_QUEUE = 'data-domain-builds';
export const DATA_DOMAIN_ENRICHMENTS_QUEUE = 'data-domain-enrichments';

export const dataDomainBuildJobSchema = z.object({ dataDomainId: reqStr, versionId: reqStr });
export type DataDomainBuildJob = z.infer<typeof dataDomainBuildJobSchema>;

export function dataDomainBuildEnqueueOptions(versionId: string) {
  return jobEnqueueOptions(versionId);
}

export const dataDomainEnrichmentJobSchema = z.object({ dataDomainId: reqStr, proposalId: reqStr });
export type DataDomainEnrichmentJob = z.infer<typeof dataDomainEnrichmentJobSchema>;

export function dataDomainEnrichmentEnqueueOptions(proposalId: string) {
  return jobEnqueueOptions(proposalId);
}

export const dataDomainEnrichmentOutputSchema = z.object({
  summary: trimmedStr(4000),
  updatedFiles: z.record(reqStr.max(512), z.string()),
  removedPaths: z.array(reqStr.max(512)).default([]),
});

export const dataDomainQueryApprovalModeSchema = z.enum(['off', 'all']);
export type DataDomainQueryApprovalMode = z.infer<typeof dataDomainQueryApprovalModeSchema>;

const connectionSchema = z.record(reqStr.max(128), z.string().max(4096));
const dataDomainSlugSchema = slugSchema.max(61);

export const dataDomainListQuerySchema = pageQuerySchema;

export const dataDomainInputSchema = z.object({
  name: trimmedStr(64),
  slug: dataDomainSlugSchema,
  description: z.string().trim().max(2000).default(''),
  datasource: trimmedStr(64),
  connection: connectionSchema.refine((value) => Object.keys(value).length > 0, '请填写连接配置'),
  queryApprovalMode: dataDomainQueryApprovalModeSchema.default('off'),
});
export type DataDomainInput = z.infer<typeof dataDomainInputSchema>;

export const dataDomainConnectionTestInputSchema = dataDomainInputSchema.pick({
  datasource: true,
  connection: true,
});

export const dataDomainConnectionTestResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
});
export type DataDomainConnectionTestResult = z.infer<typeof dataDomainConnectionTestResultSchema>;

export const dataDomainPatchSchema = patchSchema(dataDomainInputSchema).refine(
  (value) => Object.keys(value).length > 0,
  { message: '至少需要修改一项' },
);
export type DataDomainPatch = z.infer<typeof dataDomainPatchSchema>;

export const dataDomainSchema = z.object({
  ...entityMeta,
  name: z.string(),
  slug: z.string(),
  description: z.string(),
  datasource: z.string(),
  onlineVersionId: z.string().nullable(),
  queryApprovalMode: dataDomainQueryApprovalModeSchema,
  createdBy: z.string(),
});
export type DataDomain = z.infer<typeof dataDomainSchema>;

export const dataDomainListSchema = cursorPageSchema(dataDomainSchema);
export type DataDomainList = z.infer<typeof dataDomainListSchema>;

export const dataDomainVersionStatusSchema = z.enum(['queued', 'building', 'ready', 'failed']);
export type DataDomainVersionStatus = z.infer<typeof dataDomainVersionStatusSchema>;

export const dataDomainQueryLogStatusSchema = z.enum(['ok', 'error']);
export type DataDomainQueryLogStatus = z.infer<typeof dataDomainQueryLogStatusSchema>;

export const dataDomainQueryApprovalStatusSchema = z.enum(['pending', 'approved', 'rejected']);
export type DataDomainQueryApprovalStatus = z.infer<typeof dataDomainQueryApprovalStatusSchema>;

export const dataDomainEnrichmentStatusSchema = z.enum([
  'generating',
  'ready',
  'approved',
  'rejected',
  'failed',
]);
export type DataDomainEnrichmentStatus = z.infer<typeof dataDomainEnrichmentStatusSchema>;

export const dataDomainVersionSchema = z.object({
  ...entityMeta,
  dataDomainId: z.string(),
  status: dataDomainVersionStatusSchema,
});
export type DataDomainVersion = z.infer<typeof dataDomainVersionSchema>;

export const dataDomainVersionDetailSchema = dataDomainVersionSchema.extend({
  logTail: z.string(),
  logTruncated: z.boolean(),
});
export type DataDomainVersionDetail = z.infer<typeof dataDomainVersionDetailSchema>;

export const dataDomainVersionInputSchema = z.object({
  projectFiles: z.record(reqStr.max(512), z.string()),
});

export const dataDomainOnlineVersionInputSchema = z.object({ versionId: reqStr });

export const dataDomainIdentitySchema = z.object({
  businessId: z.string(),
  properties: connectionSchema,
  ...timestamps,
});
export type DataDomainIdentity = z.infer<typeof dataDomainIdentitySchema>;

export const dataDomainIdentityInputSchema = z.object({
  properties: connectionSchema.refine((value) => Object.keys(value).length > 0, '请填写属性'),
});

const dataDomainQueryLogSchema = z.object({
  id: z.string(),
  dataDomainId: z.string(),
  versionId: z.string().nullable(),
  serverId: z.string(),
  runId: z.string(),
  actorBusinessId: z.string().nullable(),
  sqlSummary: z.string(),
  rowCount: int.nullable(),
  status: dataDomainQueryLogStatusSchema,
  durationMs: int,
  createdAt: z.string(),
});

export const dataDomainQueryLogListQuerySchema = pageQuerySchema.extend({
  status: dataDomainQueryLogStatusSchema.optional(),
  runId: reqStr.max(128).optional(),
});
export type DataDomainQueryLogListQuery = z.infer<typeof dataDomainQueryLogListQuerySchema>;

export const dataDomainQueryLogListSchema = cursorPageSchema(dataDomainQueryLogSchema);
export type DataDomainQueryLogList = z.infer<typeof dataDomainQueryLogListSchema>;

export const dataDomainQueryApprovalSchema = z.object({
  id: z.string(),
  dataDomainId: z.string(),
  serverId: z.string(),
  runId: z.string(),
  actorBusinessId: z.string().nullable(),
  sqlText: z.string(),
  sqlHash: z.string(),
  status: dataDomainQueryApprovalStatusSchema,
  decisionNote: z.string(),
  requestedAt: z.string(),
  decidedAt: z.string().nullable(),
  decidedByBusinessId: z.string().nullable(),
});
export type DataDomainQueryApproval = z.infer<typeof dataDomainQueryApprovalSchema>;

export const dataDomainQueryApprovalListQuerySchema = pageQuerySchema.extend({
  status: dataDomainQueryApprovalStatusSchema.optional(),
});
export type DataDomainQueryApprovalListQuery = z.infer<
  typeof dataDomainQueryApprovalListQuerySchema
>;

export const dataDomainQueryApprovalListSchema = cursorPageSchema(dataDomainQueryApprovalSchema);
export type DataDomainQueryApprovalList = z.infer<typeof dataDomainQueryApprovalListSchema>;

export const dataDomainApprovalDecisionSchema = z.object({
  decision: decisionSchema,
  note: z.string().trim().max(2000).default(''),
});

export const dataDomainEnrichmentProposalSchema = z.object({
  ...entityMeta,
  dataDomainId: z.string(),
  sourceVersionId: z.string(),
  status: dataDomainEnrichmentStatusSchema,
  instruction: z.string(),
  summary: z.string(),
  error: z.string(),
  decidedAt: z.string().nullable(),
  decidedByBusinessId: z.string().nullable(),
});
export type DataDomainEnrichmentProposal = z.infer<typeof dataDomainEnrichmentProposalSchema>;

const dataDomainProposalChangeSchema = z.object({
  path: z.string(),
  status: z.enum(['added', 'modified', 'removed']),
});

export const dataDomainEnrichmentProposalDetailSchema = dataDomainEnrichmentProposalSchema.extend({
  projectFiles: z.record(z.string(), z.string()),
  changedFiles: z.array(dataDomainProposalChangeSchema),
});
export type DataDomainEnrichmentProposalDetail = z.infer<
  typeof dataDomainEnrichmentProposalDetailSchema
>;

export const dataDomainEnrichInputSchema = z.object({
  sourceVersionId: reqStr,
  instruction: trimmedStr(4000),
});
export type DataDomainEnrichInput = z.infer<typeof dataDomainEnrichInputSchema>;

export const dataDomainProposalDecisionSchema = z.object({ decision: decisionSchema });

export const dataDomainProposalDecisionResultSchema = z.object({
  proposal: dataDomainEnrichmentProposalSchema,
  version: dataDomainVersionSchema.nullable(),
});
export type DataDomainProposalDecisionResult = z.infer<
  typeof dataDomainProposalDecisionResultSchema
>;
