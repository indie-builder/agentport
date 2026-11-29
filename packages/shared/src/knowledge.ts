import { z } from 'zod';
import { cronSchema } from './ops.js';
import * as h from './schema-helpers.js';

const { obj: o, str: s, bool: b, num: n, int: i, reqStr: rs, nullStr: ns, optStr: os } = h;
const { arr: a, en, lit, nonNegInt: nn, nonNegSafeInt: nni, posInt: pi, strList: sl } = h;
const { jsonRecord: jr, ns0, sl0, bF, bT, sf, rsf, nsf, ns0f, osf, bf, bFf, nnf } = h;
const { optf, nullf, desc: d } = h;

const srcA = ['upload', 'url', 'feishu_wiki', 'feishu_drive', 'gitlab', 'github'] as const;
const srcB = ['feed', 'manual', 'lark_wiki', 'lark_drive', 'notion', 'confluence'] as const;
const srcC = ['yuque', 'dingtalk', 'ima', 'seafile', 'nextcloud'] as const;
export const knowledgeSourceTypeSchema = en([...srcA, ...srcB, ...srcC]);
export type KnowledgeSourceType = z.infer<typeof knowledgeSourceTypeSchema>;
export const knowledgeSourceConfigTypeSchema = knowledgeSourceTypeSchema.exclude([
  'upload',
  'url',
  'manual',
]);
export type KnowledgeSourceConfigType = z.infer<typeof knowledgeSourceConfigTypeSchema>;
export const knowledgeSourceStatusSchema = en(['active', 'paused', 'auth_error', 'disabled']);
export type KnowledgeSourceStatus = z.infer<typeof knowledgeSourceStatusSchema>;

export const knowledgeSourceRangeExternalIdMax = {
  lark_wiki: 128,
  lark_drive: 128,
  notion: 36,
  confluence: 32,
  yuque: 16,
  dingtalk: 128,
  ima: 128,
  seafile: 36,
  nextcloud: 255,
} as const satisfies Partial<Record<KnowledgeSourceType, number>>;

export const knowledgeSourceProbeCheckSchema = o({ rangeId: s, ok: b, ...osf('code message') });
export const knowledgeSourceProbeResultSchema = o({
  ok: b,
  checks: a(knowledgeSourceProbeCheckSchema),
});
export type KnowledgeSourceProbeResult = z.infer<typeof knowledgeSourceProbeResultSchema>;

const rkA = ['wiki_space', 'wiki_node', 'drive_folder', 'gitlab_project', 'github_repo'] as const;
const rkB = ['feed', 'notion_page', 'notion_database', 'notion_data_source'] as const;
const rkC = ['confluence_space', 'confluence_page', 'yuque_repo', 'dingtalk_workspace'] as const;
const rkD = ['dingtalk_node', 'ima_kb', 'seafile_repo', 'nextcloud_path'] as const;
export const knowledgeSourceRangeKindSchema = en([...rkA, ...rkB, ...rkC, ...rkD]);
export type KnowledgeSourceRangeKind = z.infer<typeof knowledgeSourceRangeKindSchema>;
export const knowledgeSourceRangeInputSchema = o({
  kind: knowledgeSourceRangeKindSchema,
  externalId: rs,
  ref: ns0,
  paths: sl0,
  enabled: bT,
});

const sourceBase = {
  name: h.trimmedStr(120),
  syncCron: cronSchema.nullable().default(null),
  ranges: a(knowledgeSourceRangeInputSchema).min(1),
};
const syncCfg = <Shape extends z.ZodRawShape>(shape: Shape) => o({ ...shape, syncDeletions: bF });
const sec = <const Key extends string>(key: Key) => o({ [key]: rs } as { [K in Key]: typeof rs });
const srcVar = <const T extends string, C extends z.ZodType, S extends z.ZodType>(
  type: T,
  config: C,
  secrets: S,
) => o({ ...sourceBase, type: lit(type), config, secrets });
const feishuCfg = syncCfg({ appId: rs, baseUrl: s.url().optional() });
const larkCfg = syncCfg({ appId: rs });
const fixedCfg = syncCfg({});
const confluenceCfg = z.discriminatedUnion('authMode', [
  syncCfg({ authMode: lit('cloud_basic'), baseUrl: s.url(), email: s.email() }),
  syncCfg({ authMode: lit('cloud_scoped'), baseUrl: s.url(), email: s.email(), cloudId: rs }),
  syncCfg({ authMode: lit('dc_pat'), baseUrl: s.url() }),
]);

