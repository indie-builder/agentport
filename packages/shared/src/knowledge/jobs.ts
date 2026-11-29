import { z } from 'zod';
import {
  int,
  jobEnqueueOptions,
  jsonRecord,
  nonNegInt,
  nullStr,
  optStr,
  reqStr,
  strList,
  timestamps,
} from '../schema-helpers.js';
import { knowledgeSourceProbeResultSchema } from './sources.js';

export const KNOWLEDGE_JOBS_QUEUE = 'knowledge-jobs';

/**
 * 轻触发队列：scheduler 的每次触发只带 sourceId，到点后由 worker 创建
 * knowledge_sync_runs + knowledge_jobs 再投递到知识队列。
 * 不能直接在知识队列上重复使用同一个 DB job id：BullMQ 会把后续触发当成重复 job 丢掉。
 */
export const KNOWLEDGE_SYNC_TRIGGERS_QUEUE = 'knowledge-sync-triggers';

const knowledgeJobQueuePayloadSchema = z.object({ jobId: z.string() });
export type KnowledgeJobQueuePayload = z.infer<typeof knowledgeJobQueuePayloadSchema>;

const knowledgeSyncTriggerPayloadSchema = z.object({ sourceId: z.string() });
export type KnowledgeSyncTriggerPayload = z.infer<typeof knowledgeSyncTriggerPayloadSchema>;

export const KNOWLEDGE_CANCEL_PAYLOAD = '1';

export function knowledgeCancelKey(jobId: string): string {
  return `knowledge:${jobId}:cancel`;
}

export function knowledgeEnqueueOptions(jobId: string) {
  return jobEnqueueOptions(jobId, 3, 5_000);
}

export const knowledgeJobTypeSchema = z.enum([
  'ingest',
  'reindex',
  'sync',
  'source_probe',
  'wiki_generate',
  'summary',
  'tag_generate',
  'cleanup',
]);
export type KnowledgeJobType = z.infer<typeof knowledgeJobTypeSchema>;

const MINUTE_MS = 60_000;
export const KNOWLEDGE_JOB_TIMEOUT_MS: Record<KnowledgeJobType, number> = {
  ingest: 30 * MINUTE_MS,
  sync: 30 * MINUTE_MS,
  reindex: 120 * MINUTE_MS,
  source_probe: 5 * MINUTE_MS,
  wiki_generate: 15 * MINUTE_MS,
  summary: 10 * MINUTE_MS,
  tag_generate: 5 * MINUTE_MS,
  cleanup: 30 * MINUTE_MS,
};

export const knowledgeJobStatusSchema = z.enum([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
]);

export const knowledgeBaseSummarySchema = z.object({
  documents: nonNegInt,
  faqs: nonNegInt,
  wikiPages: nonNegInt,
  sources: nonNegInt,
  folders: nonNegInt,
  tags: nonNegInt,
  lastJob: z
    .object({ id: z.string(), type: z.string(), status: knowledgeJobStatusSchema, ...timestamps })
    .nullable(),
});
export type KnowledgeBaseSummary = z.infer<typeof knowledgeBaseSummarySchema>;

export const knowledgeJobSchema = z.object({
  id: z.string(),
  type: knowledgeJobTypeSchema,
  status: knowledgeJobStatusSchema,
  step: nullStr,
  progress: int,
  attempts: int,
  error: nullStr,
  result: knowledgeSourceProbeResultSchema.nullable().default(null),
  documentId: nullStr,
  sourceId: nullStr,
  documentTitle: nullStr,
  sourceName: nullStr,
  createdAt: z.string(),
  startedAt: nullStr,
  endedAt: nullStr,
});
export type KnowledgeJob = z.infer<typeof knowledgeJobSchema>;

export const knowledgeSyncItemStatusSchema = z.enum(['failed', 'skipped']);

export const knowledgeSyncItemSchema = z.object({
  id: z.string(),
  syncRunId: z.string(),
  sourceId: z.string(),
  rangeId: nullStr,
  documentId: nullStr,
  externalId: z.string(),
  status: knowledgeSyncItemStatusSchema,
  code: z.string(),
  message: z.string().max(500),
  retryable: z.boolean(),
  createdAt: z.string(),
});
export type KnowledgeSyncItem = z.infer<typeof knowledgeSyncItemSchema>;

export const knowledgeIngestInputSnapshotSchema = z.object({
  blobSha256: reqStr,
  filename: reqStr,
  mimeType: reqStr,
  expectedCurrentVersionId: nullStr,
});

export const knowledgeJobPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ingest'),
    documentId: z.string(),
    publish: z.enum(['draft', 'automatic']).default('automatic'),
    versionId: reqStr.optional(),
    versionMetadata: jsonRecord.optional(),
    input: knowledgeIngestInputSnapshotSchema.optional(),
  }),
  z.object({
    type: z.literal('reindex'),
    baseId: z.string(),
    documentIds: strList.optional(),
    chunksOnly: z.boolean().default(false),
    confirmOverwriteManualChunks: z.boolean().default(false),
  }),
  z.object({ type: z.literal('sync'), sourceId: z.string(), syncRunId: z.string() }),
  z.object({ type: z.literal('source_probe'), sourceId: z.string() }),
  z.object({
    type: z.literal('wiki_generate'),
    baseId: z.string(),
    pageId: optStr,
    title: optStr,
    instruction: optStr,
    sourceDocumentIds: strList.optional(),
  }),
  z.object({
    type: z.literal('summary'),
    baseId: z.string(),
    documentId: z.string(),
    versionId: z.string(),
  }),
  z.object({
    type: z.literal('tag_generate'),
    baseId: z.string(),
    documentId: z.string(),
    versionId: optStr,
  }),
  z.object({ type: z.literal('cleanup'), baseId: optStr }),
]);
export type KnowledgeJobPayload = z.infer<typeof knowledgeJobPayloadSchema>;
