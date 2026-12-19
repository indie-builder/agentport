import * as S from '@agentport/shared';
import { z } from 'zod';

import * as B from './base.js';

const {
  arr,
  bool,
  C,
  CS,
  enm,
  ep,
  idObj,
  int,
  ne,
  nId,
  nStr,
  obj,
  pageOf,
  pq,
  res,
  scope,
  scopeA,
  str,
  trim,
  typeIdObj,
  voidOut,
} = B;

const E_BC = ['BUDGET_EXCEEDED', 'CONFLICT'] as const;
const E_S = ['CONFLICT_STALE'] as const;
const KR = 'read';
const KM = 'content.manage';
const KX = 'execute';
const KP = 'publish';
const KS = 'sources.manage';

const boolStr = (def: boolean) => z.stringbool().default(def);
const arrStr = <T extends z.ZodType>(item: T, def: unknown[] = []) =>
  z.preprocess((v) => (v === undefined ? def : Array.isArray(v) ? v : [v]), def.length ? arr(item).min(1) : arr(item));
const trimTitle = trim(300);
const trimName = trim(120);
const tagArr = arr(trim(64)).max(50);
const defFolder = nId.default(null);
const ovrDef = bool.default(false);
const nonEmptyContent = str.max(200_000).refine((v) => v.trim().length > 0, '正文不能为空');

const activityItem = obj({ ...B.strs('id action actor status createdAt'), targetKind: enm('base document tag') });
const imageAsset = obj({
  ...B.strs('documentId documentTitle versionId name mimeType createdAt'),
  page: B.nInt,
  ...B.nStrs('caption ocrText'),
});
export type KnowledgeImageAsset = z.infer<typeof imageAsset>;

const folderOut = obj({ ...B.strs('id baseId name path createdAt'), parentId: nStr });
const tagOut = obj(B.strs('id baseId name createdAt'));
const profileOut = obj({
  ...B.strs('id name endpointUrl model createdAt updatedAt'),
  ...B.bools('imageInputEnabled enabled hasSecret'),
  kind: S.knowledgeModelProfileKindSchema,
  dimensions: B.nInt,
  embeddingProtocol: S.knowledgeEmbeddingProtocolSchema,
});
const rangeOut = obj({
  ...B.strs('id externalId'),
  kind: S.knowledgeSourceRangeInputSchema.shape.kind,
  ref: nStr,
  paths: B.strArr,
  enabled: bool,
});
const sourceOut = obj({
  ...B.strs('id baseId name createdAt updatedAt'),
  ...B.nStrs('syncCron lastSyncAt lastSyncStatus lastError'),
  type: S.knowledgeSourceConfigTypeSchema,
  config: B.rec,
  hasSecret: bool,
  status: S.knowledgeSourceStatusSchema,
  ranges: arr(rangeOut),
});
const syncRunOut = obj({
  ...B.strs('id sourceId createdAt'),
  ...B.nStrs('startedAt endedAt error'),
  status: S.knowledgeJobStatusSchema,
  cursorBefore: B.rec.nullable(),
  cursorAfter: B.rec.nullable(),
  stats: obj(B.nums('listed created updated disabled failed')),
});
const wikiPageOut = obj({
  ...B.strs('id baseId slug title createdAt updatedAt'),
  ...B.nStrs('parentId currentVersionId'),
  position: int,
  status: S.knowledgeWikiPageStatusSchema,
});
const wikiVerOut = obj({
  ...B.strs('id pageId markdown generatedBy createdAt'),
  version: int,
  sourceChunkIds: B.strArr,
  model: nStr,
});
const docS = S.knowledgeDocumentSchema;
const verS = S.knowledgeDocumentVersionSchema;
const faqDocOut = B.pick(
  docS,
  'id baseId folderId title contentKind status disabledReason currentVersionId tags createdAt updatedAt',
);
const faqVerOut = B.omit(verS, 'sourceRevision parseStatus originalFilename mimeType sizeBytes');
const verDetailsOut = B.omit(verS, 'origin parentVersionId metadata faq isCurrent').extend({
  pageMap: arr(B.rec),
  images: arr(obj({ ...B.strs('name mimeType'), page: B.nInt, warnings: B.strArr.optional() })),
});
const evalReportOut = obj({
  results: arr(
    obj({
      q: str,
      ...B.bools('hit degraded'),
      ...B.nums('recallAtK reciprocalRank elapsedMs'),
      chunkRecallAtK: B.nNum,
      warnings: arr(S.knowledgeSearchWarningSchema),
    }),
  ),
  ...B.nums('recallAtK mrr'),
  chunkRecallAtK: B.nNum,
});

