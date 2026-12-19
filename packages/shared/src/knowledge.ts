import { z } from 'zod';

import { businessIdSchema } from './access.js';
import { cronSchema, cursorPageSchema, pageQuerySchema, slugSchema } from './base.js';
import { typeIdSchema } from './id.js';
import { DEFAULT_JOB_RETENTION } from './run-stream.js';
import * as Z from './z.js';

const { T, E, F, arr, b, du, i, lit, n, ne, nnInt, obj, patchOf, s, sa, sn, srec, tne } = Z;
type Inf<T extends z.ZodType> = Z.Inf<T>;

export const KNOWLEDGE_JOBS_QUEUE = 'knowledge-jobs';
export const KNOWLEDGE_SYNC_TRIGGERS_QUEUE = 'knowledge-sync-triggers';
export type KnowledgeJobQueuePayload = { jobId: string };
export type KnowledgeSyncTriggerPayload = { sourceId: string };
export const KNOWLEDGE_CANCEL_PAYLOAD = '1';
export const knowledgeCancelKey = (jobId: string): string => `knowledge:${jobId}:cancel`;
export const knowledgeEnqueueOptions = (jobId: string) => ({
  jobId,
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 5_000 },
  ...DEFAULT_JOB_RETENTION,
});
export const KNOWLEDGE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const KNOWLEDGE_IMAGE_MAX_PIXELS = 25_000_000;
export const KNOWLEDGE_DOCUMENT_MAX_BYTES = 32 * 1024 * 1024;
export const KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS = 300;
export const KNOWLEDGE_EMBEDDING_DIMENSIONS = 1024 as const;

const knowledgeImageRefSchema = T('mimeType:ne,page:pin', {
  name: ne
    .max(255)
    .refine((v) => v !== '.' && v !== '..' && !v.includes('/') && !v.includes('\\'), '图片名必须是单段文件名'),
});
export const knowledgeImageChunkMetadataSchema = T('imageRole:e:ocr|caption|vector', {
  image: knowledgeImageRefSchema,
});

const imgProcBase = T(
  'enabled:b0,model:tnen0:200,ocrEnabled:b1,captionEnabled:b1,customInstructions:d:2000,imageVectorEnabled:b0,descriptionLanguage:td:35=zh-CN,imageVectorMinScore:nd:-1..1=0.3',
);
export const knowledgeImageProcessingSchema = imgProcBase
  .refine((v) => !v.enabled || (v.model !== null && (v.ocrEnabled || v.captionEnabled)), {
    message: '开启图片处理需要视觉模型，且 OCR 与描述至少开启一个',
    path: ['enabled'],
  })
  .refine((v) => !v.imageVectorEnabled || v.enabled, {
    message: '图片向量依赖图片处理开启',
    path: ['imageVectorEnabled'],
  });
export type KnowledgeImageProcessing = Inf<typeof knowledgeImageProcessingSchema>;
export const knowledgeImageProcessingPatchSchema = patchOf(imgProcBase);

export const knowledgeRetrievalDefaultsSchema = T(
  'rerank:bo,topK:io:1..50,rrfK:io:1..500,minVectorScore:no:-1..1,onlyRecommended:bo,faqPriority:bo,faqDirectAnswerThreshold:no:-1..1,imageVectorMinScore:no:-1..1',
  { kinds: arr(E('document,faq,wiki')).min(1).optional() },
);
export type KnowledgeRetrievalDefaults = Inf<typeof knowledgeRetrievalDefaultsSchema>;

export const knowledgeBaseProfileSchema = T('gist:s:2000,updatedAt,origin:e:auto|manual', {
  topics: arr(tne.max(100)).max(20),
  sampleQuestions: arr(tne.max(300)).max(20),
});
export type KnowledgeBaseProfile = Inf<typeof knowledgeBaseProfileSchema>;

export const knowledgeChunkStrategySchema = E('auto,heading,heuristic,recursive');
export type KnowledgeChunkStrategy = Inf<typeof knowledgeChunkStrategySchema>;
export const knowledgeChunkSeparatorsSchema = arr(ne.max(32)).min(1).max(8);

export const knowledgeBaseSettingsSchema = T(
  'wikiAutoUpdate:b,autoSummary:bo,autoTag:bo,autoQuestions:bo,questionCount:io:1..5,summaryModel:tneno:200,visionModel:tneno:200,chunkTokens:i:200..4000,chunkOverlap:i:0..1000,parentChildEnabled:bo,parentChunkTokens:io:512..4096',
  {
    chunkStrategy: knowledgeChunkStrategySchema.optional(),
    chunkSeparators: knowledgeChunkSeparatorsSchema.optional(),
    imageProcessing: knowledgeImageProcessingSchema.default(imgProcBase.parse({})),
    retrievalDefaults: knowledgeRetrievalDefaultsSchema.optional(),
    profile: knowledgeBaseProfileSchema.optional(),
  },
);
export type KnowledgeBaseSettings = Inf<typeof knowledgeBaseSettingsSchema>;

export const knowledgeChunkPreviewInputSchema = T(
  'sample:tne:20000,chunkTokens:io:200..4000,chunkOverlap:io:0..1000,parentChildEnabled:bo,parentChunkTokens:io:512..4096',
  {
    chunkStrategy: knowledgeChunkStrategySchema.optional(),
    chunkSeparators: knowledgeChunkSeparatorsSchema.optional(),
  },
);
export type KnowledgeChunkPreviewInput = Inf<typeof knowledgeChunkPreviewInputSchema>;

