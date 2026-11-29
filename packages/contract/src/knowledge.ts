import * as s from '@agentport/shared';
import { z } from 'zod';
import * as b from './base.js';
import { contractErrors } from './errors.js';

const { authed, boolQuery: bq, emptyInput, paged, pageQ, patchOf, reqId, scope } = b;
const { statusBody, trimStr, o, zs, zn, zi, zb, zns, zos, zsa, zr, sf, nsf, osf, znf } = b;
const optId = reqId.nullable().optional();
const defNullId = reqId.nullable().default(null);
const tagArr = z.array(trimStr(64));
const unit = zn.min(-1).max(1);
const csv = (fb: string[]) =>
  z.preprocess((v) => (v === undefined ? fb : Array.isArray(v) ? v : [v]), zsa);
const docParams = o({ documentId: reqId });
const jobOut = o({ jobId: zs });
const docJobOut = o(sf('documentId jobId'));
const diffQ = o({ fromVersionId: reqId, toVersionId: reqId });
const nonEmptyBody = zs.max(200_000).refine((v) => v.trim().length > 0, '正文不能为空');
const cErr = ['CONFLICT'] as const;
const budgetErrs = ['BUDGET_EXCEEDED', 'CONFLICT'] as const;
const staleErrs = ['CONFLICT', 'CONFLICT_STALE'] as const;
const docOut = s.knowledgeDocumentSchema;
const kbS = s.knowledgeBaseSchema;
const baseMeta = sf('id baseId createdAt');

export const knowledgeBaseActivityItemSchema = o({
  ...sf('id action actor status createdAt'),
  targetKind: z.enum(['base', 'document', 'tag']),
});
export type KnowledgeBaseActivityItem = z.infer<typeof knowledgeBaseActivityItemSchema>;
export const knowledgeImageAssetSchema = o({
  ...sf('documentId documentTitle versionId name mimeType createdAt'),
  ...nsf('caption ocrText'),
  page: zi.nullable(),
});
export type KnowledgeImageAsset = z.infer<typeof knowledgeImageAssetSchema>;
export const knowledgeFolderSchema = o({ ...baseMeta, parentId: zns, ...sf('name path') });
export const knowledgeTagSchema = o({ ...baseMeta, name: zs });
export const knowledgeFaqDocumentSchema = o({
  ...baseMeta,
  ...nsf('folderId currentVersionId'),
  ...sf('title updatedAt'),
  contentKind: docOut.shape.contentKind,
  status: s.knowledgeDocumentStatusSchema,
  disabledReason: docOut.shape.disabledReason,
  tags: zsa,
});
export const knowledgeFaqBatchProblemSchema = s.problemSchema.extend({
  results: z.array(s.knowledgeFaqImportResultSchema).optional(),
});
export const knowledgeModelProfileSchema = o({
  ...sf('id name endpointUrl model createdAt updatedAt'),
  kind: s.knowledgeModelProfileKindSchema,
  dimensions: zi.nullable(),
  embeddingProtocol: s.knowledgeEmbeddingProtocolSchema,
  ...b.bf('imageInputEnabled enabled hasSecret'),
});
const sourceRangeSchema = o({
  ...sf('id externalId'),
  kind: s.knowledgeSourceRangeInputSchema.shape.kind,
  ref: zns,
  paths: zsa,
  enabled: zb,
});
export const knowledgeSourceSchema = o({
  ...baseMeta,
  ...sf('name updatedAt'),
  ...nsf('syncCron lastSyncAt lastSyncStatus lastError'),
  type: s.knowledgeSourceConfigTypeSchema,
  config: zr,
  hasSecret: zb,
  status: s.knowledgeSourceStatusSchema,
  ranges: z.array(sourceRangeSchema),
});
export const knowledgeWikiPageSchema = o({
  ...baseMeta,
  ...sf('slug title updatedAt'),
  ...nsf('parentId currentVersionId'),
  position: zi,
  status: s.knowledgeWikiPageStatusSchema,
});
export const knowledgeWikiVersionSchema = o({
  ...sf('id pageId markdown generatedBy createdAt'),
  version: zi,
  sourceChunkIds: zsa,
  model: zns,
});