const baseCreateB = S.knowledgeBaseInputSchema.extend({
  embeddingProfileId: ne,
  rerankProfileId: defFolder,
  asrProfileId: defFolder,
  settings: S.knowledgeBaseSettingsSchema.prefault({
    chunkTokens: 800,
    chunkOverlap: 120,
    wikiAutoUpdate: false,
    autoSummary: false,
    autoTag: false,
  }),
});
const basePatchB = B.stripDefaults(baseCreateB)
  .omit({ slug: true })
  .extend({
    status: S.knowledgeBaseStatusSchema,
    settings: S.knowledgeBaseSettingsSchema
      .partial()
      .extend({ imageProcessing: S.knowledgeImageProcessingPatchSchema.optional() }),
  })
  .partial();
const docQ = pq.extend({
  ...B.oStrs('folderId tag'),
  metadataKey: str.min(1).max(64).optional(),
  metadataValue: str.max(500).optional(),
  status: S.knowledgeDocumentStatusSchema.optional(),
  q: str.max(200).optional(),
  sort: enm('updated created title').optional(),
  order: enm('asc desc').optional(),
});
const docPatchB = obj({
  title: trimTitle.optional(),
  folderId: nId.optional(),
  status: enm('ready disabled').optional(),
  tags: arr(trim(64)).optional(),
});
const uploadB = obj({
  filename: ne.max(255),
  mimeType: ne.max(255),
  dataBase64: ne,
  title: trimTitle.optional(),
  folderId: defFolder,
  relativePath: ne.max(512).optional(),
  overrides: S.knowledgeProcessOverridesSchema.optional(),
});
const manB = obj({
  title: trimTitle,
  content: nonEmptyContent,
  folderId: defFolder,
  tags: tagArr.default([]),
  overrides: S.knowledgeProcessOverridesSchema.optional(),
});
const verSwapB = obj({ versionId: ne, expectedVersionId: nStr });
const chkCreateB = obj({
  expectedVersionId: ne,
  kind: S.knowledgeChunkKindSchema.default('text'),
  heading: str.max(300).nullable().default(null),
  content: ne.max(100_000),
  enabled: bool.default(true),
});
const chkPatchB = B.stripDefaults(chkCreateB).omit({ kind: true }).partial().extend({ expectedVersionId: ne });
const searchQ = S.knowledgeSearchQuerySchema.extend({
  kinds: arrStr(S.knowledgeTargetKindSchema, ['document', 'faq', 'wiki']),
  folders: arrStr(str),
  tags: arrStr(str),
  limit: B.cInt(1, 50, 10),
  rerank: boolStr(true),
  diagnostics: boolStr(false),
  minVectorScore: z.coerce.number().min(-1).max(1).default(0.3),
  onlyRecommended: boolStr(false),
  faqPriority: boolStr(false),
  faqDirectAnswerThreshold: z.coerce.number().min(-1).max(1).default(0.9),
});
const batchB = obj({
  documentIds: arr(ne).min(1).max(100),
  action: enm('move copy tag delete reprocess'),
  folderId: nId.optional(),
  tags: tagArr.optional(),
  tagMode: enm('add remove replace').optional(),
  confirmOverwriteManualChunks: ovrDef,
});
const faqQ = pq.extend({
  q: str.trim().max(200).optional(),
  status: S.knowledgeDocumentStatusSchema.optional(),
  folderId: B.oStr,
  isRecommended: z.stringbool().optional(),
});
const faqCreateB = obj({
  title: trimTitle.optional(),
  faq: S.knowledgeFaqInputSchema,
  folderId: defFolder,
  tags: tagArr.default([]),
});
const faqUpdB = B.stripDefaults(faqCreateB).partial().extend({ faq: S.knowledgeFaqInputSchema, expectedVersionId: ne });
const faqBatchB = obj({
  action: enm('publish enable disable delete'),
  items: arr(obj({ documentId: ne, versionId: B.oId, expectedVersionId: nId.optional() }))
    .min(1)
    .max(500),
  importBatchId: B.oId,
});
const profBase = obj({
  kind: S.knowledgeModelProfileKindSchema,
  name: trimName,
  endpointUrl: S.httpUrlSchema,
  model: trim(200),
  embeddingProtocol: S.knowledgeEmbeddingProtocolSchema.default('openai'),
  imageInputEnabled: bool.default(false),
  apiKey: ne.max(500).optional(),
  enabled: bool.default(true),
});
const profCreateB = profBase.superRefine((v, ctx) => {
  if (v.kind !== 'asr') return;
  const add = (p: string, m: string) => ctx.addIssue({ code: 'custom', path: [p], message: m });
  if (v.embeddingProtocol !== 'openai') add('embeddingProtocol', 'ASR profile 固定使用 openai 转录协议');
  if (v.imageInputEnabled) add('imageInputEnabled', 'ASR profile 不支持图片输入');
});
const profPatchB = B.stripDefaults(profBase)
  .omit({ kind: true })
  .partial()
  .extend({ apiKey: ne.max(500).nullable().optional() });