export const knowledgeChunkPreviewItemSchema = T(
  'index:i,length:i,heading,content,estimatedTokens:nio,parentOrdinal:ino,indexRole:e?:leaf|parent',
);
export const knowledgeChunkPreviewResultSchema = T(
  'truncated:b,totalChunks:ni0,parentCount:ni0,avgTokens:ni0,minTokens:ni0,maxTokens:ni0',
  {
    strategyUsed: knowledgeChunkStrategySchema.default('auto'),
    chunks: arr(knowledgeChunkPreviewItemSchema),
    stats: T('count:i,avgChars:i,minChars:i,maxChars:i'),
  },
);
export type KnowledgeChunkPreviewResult = Inf<typeof knowledgeChunkPreviewResultSchema>;
export const knowledgeBaseStatusSchema = E('active,disabled');
export type KnowledgeBaseStatus = Inf<typeof knowledgeBaseStatusSchema>;
export const knowledgeEmbeddingProtocolSchema = E('openai,cohere_v2');
export type KnowledgeEmbeddingProtocol = Inf<typeof knowledgeEmbeddingProtocolSchema>;
export const supportsKnowledgeImageVectors = (p: {
  protocol?: string | null | undefined;
  model?: string | null | undefined;
  supportsImageInput?: boolean | null | undefined;
}): boolean =>
  p.protocol === knowledgeEmbeddingProtocolSchema.enum.cohere_v2 &&
  p.model === 'embed-v4.0' &&
  p.supportsImageInput === true;

export const knowledgeBaseStatsSchema = T('documentCount:ni0,faqCount:ni0,wikiPageCount:ni0,activeJobCount:ni0');
export type KnowledgeBaseStats = Inf<typeof knowledgeBaseStatsSchema>;
export const knowledgeBaseInputSchema = T('name:tne:120,description:d:500', { slug: slugSchema });
export const knowledgeBaseSchema = knowledgeBaseInputSchema.extend({
  ...T('id,createdAt,updatedAt,serverId,embeddingProfileId,rerankProfileId:sn,asrProfileId:sn,status:e:active|disabled')
    .shape,
  ...knowledgeBaseStatsSchema.shape,
  settings: knowledgeBaseSettingsSchema,
});
export type KnowledgeBase = Inf<typeof knowledgeBaseSchema>;
export const knowledgeModelProfileKindSchema = E('embedding,rerank,asr');
export type KnowledgeModelProfileKind = Inf<typeof knowledgeModelProfileKindSchema>;
export const knowledgeModelProfileSelectionSchema = T(
  'id,name,enabled:b,supportsImageVectors:b,kind:e:embedding|rerank|asr',
);

export const knowledgeSourceTypeSchema = E(
  'upload,url,feishu_wiki,feishu_drive,gitlab,github,feed,manual,lark_wiki,lark_drive,notion,confluence,yuque,dingtalk,ima,seafile,nextcloud,wecom_drive',
);
type KnowledgeSourceType = Inf<typeof knowledgeSourceTypeSchema>;
export const knowledgeSourceConfigTypeSchema = knowledgeSourceTypeSchema.exclude(['upload', 'url', 'manual']);
export const knowledgeSourceStatusSchema = E('active,paused,auth_error,disabled');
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
  wecom_drive: 128,
} as const satisfies Partial<Record<KnowledgeSourceType, number>>;

export const knowledgeDocumentStatusSchema = E('pending,processing,ready,failed,disabled');
export const knowledgeContentKindSchema = E('document,faq,wiki');
export const knowledgeDisabledReasonSchema = E('manual,source,range,remote');
export const SUMMARY_DOCUMENT_DISABLED_MESSAGE = '文档已停用，不能生成摘要';
export const SUMMARY_DOCUMENT_NO_VERSION_MESSAGE = '文档还没有可用版本，不能生成摘要';
export const SUMMARY_CANCELLED_MESSAGE = '摘要生成已取消';
export const TAGGING_DOCUMENT_DISABLED_MESSAGE = '文档已停用，不能生成标签';
export const TAGGING_DOCUMENT_NO_VERSION_MESSAGE = '文档还没有可用版本，不能生成标签';
export const DOCUMENT_UNREADABLE_MESSAGE = '文档当前不可读（来源未授权或不在范围）';
export const DOCUMENT_NO_CONTENT_MESSAGE = '文档当前版本没有可用正文';
export const DOCUMENT_JOB_IN_PROGRESS_MESSAGE = '文档有正在进行的处理任务，请稍后重试';
export const FAQ_ANSWER_REQUIRED_MESSAGE = '至少需要一条非空答案';

export const knowledgeLocatorSchema = T(
  'headingPath:sao,sheet:so,cellRange:so,parserRef:so,pageFrom:pio,pageTo:pio,lineFrom:pio,lineTo:pio,startOffset:nio,endOffset:nio,timeFromMs:sfo,timeToMs:sfo',
  { bbox: T('left:n,top:n,right:n,bottom:n').optional() },
)
  .refine((v) => (v.timeFromMs === undefined) === (v.timeToMs === undefined), {
    message: '时码必须成对出现',
    path: ['timeToMs'],
  })
  .refine((v) => v.timeFromMs === undefined || v.timeToMs === undefined || v.timeToMs >= v.timeFromMs, {
    message: '时码结束不能早于开始',
    path: ['timeToMs'],
  });
