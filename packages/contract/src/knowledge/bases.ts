import * as s from '@agentport/shared';
import { z } from 'zod';
import { authed, emptyInput, paged, pageQ, reqId, scope, statusBody, trimStr } from '../base.js';
import * as doc from './documents.js';
import * as faq from './faq.js';
import { knowledgeSourceSchema } from './sources.js';
import * as wiki from './wiki-search.js';

export const knowledgeBaseActivityItemSchema = z.object({
  id: z.string(),
  action: z.string(),
  actor: z.string(),
  status: z.string(),
  targetKind: z.enum(['base', 'document', 'tag']),
  createdAt: z.string(),
});
export type KnowledgeBaseActivityItem = z.infer<typeof knowledgeBaseActivityItemSchema>;

export const knowledgeImageAssetSchema = z.object({
  documentId: z.string(),
  documentTitle: z.string(),
  versionId: z.string(),
  name: z.string(),
  mimeType: z.string(),
  page: z.number().int().nullable(),
  caption: z.string().nullable(),
  ocrText: z.string().nullable(),
  createdAt: z.string(),
});
export type KnowledgeImageAsset = z.infer<typeof knowledgeImageAssetSchema>;

const knowledgeBaseCreateSchema = s.knowledgeBaseInputSchema.extend({
  embeddingProfileId: reqId,
  rerankProfileId: reqId.nullable().default(null),
  asrProfileId: reqId.nullable().default(null),
  settings: s.knowledgeBaseSettingsSchema.prefault({
    chunkTokens: 800,
    chunkOverlap: 120,
    wikiAutoUpdate: false,
    autoSummary: false,
    autoTag: false,
  }),
});

const knowledgeBasePatchSchema = z.object({
  name: trimStr(120).optional(),
  description: z.string().max(500).optional(),
  status: s.knowledgeBaseStatusSchema.optional(),
  embeddingProfileId: reqId.optional(),
  rerankProfileId: reqId.nullable().optional(),
  asrProfileId: reqId.nullable().optional(),
  settings: s.knowledgeBaseSettingsSchema
    .partial()
    .extend({ imageProcessing: s.knowledgeImageProcessingPatchSchema.optional() })
    .optional(),
});

const rebuildSchema = z.object({
  documentIds: z.array(reqId).optional(),
  chunksOnly: z.boolean().default(false),
  confirmOverwriteManualChunks: z.boolean().default(false),
});

const bases = scope({ prefix: '/knowledge/bases' });
const item = bases.with({ prefix: '/{id}', params: s.idParams });
const cItem = item.with({ errors: ['CONFLICT'] });
const read = item.access('knowledge.read');
const manage = item.access('knowledge.content.manage');
const cManage = cItem.access('knowledge.content.manage');
const exec = cItem.access('knowledge.execute');
const kbOut = s.knowledgeBaseSchema;
const docJob = doc.documentJobAcceptedSchema;
const searchOut = s.knowledgeSearchResultSchema;
const budgetErrors = ['BUDGET_EXCEEDED', 'CONFLICT'] as const;