const srcPatchB = obj({
  name: trimName.optional(),
  config: B.rec.optional(),
  secrets: z.record(str, str).optional(),
  status: S.knowledgeSourceStatusSchema.exclude(['auth_error']).optional(),
  syncCron: S.cronSchema.nullable().optional(),
  ranges: arr(S.knowledgeSourceRangeInputSchema).min(1).optional(),
});
const wkCreateB = obj({
  slug: S.slugSchema,
  title: trimTitle,
  parentId: nId.optional(),
  position: int.min(0).optional(),
});
const wkPatchB = wkCreateB.omit({ slug: true }).partial().extend({ markdown: B.oId, expectedVersion: nId.optional() });
const diffQ = idObj('fromVersionId toVersionId');
const evalBodyB = B.pick(S.knowledgeSearchQuerySchema, 'limit rerank minVectorScore').extend({
  cases: arr(
    obj({
      q: trim(500),
      expectedTargets: arr(S.knowledgeTargetSchema).min(1).max(50),
      expectedChunkIds: arr(ne).max(100).optional(),
    }),
  )
    .min(1)
    .max(100),
});

const batchItemOut = obj({
  documentId: str,
  status: enm('succeeded failed'),
  ...B.oStrs('newDocumentId jobId code message'),
});
const faqBatchErrors = B.errorsWith(
  { results: arr(S.knowledgeFaqImportResultSchema).optional() },
  'CONFLICT',
  'CONFLICT_STALE',
);
const kbS = S.knowledgeBaseSchema;
const jobS = S.knowledgeJobSchema;
const searchOut = S.knowledgeSearchResultSchema;
const jobAcc = obj({ jobId: str });
const docJobAcc = obj(B.strs('documentId jobId'));
const faqJobAcc = docJobAcc.extend({ issues: arr(S.knowledgeFaqImportIssueSchema).optional() });
const chkMutOut = obj({ document: docS, chunk: S.knowledgeChunkSchema.nullable(), jobId: nStr });
const wkVerB = idObj('versionId');
const pinObj = obj({ pinned: bool });
const tagNameB = obj({ name: trim(64) });
const docP = typeIdObj({ documentId: 'knowledgeDocument' });
const faqBatchOut = B.statusBody(200, obj({ results: arr(B.omit(batchItemOut, 'newDocumentId jobId')) }));
const diffOut = obj({ ...B.strs('fromVersionId toVersionId'), addedLines: B.strArr, removedLines: B.strArr });
const manOut = obj({ ...B.strs('content versionId'), status: enm('draft published'), pendingJobId: nStr });
const faqDraftsOut = arr(obj({ documentId: str, draft: faqVerOut.nullable() }));
const faqGetOut = obj({
  document: faqDocOut,
  draftVersion: faqVerOut.nullable(),
  publishedVersion: faqVerOut.nullable(),
  faq: S.knowledgeFaqSchema.nullable(),
});
const mpListOut = z.union([arr(profileOut), arr(S.knowledgeModelProfileSelectionSchema)]);

