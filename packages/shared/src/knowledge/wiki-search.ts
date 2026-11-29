import { z } from 'zod';
import { cursorPageSchema } from '../pagination.js';
import { int, nonNegInt, nullStr, posInt, reqStr, strList, trimmedStr } from '../schema-helpers.js';
import { knowledgeImageRefSchema, knowledgeLocatorSchema } from './core.js';
import { knowledgeFaqHitSchema } from './faq.js';

export const knowledgeTargetKindSchema = z.enum(['document', 'faq', 'wiki']);

export const knowledgeTargetSchema = z.object({
  kind: knowledgeTargetKindSchema.describe('Target kind.'),
  id: z.string().describe('Target ID.'),
});
export type KnowledgeTarget = z.infer<typeof knowledgeTargetSchema>;

export const knowledgeSearchScoresSchema = z.object({
  keyword: z.number().nullable(),
  vector: z.number().nullable(),
  rrf: z.number(),
  rerank: z.number().nullable(),
});
export type KnowledgeSearchScores = z.infer<typeof knowledgeSearchScoresSchema>;

export const knowledgeSearchQuerySchema = z.object({
  q: trimmedStr(500).describe('Search query text.'),
  kinds: z
    .array(knowledgeTargetKindSchema)
    .min(1)
    .default(['document', 'faq', 'wiki'])
    .describe('Source kinds to search; omit to include document, FAQ and wiki.'),
  folders: strList.default([]).describe('Restrict the search to these folders.'),
  tags: strList.default([]).describe('Return only entries carrying these tags.'),
  limit: int.min(1).max(50).default(10).describe('Maximum number of hits (default 10).'),
  rerank: z.boolean().default(true).describe('Reorder hits with the rerank model (default true).'),
  minVectorScore: z
    .number()
    .min(-1)
    .max(1)
    .default(0.3)
    .describe(
      'Minimum similarity for text-vector recall; keyword hits and the image-vector path are unaffected (default 0.3).',
    ),
  diagnostics: z
    .boolean()
    .default(false)
    .describe('Include retrieval diagnostics; management REST only.'),
  onlyRecommended: z
    .boolean()
    .default(false)
    .describe('Keep only recommended FAQ entries; documents and wiki pages are unaffected.'),
  faqPriority: z
    .boolean()
    .default(false)
    .describe(
      'Place FAQ hits before other results and enable directAnswer when retrieval is not degraded (default false).',
    ),
  faqDirectAnswerThreshold: z
    .number()
    .min(-1)
    .max(1)
    .default(0.9)
    .describe(
      'Raw-question cosine threshold for directAnswer; requires faqPriority=true and non-degraded retrieval (default 0.9).',
    ),
});
export type KnowledgeSearchQuery = z.infer<typeof knowledgeSearchQuerySchema>;

export const knowledgeSearchHitSchema = z.object({
  chunkId: z.string(),
  documentId: z.string(),
  versionId: z.string(),
  target: knowledgeTargetSchema,
  targetVersionId: z.string(),
  title: z.string(),
  heading: nullStr,
  quote: z.string(),
  pageFrom: int.nullable(),
  pageTo: int.nullable(),
  locator: knowledgeLocatorSchema.nullable().default(null),
  parentContent: nullStr.default(null),
  sourceUrl: nullStr,
  score: z.number(),
  scoreKind: z.enum(['rrf', 'rerank']).default('rrf'),
  scores: knowledgeSearchScoresSchema,
  image: knowledgeImageRefSchema.nullable().default(null),
  faq: knowledgeFaqHitSchema.nullable().default(null),
});
export type KnowledgeSearchHit = z.infer<typeof knowledgeSearchHitSchema>;

export const knowledgeSearchWarningSchema = z.object({
  code: z.enum(['embedding_unavailable', 'rerank_unavailable', 'wiki_index_pending']),
  message: z.string(),
});
export type KnowledgeSearchWarning = z.infer<typeof knowledgeSearchWarningSchema>;

export const knowledgeSearchDiagnosticsSchema = z.object({
  paths: z.object({ keyword: int, vector: int, imageVector: int }),
  fused: int,
  returned: int,
  rerank: z.enum(['off', 'applied', 'unavailable']),
  elapsedMs: z.number(),
  candidates: z.array(z.object({ chunkId: z.string(), scores: knowledgeSearchScoresSchema })),
});
export type KnowledgeSearchDiagnostics = z.infer<typeof knowledgeSearchDiagnosticsSchema>;

export const knowledgeWikiPageStatusSchema = z.enum(['draft', 'published', 'stale', 'failed']);
export type KnowledgeWikiPageStatus = z.infer<typeof knowledgeWikiPageStatusSchema>;

export const knowledgeWikiGeneratedBySchema = z.enum(['sdk', 'manual']);
export type KnowledgeWikiGeneratedBy = z.infer<typeof knowledgeWikiGeneratedBySchema>;