export type KnowledgeLocator = Inf<typeof knowledgeLocatorSchema>;

export const knowledgeAudioMetadataSchema = T(
  'protocol:l:openai_transcriptions,profileName:ne,model:ne,durationMs:sfn',
  {
    segments: arr(
      T('startOffset:sf,endOffset:sf,timeFromMs:sf,timeToMs:sf')
        .refine((v) => v.endOffset >= v.startOffset, { message: '偏移结束不能早于开始', path: ['endOffset'] })
        .refine((v) => v.timeToMs >= v.timeFromMs, { message: '时码结束不能早于开始', path: ['timeToMs'] }),
    ),
  },
);
export type KnowledgeAudioMetadata = Inf<typeof knowledgeAudioMetadataSchema>;

export const knowledgeFaqAnswerStrategySchema = E('all,random');
export const knowledgeFaqSchema = T('question:tne:500,isRecommended:b1,answerStrategy:e=all:all|random', {
  ...F('similarQuestions,negativeQuestions', arr(tne.max(500)).max(50).default([])),
  answers: arr(s.max(20_000))
    .min(1)
    .refine((a) => a.some((x) => x.trim().length > 0), { message: FAQ_ANSWER_REQUIRED_MESSAGE }),
});
export type KnowledgeFaq = Inf<typeof knowledgeFaqSchema>;
export const knowledgeFaqInputSchema = T(
  'question,similarQuestions:sa0,negativeQuestions:sa0,answers:sa,answerStrategy:so,isRecommended:bo',
);
const faqTransferEntrySchema = knowledgeFaqSchema.extend({ enabled: b.default(true) });
export type KnowledgeFaqTransferEntry = Inf<typeof faqTransferEntrySchema>;
export const knowledgeFaqTransferDocumentSchema = obj({ items: arr(faqTransferEntrySchema) });
const faqImportModeSchema = E('append,replace');
export type KnowledgeFaqImportMode = Inf<typeof faqImportModeSchema>;
export const knowledgeFaqImportInputSchema = T(
  'format:e:json|csv|xlsx,content:ne,dryRun:b0,mode:e=append:append|replace',
);
export type KnowledgeFaqImportInput = Inf<typeof knowledgeFaqImportInputSchema>;
const faqImportStateSchema = T('documentId,currentVersionId:sn,latestDraftVersionId:sn,updatedAt');
export type KnowledgeFaqImportState = Inf<typeof faqImportStateSchema>;
export const knowledgeFaqImportMetadataSchema = T('batchId,enabled:b,expectedVersionId:sn,mode:e:append|replace', {
  replaceTargets: arr(faqImportStateSchema).optional(),
});
export type KnowledgeFaqImportMetadata = Inf<typeof knowledgeFaqImportMetadataSchema>;
export const knowledgeFaqImportIssueSchema = T('field,code,message');
export type KnowledgeFaqImportIssue = Inf<typeof knowledgeFaqImportIssueSchema>;
export const knowledgeFaqImportResultSchema = T(
  'row:pi,status:e:success|failed|partial_failed|skipped,operation:e!:add|merge|skip,documentId:so,versionId:so,expectedVersionId:sno,jobId:so',
  { issues: arr(knowledgeFaqImportIssueSchema).default([]) },
);
export type KnowledgeFaqImportResult = Inf<typeof knowledgeFaqImportResultSchema>;
export const knowledgeFaqImportResponseSchema = T('dryRun:b,committed:b,importBatchId:sn,mode:e:append|replace', {
  counts: T('total:ni,success:ni,failed:ni,partialFailed:ni,skipped:ni,added:ni,merged:ni'),
  results: arr(knowledgeFaqImportResultSchema),
});
export type KnowledgeFaqImportResponse = Inf<typeof knowledgeFaqImportResponseSchema>;

export const knowledgeDocumentSummaryStatusSchema = E('none,pending,generating,ready,failed');
export type KnowledgeDocumentSummaryStatus = Inf<typeof knowledgeDocumentSummaryStatusSchema>;
export const knowledgeDocumentMetadataSchema = z
  .record(s.min(1).max(64), s.max(500))
  .refine((v) => Object.keys(v).length <= 32, '自定义元数据最多支持 32 个键');