export const knowledgeSourceInputSchema = z.discriminatedUnion('type', [
  srcVar('feishu_wiki', feishuCfg, sec('appSecret')),
  srcVar('feishu_drive', feishuCfg, sec('appSecret')),
  srcVar('gitlab', syncCfg({ baseUrl: s.url(), projectId: rs, ref: rs }), sec('token')),
  srcVar(
    'github',
    syncCfg({ baseUrl: s.url().optional(), projectId: s.trim().min(1), ref: rs.optional() }),
    sec('token'),
  ),
  srcVar('feed', syncCfg({ url: s.url().optional() }), o({})),
  srcVar('lark_wiki', larkCfg, sec('appSecret')),
  srcVar('lark_drive', larkCfg, sec('appSecret')),
  srcVar('notion', fixedCfg, sec('apiKey')),
  srcVar('confluence', confluenceCfg, z.union([sec('apiToken'), sec('pat')])),
  srcVar('yuque', fixedCfg, sec('apiToken')),
  srcVar('dingtalk', syncCfg({ clientId: rs, operatorUnionId: rs }), sec('clientSecret')),
  srcVar('ima', syncCfg({ clientId: rs }), sec('apiKey')),
  srcVar('seafile', syncCfg({ baseUrl: s.url() }), sec('apiToken')),
  srcVar('nextcloud', syncCfg({ baseUrl: s.url(), username: rs }), sec('appPassword')),
]);
export type KnowledgeSourceInput = z.infer<typeof knowledgeSourceInputSchema>;

export const KNOWLEDGE_JOBS_QUEUE = 'knowledge-jobs';
/** 轻触发队列：到点后由 worker 创建 knowledge_sync_runs + knowledge_jobs 再投递，避免同 DB job id 被 BullMQ 去重。 */
export const KNOWLEDGE_SYNC_TRIGGERS_QUEUE = 'knowledge-sync-triggers';
const knowledgeJobQueuePayloadSchema = o({ jobId: s });
export type KnowledgeJobQueuePayload = z.infer<typeof knowledgeJobQueuePayloadSchema>;
const knowledgeSyncTriggerPayloadSchema = o({ sourceId: s });
export type KnowledgeSyncTriggerPayload = z.infer<typeof knowledgeSyncTriggerPayloadSchema>;
export const KNOWLEDGE_CANCEL_PAYLOAD = '1';
export const knowledgeCancelKey = (jobId: string) => `knowledge:${jobId}:cancel`;
export const knowledgeEnqueueOptions = (jobId: string) => h.jobEnqueueOptions(jobId, 3, 5_000);

const jtA = ['ingest', 'reindex', 'sync', 'source_probe'] as const;
const jtB = ['wiki_generate', 'summary', 'tag_generate', 'cleanup'] as const;
export const knowledgeJobTypeSchema = en([...jtA, ...jtB]);
export type KnowledgeJobType = z.infer<typeof knowledgeJobTypeSchema>;
const MIN_MS = 60_000;
export const KNOWLEDGE_JOB_TIMEOUT_MS: Record<KnowledgeJobType, number> = {
  ingest: 30 * MIN_MS,
  sync: 30 * MIN_MS,
  reindex: 120 * MIN_MS,
  source_probe: 5 * MIN_MS,
  wiki_generate: 15 * MIN_MS,
  summary: 10 * MIN_MS,
  tag_generate: 5 * MIN_MS,
  cleanup: 30 * MIN_MS,
};
const jobStatuses = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export const knowledgeJobStatusSchema = en(jobStatuses);
export const knowledgeBaseSummarySchema = o({
  ...nnf('documents faqs wikiPages sources folders tags'),
  lastJob: o({ id: s, type: s, status: knowledgeJobStatusSchema, ...h.timestamps }).nullable(),
});
export type KnowledgeBaseSummary = z.infer<typeof knowledgeBaseSummarySchema>;
export const knowledgeJobSchema = o({
  ...sf('id createdAt'),
  ...nsf('step error documentId sourceId documentTitle sourceName startedAt endedAt'),
  type: knowledgeJobTypeSchema,
  status: knowledgeJobStatusSchema,
  progress: i,
  attempts: i,
  result: knowledgeSourceProbeResultSchema.nullable().default(null),
});
export type KnowledgeJob = z.infer<typeof knowledgeJobSchema>;