export const knowledgeWikiLinkSchema = z.object({
  targetPageId: nullStr,
  anchor: nullStr,
});

export const knowledgeWikiLinksResultSchema = z.object({
  outgoing: z.array(knowledgeWikiLinkSchema),
  incoming: z.array(z.object({ sourcePageId: z.string(), anchor: nullStr })),
});
export type KnowledgeWikiLinksResult = z.infer<typeof knowledgeWikiLinksResultSchema>;

export const knowledgeWikiGraphNodeSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
});

export const knowledgeWikiGraphEdgeSchema = z.object({ from: z.string(), to: z.string() });

export const knowledgeWikiGraphSchema = z.object({
  nodes: z.array(knowledgeWikiGraphNodeSchema),
  edges: z.array(knowledgeWikiGraphEdgeSchema),
  truncated: z.boolean(),
});
export type KnowledgeWikiGraph = z.infer<typeof knowledgeWikiGraphSchema>;

export const knowledgeWikiVersionDiffSchema = z.object({
  fromVersionId: z.string(),
  toVersionId: z.string(),
  addedLines: strList,
  removedLines: strList,
  addedSourceChunkIds: strList,
  removedSourceChunkIds: strList,
});
export type KnowledgeWikiVersionDiff = z.infer<typeof knowledgeWikiVersionDiffSchema>;

export const knowledgeReadImageInputSchema = z.object({
  chunkId: reqStr.describe('Image chunk ID from a prior knowledge_search hit.'),
  format: z
    .enum(['description', 'image'])
    .default('description')
    .describe('description (default) returns text; image returns the original image.'),
});

export const knowledgeReadImageResultSchema = z.object({
  hit: knowledgeSearchHitSchema,
  description: z.string(),
});
export type KnowledgeReadImageInput = z.infer<typeof knowledgeReadImageInputSchema>;
export type KnowledgeReadImageResult = z.infer<typeof knowledgeReadImageResultSchema>;

export const knowledgeSearchDirectAnswerSchema = z.object({
  target: knowledgeTargetSchema,
  versionId: z.string(),
  answers: z.array(z.string()).min(1),
  vectorScore: z.number(),
});
export type KnowledgeSearchDirectAnswer = z.infer<typeof knowledgeSearchDirectAnswerSchema>;

export const knowledgeSearchResultSchema = z.object({
  hits: z.array(knowledgeSearchHitSchema),
  degraded: z.boolean().default(false),
  warnings: z.array(knowledgeSearchWarningSchema).default([]),
  diagnostics: knowledgeSearchDiagnosticsSchema.optional(),
  directAnswer: knowledgeSearchDirectAnswerSchema.nullable().default(null),
});
export type KnowledgeSearchResult = z.infer<typeof knowledgeSearchResultSchema>;

export const knowledgeReadInputSchema = z.object({
  target: knowledgeTargetSchema.describe(
    'Target to read; kind is document, faq or wiki and id comes from search/list results.',
  ),
  versionId: z
    .string()
    .optional()
    .describe(
      'Must equal the current effective version, otherwise VERSION_NOT_CURRENT is returned; omit to read the current effective version.',
    ),
  offset: nonNegInt.default(0).describe('Start position (Unicode code-point index).'),
  limit: posInt.max(20_000).default(10_000).describe('Maximum characters to return.'),
});
export type KnowledgeReadInput = z.infer<typeof knowledgeReadInputSchema>;

export const knowledgeReadResultSchema = z.object({
  target: knowledgeTargetSchema,
  versionId: z.string(),
  title: z.string(),
  sourceUrl: nullStr,
  markdown: z.string(),
  offset: nonNegInt,
  nextOffset: nonNegInt.nullable(),
  totalCharacters: nonNegInt,
  citations: z.array(knowledgeSearchHitSchema),
});
export type KnowledgeReadResult = z.infer<typeof knowledgeReadResultSchema>;

export const knowledgeListInputSchema = z.object({
  kinds: z
    .array(knowledgeTargetKindSchema)
    .min(1)
    .default(['document', 'faq', 'wiki'])
    .describe('Source kinds to list; omit to include document, FAQ and wiki.'),
  cursor: z.string().optional().describe('Cursor from the previous page; omit for the first page.'),
  limit: int.min(1).max(50).default(20).describe('Maximum items per page.'),
});
export type KnowledgeListInput = z.infer<typeof knowledgeListInputSchema>;

export const knowledgeListResultSchema = cursorPageSchema(
  z.object({
    target: knowledgeTargetSchema,
    versionId: z.string(),
    title: z.string(),
    folderId: nullStr,
    tags: strList,
    updatedAt: z.string(),
  }),
);
export type KnowledgeListResult = z.infer<typeof knowledgeListResultSchema>;