export type KnowledgeDocumentMetadata = Inf<typeof knowledgeDocumentMetadataSchema>;
export const knowledgeProcessOverridesSchema = T(
  'chunkTokens:io:200..4000,chunkOverlap:io:0..1000,parentChildEnabled:bo,parentChunkTokens:io:512..4096,autoSummary:bo,autoTag:bo,autoQuestions:bo,forceDocling:bo',
  {
    chunkStrategy: knowledgeChunkStrategySchema.optional(),
    chunkSeparators: knowledgeChunkSeparatorsSchema.optional(),
  },
);
export type KnowledgeProcessOverrides = Inf<typeof knowledgeProcessOverridesSchema>;
export const knowledgeDocumentSchema = T(
  'id,createdAt,updatedAt,baseId,folderId:sn,title,sourceUrl:sn,sourcePath:sn,mimeType,sizeBytes:i,chunkCount:ni0,sourceConnectionId:sn0,currentVersionId:sn,summary:sn0,summaryGeneratedAt:sn0,summaryError:sn0,tags:sa,lastSyncedAt:sn,status:e:pending|processing|ready|failed|disabled,contentKind:e=document:document|faq|wiki,disabledReason:e!0:manual|source|range|remote,summaryStatus:e=none:none|pending|generating|ready|failed',
  {
    sourceType: knowledgeSourceTypeSchema,
    customMetadata: knowledgeDocumentMetadataSchema.default({}),
  },
);
export type KnowledgeDocument = Inf<typeof knowledgeDocumentSchema>;
export const knowledgeVersionOriginSchema = E('source,manual,faq,wiki');
export const knowledgeParseStatusSchema = E('parsed,parse_failed');
export const knowledgeDocumentVersionSchema = T(
  'id,documentId,version:i,parentVersionId:sn,metadata:r0,sourceRevision:sn,originalFilename,mimeType,sizeBytes:i,isCurrent:b,createdAt,origin:e:source|manual|faq|wiki,parseStatus:e:parsed|parse_failed',
  { faq: knowledgeFaqSchema.nullable().default(null) },
);
export type KnowledgeDocumentVersion = Inf<typeof knowledgeDocumentVersionSchema>;
export const knowledgeChunkKindSchema = E('text,table,image');
export const knowledgeChunkIndexRoleSchema = E('leaf,parent');
export const knowledgeChunkSchema = T(
  'id,documentId,versionId,ordinal:i,parentOrdinal:in0,parentContent:sno,heading:sn,content,enabled:b,editedByUser:b,pageFrom:in,pageTo:in,metadata:r0,generatedQuestions:sa0,indexRole:e=leaf:leaf|parent,kind:e:text|table|image',
  { locator: knowledgeLocatorSchema.nullable().default(null) },
);
export type KnowledgeChunk = Inf<typeof knowledgeChunkSchema>;

export const knowledgeTargetKindSchema = E('document,faq,wiki');
export const knowledgeTargetSchema = obj({
  kind: knowledgeTargetKindSchema.describe('Target kind.'),
  id: s.describe('Target ID.'),
});
export type KnowledgeTarget = Inf<typeof knowledgeTargetSchema>;
const searchScoresSchema = T('keyword:nn,vector:nn,rrf:n,rerank:nn');
export type KnowledgeSearchScores = Inf<typeof searchScoresSchema>;
export const knowledgeSearchQuerySchema = obj({
  q: tne.max(500).describe('Search query text.'),
  kinds: arr(knowledgeTargetKindSchema)
    .min(1)
    .default(['document', 'faq', 'wiki'])
    .describe('Source kinds to search; omit to include document, FAQ and wiki.'),
  folders: sa.default([]).describe('Restrict the search to these folders.'),
  tags: sa.default([]).describe('Return only entries carrying these tags.'),
  limit: i.min(1).max(50).default(10).describe('Maximum number of hits (default 10).'),
  rerank: b.default(true).describe('Reorder hits with the rerank model (default true).'),
  minVectorScore: n
    .min(-1)
    .max(1)
    .default(0.3)
    .describe(
      'Minimum similarity for text-vector recall; keyword hits and the image-vector path are unaffected (default 0.3).',
    ),
  diagnostics: b.default(false).describe('Include retrieval diagnostics; management REST only.'),
  onlyRecommended: b
    .default(false)
    .describe('Keep only recommended FAQ entries; documents and wiki pages are unaffected.'),
  faqPriority: b
    .default(false)
    .describe(
      'Place FAQ hits before other results and enable directAnswer when retrieval is not degraded (default false).',
    ),
  faqDirectAnswerThreshold: n
    .min(-1)
    .max(1)
    .default(0.9)
    .describe(
      'Raw-question cosine threshold for directAnswer; requires faqPriority=true and non-degraded retrieval (default 0.9).',
    ),
});
export type KnowledgeSearchQuery = Inf<typeof knowledgeSearchQuerySchema>;
const faqHitSchema = T('isRecommended:b,matchedQuestion,questionKind:e:standard|similar,answerStrategy:e:all|random', {
  answers: sa.min(1),
});
export const knowledgeSearchHitSchema = T(
  'chunkId,documentId,versionId,targetVersionId,title,heading:sn,quote,pageFrom:in,pageTo:in,parentContent:sn0,sourceUrl:sn,score:n,scoreKind:e=rrf:rrf|rerank',
  {
    target: knowledgeTargetSchema,
    locator: knowledgeLocatorSchema.nullable().default(null),
    scores: searchScoresSchema,
    image: knowledgeImageRefSchema.nullable().default(null),
    faq: faqHitSchema.nullable().default(null),
  },
);
export type KnowledgeSearchHit = Inf<typeof knowledgeSearchHitSchema>;
export const knowledgeSearchWarningSchema = T(
  'code:e:embedding_unavailable|rerank_unavailable|wiki_index_pending,message',
);
export type KnowledgeSearchWarning = Inf<typeof knowledgeSearchWarningSchema>;
const searchDiagnosticsSchema = T('fused:i,returned:i,rerank:e:off|applied|unavailable,elapsedMs:n', {
  paths: T('keyword:i,vector:i,imageVector:i'),
  candidates: arr(obj({ chunkId: s, scores: searchScoresSchema })),
});
export type KnowledgeSearchDiagnostics = Inf<typeof searchDiagnosticsSchema>;