export const knowledgeSyncItemStatusSchema = en(['failed', 'skipped']);
export const knowledgeSyncItemSchema = o({
  ...sf('id syncRunId sourceId externalId code createdAt'),
  ...nsf('rangeId documentId'),
  status: knowledgeSyncItemStatusSchema,
  message: s.max(500),
  retryable: b,
});
export type KnowledgeSyncItem = z.infer<typeof knowledgeSyncItemSchema>;
export const knowledgeIngestInputSnapshotSchema = o({
  ...rsf('blobSha256 filename mimeType'),
  expectedCurrentVersionId: ns,
});
export const knowledgeJobPayloadSchema = z.discriminatedUnion('type', [
  o({
    type: lit('ingest'),
    documentId: s,
    publish: en(['draft', 'automatic']).default('automatic'),
    versionId: rs.optional(),
    versionMetadata: jr.optional(),
    input: knowledgeIngestInputSnapshotSchema.optional(),
  }),
  o({
    type: lit('reindex'),
    baseId: s,
    documentIds: sl.optional(),
    ...bFf('chunksOnly confirmOverwriteManualChunks'),
  }),
  o({ type: lit('sync'), ...sf('sourceId syncRunId') }),
  o({ type: lit('source_probe'), sourceId: s }),
  o({
    type: lit('wiki_generate'),
    baseId: s,
    ...osf('pageId title instruction'),
    sourceDocumentIds: sl.optional(),
  }),
  o({ type: lit('summary'), ...sf('baseId documentId versionId') }),
  o({ type: lit('tag_generate'), ...sf('baseId documentId'), versionId: os }),
  o({ type: lit('cleanup'), baseId: os }),
]);
export type KnowledgeJobPayload = z.infer<typeof knowledgeJobPayloadSchema>;

export const KNOWLEDGE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const KNOWLEDGE_IMAGE_MAX_PIXELS = 25_000_000;
export const KNOWLEDGE_DOCUMENT_MAX_BYTES = 32 * 1024 * 1024;
export const KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS = 300;
export const KNOWLEDGE_EMBEDDING_DIMENSIONS = 1024 as const;
export const FAQ_ANSWER_REQUIRED_MESSAGE = '至少需要一条非空答案';
export const SUMMARY_DOCUMENT_DISABLED_MESSAGE = '文档已停用，不能生成摘要';
export const SUMMARY_DOCUMENT_NO_VERSION_MESSAGE = '文档还没有可用版本，不能生成摘要';
export const SUMMARY_CANCELLED_MESSAGE = '摘要生成已取消';
export const TAGGING_DOCUMENT_DISABLED_MESSAGE = '文档已停用，不能生成标签';
export const TAGGING_DOCUMENT_NO_VERSION_MESSAGE = '文档还没有可用版本，不能生成标签';
export const DOCUMENT_UNREADABLE_MESSAGE = '文档当前不可读（来源未授权或不在范围）';
export const DOCUMENT_NO_CONTENT_MESSAGE = '文档当前版本没有可用正文';
export const DOCUMENT_JOB_IN_PROGRESS_MESSAGE = '文档有正在进行的处理任务，请稍后重试';