const baseIdP = typeIdObj({ baseId: 'knowledgeBase' });
const imageEvidenceP = baseIdP.extend({
  assetKey: ne
    .max(255)
    .refine((v) => v !== '.' && v !== '..' && !v.includes('/') && !v.includes('\\'), '图片名必须是单段文件名'),
});
const imageEvidenceB = obj({
  ocrText: str.max(100_000).optional(),
  caption: str.max(20_000).optional(),
  documentId: S.typeIdSchema('knowledgeDocument').optional(),
}).refine((v) => v.ocrText !== undefined || v.caption !== undefined, { message: 'ocrText 与 caption 至少提供一项' });
const imageEvidenceOut = obj({ updatedChunkIds: B.strArr, ...B.strs('documentId versionId') });
const baseProfileB = obj({
  gist: str.max(2000),
  topics: arr(trim(100)).max(20),
  sampleQuestions: arr(trim(300)).max(20),
});
const moveToBaseB = obj({
  sourceBaseId: S.typeIdSchema('knowledgeBase'),
  targetBaseId: S.typeIdSchema('knowledgeBase'),
  documentIds: arr(S.typeIdSchema('knowledgeDocument'))
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, 'documentIds 不能重复'),
  targetFolderId: nId.optional(),
}).refine((v) => v.sourceBaseId !== v.targetBaseId, { message: '目标知识库不能与源知识库相同' });
const moveToBaseOut = obj({ movedDocumentIds: B.strArr, reindexJobId: nStr });
const chunkQuestionsB = obj({ questions: arr(trim(500)).max(20) });