export const knowledgeJobTypeSchema = E(
  'ingest,reindex,sync,source_probe,wiki_generate,summary,tag_generate,question_generate,profile_generate,cleanup',
);
type KnowledgeJobType = Inf<typeof knowledgeJobTypeSchema>;
export const KNOWLEDGE_JOB_TIMEOUT_MS: Record<KnowledgeJobType, number> = {
  ingest: 30 * 60_000,
  sync: 30 * 60_000,
  reindex: 2 * 60 * 60_000,
  source_probe: 5 * 60_000,
  wiki_generate: 15 * 60_000,
  summary: 10 * 60_000,
  tag_generate: 5 * 60_000,
  question_generate: 10 * 60_000,
  profile_generate: 5 * 60_000,
  cleanup: 30 * 60_000,
};
export const knowledgeJobStatusSchema = E('queued,running,succeeded,failed,cancelled');
export const knowledgeBaseSummarySchema = T('documents:ni,faqs:ni,wikiPages:ni,sources:ni,folders:ni,tags:ni', {
  lastJob: T('id,type,createdAt,updatedAt,status:e:queued|running|succeeded|failed|cancelled').nullable(),
});
const probeResultSchema = T('ok:b', { checks: arr(T('rangeId,ok:b,code:so,message:so')) });
export type KnowledgeSourceProbeResult = Inf<typeof probeResultSchema>;
export const knowledgeJobSpanSchema = T(
  'stage:ne,startedAt,finishedAt:sn,durationMs:nn,detail:sno,error:sno,status:e:running|completed|failed|skipped',
);
export type KnowledgeJobSpan = Inf<typeof knowledgeJobSpanSchema>;
export const knowledgeJobSchema = T(
  'id,baseId:sn0,baseName:sn0,step:sn,progress:i,attempts:i,error:sn,documentId:sn,sourceId:sn,documentTitle:sn,sourceName:sn,createdAt,startedAt:sn,endedAt:sn,status:e:queued|running|succeeded|failed|cancelled',
  {
    type: knowledgeJobTypeSchema,
    result: probeResultSchema.nullable().default(null),
    spans: arr(knowledgeJobSpanSchema).default([]),
  },
);
export type KnowledgeJob = Inf<typeof knowledgeJobSchema>;
export const knowledgeSyncItemStatusSchema = E('failed,skipped');
export const knowledgeSyncItemSchema = T(
  'id,syncRunId,sourceId,rangeId:sn,documentId:sn,externalId,code,message:s:500,retryable:b,createdAt,status:e:failed|skipped',
);

export const knowledgeSourceRangeKindSchema = E(
  'wiki_space,wiki_node,drive_folder,gitlab_project,github_repo,feed,notion_page,notion_database,notion_data_source,confluence_space,confluence_page,yuque_repo,dingtalk_workspace,dingtalk_node,ima_kb,seafile_repo,nextcloud_path,wecom_drive_space,wecom_drive_folder',
);
export const knowledgeSourceRangeInputSchema = T('externalId:ne,ref:sn0,paths:sa0,enabled:b1', {
  kind: knowledgeSourceRangeKindSchema,
});
export const knowledgeSourceResourceItemSchema = T('externalId,name,hasChildren:b,parentId:sno,url:sno', {
  kind: knowledgeSourceRangeKindSchema,
});
export type KnowledgeSourceResourceItem = Inf<typeof knowledgeSourceResourceItemSchema>;
export const knowledgeSourceBrowseInputSchema = obj({
  type: knowledgeSourceTypeSchema,
  config: z.record(s, z.unknown()).optional(),
  secrets: srec.optional(),
  connectionId: typeIdSchema('knowledgeSource').optional(),
  parentId: s.max(256).optional(),
  cursor: s.max(512).optional(),
});
export type KnowledgeSourceBrowseInput = Inf<typeof knowledgeSourceBrowseInputSchema>;
export const knowledgeSourceBrowseResultSchema = T('supported:b,nextCursor:sn,message:sno', {
  items: arr(knowledgeSourceResourceItemSchema),
});
export type KnowledgeSourceBrowseResult = Inf<typeof knowledgeSourceBrowseResultSchema>;
const sourceBase = {
  name: tne.max(120),
  syncCron: cronSchema.nullable().default(null),
  ranges: arr(knowledgeSourceRangeInputSchema).min(1),
};
const feishuCfg = T('appId:ne,baseUrl:urlo,syncDeletions:b0');
const larkCfg = T('appId:ne,syncDeletions:b0');
const fixedCfg = T('syncDeletions:b0');
const confluenceCfg = du('authMode', [
  T('authMode:l:cloud_basic,baseUrl:url,email:email,syncDeletions:b0'),
  T('authMode:l:cloud_scoped,baseUrl:url,email:email,cloudId:ne,syncDeletions:b0'),
  T('authMode:l:dc_pat,baseUrl:url,syncDeletions:b0'),
]);
const srcEntry = <TType extends string, C extends z.ZodType, Sec extends z.ZodType>(
  type: TType,
  config: C,
  secrets: Sec,
) => obj({ ...sourceBase, type: lit(type), config, secrets });
export const knowledgeSourceInputSchema = du('type', [
  srcEntry('feishu_wiki', feishuCfg, T('appSecret:ne')),
  srcEntry('feishu_drive', feishuCfg, T('appSecret:ne')),
  srcEntry('gitlab', T('baseUrl:url,projectId:ne,ref:ne,syncDeletions:b0'), T('token:ne')),
  srcEntry('github', T('baseUrl:urlo,projectId:tne,ref:neo,syncDeletions:b0'), T('token:ne')),
  srcEntry('feed', T('url:urlo,syncDeletions:b0'), obj({})),
  srcEntry('lark_wiki', larkCfg, T('appSecret:ne')),
  srcEntry('lark_drive', larkCfg, T('appSecret:ne')),
  srcEntry('notion', fixedCfg, T('apiKey:ne')),
  srcEntry('confluence', confluenceCfg, z.union([T('apiToken:ne'), T('pat:ne')])),
  srcEntry('yuque', fixedCfg, T('apiToken:ne')),
  srcEntry('dingtalk', T('clientId:ne,operatorUnionId:ne,syncDeletions:b0'), T('clientSecret:ne')),
  srcEntry('ima', T('clientId:ne,syncDeletions:b0'), T('apiKey:ne')),
  srcEntry('seafile', T('baseUrl:url,syncDeletions:b0'), T('apiToken:ne')),
  srcEntry('nextcloud', T('baseUrl:url,username:ne,syncDeletions:b0'), T('appPassword:ne')),
  srcEntry('wecom_drive', T('corpId:ne,baseUrl:urlo,syncDeletions:b0'), T('corpSecret:ne')),
]);
export type KnowledgeSourceInput = Inf<typeof knowledgeSourceInputSchema>;