const faqQList = a(h.trimmedStr(500)).max(50).default([]);
export const knowledgeFaqAnswerStrategySchema = en(['all', 'random']);
export const knowledgeFaqSchema = o({
  question: h.trimmedStr(500),
  similarQuestions: faqQList,
  negativeQuestions: faqQList,
  answers: a(s.max(20_000))
    .min(1)
    .refine((v) => v.some((x) => x.trim().length > 0), { message: FAQ_ANSWER_REQUIRED_MESSAGE }),
  answerStrategy: knowledgeFaqAnswerStrategySchema.default('all'),
  isRecommended: bT,
});
export type KnowledgeFaq = z.infer<typeof knowledgeFaqSchema>;
export const knowledgeFaqInputSchema = o({
  question: s,
  ...h.sl0f('similarQuestions negativeQuestions'),
  answers: sl,
  answerStrategy: os,
  isRecommended: b.optional(),
});
export const knowledgeFaqTransferEntrySchema = knowledgeFaqSchema.extend({ enabled: bT });
export type KnowledgeFaqTransferEntry = z.infer<typeof knowledgeFaqTransferEntrySchema>;
export const knowledgeFaqTransferDocumentSchema = o({ items: a(knowledgeFaqTransferEntrySchema) });

export const knowledgeFaqImportFormatSchema = en(['json', 'csv', 'xlsx']);
export const knowledgeFaqImportModeSchema = en(['append', 'replace']);
export type KnowledgeFaqImportMode = z.infer<typeof knowledgeFaqImportModeSchema>;
export const knowledgeFaqImportInputSchema = o({
  format: knowledgeFaqImportFormatSchema,
  content: rs,
  mode: knowledgeFaqImportModeSchema.default('append'),
  dryRun: bF,
});
export type KnowledgeFaqImportInput = z.infer<typeof knowledgeFaqImportInputSchema>;
export const knowledgeFaqImportStateSchema = o({
  ...sf('documentId updatedAt'),
  ...nsf('currentVersionId latestDraftVersionId'),
});
export type KnowledgeFaqImportState = z.infer<typeof knowledgeFaqImportStateSchema>;
export const knowledgeFaqImportMetadataSchema = o({
  batchId: s,
  mode: knowledgeFaqImportModeSchema,
  enabled: b,
  expectedVersionId: ns,
  replaceTargets: a(knowledgeFaqImportStateSchema).optional(),
});
export type KnowledgeFaqImportMetadata = z.infer<typeof knowledgeFaqImportMetadataSchema>;
export const knowledgeFaqImportIssueSchema = o(sf('field code message'));
export type KnowledgeFaqImportIssue = z.infer<typeof knowledgeFaqImportIssueSchema>;
export const knowledgeFaqImportResultSchema = o({
  row: pi,
  status: en(['success', 'failed', 'partial_failed', 'skipped']),
  operation: en(['add', 'merge', 'skip']).nullable(),
  ...osf('documentId versionId jobId'),
  expectedVersionId: ns.optional(),
  issues: a(knowledgeFaqImportIssueSchema).default([]),
});
export type KnowledgeFaqImportResult = z.infer<typeof knowledgeFaqImportResultSchema>;
export const knowledgeFaqImportCountsSchema = o(
  nnf('total success failed partialFailed skipped added merged'),
);
export const knowledgeFaqImportResponseSchema = o({
  ...bf('dryRun committed'),
  mode: knowledgeFaqImportModeSchema,
  importBatchId: ns,
  counts: knowledgeFaqImportCountsSchema,
  results: a(knowledgeFaqImportResultSchema),
});
export type KnowledgeFaqImportResponse = z.infer<typeof knowledgeFaqImportResponseSchema>;
export const knowledgeFaqHitSchema = o({
  answers: a(s).min(1),
  answerStrategy: knowledgeFaqAnswerStrategySchema,
  isRecommended: b,
  matchedQuestion: s,
  questionKind: en(['standard', 'similar']),
});
export type KnowledgeFaqHit = z.infer<typeof knowledgeFaqHitSchema>;

const imgName = rs
  .max(255)
  .refine((v) => v !== '.' && v !== '..' && !/[\\/]/.test(v), '图片名必须是单段文件名');
export const knowledgeImageRefSchema = o({ name: imgName, mimeType: rs, page: pi.nullable() });
export type KnowledgeImageRef = z.infer<typeof knowledgeImageRefSchema>;
export const knowledgeImageChunkMetadataSchema = o({
  image: knowledgeImageRefSchema,
  imageRole: en(['ocr', 'caption', 'vector']),
});

