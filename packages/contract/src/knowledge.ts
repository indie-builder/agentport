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
  id,
  int,
  ne,
  nId,
  nStr,
  obj,
  pageOf,
  pq,
  scope,
  scopeA,
  str,
  trim,
  voidOut,
} = B;

const E_BC = ['BUDGET_EXCEEDED', 'CONFLICT'] as const;
const E_S = ['CONFLICT_STALE'] as const;
const E_URL = ['INVALID_URL', 'BUDGET_EXCEEDED', 'CONFLICT'] as const;
const E_IMP = ['BUDGET_EXCEEDED', 'CONFLICT', 'CONFLICT_STALE'] as const;
const KR = 'read';
const KM = 'content.manage';
const KX = 'execute';
const KP = 'publish';
const KS = 'sources.manage';

const boolStr = (def: 'true' | 'false') =>
  enm('true false')
    .default(def)
    .transform((v) => v === 'true');
const arrStr = <T extends z.ZodType>(item: T, def: unknown[] = []) =>
  z.preprocess(
    (v) => (v === undefined ? def : Array.isArray(v) ? v : [v]),
    def.length ? arr(item).min(1) : arr(item),
  );
const trimTitle = trim(300);
const trimName = trim(120);
const tagArr = arr(trim(64)).max(50);
const defFolder = nId.default(null);
const ovrDef = bool.default(false);
const nonEmptyContent = str.max(200_000).refine((v) => v.trim().length > 0, '正文不能为空');

