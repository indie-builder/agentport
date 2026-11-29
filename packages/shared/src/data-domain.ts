import { z } from 'zod';
import * as h from './schema-helpers.js';

const { cursorPageSchema, pageQuerySchema } = h;

const { obj: o, str: s, bool: b, int: i, reqStr: rs, optStr: os, arr: a, en, trimmedStr: ts } = h;
const { sf, rsf, nsf, decisionSchema } = h;
export const DATA_DOMAIN_BUILDS_QUEUE = 'data-domain-builds';
export const DATA_DOMAIN_ENRICHMENTS_QUEUE = 'data-domain-enrichments';
export const dataDomainBuildJobSchema = o(rsf('dataDomainId versionId'));
export type DataDomainBuildJob = z.infer<typeof dataDomainBuildJobSchema>;
export const dataDomainBuildEnqueueOptions = (versionId: string) => h.jobEnqueueOptions(versionId);
export const dataDomainEnrichmentJobSchema = o(rsf('dataDomainId proposalId'));
export type DataDomainEnrichmentJob = z.infer<typeof dataDomainEnrichmentJobSchema>;
export const dataDomainEnrichmentEnqueueOptions = (proposalId: string) =>
  h.jobEnqueueOptions(proposalId);
export const dataDomainEnrichmentOutputSchema = o({
  summary: ts(4000),
  updatedFiles: z.record(rs.max(512), s),
  removedPaths: a(rs.max(512)).default([]),
});
export const dataDomainQueryApprovalModeSchema = en(['off', 'all']);
export type DataDomainQueryApprovalMode = z.infer<typeof dataDomainQueryApprovalModeSchema>;

const connectionSchema = z.record(rs.max(128), s.max(4096));
export const dataDomainListQuerySchema = pageQuerySchema;
export const dataDomainInputSchema = o({
  name: ts(64),
  slug: h.slugSchema.max(61),
  description: s.trim().max(2000).default(''),
  datasource: ts(64),
  connection: connectionSchema.refine((v) => Object.keys(v).length > 0, '请填写连接配置'),
  queryApprovalMode: dataDomainQueryApprovalModeSchema.default('off'),
});
export type DataDomainInput = z.infer<typeof dataDomainInputSchema>;
export const dataDomainConnectionTestInputSchema = dataDomainInputSchema.pick({
  datasource: true,
  connection: true,
});
export const dataDomainConnectionTestResultSchema = o({ ok: b, error: os });
export type DataDomainConnectionTestResult = z.infer<typeof dataDomainConnectionTestResultSchema>;
export const dataDomainPatchSchema = h
  .patchSchema(dataDomainInputSchema)
  .refine((v) => Object.keys(v).length > 0, { message: '至少需要修改一项' });
export type DataDomainPatch = z.infer<typeof dataDomainPatchSchema>;
export const dataDomainSchema = o({
  ...h.entityMeta,
  ...sf('name slug description datasource createdBy'),
  onlineVersionId: h.nullStr,
  queryApprovalMode: dataDomainQueryApprovalModeSchema,
});
export type DataDomain = z.infer<typeof dataDomainSchema>;
export const dataDomainListSchema = cursorPageSchema(dataDomainSchema);
export type DataDomainList = z.infer<typeof dataDomainListSchema>;

export const dataDomainVersionStatusSchema = en(['queued', 'building', 'ready', 'failed']);
export type DataDomainVersionStatus = z.infer<typeof dataDomainVersionStatusSchema>;
export const dataDomainQueryLogStatusSchema = en(['ok', 'error']);
export type DataDomainQueryLogStatus = z.infer<typeof dataDomainQueryLogStatusSchema>;
export const dataDomainQueryApprovalStatusSchema = en(['pending', 'approved', 'rejected']);
export type DataDomainQueryApprovalStatus = z.infer<typeof dataDomainQueryApprovalStatusSchema>;
const enrichStatuses = ['generating', 'ready', 'approved', 'rejected', 'failed'] as const;
export const dataDomainEnrichmentStatusSchema = en(enrichStatuses);
export type DataDomainEnrichmentStatus = z.infer<typeof dataDomainEnrichmentStatusSchema>;

