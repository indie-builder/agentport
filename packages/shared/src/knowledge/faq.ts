import { z } from 'zod';
import { nonNegInt, posInt, trimmedStr } from '../schema-helpers.js';

export const FAQ_ANSWER_REQUIRED_MESSAGE = '至少需要一条非空答案';

export const knowledgeFaqAnswerStrategySchema = z.enum(['all', 'random']);

export const knowledgeFaqSchema = z.object({
  question: trimmedStr(500),
  similarQuestions: z.array(trimmedStr(500)).max(50).default([]),
  negativeQuestions: z.array(trimmedStr(500)).max(50).default([]),
  answers: z
    .array(z.string().max(20_000))
    .min(1)
    .refine((answers) => answers.some((answer) => answer.trim().length > 0), {
      message: FAQ_ANSWER_REQUIRED_MESSAGE,
    }),
  answerStrategy: knowledgeFaqAnswerStrategySchema.default('all'),
  isRecommended: z.boolean().default(true),
});
export type KnowledgeFaq = z.infer<typeof knowledgeFaqSchema>;

export const knowledgeFaqInputSchema = z.object({
  question: z.string(),
  similarQuestions: z.array(z.string()).default([]),
  negativeQuestions: z.array(z.string()).default([]),
  answers: z.array(z.string()),
  answerStrategy: z.string().optional(),
  isRecommended: z.boolean().optional(),
});

export const knowledgeFaqTransferEntrySchema = knowledgeFaqSchema.extend({
  enabled: z.boolean().default(true),
});
export type KnowledgeFaqTransferEntry = z.infer<typeof knowledgeFaqTransferEntrySchema>;

export const knowledgeFaqTransferDocumentSchema = z.object({
  items: z.array(knowledgeFaqTransferEntrySchema),
});

export const knowledgeFaqImportFormatSchema = z.enum(['json', 'csv', 'xlsx']);
export const knowledgeFaqImportModeSchema = z.enum(['append', 'replace']);
export type KnowledgeFaqImportMode = z.infer<typeof knowledgeFaqImportModeSchema>;

export const knowledgeFaqImportInputSchema = z.object({
  format: knowledgeFaqImportFormatSchema,
  content: z.string().min(1),
  mode: knowledgeFaqImportModeSchema.default('append'),
  dryRun: z.boolean().default(false),
});
export type KnowledgeFaqImportInput = z.infer<typeof knowledgeFaqImportInputSchema>;

export const knowledgeFaqImportStateSchema = z.object({
  documentId: z.string(),
  currentVersionId: z.string().nullable(),
  latestDraftVersionId: z.string().nullable(),
  updatedAt: z.string(),
});
export type KnowledgeFaqImportState = z.infer<typeof knowledgeFaqImportStateSchema>;

export const knowledgeFaqImportMetadataSchema = z.object({
  batchId: z.string(),
  mode: knowledgeFaqImportModeSchema,
  enabled: z.boolean(),
  expectedVersionId: z.string().nullable(),
  replaceTargets: z.array(knowledgeFaqImportStateSchema).optional(),
});
export type KnowledgeFaqImportMetadata = z.infer<typeof knowledgeFaqImportMetadataSchema>;

export const knowledgeFaqImportIssueSchema = z.object({
  field: z.string(),
  code: z.string(),
  message: z.string(),
});
export type KnowledgeFaqImportIssue = z.infer<typeof knowledgeFaqImportIssueSchema>;

export const knowledgeFaqImportResultSchema = z.object({
  row: posInt,
  status: z.enum(['success', 'failed', 'partial_failed', 'skipped']),
  operation: z.enum(['add', 'merge', 'skip']).nullable(),
  documentId: z.string().optional(),
  versionId: z.string().optional(),
  expectedVersionId: z.string().nullable().optional(),
  jobId: z.string().optional(),
  issues: z.array(knowledgeFaqImportIssueSchema).default([]),
});
export type KnowledgeFaqImportResult = z.infer<typeof knowledgeFaqImportResultSchema>;

export const knowledgeFaqImportCountsSchema = z.object({
  total: nonNegInt,
  success: nonNegInt,
  failed: nonNegInt,
  partialFailed: nonNegInt,
  skipped: nonNegInt,
  added: nonNegInt,
  merged: nonNegInt,
});

export const knowledgeFaqImportResponseSchema = z.object({
  dryRun: z.boolean(),
  mode: knowledgeFaqImportModeSchema,
  committed: z.boolean(),
  importBatchId: z.string().nullable(),
  counts: knowledgeFaqImportCountsSchema,
  results: z.array(knowledgeFaqImportResultSchema),
});
export type KnowledgeFaqImportResponse = z.infer<typeof knowledgeFaqImportResponseSchema>;

export const knowledgeFaqHitSchema = z.object({
  answers: z.array(z.string()).min(1),
  answerStrategy: knowledgeFaqAnswerStrategySchema,
  isRecommended: z.boolean(),
  matchedQuestion: z.string(),
  questionKind: z.enum(['standard', 'similar']),
});
export type KnowledgeFaqHit = z.infer<typeof knowledgeFaqHitSchema>;