const activityItem = obj({
  ...B.strs('id action actor status createdAt'),
  targetKind: enm('base document tag'),
});
export type KnowledgeBaseActivityItem = z.infer<typeof activityItem>;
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
const syncStats = obj(B.nums('listed created updated disabled failed'));
const syncRunOut = obj({
  ...B.strs('id sourceId createdAt'),
  ...B.nStrs('startedAt endedAt error'),
  status: S.knowledgeJobStatusSchema,
  cursorBefore: B.rec.nullable(),
  cursorAfter: B.rec.nullable(),
  stats: syncStats,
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
const verImg = obj({ ...B.strs('name mimeType'), page: B.nInt, warnings: B.strArr.optional() });
const verDetailsOut = B.omit(verS, 'origin parentVersionId metadata faq isCurrent').extend({
  pageMap: arr(B.rec),
  images: arr(verImg),
});
const evalRow = obj({
  q: str,
  ...B.bools('hit degraded'),
  ...B.nums('recallAtK reciprocalRank elapsedMs'),
  chunkRecallAtK: z.number().nullable(),
  warnings: arr(S.knowledgeSearchWarningSchema),
});
const evalReportOut = obj({
  results: arr(evalRow),
  ...B.nums('recallAtK mrr'),
  chunkRecallAtK: z.number().nullable(),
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
const imgPatch = S.knowledgeImageProcessingPatchSchema.optional();
const basePatchB = B.stripDefaults(baseCreateB)
  .omit({ slug: true })
  .extend({
    status: S.knowledgeBaseStatusSchema,
    settings: S.knowledgeBaseSettingsSchema.partial().extend({ imageProcessing: imgPatch }),
  })
  .partial();
const docQ = pq.extend({
  ...B.oStrs('folderId tag'),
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
});
const manB = obj({
  title: trimTitle,
  content: nonEmptyContent,
  folderId: defFolder,
  tags: tagArr.default([]),
});
const verSwapB = obj({ versionId: ne, expectedVersionId: nStr });
const chkCreateB = obj({
  expectedVersionId: ne,
  kind: S.knowledgeChunkKindSchema.default('text'),
  heading: str.max(300).nullable().default(null),
  content: ne.max(100_000),
  enabled: bool.default(true),
});
const chkPatchB = B.stripDefaults(chkCreateB)
  .omit({ kind: true })
  .partial()
  .extend({ expectedVersionId: ne });
const searchQ = S.knowledgeSearchQuerySchema.extend({
  kinds: arrStr(S.knowledgeTargetKindSchema, ['document', 'faq', 'wiki']),
  folders: arrStr(str),
  tags: arrStr(str),
  limit: B.cInt(1, 50, 10),
  rerank: boolStr('true'),
  diagnostics: boolStr('false'),
  minVectorScore: z.coerce.number().min(-1).max(1).default(0.3),
  onlyRecommended: boolStr('false'),
  faqPriority: boolStr('false'),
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
  isRecommended: enm('true false')
    .transform((v) => v === 'true')
    .optional(),
});
const faqCreateB = obj({
  title: trimTitle.optional(),
  faq: S.knowledgeFaqInputSchema,
  folderId: defFolder,
  tags: tagArr.default([]),
});
const faqUpdB = B.stripDefaults(faqCreateB)
  .partial()
  .extend({ faq: S.knowledgeFaqInputSchema, expectedVersionId: ne });
const faqBatchItem = obj({ documentId: ne, versionId: B.oId, expectedVersionId: nId.optional() });
const faqBatchB = obj({
  action: enm('publish enable disable delete'),
  items: arr(faqBatchItem).min(1).max(500),
  importBatchId: B.oId,
});
const faqTestB = B.omit(S.knowledgeSearchQuerySchema, 'kinds folders tags diagnostics');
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
  if (v.embeddingProtocol !== 'openai')
    add('embeddingProtocol', 'ASR profile 固定使用 openai 转录协议');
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
const wkPatchB = wkCreateB
  .omit({ slug: true })
  .partial()
  .extend({ markdown: B.oId, expectedVersion: nId.optional() });
const diffQ = obj({ fromVersionId: ne, toVersionId: ne });
const evalCase = obj({
  q: trim(500),
  expectedTargets: arr(obj({ kind: S.knowledgeTargetKindSchema, id: str }))
    .min(1)
    .max(50),
  expectedChunkIds: arr(ne).max(100).optional(),
});
const evalBodyB = B.pick(S.knowledgeSearchQuerySchema, 'limit rerank minVectorScore').extend({
  cases: arr(evalCase).min(1).max(100),
});

const batchItemOut = obj({
  documentId: str,
  status: enm('succeeded failed'),
  ...B.oStrs('newDocumentId jobId code message'),
});
const faqBatchProb = S.problemSchema.extend({
  results: arr(S.knowledgeFaqImportResultSchema).optional(),
});
const faqErr = <const Code extends S.ErrorCode>(code: Code) => ({
  status: S.ERROR_META[code].status,
  data: faqBatchProb.extend({ code: z.literal(code) }),
});
const faqBatchErrors = {
  ...(Object.fromEntries(
    Object.keys(B.contractErrors).map((c) => [c, faqErr(c as S.ErrorCode)]),
  ) as { [C in keyof typeof B.contractErrors]: ReturnType<typeof faqErr> }),
  CONFLICT: faqErr('CONFLICT'),
  CONFLICT_STALE: faqErr('CONFLICT_STALE'),
};

const kbS = S.knowledgeBaseSchema;
const jobS = S.knowledgeJobSchema;
const searchOut = S.knowledgeSearchResultSchema;
const jobAcc = obj({ jobId: str });
const docJobAcc = obj(B.strs('documentId jobId'));
const faqJobAcc = docJobAcc.extend({ issues: arr(S.knowledgeFaqImportIssueSchema).optional() });
const chkMutOut = obj({ document: docS, chunk: S.knowledgeChunkSchema.nullable(), jobId: nStr });
const chkPrevB = obj({
  sample: trim(20_000),
  chunkTokens: int.min(200).max(4000).optional(),
  chunkOverlap: int.min(0).max(1000).optional(),
});
const chkPrevOut = obj({
  chunks: arr(obj({ ...B.ints('index length'), ...B.strs('heading content') })),
  stats: obj(B.ints('count avgChars minChars maxChars')),
  truncated: bool,
});
const faqImpOut = z.union([
  B.statusBody(200, S.knowledgeFaqImportResponseSchema),
  B.statusBody(202, S.knowledgeFaqImportResponseSchema),
]);
const wkVerB = obj({ versionId: ne });
const pinObj = obj({ pinned: bool });
const dupB = obj({
  name: trimName.optional(),
  slug: S.slugSchema.optional(),
  description: str.max(500).optional(),
});
const foldCreateB = obj({ parentId: defFolder, name: trimName });
const foldPatchB = obj({ name: trimName.optional(), parentId: nId.optional() });
const urlB = obj({ url: S.httpUrlSchema, title: trimTitle.optional(), folderId: defFolder });
const rebuildB = obj({
  documentIds: arr(ne).optional(),
  chunksOnly: ovrDef,
  confirmOverwriteManualChunks: ovrDef,
});
const faqBatchOut = B.statusBody(
  200,
  obj({ results: arr(B.omit(batchItemOut, 'newDocumentId jobId')) }),
);
const tagNameB = obj({ name: trim(64) });
const diffOut = obj({
  ...B.strs('fromVersionId toVersionId'),
  addedLines: B.strArr,
  removedLines: B.strArr,
});
const manOut = obj({
  ...B.strs('content versionId'),
  status: enm('draft published'),
  pendingJobId: nStr,
});
const manDraftB = obj({ content: nonEmptyContent, expectedVersionId: ne });
const reprocB = obj({ confirmOverwriteManualChunks: ovrDef });
const faqGetOut = obj({
  document: faqDocOut,
  draftVersion: faqVerOut.nullable(),
  publishedVersion: faqVerOut.nullable(),
  faq: S.knowledgeFaqSchema.nullable(),
});
const mpTestOut = z.union([obj({ ok: z.literal(true) }), obj({ ok: z.literal(false), kind: str })]);
const wkGetOut = wikiPageOut.extend({ versions: arr(wikiVerOut), nextCursor: nStr });
const wkGenB = obj({
  instruction: str.max(2_000).optional(),
  sourceDocumentIds: arr(ne).max(50).optional(),
});
const faqImpB = S.knowledgeFaqImportInputSchema;
const docP = B.idParam('documentId');

const kb = scope('/knowledge/bases', { perm: 'knowledge' });
const kbId = scope('/knowledge/bases/{id}', { p: id, perm: 'knowledge' });
const bases = {
  pins: kb('GET /pins', KR, obj({ baseIds: B.strArr }), { empty: true }),
  setPin: kbId('PUT /pin', KR, pinObj, { b: pinObj }),
  list: kb('GET', KR, pageOf(kbS), { q: pq }),
  create: kb('POST:201', 'create', kbS, { b: baseCreateB, e: C }),
  get: kbId('GET', KR, kbS),
  summary: kbId('GET /summary', KR, S.knowledgeBaseSummarySchema),
  activity: kbId('GET /activity', KR, pageOf(activityItem), { q: pq }),
  chunkPreview: kbId('POST /chunk-preview', KR, chkPrevOut, { b: chkPrevB }),
  update: kbId('PATCH', 'update', kbS, { b: basePatchB, e: C }),
  remove: kbId('DELETE', 'delete', voidOut),
  duplicate: kbId('POST:201 /duplicate', 'create', kbS, { b: dupB, e: C }),
  folders: kbId('GET /folders', KR, arr(folderOut)),
  createFolder: kbId('POST:201 /folders', KM, folderOut, { b: foldCreateB, e: C }),
  tags: kbId('GET /tags', KR, arr(tagOut)),
  createTag: kbId('POST:201 /tags', KM, tagOut, { b: tagNameB }),
  documents: kbId('GET /documents', KR, pageOf(docS), { q: docQ }),
  images: kbId('GET /images', KR, pageOf(imageAsset), {
    q: pq.extend({ q: str.max(200).optional() }),
  }),
  upload: kbId('PUT:202 /documents/upload', KM, docJobAcc, { b: uploadB, e: E_BC }),
  createManual: kbId('POST:202 /documents/manual', KM, docJobAcc, { b: manB, e: E_BC }),
  createUrl: kbId('POST:202 /documents/url', KM, docJobAcc, { b: urlB, e: E_URL }),
  search: kbId('GET /search', KX, searchOut, { q: searchQ, e: C }),
  rebuild: kbId('POST:202 /rebuild', KX, jobAcc, { b: rebuildB, e: C }),
  batch: kbId('POST /documents/batch', 'auth', obj({ results: arr(batchItemOut) }), { b: batchB }),
  sources: kbId('GET /sources', KR, pageOf(sourceOut), { q: pq }),
  createSource: kbId('POST:201 /sources', KS, sourceOut, { b: S.knowledgeSourceInputSchema, e: C }),
  wikiPages: kbId('GET /wiki-pages', KR, pageOf(wikiPageOut), { q: pq }),
  createWikiPage: kbId('POST:201 /wiki-pages', KM, wikiPageOut, { b: wkCreateB }),
  wikiGraph: kbId('GET /wiki-graph', KR, S.knowledgeWikiGraphSchema),
  faqs: kbId('GET /faqs', KR, pageOf(faqDocOut.extend({ faq: S.knowledgeFaqSchema.nullable() })), {
    q: faqQ,
  }),
  createFaq: kbId('POST:202 /faqs', KM, faqJobAcc, { b: faqCreateB, e: E_BC }),
  faqBatch: kbId('POST /faqs/batch', 'auth', faqBatchOut, {
    b: faqBatchB,
    em: faqBatchErrors,
    detailed: true,
  }),
  importFaqs: kbId('POST /faqs/import', 'import', faqImpOut, {
    b: faqImpB,
    e: E_IMP,
    detailed: true,
  }),
  testFaqs: kbId('POST /faqs/test', KX, searchOut, { b: faqTestB, e: C }),
  evaluate: kbId('POST /retrieval-evaluations', KX, evalReportOut, { b: evalBodyB, e: C }),
};

const fold = scopeA('/knowledge/folders/{folderId}', 'knowledge.content.manage', {
  p: B.idParam('folderId'),
});
const folders = {
  remove: fold('DELETE', voidOut),
  update: fold('PATCH', folderOut, { b: foldPatchB, e: C }),
};

const tag = scopeA('/knowledge/tags/{tagId}', 'knowledge.content.manage', {
  p: B.idParam('tagId'),
});
const tags = {
  update: tag('PATCH', tagOut, { b: tagNameB, e: C }),
  remove: tag('DELETE', voidOut),
};

const doc = scope('/knowledge/documents/{documentId}', { p: docP, perm: 'knowledge' });
const documents = {
  get: doc('GET', KR, docS),
  update: doc('PATCH', KM, docS, { b: docPatchB, e: C }),
  remove: doc('DELETE', KM, obj({ wikiPagesMarkedStale: int })),
  reprocess: doc('POST:202 /reprocess', KX, jobAcc, { b: reprocB, e: C }),
  summary: doc('POST:202 /summary', KM, jobAcc, { e: C }),
  tagsGenerate: doc('POST:202 /tags/generate', KM, jobAcc, { e: C }),
  chunks: doc('GET /chunks', KR, pageOf(S.knowledgeChunkSchema), {
    q: pq.extend({ versionId: B.oStr }),
  }),
  createChunk: doc('POST:201 /chunks', KM, chkMutOut, { b: chkCreateB, e: CS }),
  versions: doc('GET /versions', KR, pageOf(verS), { q: pq }),
  diff: doc('GET /diff', KR, diffOut, { q: diffQ }),
  rollback: doc('POST /rollback', KP, docS, { b: verSwapB, e: CS }),
  manual: doc('GET /manual', KR, manOut, { e: C }),
  saveManual: doc('PUT:202 /manual', KM, docJobAcc, { b: manDraftB, e: E_S }),
  publish: doc('POST /publish', KP, docS, { b: verSwapB, e: CS }),
};

const chk = scopeA('/knowledge/chunks/{chunkId}', 'knowledge.content.manage', {
  p: B.idParam('chunkId'),
  e: CS,
});
const chunks = {
  update: chk('PATCH', chkMutOut, { b: chkPatchB }),
  remove: chk('DELETE', chkMutOut, { b: obj({ expectedVersionId: ne }) }),
};
const verIdP = B.idParam('versionId');
const versions = {
  details: ep('GET /knowledge/versions/{versionId}/details', 'knowledge.read', verDetailsOut, {
    p: verIdP,
  }),
};

const src = scope('/knowledge/sources/{sourceId}', { p: B.idParam('sourceId'), perm: 'knowledge' });
const runItemP = obj({ sourceId: ne, syncRunId: ne });
const runItemQ = pq.extend({ status: S.knowledgeSyncItemStatusSchema.optional() });
const sources = {
  update: src('PATCH', KS, sourceOut.extend({ disabledDocumentIds: B.strArr }), {
    b: srcPatchB,
    e: C,
  }),
  remove: src('DELETE', KS, obj({ documents: enm('keep delete'), affected: int }), {
    q: obj({ documents: enm('keep delete').default('keep') }),
  }),
  test: src('POST:202 /test', KS, jobAcc),
  sync: src('POST:202 /sync', KX, obj(B.strs('jobId syncRunId')), { e: C }),
  runs: src('GET /runs', KR, pageOf(syncRunOut), { q: pq }),
  runItems: src('GET /runs/{syncRunId}/items', KR, pageOf(S.knowledgeSyncItemSchema), {
    p: runItemP,
    q: runItemQ,
  }),
};

const wk = scope('/knowledge/wiki-pages/{pageId}', { p: B.idParam('pageId'), perm: 'knowledge' });
const wiki = {
  get: wk('GET', KR, wkGetOut, { q: pq }),
  update: wk('PATCH', KP, wikiPageOut, { b: wkPatchB, e: E_S }),
  generate: wk('POST:202 /generate', KX, jobAcc, { b: wkGenB }),
  versions: wk('GET /versions', KR, pageOf(wikiVerOut), { q: pq }),
  links: wk('GET /links', KR, S.knowledgeWikiLinksResultSchema),
  diff: wk('GET /diff', KR, S.knowledgeWikiVersionDiffSchema, { q: diffQ }),
  publish: wk('POST /publish', KP, wikiPageOut, { b: wkVerB, e: E_BC }),
  rollback: wk('POST:201 /rollback', KP, wikiVerOut, { b: wkVerB, e: E_BC }),
};

const fq = scope('/knowledge/faqs/{documentId}', { p: docP, perm: 'knowledge' });
const faqDraftsOut = arr(obj({ documentId: str, draft: faqVerOut.nullable() }));
const faqDraftsB = obj({ documentIds: arr(ne).min(1).max(200) });
const faqPubB = obj({ versionId: ne, expectedVersionId: nId });
const faqs = {
  drafts: ep('POST /knowledge/faqs/drafts', 'knowledge.read', faqDraftsOut, { b: faqDraftsB }),
  remove: fq('DELETE', KM, voidOut),
  get: fq('GET', KR, faqGetOut),
  update: fq('PUT:202', KM, faqJobAcc, { b: faqUpdB, e: CS }),
  publish: fq('POST /publish', KP, faqDocOut, { b: faqPubB, e: CS }),
  status: fq('PATCH /status', KM, faqDocOut, { b: obj({ enabled: bool }) }),
};

const jb = scope('/knowledge/jobs/{jobId}', { p: B.idParam('jobId'), perm: 'knowledge' });
const jobQ = pq.extend({
  ...B.oStrs('baseId documentId'),
  status: S.knowledgeJobStatusSchema.optional(),
  ids: arr(ne).max(200).optional(),
});
const jobs = {
  list: ep('GET /knowledge/jobs', 'knowledge.read', pageOf(jobS), { q: jobQ }),
  get: jb('GET', KR, jobS),
  retry: jb('POST:202 /retry', KX, jobAcc, { e: C }),
  cancel: jb('POST /cancel', KX, jobS, { e: C }),
};

const mp = scopeA('/knowledge/model-profiles', 'knowledge.models.manage', { e: C });
const mpId = scopeA('/knowledge/model-profiles/{profileId}', 'knowledge.models.manage', {
  p: B.idParam('profileId'),
  e: C,
});
const mpListOut = z.union([arr(profileOut), arr(S.knowledgeModelProfileSelectionSchema)]);
const mpListQ = obj({ view: z.literal('selection').optional() });
const modelProfiles = {
  remove: mpId('DELETE', voidOut),
  list: ep('GET /knowledge/model-profiles', 'auth', mpListOut, { q: mpListQ }),
  create: mp('POST:201', profileOut, { b: profCreateB }),
  update: mpId('PATCH', profileOut, { b: profPatchB }),
  test: mpId('POST /test', mpTestOut),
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