const [kb, kbId] = res('/knowledge/bases', { perm: 'knowledge', entity: 'knowledgeBase' });
const bases = {
  pins: kb('GET /pins', KR, obj({ baseIds: B.strArr }), { empty: true }),
  setPin: kbId('PUT /pin', KR, pinObj, { b: pinObj }),
  list: kb('GET', KR, pageOf(kbS), { q: pq }),
  create: kb('POST:201', 'create', kbS, { b: baseCreateB, e: C }),
  get: kbId('GET', KR, kbS),
  summary: kbId('GET /summary', KR, S.knowledgeBaseSummarySchema),
  activity: kbId('GET /activity', KR, pageOf(activityItem), { q: pq }),
  chunkPreview: kbId('POST /chunk-preview', KR, S.knowledgeChunkPreviewResultSchema, {
    b: S.knowledgeChunkPreviewInputSchema,
  }),
  update: kbId('PATCH', 'update', kbS, { b: basePatchB, e: C }),
  remove: kbId('DELETE', 'delete', voidOut),
  duplicate: kbId('POST:201 /duplicate', 'create', kbS, {
    b: obj({ name: trimName.optional(), slug: S.slugSchema.optional(), description: str.max(500).optional() }),
    e: C,
  }),
  folders: kbId('GET /folders', KR, arr(folderOut)),
  createFolder: kbId('POST:201 /folders', KM, folderOut, { b: obj({ parentId: defFolder, name: trimName }), e: C }),
  tags: kbId('GET /tags', KR, arr(tagOut)),
  createTag: kbId('POST:201 /tags', KM, tagOut, { b: tagNameB }),
  documents: kbId('GET /documents', KR, pageOf(docS), { q: docQ }),
  images: kbId('GET /images', KR, pageOf(imageAsset), {
    q: pq.extend({
      q: str.max(200).optional(),
      documentId: S.typeIdSchema('knowledgeDocument').optional(),
      sort: enm('newest document').optional(),
    }),
  }),
  updateImageEvidence: kb('PATCH /{baseId}/images/{assetKey}', KM, imageEvidenceOut, {
    p: imageEvidenceP,
    b: imageEvidenceB,
    e: C,
  }),
  generateProfile: kb('POST:202 /{baseId}/profile/generate', KX, jobAcc, { p: baseIdP, e: C }),
  updateProfile: kb('PATCH /{baseId}/profile', 'update', kbS, { p: baseIdP, b: baseProfileB, e: C }),
  searchMultiBase: ep('POST /knowledge/search', 'knowledge.execute', S.multiBaseSearchResultSchema, {
    b: S.multiBaseSearchInputSchema,
    e: C,
  }),
  upload: kbId('PUT:202 /documents/upload', KM, docJobAcc, { b: uploadB, e: E_BC }),
  createManual: kbId('POST:202 /documents/manual', KM, docJobAcc, { b: manB, e: E_BC }),
  createUrl: kbId('POST:202 /documents/url', KM, docJobAcc, {
    b: obj({
      url: S.httpUrlSchema,
      title: trimTitle.optional(),
      folderId: defFolder,
      overrides: S.knowledgeProcessOverridesSchema.optional(),
    }),
    e: ['INVALID_URL', 'BUDGET_EXCEEDED', 'CONFLICT'],
  }),
  search: kbId('GET /search', KX, searchOut, { q: searchQ, e: C }),
  rebuild: kbId('POST:202 /rebuild', KX, jobAcc, {
    b: obj({ documentIds: arr(ne).optional(), chunksOnly: ovrDef, confirmOverwriteManualChunks: ovrDef }),
    e: C,
  }),
  batch: kbId('POST /documents/batch', 'auth', obj({ results: arr(batchItemOut) }), { b: batchB }),
  sources: kbId('GET /sources', KR, pageOf(sourceOut), { q: pq }),
  createSource: kbId('POST:201 /sources', KS, sourceOut, { b: S.knowledgeSourceInputSchema, e: C }),
  wikiPages: kbId('GET /wiki-pages', KR, pageOf(wikiPageOut), { q: pq }),
  createWikiPage: kbId('POST:201 /wiki-pages', KM, wikiPageOut, { b: wkCreateB }),
  wikiGraph: kbId('GET /wiki-graph', KR, S.knowledgeWikiGraphSchema),
  faqs: kbId('GET /faqs', KR, pageOf(faqDocOut.extend({ faq: S.knowledgeFaqSchema.nullable() })), { q: faqQ }),
  createFaq: kbId('POST:202 /faqs', KM, faqJobAcc, { b: faqCreateB, e: E_BC }),
  faqBatch: kbId('POST /faqs/batch', 'auth', faqBatchOut, { b: faqBatchB, em: faqBatchErrors, detailed: true }),
  importFaqs: kbId('POST /faqs/import', 'import', B.statusBodies(200, 202, S.knowledgeFaqImportResponseSchema), {
    b: S.knowledgeFaqImportInputSchema,
    e: ['BUDGET_EXCEEDED', 'CONFLICT', 'CONFLICT_STALE'],
    detailed: true,
  }),
  testFaqs: kbId('POST /faqs/test', KX, searchOut, {
    b: B.omit(S.knowledgeSearchQuerySchema, 'kinds folders tags diagnostics'),
    e: C,
  }),
  evaluate: kbId('POST /retrieval-evaluations', KX, evalReportOut, { b: evalBodyB, e: C }),
};