export const knowledgeImageProcessingSchema = o({
  enabled: bF,
  model: h.trimmedStr(200).nullable().default(null),
  ocrEnabled: bT,
  captionEnabled: bT,
  descriptionLanguage: h.trimmedStr(35).default('zh-CN'),
  customInstructions: s.max(2000).default(''),
  imageVectorEnabled: bF,
  imageVectorMinScore: n.min(-1).max(1).default(0.3),
})
  .refine((v) => !v.enabled || (v.model !== null && (v.ocrEnabled || v.captionEnabled)), {
    message: '开启图片处理需要视觉模型，且 OCR 与描述至少开启一个',
    path: ['enabled'],
  })
  .refine((v) => !v.imageVectorEnabled || v.enabled, {
    message: '图片向量依赖图片处理开启',
    path: ['imageVectorEnabled'],
  });
export type KnowledgeImageProcessing = z.infer<typeof knowledgeImageProcessingSchema>;
export const knowledgeImageProcessingPatchSchema = h.patchSchema(knowledgeImageProcessingSchema);
export type KnowledgeImageProcessingPatch = z.infer<typeof knowledgeImageProcessingPatchSchema>;

export const knowledgeBaseSettingsSchema = o({
  chunkTokens: i.min(200).max(4000),
  chunkOverlap: i.min(0).max(1000),
  wikiAutoUpdate: b,
  autoSummary: b.optional(),
  autoTag: b.optional(),
  imageProcessing: knowledgeImageProcessingSchema.prefault({}),
});
export type KnowledgeBaseSettings = z.infer<typeof knowledgeBaseSettingsSchema>;
export const knowledgeBaseStatusSchema = en(['active', 'disabled']);
export type KnowledgeBaseStatus = z.infer<typeof knowledgeBaseStatusSchema>;
export const knowledgeEmbeddingProtocolSchema = en(['openai', 'cohere_v2']);
export type KnowledgeEmbeddingProtocol = z.infer<typeof knowledgeEmbeddingProtocolSchema>;
export const supportsKnowledgeImageVectors = (p: {
  protocol?: string | null | undefined;
  model?: string | null | undefined;
  supportsImageInput?: boolean | null | undefined;
}) =>
  p.protocol === knowledgeEmbeddingProtocolSchema.enum.cohere_v2 &&
  p.model === 'embed-v4.0' &&
  p.supportsImageInput === true;

export const knowledgeBaseInputSchema = o({
  slug: h.slugSchema,
  name: h.trimmedStr(120),
  description: s.max(500).default(''),
});
export const knowledgeBaseSchema = knowledgeBaseInputSchema.extend({
  ...h.entityMeta,
  ...sf('serverId embeddingProfileId'),
  ...nsf('rerankProfileId asrProfileId'),
  status: knowledgeBaseStatusSchema,
  settings: knowledgeBaseSettingsSchema,
});
export type KnowledgeBase = z.infer<typeof knowledgeBaseSchema>;
export const knowledgeModelProfileKindSchema = en(['embedding', 'rerank', 'asr']);
export type KnowledgeModelProfileKind = z.infer<typeof knowledgeModelProfileKindSchema>;
export const knowledgeModelProfileSelectionSchema = o({
  ...sf('id name'),
  kind: knowledgeModelProfileKindSchema,
  ...bf('enabled supportsImageVectors'),
});
export type KnowledgeModelProfileSelection = z.infer<typeof knowledgeModelProfileSelectionSchema>;

const docStatuses = ['pending', 'processing', 'ready', 'failed', 'disabled'] as const;
export const knowledgeDocumentStatusSchema = en(docStatuses);
export type KnowledgeDocumentStatus = z.infer<typeof knowledgeDocumentStatusSchema>;
export const knowledgeContentKindSchema = en(['document', 'faq', 'wiki']);
export const knowledgeDisabledReasonSchema = en(['manual', 'source', 'range', 'remote']);