const baseCreate = s.knowledgeBaseInputSchema.extend({
  embeddingProfileId: reqId,
  rerankProfileId: defNullId,
  asrProfileId: defNullId,
  settings: s.knowledgeBaseSettingsSchema.prefault({
    chunkTokens: 800,
    chunkOverlap: 120,
    wikiAutoUpdate: false,
    autoSummary: false,
    autoTag: false,
  }),
});
const basePatch = o({
  name: trimStr(120).optional(),
  description: zs.max(500).optional(),
  status: s.knowledgeBaseStatusSchema.optional(),
  embeddingProfileId: reqId.optional(),
  rerankProfileId: optId,
  asrProfileId: optId,
  settings: s.knowledgeBaseSettingsSchema
    .partial()
    .extend({ imageProcessing: s.knowledgeImageProcessingPatchSchema.optional() })
    .optional(),
});
const chunkPreviewOut = o({
  chunks: z.array(o({ index: zi, ...sf('heading content'), length: zi })),
  stats: o(b.zif('count avgChars minChars maxChars')),
  truncated: zb,
});
const chunkPreviewBody = o({
  sample: trimStr(20_000),
  chunkTokens: zi.min(200).max(4000).optional(),
  chunkOverlap: zi.min(0).max(1000).optional(),
});
const dupBody = o({
  name: trimStr(120).optional(),
  slug: s.slugSchema.optional(),
  description: zs.max(500).optional(),
});
const docQ = pageQ.extend({
  ...osf('folderId tag'),
  status: s.knowledgeDocumentStatusSchema.optional(),
  q: zs.max(200).optional(),
  sort: z.enum(['updated', 'created', 'title']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});
const bf0 = zb.default(false);
const uploadBody = o({
  filename: zs.min(1).max(255),
  mimeType: zs.min(1).max(255),
  dataBase64: reqId,
  title: trimStr(300).optional(),
  folderId: defNullId,
  relativePath: zs.min(1).max(512).optional(),
});
const manualBody = o({
  title: trimStr(300),
  content: nonEmptyBody,
  folderId: defNullId,
  tags: tagArr.max(50).default([]),
});
const rebuildBody = o({
  documentIds: z.array(reqId).optional(),
  chunksOnly: bf0,
  confirmOverwriteManualChunks: bf0,
});
const batchBody = o({
  documentIds: z.array(reqId).min(1).max(100),
  action: z.enum(['move', 'copy', 'tag', 'delete', 'reprocess']),
  folderId: optId,
  tags: tagArr.max(50).optional(),
  tagMode: z.enum(['add', 'remove', 'replace']).optional(),
  confirmOverwriteManualChunks: bf0,
});
const batchRes = o({
  results: z.array(
    o({
      documentId: zs,
      status: z.enum(['succeeded', 'failed']),
      ...osf('newDocumentId jobId code message'),
    }),
  ),
});
const numQ = (d: number) => z.coerce.number().min(-1).max(1).default(d);
const searchQ = s.knowledgeSearchQuerySchema.extend({
  kinds: z.preprocess(
    (v) => (v === undefined ? ['document', 'faq', 'wiki'] : Array.isArray(v) ? v : [v]),
    z.array(s.knowledgeTargetKindSchema).min(1),
  ),
  folders: csv([]),
  tags: csv([]),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  rerank: bq('true'),
  diagnostics: bq('false'),
  minVectorScore: numQ(0.3),
  onlyRecommended: bq('false'),
  faqPriority: bq('false'),
  faqDirectAnswerThreshold: numQ(0.9),
});
const wikiCreate = o({
  slug: s.slugSchema,
  title: trimStr(300),
  parentId: optId,
  position: zi.min(0).optional(),
});
const faqQ = pageQ.extend({
  q: zs.trim().max(200).optional(),
  status: s.knowledgeDocumentStatusSchema.optional(),
  folderId: zos,
  isRecommended: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});
const faqCreate = o({
  title: trimStr(300).optional(),
  faq: s.knowledgeFaqInputSchema,
  folderId: defNullId,
  tags: tagArr.max(50).default([]),
});
const faqJobOut = o({
  ...sf('documentId jobId'),
  issues: z.array(s.knowledgeFaqImportIssueSchema).optional(),
});
const faqBatchOut = statusBody(
  200,
  o({
    results: z.array(
      o({ documentId: zs, status: z.enum(['succeeded', 'failed']), ...osf('code message') }),
    ),
  }),
);
const faqBatchBody = o({
  action: z.enum(['publish', 'enable', 'disable', 'delete']),
  items: z
    .array(o({ documentId: reqId, versionId: reqId.optional(), expectedVersionId: optId }))
    .min(1)
    .max(500),
  importBatchId: reqId.optional(),
});
const faqErr = <const Code extends s.ErrorCode>(code: Code) => ({
  status: s.ERROR_META[code].status,
  data: knowledgeFaqBatchProblemSchema.extend({ code: z.literal(code) }),
});
const faqBatchErrors = Object.fromEntries(
  [...Object.keys(contractErrors), 'CONFLICT', 'CONFLICT_STALE'].map((c) => [
    c,
    faqErr(c as s.ErrorCode),
  ]),
) as Record<keyof typeof contractErrors | 'CONFLICT' | 'CONFLICT_STALE', ReturnType<typeof faqErr>>;
const faqImportOut = z.union([
  statusBody(200, s.knowledgeFaqImportResponseSchema),
  statusBody(202, s.knowledgeFaqImportResponseSchema),
]);
const searchDefaults = {
  limit: zi.min(1).max(50).default(10),
  rerank: zb.default(true),
  minVectorScore: unit.default(0.3),
};
const faqTestBody = o({
  q: trimStr(500),
  ...searchDefaults,
  onlyRecommended: zb.default(false),
  faqPriority: zb.default(false),
  faqDirectAnswerThreshold: unit.default(0.9),
});
const evalReport = o({
  results: z.array(
    o({
      q: zs,
      ...b.bf('hit degraded'),
      ...znf('recallAtK reciprocalRank elapsedMs'),
      chunkRecallAtK: zn.nullable(),
      warnings: z.array(s.knowledgeSearchWarningSchema),
    }),
  ),
  ...znf('recallAtK mrr'),
  chunkRecallAtK: zn.nullable(),
});
const evalBody = o({
  cases: z
    .array(
      o({
        q: trimStr(500),
        expectedTargets: z
          .array(o({ kind: s.knowledgeTargetKindSchema, id: zs }))
          .min(1)
          .max(50),
        expectedChunkIds: z.array(reqId).max(100).optional(),
      }),
    )
    .min(1)
    .max(100),
  ...searchDefaults,
});

const kb = scope({ prefix: '/knowledge' });
const kbManage = kb.access('knowledge.content.manage');
const kbBases = kb.with({ prefix: '/bases' });
const baseItem = kbBases.with({ prefix: '/{id}', params: s.idParams });
const cBase = baseItem.with({ errors: cErr });
const baseRead = baseItem.access('knowledge.read');
const baseManage = baseItem.access('knowledge.content.manage');
const cBaseManage = cBase.access('knowledge.content.manage');
const baseExec = cBase.access('knowledge.execute');
const srcS = knowledgeSourceSchema;
const wikiS = knowledgeWikiPageSchema;
const wikiVerS = knowledgeWikiVersionSchema;
const faqS = knowledgeFaqDocumentSchema;
const faqListOut = paged(faqS.extend({ faq: s.knowledgeFaqSchema.nullable() }));
const urlErrs = ['INVALID_URL', 'BUDGET_EXCEEDED', 'CONFLICT'] as const;
const importErrs = ['BUDGET_EXCEEDED', 'CONFLICT', 'CONFLICT_STALE'] as const;

const bases = {
  pins: kbBases.get('/pins', 'knowledge.read', o({ baseIds: zsa }), { input: emptyInput }),
  setPin: baseRead.put('/pin', o({ pinned: zb }), { body: o({ pinned: zb }) }),
  list: kbBases.get('', 'knowledge.read', paged(kbS), { query: pageQ }),
  create: kbBases.created('', 'knowledge.create', kbS, { errors: cErr, body: baseCreate }),
  get: baseRead.get('', kbS),
  summary: baseRead.get('/summary', s.knowledgeBaseSummarySchema),
  activity: baseRead.get('/activity', paged(knowledgeBaseActivityItemSchema), { query: pageQ }),
  chunkPreview: baseRead.post('/chunk-preview', chunkPreviewOut, { body: chunkPreviewBody }),
  update: cBase.patch('', 'knowledge.update', kbS, { body: basePatch }),
  remove: baseItem.delVoid('', 'knowledge.delete'),
  duplicate: cBase.created('/duplicate', 'knowledge.create', kbS, { body: dupBody }),
  folders: baseRead.get('/folders', z.array(knowledgeFolderSchema)),
  createFolder: cBaseManage.created('/folders', knowledgeFolderSchema, {
    body: o({ parentId: defNullId, name: trimStr(120) }),
  }),
  tags: baseRead.get('/tags', z.array(knowledgeTagSchema)),
  createTag: baseManage.created('/tags', knowledgeTagSchema, { body: o({ name: trimStr(64) }) }),
  documents: baseRead.get('/documents', paged(docOut), { query: docQ }),
  images: baseRead.get('/images', paged(knowledgeImageAssetSchema), {
    query: pageQ.extend({ q: zs.max(200).optional() }),
  }),
  upload: baseManage.put('/documents/upload', docJobOut, {
    status: 202,
    errors: budgetErrs,
    body: uploadBody,
  }),
  createManual: baseManage.accepted('/documents/manual', docJobOut, {
    errors: budgetErrs,
    body: manualBody,
  }),
  createUrl: baseManage.accepted('/documents/url', docJobOut, {
    errors: urlErrs,
    body: o({ url: s.httpUrlSchema, title: trimStr(300).optional(), folderId: defNullId }),
  }),
  search: baseExec.get('/search', s.knowledgeSearchResultSchema, { query: searchQ }),
  rebuild: baseExec.accepted('/rebuild', jobOut, { body: rebuildBody }),
  batch: baseItem.post('/documents/batch', authed, batchRes, { body: batchBody }),
  sources: baseRead.get('/sources', paged(knowledgeSourceSchema), { query: pageQ }),
  createSource: cBase.created('/sources', 'knowledge.sources.manage', knowledgeSourceSchema, {
    body: s.knowledgeSourceInputSchema,
  }),
  wikiPages: baseRead.get('/wiki-pages', paged(wikiS), { query: pageQ }),
  createWikiPage: baseManage.created('/wiki-pages', wikiS, { body: wikiCreate }),
  wikiGraph: baseRead.get('/wiki-graph', s.knowledgeWikiGraphSchema),
  faqs: baseRead.get('/faqs', faqListOut, { query: faqQ }),
  createFaq: baseManage.accepted('/faqs', faqJobOut, { errors: budgetErrs, body: faqCreate }),
  faqBatch: baseItem.post('/faqs/batch', authed, faqBatchOut, {
    outputStructure: 'detailed',
    errorMap: faqBatchErrors,
    body: faqBatchBody,
  }),
  importFaqs: baseItem.post('/faqs/import', 'knowledge.import', faqImportOut, {
    outputStructure: 'detailed',
    errors: importErrs,
    body: s.knowledgeFaqImportInputSchema,
  }),
  testFaqs: baseExec.post('/faqs/test', s.knowledgeSearchResultSchema, { body: faqTestBody }),
  evaluate: baseExec.post('/retrieval-evaluations', evalReport, { body: evalBody }),
};

const folderP = o({ folderId: reqId });
const folders = {
  remove: kbManage.delVoid('/folders/{folderId}', { params: folderP }),
  update: kbManage.patch('/folders/{folderId}', knowledgeFolderSchema, {
    errors: cErr,
    params: folderP,
    body: o({ name: trimStr(120).optional(), parentId: optId }),
  }),
};
const tagP = o({ tagId: reqId });
const tags = {
  update: kbManage.patch('/tags/{tagId}', knowledgeTagSchema, {
    errors: cErr,
    params: tagP,
    body: o({ name: trimStr(64) }),
  }),
  remove: kbManage.delVoid('/tags/{tagId}', { params: tagP }),
};

const doc = kb.with({ prefix: '/documents/{documentId}', params: docParams });
const docRead = doc.access('knowledge.read');
const docManage = doc.access('knowledge.content.manage');
const docStale = doc.with({ errors: staleErrs });
const rollbackBody = o({ versionId: reqId, expectedVersionId: zns });
const chunkCreate = o({
  expectedVersionId: reqId,
  kind: s.knowledgeChunkKindSchema.default('text'),
  heading: zs.max(300).nullable().default(null),
  content: zs.min(1).max(100_000),
  enabled: zb.default(true),
});
const chunkResult = o({ document: docOut, chunk: s.knowledgeChunkSchema.nullable(), jobId: zns });
const docPatch = o({
  title: trimStr(300).optional(),
  folderId: optId,
  status: z.enum(['ready', 'disabled']).optional(),
  tags: tagArr.optional(),
});
const manualOut = o({
  ...sf('content versionId'),
  status: z.enum(['draft', 'published']),
  pendingJobId: zns,
});

const documents = {
  get: docRead.get('', docOut),
  update: docManage.patch('', docOut, { errors: cErr, body: docPatch }),
  remove: docManage.del('', o({ wikiPagesMarkedStale: zi })),
  reprocess: doc.accepted('/reprocess', 'knowledge.execute', jobOut, {
    errors: cErr,
    body: o({ confirmOverwriteManualChunks: bf0 }),
  }),
  summary: docManage.accepted('/summary', jobOut, { errors: cErr }),
  tagsGenerate: docManage.accepted('/tags/generate', jobOut, { errors: cErr }),
  chunks: docRead.get('/chunks', paged(s.knowledgeChunkSchema), {
    query: pageQ.extend({ versionId: zos }),
  }),
  createChunk: docStale.created('/chunks', 'knowledge.content.manage', chunkResult, {
    body: chunkCreate,
  }),
  versions: docRead.get('/versions', paged(s.knowledgeDocumentVersionSchema), { query: pageQ }),
  diff: docRead.get(
    '/diff',
    o({ ...sf('fromVersionId toVersionId'), addedLines: zsa, removedLines: zsa }),
    { query: diffQ },
  ),
  rollback: docStale.post('/rollback', 'knowledge.publish', docOut, { body: rollbackBody }),
  manual: docRead.get('/manual', manualOut, { errors: cErr }),
  saveManual: docManage.put('/manual', docJobOut, {
    status: 202,
    errors: ['CONFLICT_STALE'],
    body: o({ content: nonEmptyBody, expectedVersionId: reqId }),
  }),
  publish: docStale.post('/publish', 'knowledge.publish', docOut, { body: rollbackBody }),
};

const chunk = kb
  .with({ prefix: '/chunks/{chunkId}', params: o({ chunkId: reqId }), errors: staleErrs })
  .access('knowledge.content.manage');
const chunkPatchBody = patchOf(chunkCreate.omit({ expectedVersionId: true, kind: true })).extend({
  expectedVersionId: reqId,
});
const chunks = {
  update: chunk.patch('', chunkResult, { body: chunkPatchBody }),
  remove: chunk.del('', chunkResult, { body: o({ expectedVersionId: reqId }) }),
};

const versionDetailsOut = o({
  ...sf('id documentId originalFilename mimeType createdAt'),
  ...b.zif('version sizeBytes'),
  sourceRevision: zns,
  parseStatus: s.knowledgeParseStatusSchema,
  pageMap: z.array(zr),
  images: z.array(o({ ...sf('name mimeType'), page: zi.nullable(), warnings: zsa.optional() })),
});
const versions = {
  details: kb.get('/versions/{versionId}/details', 'knowledge.read', versionDetailsOut, {
    params: o({ versionId: reqId }),
  }),
};

const src = kb.with({ prefix: '/sources/{sourceId}', params: o({ sourceId: reqId }) });
const srcManage = src.access('knowledge.sources.manage');
const srcPatchBody = o({
  name: trimStr(120).optional(),
  config: zr.optional(),
  secrets: z.record(zs, zs).optional(),
  status: s.knowledgeSourceStatusSchema.exclude(['auth_error']).optional(),
  syncCron: s.cronSchema.nullable().optional(),
  ranges: z.array(s.knowledgeSourceRangeInputSchema).min(1).optional(),
});
const syncRunOut = o({
  ...sf('id sourceId createdAt'),
  ...nsf('startedAt endedAt error'),
  status: s.knowledgeJobStatusSchema,
  cursorBefore: zr.nullable(),
  cursorAfter: zr.nullable(),
  stats: o(znf('listed created updated disabled failed')),
});
const docMode = z.enum(['keep', 'delete']);
const sources = {
  update: srcManage.patch('', srcS.extend({ disabledDocumentIds: zsa }), {
    errors: cErr,
    body: srcPatchBody,
  }),
  remove: srcManage.del('', o({ documents: docMode, affected: zi }), {
    query: o({ documents: docMode.default('keep') }),
  }),
  test: srcManage.accepted('/test', jobOut),
  sync: src.accepted('/sync', 'knowledge.execute', o(sf('jobId syncRunId')), { errors: cErr }),
  runs: src.get('/runs', 'knowledge.read', paged(syncRunOut), { query: pageQ }),
  runItems: src.get('/runs/{syncRunId}/items', 'knowledge.read', paged(s.knowledgeSyncItemSchema), {
    params: o({ sourceId: reqId, syncRunId: reqId }),
    query: pageQ.extend({ status: s.knowledgeSyncItemStatusSchema.optional() }),
  }),
};

const wikiScope = kb.with({ prefix: '/wiki-pages/{pageId}', params: o({ pageId: reqId }) });
const readWiki = wikiScope.access('knowledge.read');
const publishWiki = wikiScope.with({ errors: budgetErrs }).access('knowledge.publish');
const wikiVerBody = o({ versionId: reqId });
const wikiUpdateBody = o({
  title: trimStr(300).optional(),
  markdown: reqId.optional(),
  parentId: optId,
  position: zi.min(0).optional(),
  expectedVersion: optId,
});
const wikiGetOut = wikiS.extend({ versions: z.array(wikiVerS), nextCursor: zns });
const wikiGenBody = o({
  instruction: zs.max(2_000).optional(),
  sourceDocumentIds: z.array(reqId).max(50).optional(),
});
const wiki = {
  get: readWiki.get('', wikiGetOut, { query: pageQ }),
  update: wikiScope.patch('', 'knowledge.publish', wikiS, {
    errors: ['CONFLICT_STALE'],
    body: wikiUpdateBody,
  }),
  generate: wikiScope.accepted('/generate', 'knowledge.execute', jobOut, { body: wikiGenBody }),
  versions: readWiki.get('/versions', paged(wikiVerS), { query: pageQ }),
  links: readWiki.get('/links', s.knowledgeWikiLinksResultSchema),
  diff: readWiki.get('/diff', s.knowledgeWikiVersionDiffSchema, { query: diffQ }),
  publish: publishWiki.post('/publish', wikiS, { body: wikiVerBody }),
  rollback: publishWiki.created('/rollback', wikiVerS, { body: wikiVerBody }),
};

const faqRoot = kb.with({ prefix: '/faqs' });
const faqItem = faqRoot.with({ prefix: '/{documentId}', params: docParams });
const faqStale = faqItem.with({ errors: staleErrs });
const faqVer = s.knowledgeDocumentVersionSchema.omit(
  b.keysMask('sourceRevision parseStatus originalFilename mimeType sizeBytes'),
);
const faqGetOut = o({
  document: faqS,
  draftVersion: faqVer.nullable(),
  publishedVersion: faqVer.nullable(),
  faq: s.knowledgeFaqSchema.nullable(),
});
const faqPutBody = o({
  title: trimStr(300).optional(),
  faq: s.knowledgeFaqInputSchema,
  folderId: optId,
  tags: tagArr.max(50).optional(),
  expectedVersionId: reqId,
});
const faqDraftsOut = z.array(o({ documentId: zs, draft: faqVer.nullable() }));
const faqs = {
  drafts: faqRoot.post('/drafts', 'knowledge.read', faqDraftsOut, {
    body: o({ documentIds: z.array(reqId).min(1).max(200) }),
  }),
  remove: faqItem.delVoid('', 'knowledge.content.manage'),
  get: faqItem.get('', 'knowledge.read', faqGetOut),
  update: faqStale.put('', 'knowledge.content.manage', faqJobOut, {
    status: 202,
    body: faqPutBody,
  }),
  publish: faqStale.post('/publish', 'knowledge.publish', faqS, {
    body: o({ versionId: reqId, expectedVersionId: reqId.nullable() }),
  }),
  status: faqItem.patch('/status', 'knowledge.content.manage', faqS, { body: o({ enabled: zb }) }),
};

const jobRoot = kb.with({ prefix: '/jobs' });
const jobItem = jobRoot.with({ prefix: '/{jobId}', params: o({ jobId: reqId }) });
const jobS = s.knowledgeJobSchema;
const jobsQ = pageQ.extend({
  ...osf('baseId documentId'),
  status: s.knowledgeJobStatusSchema.optional(),
  ids: z.array(reqId).max(200).optional(),
});
const jobs = {
  list: jobRoot.get('', 'knowledge.read', paged(jobS), { query: jobsQ }),
  get: jobItem.get('', 'knowledge.read', jobS),
  retry: jobItem.accepted('/retry', 'knowledge.execute', jobOut, { errors: cErr }),
  cancel: jobItem.post('/cancel', 'knowledge.execute', jobS, { errors: cErr }),
};

const profiles = kb.with({ prefix: '/model-profiles' });
const profS = knowledgeModelProfileSchema;
const profileItem = profiles
  .with({ prefix: '/{profileId}', params: o({ profileId: reqId }), errors: cErr })
  .access('knowledge.models.manage');
const profileBase = o({
  kind: s.knowledgeModelProfileKindSchema,
  name: trimStr(120),
  endpointUrl: s.httpUrlSchema,
  model: trimStr(200),
  embeddingProtocol: s.knowledgeEmbeddingProtocolSchema.default('openai'),
  imageInputEnabled: zb.default(false),
  apiKey: zs.min(1).max(500).optional(),
  enabled: zb.default(true),
});
const profileCreateBody = profileBase.superRefine((v, ctx) => {
  if (v.kind !== 'asr') return;
  const issue = (path: string[], message: string) =>
    ctx.addIssue({ code: 'custom', path, message });
  if (v.embeddingProtocol !== 'openai')
    issue(['embeddingProtocol'], 'ASR profile 固定使用 openai 转录协议');
  if (v.imageInputEnabled) issue(['imageInputEnabled'], 'ASR profile 不支持图片输入');
});
const profListOut = z.union([z.array(profS), z.array(s.knowledgeModelProfileSelectionSchema)]);
const profPatchBody = patchOf(profileBase.omit({ kind: true, apiKey: true })).extend({
  apiKey: zs.min(1).max(500).nullable().optional(),
});
const profTestOut = z.union([o({ ok: z.literal(true) }), o({ ok: z.literal(false), kind: zs })]);
const modelProfiles = {
  remove: profileItem.delVoid(''),
  list: profiles.get('', authed, profListOut, {
    query: o({ view: z.literal('selection').optional() }),
  }),
  create: profiles.created('', 'knowledge.models.manage', profS, {
    errors: cErr,
    body: profileCreateBody,
  }),
  update: profileItem.patch('', profS, { body: profPatchBody }),
  test: profileItem.post('/test', profTestOut),
};

export type KnowledgeContract = {
  bases: typeof bases;
  folders: typeof folders;
  tags: typeof tags;
  documents: typeof documents;
  chunks: typeof chunks;
  versions: typeof versions;
  sources: typeof sources;
  wiki: typeof wiki;
  faqs: typeof faqs;
  jobs: typeof jobs;
  modelProfiles: typeof modelProfiles;
};
export const knowledgeContract: KnowledgeContract = {
  bases,
  folders,
  tags,
  documents,
  chunks,
  versions,
  sources,
  wiki,
  faqs,
  jobs,
  modelProfiles,
};
