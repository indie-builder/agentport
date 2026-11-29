import * as s from '@agentport/shared';
import { z } from 'zod';
import { pageQ, reqId, scope, trimStr } from '../base.js';
import { contractErrors } from '../errors.js';
import { documentParams } from './documents.js';

export const knowledgeFaqDocumentSchema = z.object({
  id: z.string(),
  baseId: z.string(),
  folderId: z.string().nullable(),
  title: z.string(),
  contentKind: s.knowledgeDocumentSchema.shape.contentKind,
  status: s.knowledgeDocumentStatusSchema,
  disabledReason: s.knowledgeDocumentSchema.shape.disabledReason,
  currentVersionId: z.string().nullable(),
  tags: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const knowledgeFaqVersionSchema = s.knowledgeDocumentVersionSchema.pick({
  id: true,
  documentId: true,
  version: true,
  origin: true,
  parentVersionId: true,
  metadata: true,
  faq: true,
  isCurrent: true,
  createdAt: true,
});

export const faqListQuery = pageQ.extend({
  q: z.string().trim().max(200).optional(),
  status: s.knowledgeDocumentStatusSchema.optional(),
  folderId: z.string().optional(),
  isRecommended: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});

export const faqCreateSchema = z.object({
  title: trimStr(300).optional(),
  faq: s.knowledgeFaqInputSchema,
  folderId: reqId.nullable().default(null),
  tags: z.array(trimStr(64)).max(50).default([]),
});

const faqUpdateSchema = z.object({
  title: trimStr(300).optional(),
  faq: s.knowledgeFaqInputSchema,
  folderId: reqId.nullable().optional(),
  tags: z.array(trimStr(64)).max(50).optional(),
  expectedVersionId: reqId,
});

export const faqBatchSchema = z.object({
  action: z.enum(['publish', 'enable', 'disable', 'delete']),
  items: z
    .array(
      z.object({
        documentId: reqId,
        versionId: reqId.optional(),
        expectedVersionId: reqId.nullable().optional(),
      }),
    )
    .min(1)
    .max(500),
  importBatchId: reqId.optional(),
});

export const faqTestSchema = z.object({
  q: trimStr(500),
  limit: z.number().int().min(1).max(50).default(10),
  rerank: z.boolean().default(true),
  minVectorScore: z.number().min(-1).max(1).default(0.3),
  onlyRecommended: z.boolean().default(false),
  faqPriority: z.boolean().default(false),
  faqDirectAnswerThreshold: z.number().min(-1).max(1).default(0.9),
});

export const faqBatchResultSchema = z.array(
  z.object({
    documentId: z.string(),
    status: z.enum(['succeeded', 'failed']),
    code: z.string().optional(),
    message: z.string().optional(),
  }),
);
export const knowledgeFaqBatchProblemSchema = s.problemSchema.extend({
  results: z.array(s.knowledgeFaqImportResultSchema).optional(),
});

const faqErr = <const Code extends s.ErrorCode>(code: Code) => ({
  status: s.ERROR_META[code].status,
  data: knowledgeFaqBatchProblemSchema.extend({ code: z.literal(code) }),
});

export const faqBatchErrors = {
  ...(Object.fromEntries(Object.keys(contractErrors).map((c) => [c, faqErr(c as s.ErrorCode)])) as {
    [Code in keyof typeof contractErrors]: ReturnType<typeof faqErr>;
  }),
  CONFLICT: faqErr('CONFLICT'),
  CONFLICT_STALE: faqErr('CONFLICT_STALE'),
};

export const faqJobAcceptedSchema = z.object({
  documentId: z.string(),
  jobId: z.string(),
  issues: z.array(s.knowledgeFaqImportIssueSchema).optional(),
});

const faqs = scope({ prefix: '/knowledge/faqs' });
const faqItem = faqs.with({ prefix: '/{documentId}', params: documentParams });
const faqStale = faqItem.with({ errors: ['CONFLICT', 'CONFLICT_STALE'] });

export const faqsContract = {
  drafts: faqs.post(
    '/drafts',
    'knowledge.read',
    z.array(z.object({ documentId: z.string(), draft: knowledgeFaqVersionSchema.nullable() })),
    {
      body: z.object({ documentIds: z.array(reqId).min(1).max(200) }),
    },
  ),
  remove: faqItem.delVoid('', 'knowledge.content.manage'),
  get: faqItem.get(
    '',
    'knowledge.read',
    z.object({
      document: knowledgeFaqDocumentSchema,
      draftVersion: knowledgeFaqVersionSchema.nullable(),
      publishedVersion: knowledgeFaqVersionSchema.nullable(),
      faq: s.knowledgeFaqSchema.nullable(),
    }),
  ),
  update: faqStale.put('', 'knowledge.content.manage', faqJobAcceptedSchema, {
    status: 202,
    body: faqUpdateSchema,
  }),
  publish: faqStale.post('/publish', 'knowledge.publish', knowledgeFaqDocumentSchema, {
    body: z.object({ versionId: reqId, expectedVersionId: reqId.nullable() }),
  }),
  status: faqItem.patch('/status', 'knowledge.content.manage', knowledgeFaqDocumentSchema, {
    body: z.object({ enabled: z.boolean() }),
  }),
};