export const knowledgeLocatorSchema = o({
  ...optf('pageFrom pageTo lineFrom lineTo', pi),
  ...optf('startOffset endOffset', nn),
  headingPath: sl.optional(),
  ...osf('sheet cellRange parserRef'),
  ...optf('timeFromMs timeToMs', nni),
  bbox: o(h.nf('left top right bottom')).optional(),
})
  .refine((v) => (v.timeFromMs === undefined) === (v.timeToMs === undefined), {
    message: '时码必须成对出现',
    path: ['timeToMs'],
  })
  .refine(
    (v) => v.timeFromMs === undefined || v.timeToMs === undefined || v.timeToMs >= v.timeFromMs,
    { message: '时码结束不能早于开始', path: ['timeToMs'] },
  );
export type KnowledgeLocator = z.infer<typeof knowledgeLocatorSchema>;

export const knowledgeAudioSegmentSchema = o({
  ...nnf('startOffset endOffset timeFromMs timeToMs'),
})
  .refine((v) => v.endOffset >= v.startOffset, {
    message: '偏移结束不能早于开始',
    path: ['endOffset'],
  })
  .refine((v) => v.timeToMs >= v.timeFromMs, {
    message: '时码结束不能早于开始',
    path: ['timeToMs'],
  });
export const knowledgeAudioMetadataSchema = o({
  protocol: lit('openai_transcriptions'),
  ...rsf('profileName model'),
  durationMs: nni.nullable(),
  segments: a(knowledgeAudioSegmentSchema),
});
export type KnowledgeAudioMetadata = z.infer<typeof knowledgeAudioMetadataSchema>;

const summaryStatuses = ['none', 'pending', 'generating', 'ready', 'failed'] as const;
export const knowledgeDocumentSummaryStatusSchema = en(summaryStatuses);
export type KnowledgeDocumentSummaryStatus = z.infer<typeof knowledgeDocumentSummaryStatusSchema>;
export const knowledgeDocumentSchema = o({
  ...h.entityMeta,
  ...sf('baseId title mimeType'),
  ...nsf('folderId sourceUrl sourcePath currentVersionId lastSyncedAt'),
  sourceType: knowledgeSourceTypeSchema,
  sizeBytes: i,
  status: knowledgeDocumentStatusSchema,
  contentKind: knowledgeContentKindSchema.default('document'),
  disabledReason: knowledgeDisabledReasonSchema.nullable().default(null),
  ...ns0f('sourceConnectionId summary summaryGeneratedAt summaryError'),
  summaryStatus: knowledgeDocumentSummaryStatusSchema.default('none'),
  tags: sl,
});
export type KnowledgeDocument = z.infer<typeof knowledgeDocumentSchema>;

export const knowledgeVersionOriginSchema = en(['source', 'manual', 'faq', 'wiki']);
export const knowledgeParseStatusSchema = en(['parsed', 'parse_failed']);
export type KnowledgeParseStatus = z.infer<typeof knowledgeParseStatusSchema>;
export const knowledgeDocumentVersionSchema = o({
  ...sf('id documentId originalFilename mimeType createdAt'),
  ...nsf('parentVersionId sourceRevision'),
  ...h.intf('version sizeBytes'),
  origin: knowledgeVersionOriginSchema,
  metadata: jr.default({}),
  faq: knowledgeFaqSchema.nullable().default(null),
  parseStatus: knowledgeParseStatusSchema,
  isCurrent: b,
});
export type KnowledgeDocumentVersion = z.infer<typeof knowledgeDocumentVersionSchema>;

export const knowledgeChunkKindSchema = en(['text', 'table', 'image']);
export const knowledgeChunkIndexRoleSchema = en(['leaf', 'parent']);
export const knowledgeChunkSchema = o({
  ...sf('id documentId versionId content'),
  ordinal: i,
  parentOrdinal: i.nullable().default(null),
  indexRole: knowledgeChunkIndexRoleSchema.default('leaf'),
  kind: knowledgeChunkKindSchema,
  heading: ns,
  ...bf('enabled editedByUser'),
  ...nullf('pageFrom pageTo', i),
  locator: knowledgeLocatorSchema.nullable().default(null),
  metadata: jr.default({}),
});
export type KnowledgeChunk = z.infer<typeof knowledgeChunkSchema>;

