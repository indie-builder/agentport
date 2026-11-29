import * as s from '@agentport/shared';
import { z } from 'zod';
import { boolQuery, paged, pageQ, reqId, scope, trimStr } from '../base.js';
import { jobAcceptedSchema, wikiDiffQuery } from './documents.js';

const wikiPageParams = z.object({ pageId: reqId });
const csvOrArray = (fallback: string[]) =>
  z.preprocess(
    (v) => (v === undefined ? fallback : Array.isArray(v) ? v : [v]),
    z.array(z.string()),
  );

export const knowledgeWikiPageSchema = z.object({
  id: z.string(),
  baseId: z.string(),
  slug: z.string(),
  title: z.string(),
  parentId: z.string().nullable(),
  position: z.number().int(),
  status: s.knowledgeWikiPageStatusSchema,
  currentVersionId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const knowledgeWikiVersionSchema = z.object({
  id: z.string(),
  pageId: z.string(),
  version: z.number().int(),
  markdown: z.string(),
  sourceChunkIds: z.array(z.string()),
  model: z.string().nullable(),
  generatedBy: z.string(),
  createdAt: z.string(),
});

export const retrievalEvaluationReportSchema = z.object({
  results: z.array(
    z.object({
      q: z.string(),
      hit: z.boolean(),
      recallAtK: z.number(),
      reciprocalRank: z.number(),
      chunkRecallAtK: z.number().nullable(),
      elapsedMs: z.number(),
      degraded: z.boolean(),
      warnings: z.array(s.knowledgeSearchWarningSchema),
    }),
  ),
  recallAtK: z.number(),
  mrr: z.number(),
  chunkRecallAtK: z.number().nullable(),
});

export const searchQuerySchema = s.knowledgeSearchQuerySchema.extend({
  kinds: z.preprocess(
    (v) => (v === undefined ? ['document', 'faq', 'wiki'] : Array.isArray(v) ? v : [v]),
    z.array(s.knowledgeTargetKindSchema).min(1),
  ),
  folders: csvOrArray([]),
  tags: csvOrArray([]),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  rerank: boolQuery('true'),
  diagnostics: boolQuery('false'),
  minVectorScore: z.coerce.number().min(-1).max(1).default(0.3),
  onlyRecommended: boolQuery('false'),
  faqPriority: boolQuery('false'),
  faqDirectAnswerThreshold: z.coerce.number().min(-1).max(1).default(0.9),
});

export const wikiPageCreateSchema = z.object({
  slug: s.slugSchema,
  title: trimStr(300),
  parentId: reqId.nullable().optional(),
  position: z.number().int().min(0).optional(),
});
const wikiPagePatchSchema = z.object({
  title: trimStr(300).optional(),
  markdown: reqId.optional(),
  parentId: reqId.nullable().optional(),
  position: z.number().int().min(0).optional(),
  expectedVersion: reqId.nullable().optional(),
});
const wikiVersionBody = z.object({ versionId: reqId });
const evaluationCaseSchema = z.object({
  q: trimStr(500),
  expectedTargets: z
    .array(z.object({ kind: s.knowledgeTargetKindSchema, id: z.string() }))
    .min(1)
    .max(50),
  expectedChunkIds: z.array(reqId).max(100).optional(),
});
export const evaluationBodySchema = z.object({
  cases: z.array(evaluationCaseSchema).min(1).max(100),
  limit: z.number().int().min(1).max(50).default(10),
  rerank: z.boolean().default(true),
  minVectorScore: z.number().min(-1).max(1).default(0.3),
});

const wiki = scope({ prefix: '/knowledge/wiki-pages/{pageId}', params: wikiPageParams });
const readWiki = wiki.access('knowledge.read');
const publishWiki = wiki
  .with({ errors: ['BUDGET_EXCEEDED', 'CONFLICT'] })
  .access('knowledge.publish');

export const wikiContract = {
  get: readWiki.get(
    '',
    knowledgeWikiPageSchema.extend({
      versions: z.array(knowledgeWikiVersionSchema),
      nextCursor: z.string().nullable(),
    }),
    { query: pageQ },
  ),
  update: wiki.patch('', 'knowledge.publish', knowledgeWikiPageSchema, {
    errors: ['CONFLICT_STALE'],
    body: wikiPagePatchSchema,
  }),
  generate: wiki.accepted('/generate', 'knowledge.execute', jobAcceptedSchema, {
    body: z.object({
      instruction: z.string().max(2_000).optional(),
      sourceDocumentIds: z.array(reqId).max(50).optional(),
    }),
  }),
  versions: readWiki.get('/versions', paged(knowledgeWikiVersionSchema), { query: pageQ }),
  links: readWiki.get('/links', s.knowledgeWikiLinksResultSchema),
  diff: readWiki.get('/diff', s.knowledgeWikiVersionDiffSchema, { query: wikiDiffQuery }),
  publish: publishWiki.post('/publish', knowledgeWikiPageSchema, { body: wikiVersionBody }),
  rollback: publishWiki.created('/rollback', knowledgeWikiVersionSchema, { body: wikiVersionBody }),
};