export const dataDomainVersionSchema = o({
  ...h.entityMeta,
  dataDomainId: s,
  status: dataDomainVersionStatusSchema,
});
export type DataDomainVersion = z.infer<typeof dataDomainVersionSchema>;
export const dataDomainVersionDetailSchema = dataDomainVersionSchema.extend({
  logTail: s,
  logTruncated: b,
});
export type DataDomainVersionDetail = z.infer<typeof dataDomainVersionDetailSchema>;
export const dataDomainVersionInputSchema = o({ projectFiles: z.record(rs.max(512), s) });
export const dataDomainOnlineVersionInputSchema = o({ versionId: rs });
export const dataDomainIdentitySchema = o({
  businessId: s,
  properties: connectionSchema,
  ...h.timestamps,
});
export type DataDomainIdentity = z.infer<typeof dataDomainIdentitySchema>;
export const dataDomainIdentityInputSchema = o({
  properties: connectionSchema.refine((v) => Object.keys(v).length > 0, '请填写属性'),
});

const dataDomainQueryLogSchema = o({
  ...sf('id dataDomainId serverId runId sqlSummary createdAt'),
  ...nsf('versionId actorBusinessId'),
  rowCount: i.nullable(),
  status: dataDomainQueryLogStatusSchema,
  durationMs: i,
});
export const dataDomainQueryLogListQuerySchema = pageQuerySchema.extend({
  status: dataDomainQueryLogStatusSchema.optional(),
  runId: rs.max(128).optional(),
});
export type DataDomainQueryLogListQuery = z.infer<typeof dataDomainQueryLogListQuerySchema>;
export const dataDomainQueryLogListSchema = cursorPageSchema(dataDomainQueryLogSchema);
export type DataDomainQueryLogList = z.infer<typeof dataDomainQueryLogListSchema>;

export const dataDomainQueryApprovalSchema = o({
  ...sf('id dataDomainId serverId runId sqlText sqlHash decisionNote requestedAt'),
  ...nsf('actorBusinessId decidedAt decidedByBusinessId'),
  status: dataDomainQueryApprovalStatusSchema,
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
export const dataDomainApprovalDecisionSchema = o({
  decision: decisionSchema,
  note: s.trim().max(2000).default(''),
});

export const dataDomainEnrichmentProposalSchema = o({
  ...h.entityMeta,
  ...sf('dataDomainId sourceVersionId instruction summary error'),
  ...nsf('decidedAt decidedByBusinessId'),
  status: dataDomainEnrichmentStatusSchema,
});
export type DataDomainEnrichmentProposal = z.infer<typeof dataDomainEnrichmentProposalSchema>;
export const dataDomainEnrichmentProposalDetailSchema = dataDomainEnrichmentProposalSchema.extend({
  projectFiles: z.record(s, s),
  changedFiles: a(o({ path: s, status: en(['added', 'modified', 'removed']) })),
});
export type DataDomainEnrichmentProposalDetail = z.infer<
  typeof dataDomainEnrichmentProposalDetailSchema
>;
export const dataDomainEnrichInputSchema = o({ sourceVersionId: rs, instruction: ts(4000) });
export type DataDomainEnrichInput = z.infer<typeof dataDomainEnrichInputSchema>;
export const dataDomainProposalDecisionSchema = o({ decision: decisionSchema });
export const dataDomainProposalDecisionResultSchema = o({
  proposal: dataDomainEnrichmentProposalSchema,
  version: dataDomainVersionSchema.nullable(),
});
export type DataDomainProposalDecisionResult = z.infer<
  typeof dataDomainProposalDecisionResultSchema
>;