export const knowledgeWikiPageStatusSchema = E('draft,published,stale,failed');
export const knowledgeWikiGeneratedBySchema = E('sdk,manual');
export const knowledgeWikiLinksResultSchema = obj({
  outgoing: arr(T('targetPageId:sn,anchor:sn')),
  incoming: arr(T('sourcePageId,anchor:sn')),
});
export const knowledgeWikiGraphSchema = T('truncated:b', { nodes: arr(T('id,slug,title')), edges: arr(T('from,to')) });
export type KnowledgeWikiGraph = Inf<typeof knowledgeWikiGraphSchema>;
export const knowledgeWikiLintIssueSchema = T(
  'pageId,pageSlug,pageTitle,message,targetSlug:sno,kind:e:broken_link|orphan_page|stale_page|empty_stub|duplicate_title,severity:e:error|warning|info',
);
export type KnowledgeWikiLintIssue = Inf<typeof knowledgeWikiLintIssueSchema>;
export const knowledgeWikiLintResultSchema = obj({
  issues: arr(knowledgeWikiLintIssueSchema),
  stats: T('totalPages:ni,brokenLinks:ni,orphanPages:ni,stalePages:ni,emptyStubs:ni,duplicateTitles:ni'),
});
export type KnowledgeWikiLintResult = Inf<typeof knowledgeWikiLintResultSchema>;
export const knowledgeWikiRebuildLinksResultSchema = T('updatedPages:ni,totalLinks:ni,brokenLinks:ni');
export type KnowledgeWikiRebuildLinksResult = Inf<typeof knowledgeWikiRebuildLinksResultSchema>;
export const knowledgeImageSearchHitSchema = T(
  'documentId,documentTitle,chunkId,assetKey,score:n,caption:sn,ocrText:sn',
  { locator: knowledgeLocatorSchema.nullable().default(null) },
);
export type KnowledgeImageSearchHit = Inf<typeof knowledgeImageSearchHitSchema>;
export const knowledgeImageSearchResultSchema = T('latencyMs:n,warnings:sa0', {
  hits: arr(knowledgeImageSearchHitSchema),
});
export type KnowledgeImageSearchResult = Inf<typeof knowledgeImageSearchResultSchema>;
export const knowledgeWikiVersionDiffSchema = T(
  'fromVersionId,toVersionId,addedLines:sa,removedLines:sa,addedSourceChunkIds:sa,removedSourceChunkIds:sa',
);
export const knowledgeIngestInputSnapshotSchema = T(
  'blobSha256:ne,filename:ne,mimeType:ne,expectedCurrentVersionId:sn',
);
export const knowledgeJobPayloadSchema = du('type', [
  T('type:l:ingest,documentId,publish:e=automatic:draft|automatic,versionId:neo,versionMetadata:ro', {
    input: knowledgeIngestInputSnapshotSchema.optional(),
    overrides: knowledgeProcessOverridesSchema.optional(),
  }),
  T('type:l:reindex,baseId,documentIds:sao,chunksOnly:b0,confirmOverwriteManualChunks:b0', {
    overrides: knowledgeProcessOverridesSchema.optional(),
  }),
  T('type:l:sync,sourceId,syncRunId'),
  T('type:l:source_probe,sourceId'),
  T('type:l:wiki_generate,baseId,pageId:so,title:so,instruction:so,sourceDocumentIds:sao'),
  T('type:l:summary,baseId,documentId,versionId'),
  T('type:l:tag_generate,baseId,documentId,versionId:so'),
  T('type:l:question_generate,baseId,documentId,versionId:so'),
  T('type:l:profile_generate,baseId'),
  T('type:l:cleanup,baseId:so'),
]);
export type KnowledgeJobPayload = Inf<typeof knowledgeJobPayloadSchema>;

export const knowledgeReadImageInputSchema = obj({
  chunkId: ne.describe('Image chunk ID from a prior knowledge_search hit.'),
  format: E('description,image')
    .default('description')
    .describe('description (default) returns text; image returns the original image.'),
});
export type KnowledgeReadImageInput = Inf<typeof knowledgeReadImageInputSchema>;
export type KnowledgeReadImageResult = { hit: KnowledgeSearchHit; description: string };
const directAnswerSchema = T('versionId,vectorScore:n', { target: knowledgeTargetSchema, answers: sa.min(1) });
export type KnowledgeSearchDirectAnswer = Inf<typeof directAnswerSchema>;
export const knowledgeSearchResultSchema = T('degraded:b0', {
  hits: arr(knowledgeSearchHitSchema),
  warnings: arr(knowledgeSearchWarningSchema).default([]),
  diagnostics: searchDiagnosticsSchema.optional(),
  directAnswer: directAnswerSchema.nullable().default(null),
});
export type KnowledgeSearchResult = Inf<typeof knowledgeSearchResultSchema>;