export const knowledgeTargetKindSchema = en(['document', 'faq', 'wiki']);
export const knowledgeTargetSchema = o({
  kind: d(knowledgeTargetKindSchema, 'Target kind.'),
  id: d(s, 'Target ID.'),
});
export type KnowledgeTarget = z.infer<typeof knowledgeTargetSchema>;
export const knowledgeSearchScoresSchema = o({ ...h.nmf('keyword vector rerank'), rrf: n });
export type KnowledgeSearchScores = z.infer<typeof knowledgeSearchScoresSchema>;

const kindsField = (text: string) =>
  d(a(knowledgeTargetKindSchema).min(1).default(['document', 'faq', 'wiki']), text);
const simScore = (fallback: number) => n.min(-1).max(1).default(fallback);
export const knowledgeSearchQuerySchema = o({
  q: d(h.trimmedStr(500), 'Search query text.'),
  kinds: kindsField('Source kinds to search; omit to include document, FAQ and wiki.'),
  folders: d(sl0, 'Restrict the search to these folders.'),
  tags: d(sl0, 'Return only entries carrying these tags.'),
  limit: d(i.min(1).max(50).default(10), 'Maximum number of hits (default 10).'),
  rerank: d(bT, 'Reorder hits with the rerank model (default true).'),
  minVectorScore: d(
    simScore(0.3),
    'Minimum similarity for text-vector recall; keyword hits and the image-vector path are unaffected (default 0.3).',
  ),
  diagnostics: d(bF, 'Include retrieval diagnostics; management REST only.'),
  onlyRecommended: d(
    bF,
    'Keep only recommended FAQ entries; documents and wiki pages are unaffected.',
  ),
  faqPriority: d(
    bF,
    'Place FAQ hits before other results and enable directAnswer when retrieval is not degraded (default false).',
  ),
  faqDirectAnswerThreshold: d(
    simScore(0.9),
    'Raw-question cosine threshold for directAnswer; requires faqPriority=true and non-degraded retrieval (default 0.9).',
  ),
});
export type KnowledgeSearchQuery = z.infer<typeof knowledgeSearchQuerySchema>;

export const knowledgeSearchHitSchema = o({
  ...sf('chunkId documentId versionId targetVersionId title quote'),
  ...nsf('heading sourceUrl'),
  target: knowledgeTargetSchema,
  ...nullf('pageFrom pageTo', i),
  locator: knowledgeLocatorSchema.nullable().default(null),
  parentContent: ns0,
  score: n,
  scoreKind: en(['rrf', 'rerank']).default('rrf'),
  scores: knowledgeSearchScoresSchema,
  image: knowledgeImageRefSchema.nullable().default(null),
  faq: knowledgeFaqHitSchema.nullable().default(null),
});
export type KnowledgeSearchHit = z.infer<typeof knowledgeSearchHitSchema>;
export const knowledgeSearchWarningSchema = o({
  code: en(['embedding_unavailable', 'rerank_unavailable', 'wiki_index_pending']),
  message: s,
});
export type KnowledgeSearchWarning = z.infer<typeof knowledgeSearchWarningSchema>;
export const knowledgeSearchDiagnosticsSchema = o({
  paths: o(h.intf('keyword vector imageVector')),
  ...h.intf('fused returned'),
  rerank: en(['off', 'applied', 'unavailable']),
  elapsedMs: n,
  candidates: a(o({ chunkId: s, scores: knowledgeSearchScoresSchema })),
});
export type KnowledgeSearchDiagnostics = z.infer<typeof knowledgeSearchDiagnosticsSchema>;