const fold = scopeA('/knowledge/folders/{folderId}', 'knowledge.content.manage', {
  p: typeIdObj({ folderId: 'knowledgeFolder' }),
});
const tag = scopeA('/knowledge/tags/{tagId}', 'knowledge.content.manage', { p: typeIdObj({ tagId: 'knowledgeTag' }) });
const doc = scope('/knowledge/documents/{documentId}', { p: docP, perm: 'knowledge' });
const documents = {
  get: doc('GET', KR, docS),
  update: doc('PATCH', KM, docS, { b: docPatchB, e: C }),
  remove: doc('DELETE', KM, obj({ wikiPagesMarkedStale: int })),
  updateMetadata: doc('PATCH /metadata', KM, docS, { b: obj({ metadata: S.knowledgeDocumentMetadataSchema }), e: C }),
  reprocess: doc('POST:202 /reprocess', KX, jobAcc, {
    b: obj({ confirmOverwriteManualChunks: ovrDef, overrides: S.knowledgeProcessOverridesSchema.optional() }),
    e: C,
  }),
  summary: doc('POST:202 /summary', KM, jobAcc, { e: C }),
  updateSummary: doc('PATCH /summary', KM, docS, { b: obj({ summary: str.max(20_000) }), e: C }),
  moveToBase: ep('POST /knowledge/documents/move-to-base', 'knowledge.content.manage', moveToBaseOut, {
    b: moveToBaseB,
    e: E_BC,
  }),
  tagsGenerate: doc('POST:202 /tags/generate', KM, jobAcc, { e: C }),
  chunks: doc('GET /chunks', KR, pageOf(S.knowledgeChunkSchema), { q: pq.extend({ versionId: B.oStr }) }),
  createChunk: doc('POST:201 /chunks', KM, chkMutOut, { b: chkCreateB, e: CS }),
  versions: doc('GET /versions', KR, pageOf(verS), { q: pq }),
  diff: doc('GET /diff', KR, diffOut, { q: diffQ }),
  rollback: doc('POST /rollback', KP, docS, { b: verSwapB, e: CS }),
  manual: doc('GET /manual', KR, manOut, { e: C }),
  saveManual: doc('PUT:202 /manual', KM, docJobAcc, {
    b: obj({ content: nonEmptyContent, expectedVersionId: ne }),
    e: E_S,
  }),
  publish: doc('POST /publish', KP, docS, { b: verSwapB, e: CS }),
};

const chk = scopeA('/knowledge/chunks/{chunkId}', 'knowledge.content.manage', {
  p: typeIdObj({ chunkId: 'knowledgeChunk' }),
  e: CS,
});
const src = scope('/knowledge/sources/{sourceId}', {
  p: typeIdObj({ sourceId: 'knowledgeSource' }),
  perm: 'knowledge',
});
const sources = {
  browseResources: ep(
    'POST /knowledge/bases/{baseId}/sources/browse',
    'knowledge.content.manage',
    S.knowledgeSourceBrowseResultSchema,
    { p: baseIdP, b: S.knowledgeSourceBrowseInputSchema, e: C },
  ),
  update: src('PATCH', KS, sourceOut.extend({ disabledDocumentIds: B.strArr }), { b: srcPatchB, e: C }),
  remove: src('DELETE', KS, obj({ documents: enm('keep delete'), affected: int }), {
    q: obj({ documents: enm('keep delete').default('keep') }),
  }),
  test: src('POST:202 /test', KS, jobAcc),
  sync: src('POST:202 /sync', KX, obj(B.strs('jobId syncRunId')), { e: C }),
  runs: src('GET /runs', KR, pageOf(syncRunOut), { q: pq }),
  runItems: src('GET /runs/{syncRunId}/items', KR, pageOf(S.knowledgeSyncItemSchema), {
    p: typeIdObj({ sourceId: 'knowledgeSource', syncRunId: 'knowledgeSyncRun' }),
    q: pq.extend({ status: S.knowledgeSyncItemStatusSchema.optional() }),
  }),
};