export const multiBaseSearchInputSchema = obj({
  query: tne.max(500),
  baseIds: arr(ne).max(50).optional(),
  topK: i.min(1).max(50).default(10),
  rerank: b.default(true),
  minVectorScore: n.min(-1).max(1).default(0.3),
  kinds: arr(knowledgeTargetKindSchema).min(1).default(['document', 'faq', 'wiki']),
  onlyRecommended: b.default(false),
});
export type MultiBaseSearchInput = Inf<typeof multiBaseSearchInputSchema>;

export const multiBaseSearchHitSchema = T(
  'baseId,baseName,documentId,documentTitle,chunkId,content,score:n,kind:e:document|faq|wiki',
  { locator: knowledgeLocatorSchema.nullable().default(null) },
);
export type MultiBaseSearchHit = Inf<typeof multiBaseSearchHitSchema>;

export const multiBaseSearchResultSchema = T('degraded:b0', {
  hits: arr(multiBaseSearchHitSchema),
  warnings: arr(knowledgeSearchWarningSchema).default([]),
});
export type MultiBaseSearchResult = Inf<typeof multiBaseSearchResultSchema>;
export const knowledgeReadInputSchema = obj({
  target: knowledgeTargetSchema.describe(
    'Target to read; kind is document, faq or wiki and id comes from search/list results.',
  ),
  versionId: s
    .optional()
    .describe(
      'Must equal the current effective version, otherwise VERSION_NOT_CURRENT is returned; omit to read the current effective version.',
    ),
  offset: nnInt.default(0).describe('Start position (Unicode code-point index).'),
  limit: i.min(1).max(20_000).default(10_000).describe('Maximum characters to return.'),
});
export type KnowledgeReadInput = Inf<typeof knowledgeReadInputSchema>;
export type KnowledgeReadResult = {
  target: KnowledgeTarget;
  versionId: string;
  title: string;
  sourceUrl: string | null;
  markdown: string;
  offset: number;
  nextOffset: number | null;
  totalCharacters: number;
  citations: KnowledgeSearchHit[];
};
export const knowledgeListInputSchema = obj({
  kinds: arr(knowledgeTargetKindSchema)
    .min(1)
    .default(['document', 'faq', 'wiki'])
    .describe('Source kinds to list; omit to include document, FAQ and wiki.'),
  cursor: s.optional().describe('Cursor from the previous page; omit for the first page.'),
  limit: i.min(1).max(50).default(20).describe('Maximum items per page.'),
});
export type KnowledgeListInput = Inf<typeof knowledgeListInputSchema>;
export type KnowledgeListResult = {
  items: {
    target: KnowledgeTarget;
    versionId: string;
    title: string;
    folderId: string | null;
    tags: string[];
    updatedAt: string;
  }[];
  nextCursor: string | null;
};