export const knowledgeWikiPageStatusSchema = en(['draft', 'published', 'stale', 'failed']);
export type KnowledgeWikiPageStatus = z.infer<typeof knowledgeWikiPageStatusSchema>;
export const knowledgeWikiGeneratedBySchema = en(['sdk', 'manual']);
export type KnowledgeWikiGeneratedBy = z.infer<typeof knowledgeWikiGeneratedBySchema>;
export const knowledgeWikiLinkSchema = o(nsf('targetPageId anchor'));
export const knowledgeWikiLinksResultSchema = o({
  outgoing: a(knowledgeWikiLinkSchema),
  incoming: a(o({ sourcePageId: s, anchor: ns })),
});
export type KnowledgeWikiLinksResult = z.infer<typeof knowledgeWikiLinksResultSchema>;
export const knowledgeWikiGraphNodeSchema = o(sf('id slug title'));
export const knowledgeWikiGraphEdgeSchema = o(sf('from to'));
const [wgNode, wgEdge] = [knowledgeWikiGraphNodeSchema, knowledgeWikiGraphEdgeSchema];
export const knowledgeWikiGraphSchema = o({ nodes: a(wgNode), edges: a(wgEdge), truncated: b });
export type KnowledgeWikiGraph = z.infer<typeof knowledgeWikiGraphSchema>;
export const knowledgeWikiVersionDiffSchema = o({
  ...sf('fromVersionId toVersionId'),
  addedLines: sl,
  removedLines: sl,
  addedSourceChunkIds: sl,
  removedSourceChunkIds: sl,
});
export type KnowledgeWikiVersionDiff = z.infer<typeof knowledgeWikiVersionDiffSchema>;

export const knowledgeReadImageInputSchema = o({
  chunkId: d(rs, 'Image chunk ID from a prior knowledge_search hit.'),
  format: d(
    en(['description', 'image']).default('description'),
    'description (default) returns text; image returns the original image.',
  ),
});
export const knowledgeReadImageResultSchema = o({ hit: knowledgeSearchHitSchema, description: s });
export type KnowledgeReadImageInput = z.infer<typeof knowledgeReadImageInputSchema>;
export type KnowledgeReadImageResult = z.infer<typeof knowledgeReadImageResultSchema>;
export const knowledgeSearchDirectAnswerSchema = o({
  target: knowledgeTargetSchema,
  versionId: s,
  answers: a(s).min(1),
  vectorScore: n,
});
export type KnowledgeSearchDirectAnswer = z.infer<typeof knowledgeSearchDirectAnswerSchema>;
export const knowledgeSearchResultSchema = o({
  hits: a(knowledgeSearchHitSchema),
  degraded: bF,
  warnings: a(knowledgeSearchWarningSchema).default([]),
  diagnostics: knowledgeSearchDiagnosticsSchema.optional(),
  directAnswer: knowledgeSearchDirectAnswerSchema.nullable().default(null),
});
export type KnowledgeSearchResult = z.infer<typeof knowledgeSearchResultSchema>;

export const knowledgeReadInputSchema = o({
  target: d(
    knowledgeTargetSchema,
    'Target to read; kind is document, faq or wiki and id comes from search/list results.',
  ),
  versionId: d(
    os,
    'Must equal the current effective version, otherwise VERSION_NOT_CURRENT is returned; omit to read the current effective version.',
  ),
  offset: d(nn.default(0), 'Start position (Unicode code-point index).'),
  limit: d(pi.max(20_000).default(10_000), 'Maximum characters to return.'),
});
export type KnowledgeReadInput = z.infer<typeof knowledgeReadInputSchema>;
export const knowledgeReadResultSchema = o({
  target: knowledgeTargetSchema,
  ...sf('versionId title markdown'),
  sourceUrl: ns,
  offset: nn,
  nextOffset: nn.nullable(),
  totalCharacters: nn,
  citations: a(knowledgeSearchHitSchema),
});
export type KnowledgeReadResult = z.infer<typeof knowledgeReadResultSchema>;
export const knowledgeListInputSchema = o({
  kinds: kindsField('Source kinds to list; omit to include document, FAQ and wiki.'),
  cursor: d(os, 'Cursor from the previous page; omit for the first page.'),
  limit: d(i.min(1).max(50).default(20), 'Maximum items per page.'),
});
export type KnowledgeListInput = z.infer<typeof knowledgeListInputSchema>;
export const knowledgeListResultSchema = h.cursorPageSchema(
  o({ target: knowledgeTargetSchema, ...sf('versionId title updatedAt'), folderId: ns, tags: sl }),
);
export type KnowledgeListResult = z.infer<typeof knowledgeListResultSchema>;