const wk = scope('/knowledge/wiki-pages/{pageId}', {
  p: typeIdObj({ pageId: 'knowledgeWikiPage' }),
  perm: 'knowledge',
});
const wiki = {
  get: wk('GET', KR, wikiPageOut.extend({ versions: arr(wikiVerOut), nextCursor: nStr }), { q: pq }),
  update: wk('PATCH', KP, wikiPageOut, { b: wkPatchB, e: E_S }),
  generate: wk('POST:202 /generate', KX, jobAcc, {
    b: obj({ instruction: str.max(2_000).optional(), sourceDocumentIds: arr(ne).max(50).optional() }),
  }),
  versions: wk('GET /versions', KR, pageOf(wikiVerOut), { q: pq }),
  links: wk('GET /links', KR, S.knowledgeWikiLinksResultSchema),
  diff: wk('GET /diff', KR, S.knowledgeWikiVersionDiffSchema, { q: diffQ }),
  publish: wk('POST /publish', KP, wikiPageOut, { b: wkVerB, e: E_BC }),
  rollback: wk('POST:201 /rollback', KP, wikiVerOut, { b: wkVerB, e: E_BC }),
  lint: ep('GET /knowledge/bases/{baseId}/wiki/lint', 'knowledge.read', S.knowledgeWikiLintResultSchema, {
    p: baseIdP,
  }),
  rebuildLinks: ep(
    'POST /knowledge/bases/{baseId}/wiki/rebuild-links',
    'knowledge.content.manage',
    S.knowledgeWikiRebuildLinksResultSchema,
    { p: baseIdP, empty: true, e: C },
  ),
};

const fq = scope('/knowledge/faqs/{documentId}', { p: docP, perm: 'knowledge' });
const faqs = {
  drafts: ep('POST /knowledge/faqs/drafts', 'knowledge.read', faqDraftsOut, {
    b: obj({ documentIds: arr(ne).min(1).max(200) }),
  }),
  remove: fq('DELETE', KM, voidOut),
  get: fq('GET', KR, faqGetOut),
  update: fq('PUT:202', KM, faqJobAcc, { b: faqUpdB, e: CS }),
  publish: fq('POST /publish', KP, faqDocOut, { b: obj({ versionId: ne, expectedVersionId: nId }), e: CS }),
  status: fq('PATCH /status', KM, faqDocOut, { b: obj({ enabled: bool }) }),
};

const jb = scope('/knowledge/jobs/{jobId}', { p: typeIdObj({ jobId: 'knowledgeJob' }), perm: 'knowledge' });
const jobs = {
  list: ep('GET /knowledge/jobs', 'knowledge.read', pageOf(jobS), {
    q: pq.extend({
      ...B.oStrs('baseId documentId'),
      status: S.knowledgeJobStatusSchema.optional(),
      kind: S.knowledgeJobTypeSchema.optional(),
      ids: arr(ne).max(200).optional(),
    }),
  }),
  get: jb('GET', KR, jobS),
  retry: jb('POST:202 /retry', KX, jobAcc, { e: C }),
  cancel: jb('POST /cancel', KX, jobS, { e: C }),
};

const mp = scopeA('/knowledge/model-profiles', 'knowledge.models.manage', { e: C });
const mpId = scopeA('/knowledge/model-profiles/{profileId}', 'knowledge.models.manage', {
  p: typeIdObj({ profileId: 'knowledgeModelProfile' }),
  e: C,
});
const modelProfiles = {
  remove: mpId('DELETE', voidOut),
  list: ep('GET /knowledge/model-profiles', 'auth', mpListOut, { q: obj({ view: z.literal('selection').optional() }) }),
  create: mp('POST:201', profileOut, { b: profCreateB }),
  update: mpId('PATCH', profileOut, { b: profPatchB }),
  test: mpId('POST /test', z.union([obj({ ok: z.literal(true) }), obj({ ok: z.literal(false), kind: str })])),
};

const folders = {
  remove: fold('DELETE', voidOut),
  update: fold('PATCH', folderOut, { b: obj({ name: trimName.optional(), parentId: nId.optional() }), e: C }),
};
const tags = { update: tag('PATCH', tagOut, { b: tagNameB, e: C }), remove: tag('DELETE', voidOut) };
const chunks = {
  update: chk('PATCH', chkMutOut, { b: chkPatchB }),
  updateQuestions: chk('PATCH /questions', S.knowledgeChunkSchema, { b: chunkQuestionsB }),
  remove: chk('DELETE', chkMutOut, { b: idObj('expectedVersionId') }),
};
const versions = {
  details: ep('GET /knowledge/versions/{versionId}/details', 'knowledge.read', verDetailsOut, {
    p: typeIdObj({ versionId: 'knowledgeVersion' }),
  }),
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