export const DATA_DOMAIN_BUILDS_QUEUE = 'data-domain-builds';
export const dataDomainBuildJobSchema = T('dataDomainId:ne,versionId:ne');
export type DataDomainBuildJob = Inf<typeof dataDomainBuildJobSchema>;
const singleAttemptOpts = (jobId: string) => ({ jobId, attempts: 1, ...DEFAULT_JOB_RETENTION });
export const dataDomainBuildEnqueueOptions = singleAttemptOpts;
export const DATA_DOMAIN_ENRICHMENTS_QUEUE = 'data-domain-enrichments';
export const dataDomainEnrichmentJobSchema = T('dataDomainId:ne,proposalId:ne');
export type DataDomainEnrichmentJob = Inf<typeof dataDomainEnrichmentJobSchema>;
export const dataDomainEnrichmentEnqueueOptions = singleAttemptOpts;
export const dataDomainEnrichmentOutputSchema = T('summary:tne:4000', {
  updatedFiles: z.record(ne.max(512), s),
  removedPaths: arr(ne.max(512)).default([]),
});
export const dataDomainDatasourceSchema = E('postgres,duckdb');
export type DataDomainDatasource = Inf<typeof dataDomainDatasourceSchema>;
export const dataDomainQueryApprovalModeSchema = E('off,all');
const connSchema = z.record(ne.max(128), s.max(4096));
const nonEmptyConn = connSchema.refine((v) => Object.keys(v).length > 0, '请填写连接配置');
export const dataDomainListQuerySchema = pageQuerySchema;
export const dataDomainInputSchema = T('name:tne:64,description:td:2000,queryApprovalMode:e=off:off|all', {
  slug: slugSchema.max(61),
  datasource: dataDomainDatasourceSchema,
  connection: nonEmptyConn,
});
export type DataDomainInput = Inf<typeof dataDomainInputSchema>;
export const dataDomainConnectionTestInputSchema = obj({
  datasource: dataDomainDatasourceSchema,
  connection: nonEmptyConn,
});
export const dataDomainConnectionTestResultSchema = T('ok:b,error:so');
export const dataDomainPatchSchema = patchOf(dataDomainInputSchema).refine((v) => Object.keys(v).length > 0, {
  message: '至少需要修改一项',
});
export type DataDomainPatch = Inf<typeof dataDomainPatchSchema>;
export const dataDomainSchema = T(
  'id,createdAt,updatedAt,name,slug,description,onlineVersionId:sn,createdBy,queryApprovalMode:e:off|all',
  {
    datasource: dataDomainDatasourceSchema,
    maskedConnection: connSchema,
  },
);
export type DataDomain = Inf<typeof dataDomainSchema>;
export const dataDomainListSchema = cursorPageSchema(dataDomainSchema);
export const dataDomainVersionStatusSchema = E('queued,building,ready,failed');
export const dataDomainQueryLogStatusSchema = E('ok,error');
export const dataDomainQueryApprovalStatusSchema = E('pending,approved,rejected');
export const dataDomainEnrichmentStatusSchema = E('queued,generating,ready,approved,rejected,failed');
export const dataDomainVersionSchema = T('id,createdAt,updatedAt,dataDomainId,status:e:queued|building|ready|failed');
export type DataDomainVersion = Inf<typeof dataDomainVersionSchema>;
export const dataDomainVersionDetailSchema = dataDomainVersionSchema.extend({
  logTail: s,
  logTruncated: b,
  projectFiles: srec,
  mdlManifest: sn,
});
export const dataDomainVersionInputSchema = obj({ projectFiles: z.record(ne.max(512), s) });
export const dataDomainOnlineVersionInputSchema = T('versionId:ne');
export const dataDomainIdentitySchema = T('businessId,createdAt,updatedAt', { properties: connSchema });
export type DataDomainIdentity = Inf<typeof dataDomainIdentitySchema>;
export const dataDomainIdentityInputSchema = obj({
  properties: connSchema.refine((v) => Object.keys(v).length > 0, '请填写属性'),
});
const dataDomainQueryLogSchema = T(
  'id,dataDomainId,versionId:sn,serverId,runId,actorBusinessId:sn,sqlSummary,rowCount:in,durationMs:i,createdAt,status:e:ok|error,errorMessage',
);
export const dataDomainQueryLogListQuerySchema = pageQuerySchema.extend({
  status: dataDomainQueryLogStatusSchema.optional(),
  runId: ne.max(128).optional(),
});
export type DataDomainQueryLogListQuery = Inf<typeof dataDomainQueryLogListQuerySchema>;
export const dataDomainQueryLogListSchema = cursorPageSchema(dataDomainQueryLogSchema);
export type DataDomainQueryLogList = Inf<typeof dataDomainQueryLogListSchema>;
export const dataDomainQueryApprovalSchema = T(
  'id,dataDomainId,serverId,runId,actorBusinessId:sn,sqlText,sqlHash,decisionNote,requestedAt,decidedAt:sn,decidedByBusinessId:sn,status:e:pending|approved|rejected',
);
export type DataDomainQueryApproval = Inf<typeof dataDomainQueryApprovalSchema>;
export const dataDomainQueryApprovalListQuerySchema = pageQuerySchema.extend({
  status: dataDomainQueryApprovalStatusSchema.optional(),
});
export type DataDomainQueryApprovalListQuery = Inf<typeof dataDomainQueryApprovalListQuerySchema>;
export const dataDomainQueryApprovalListSchema = cursorPageSchema(dataDomainQueryApprovalSchema);
export const dataDomainApprovalDecisionSchema = T('decision:e:approve|reject,note:td:2000');
export const dataDomainEnrichmentProposalSchema = T(
  'id,createdAt,updatedAt,dataDomainId,sourceVersionId,instruction,summary,error,decidedAt:sn,decidedByBusinessId:sn',
  { status: dataDomainEnrichmentStatusSchema, knowledgeBaseIds: arr(ne) },
);
export type DataDomainEnrichmentProposal = Inf<typeof dataDomainEnrichmentProposalSchema>;
export const dataDomainEnrichmentProposalDetailSchema = dataDomainEnrichmentProposalSchema.extend({
  projectFiles: srec,
  changedFiles: arr(T('path,status:e:added|modified|removed')),
});
export const dataDomainEnrichInputSchema = T('sourceVersionId:ne,instruction:tne:4000', {
  knowledgeBaseIds: arr(ne).max(10).default([]),
});
export const dataDomainProposalDecisionSchema = T('decision:e:approve|reject');
export const dataDomainProposalDecisionResultSchema = obj({
  proposal: dataDomainEnrichmentProposalSchema,
  version: dataDomainVersionSchema.nullable(),
});
export const dataDomainDryPlanInputSchema = obj({ sql: tne.max(20_000), businessId: businessIdSchema.optional() });
export const dataDomainDryPlanResultSchema = T('ok:b,dialectSql:so,error:so,code:so,phase:so');
export type DataDomainDryPlanResult = Inf<typeof dataDomainDryPlanResultSchema>;
export const dataDomainPreviewQueryInputSchema = obj({
  sql: tne.max(20_000),
  maxRows: i.min(1).max(500).default(100),
  businessId: businessIdSchema.optional(),
});
export const dataDomainPreviewQueryResultSchema = du('ok', [
  T('ok:lb:true,rowCount:i,truncated:b', { columns: arr(s), rows: arr(arr(z.json())) }),
  T('ok:lb:false,error,code:so,phase:so'),
]);
export type DataDomainPreviewQueryResult = Inf<typeof dataDomainPreviewQueryResultSchema>;