export const basesContract = {
  pins: bases.get('/pins', 'knowledge.read', z.object({ baseIds: z.array(z.string()) }), {
    input: emptyInput,
  }),
  setPin: read.put('/pin', z.object({ pinned: z.boolean() }), {
    body: z.object({ pinned: z.boolean() }),
  }),
  list: bases.get('', 'knowledge.read', paged(kbOut), { query: pageQ }),
  create: bases.created('', 'knowledge.create', kbOut, {
    errors: ['CONFLICT'],
    body: knowledgeBaseCreateSchema,
  }),
  get: read.get('', kbOut),
  summary: read.get('/summary', s.knowledgeBaseSummarySchema),
  activity: read.get('/activity', paged(knowledgeBaseActivityItemSchema), { query: pageQ }),
  chunkPreview: read.post(
    '/chunk-preview',
    z.object({
      chunks: z.array(
        z.object({
          index: z.number().int(),
          heading: z.string(),
          content: z.string(),
          length: z.number().int(),
        }),
      ),
      stats: z.object({
        count: z.number().int(),
        avgChars: z.number().int(),
        minChars: z.number().int(),
        maxChars: z.number().int(),
      }),
      truncated: z.boolean(),
    }),
    {
      body: z.object({
        sample: trimStr(20_000),
        chunkTokens: z.number().int().min(200).max(4000).optional(),
        chunkOverlap: z.number().int().min(0).max(1000).optional(),
      }),
    },
  ),
  update: cItem.patch('', 'knowledge.update', kbOut, { body: knowledgeBasePatchSchema }),
  remove: item.delVoid('', 'knowledge.delete'),
  duplicate: cItem.created('/duplicate', 'knowledge.create', kbOut, {
    body: z.object({
      name: trimStr(120).optional(),
      slug: s.slugSchema.optional(),
      description: z.string().max(500).optional(),
    }),
  }),
  folders: read.get('/folders', z.array(doc.knowledgeFolderSchema)),
  createFolder: cManage.created('/folders', doc.knowledgeFolderSchema, {
    body: doc.folderCreateSchema,
  }),
  tags: read.get('/tags', z.array(doc.knowledgeTagSchema)),
  createTag: manage.created('/tags', doc.knowledgeTagSchema, {
    body: z.object({ name: trimStr(64) }),
  }),
  documents: read.get('/documents', paged(s.knowledgeDocumentSchema), { query: doc.documentQuery }),
  images: read.get('/images', paged(knowledgeImageAssetSchema), {
    query: pageQ.extend({ q: z.string().max(200).optional() }),
  }),
  upload: manage.put('/documents/upload', docJob, {
    status: 202,
    errors: budgetErrors,
    body: doc.uploadSchema,
  }),
  createManual: manage.accepted('/documents/manual', docJob, {
    errors: budgetErrors,
    body: doc.manualCreateSchema,
  }),
  createUrl: manage.accepted('/documents/url', docJob, {
    errors: ['INVALID_URL', 'BUDGET_EXCEEDED', 'CONFLICT'],
    body: doc.urlSchema,
  }),
  search: exec.get('/search', searchOut, { query: wiki.searchQuerySchema }),
  rebuild: exec.accepted('/rebuild', doc.jobAcceptedSchema, { body: rebuildSchema }),
  batch: item.post('/documents/batch', authed, z.object({ results: doc.batchResultSchema }), {
    body: doc.batchSchema,
  }),
  sources: read.get('/sources', paged(knowledgeSourceSchema), { query: pageQ }),
  createSource: cItem.created('/sources', 'knowledge.sources.manage', knowledgeSourceSchema, {
    body: s.knowledgeSourceInputSchema,
  }),
  wikiPages: read.get('/wiki-pages', paged(wiki.knowledgeWikiPageSchema), { query: pageQ }),
  createWikiPage: manage.created('/wiki-pages', wiki.knowledgeWikiPageSchema, {
    body: wiki.wikiPageCreateSchema,
  }),
  wikiGraph: read.get('/wiki-graph', s.knowledgeWikiGraphSchema),
  faqs: read.get(
    '/faqs',
    paged(faq.knowledgeFaqDocumentSchema.extend({ faq: s.knowledgeFaqSchema.nullable() })),
    { query: faq.faqListQuery },
  ),
  createFaq: manage.accepted('/faqs', faq.faqJobAcceptedSchema, {
    errors: budgetErrors,
    body: faq.faqCreateSchema,
  }),
  faqBatch: item.post(
    '/faqs/batch',
    authed,
    statusBody(200, z.object({ results: faq.faqBatchResultSchema })),
    {
      outputStructure: 'detailed',
      errorMap: faq.faqBatchErrors,
      body: faq.faqBatchSchema,
    },
  ),
  importFaqs: item.post(
    '/faqs/import',
    'knowledge.import',
    z.union([
      statusBody(200, s.knowledgeFaqImportResponseSchema),
      statusBody(202, s.knowledgeFaqImportResponseSchema),
    ]),
    {
      outputStructure: 'detailed',
      errors: ['BUDGET_EXCEEDED', 'CONFLICT', 'CONFLICT_STALE'],
      body: s.knowledgeFaqImportInputSchema,
    },
  ),
  testFaqs: exec.post('/faqs/test', searchOut, { body: faq.faqTestSchema }),
  evaluate: exec.post('/retrieval-evaluations', wiki.retrievalEvaluationReportSchema, {
    body: wiki.evaluationBodySchema,
  }),
};
