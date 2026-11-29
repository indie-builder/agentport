import { z } from 'zod';
import { slugSchema } from '../params.js';
import {
  entityMeta,
  int,
  jsonRecord,
  nonNegInt,
  nonNegSafeInt,
  nullStr,
  patchSchema,
  posInt,
  reqStr,
  strList,
  trimmedStr,
} from '../schema-helpers.js';
import { knowledgeFaqSchema } from './faq.js';
import { knowledgeSourceTypeSchema } from './sources.js';

export const KNOWLEDGE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const KNOWLEDGE_IMAGE_MAX_PIXELS = 25_000_000;
export const KNOWLEDGE_DOCUMENT_MAX_BYTES = 32 * 1024 * 1024;
export const KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS = 300;

const knowledgeImageNameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (name) => name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\'),
    '图片名必须是单段文件名',
  );

export const knowledgeImageRefSchema = z.object({
  name: knowledgeImageNameSchema,
  mimeType: reqStr,
  page: posInt.nullable(),
});
export type KnowledgeImageRef = z.infer<typeof knowledgeImageRefSchema>;

export const knowledgeImageChunkMetadataSchema = z.object({
  image: knowledgeImageRefSchema,
  imageRole: z.enum(['ocr', 'caption', 'vector']),
});

const imageProcessingDefaults = {
  enabled: false,
  model: null,
  ocrEnabled: true,
  captionEnabled: true,
  descriptionLanguage: 'zh-CN',
  customInstructions: '',
  imageVectorEnabled: false,
  imageVectorMinScore: 0.3,
};

export const knowledgeImageProcessingSchema = z
  .object({
    enabled: z.boolean().default(imageProcessingDefaults.enabled),
    model: trimmedStr(200).nullable().default(imageProcessingDefaults.model),
    ocrEnabled: z.boolean().default(imageProcessingDefaults.ocrEnabled),
    captionEnabled: z.boolean().default(imageProcessingDefaults.captionEnabled),
    descriptionLanguage: trimmedStr(35).default(imageProcessingDefaults.descriptionLanguage),
    customInstructions: z.string().max(2000).default(imageProcessingDefaults.customInstructions),
    imageVectorEnabled: z.boolean().default(imageProcessingDefaults.imageVectorEnabled),
    imageVectorMinScore: z
      .number()
      .min(-1)
      .max(1)
      .default(imageProcessingDefaults.imageVectorMinScore),
  })
  .refine(
    (value) =>
      !value.enabled || (value.model !== null && (value.ocrEnabled || value.captionEnabled)),
    { message: '开启图片处理需要视觉模型，且 OCR 与描述至少开启一个', path: ['enabled'] },
  )
  .refine((value) => !value.imageVectorEnabled || value.enabled, {
    message: '图片向量依赖图片处理开启',
    path: ['imageVectorEnabled'],
  });
export type KnowledgeImageProcessing = z.infer<typeof knowledgeImageProcessingSchema>;

export const knowledgeImageProcessingPatchSchema = patchSchema(knowledgeImageProcessingSchema);
export type KnowledgeImageProcessingPatch = z.infer<typeof knowledgeImageProcessingPatchSchema>;

export const knowledgeBaseSettingsSchema = z.object({
  chunkTokens: int.min(200).max(4000),
  chunkOverlap: int.min(0).max(1000),
  wikiAutoUpdate: z.boolean(),
  autoSummary: z.boolean().optional(),
  autoTag: z.boolean().optional(),
  imageProcessing: knowledgeImageProcessingSchema.default(imageProcessingDefaults),
});
export type KnowledgeBaseSettings = z.infer<typeof knowledgeBaseSettingsSchema>;

export const knowledgeBaseStatusSchema = z.enum(['active', 'disabled']);
export type KnowledgeBaseStatus = z.infer<typeof knowledgeBaseStatusSchema>;

export const KNOWLEDGE_EMBEDDING_DIMENSIONS = 1024 as const;

export const knowledgeEmbeddingProtocolSchema = z.enum(['openai', 'cohere_v2']);
export type KnowledgeEmbeddingProtocol = z.infer<typeof knowledgeEmbeddingProtocolSchema>;

export function supportsKnowledgeImageVectors(profile: {
  protocol?: string | null | undefined;
  model?: string | null | undefined;
  supportsImageInput?: boolean | null | undefined;
}): boolean {
  return (
    profile.protocol === knowledgeEmbeddingProtocolSchema.enum.cohere_v2 &&
    profile.model === 'embed-v4.0' &&
    profile.supportsImageInput === true
  );
}

export const knowledgeBaseInputSchema = z.object({
  slug: slugSchema,
  name: trimmedStr(120),
  description: z.string().max(500).default(''),
});

export const knowledgeBaseSchema = knowledgeBaseInputSchema.extend({
  ...entityMeta,
  serverId: z.string(),
  status: knowledgeBaseStatusSchema,
  embeddingProfileId: z.string(),
  rerankProfileId: nullStr,
  asrProfileId: nullStr,
  settings: knowledgeBaseSettingsSchema,
});
export type KnowledgeBase = z.infer<typeof knowledgeBaseSchema>;

export const knowledgeModelProfileKindSchema = z.enum(['embedding', 'rerank', 'asr']);
export type KnowledgeModelProfileKind = z.infer<typeof knowledgeModelProfileKindSchema>;

export const knowledgeModelProfileSelectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: knowledgeModelProfileKindSchema,
  enabled: z.boolean(),
  supportsImageVectors: z.boolean(),
});
export type KnowledgeModelProfileSelection = z.infer<typeof knowledgeModelProfileSelectionSchema>;

export const knowledgeDocumentStatusSchema = z.enum([
  'pending',
  'processing',
  'ready',
  'failed',
  'disabled',
]);
export type KnowledgeDocumentStatus = z.infer<typeof knowledgeDocumentStatusSchema>;

export const knowledgeContentKindSchema = z.enum(['document', 'faq', 'wiki']);
export const knowledgeDisabledReasonSchema = z.enum(['manual', 'source', 'range', 'remote']);

export const SUMMARY_DOCUMENT_DISABLED_MESSAGE = '文档已停用，不能生成摘要';
export const SUMMARY_DOCUMENT_NO_VERSION_MESSAGE = '文档还没有可用版本，不能生成摘要';
export const SUMMARY_CANCELLED_MESSAGE = '摘要生成已取消';
export const TAGGING_DOCUMENT_DISABLED_MESSAGE = '文档已停用，不能生成标签';
export const TAGGING_DOCUMENT_NO_VERSION_MESSAGE = '文档还没有可用版本，不能生成标签';
export const DOCUMENT_UNREADABLE_MESSAGE = '文档当前不可读（来源未授权或不在范围）';
export const DOCUMENT_NO_CONTENT_MESSAGE = '文档当前版本没有可用正文';
export const DOCUMENT_JOB_IN_PROGRESS_MESSAGE = '文档有正在进行的处理任务，请稍后重试';

export const knowledgeLocatorSchema = z
  .object({
    pageFrom: posInt.optional(),
    pageTo: posInt.optional(),
    startOffset: nonNegInt.optional(),
    endOffset: nonNegInt.optional(),
    lineFrom: posInt.optional(),
    lineTo: posInt.optional(),
    headingPath: z.array(z.string()).optional(),
    sheet: z.string().optional(),
    cellRange: z.string().optional(),
    timeFromMs: nonNegSafeInt.optional(),
    timeToMs: nonNegSafeInt.optional(),
    bbox: z
      .object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() })
      .optional(),
    parserRef: z.string().optional(),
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

export const knowledgeAudioSegmentSchema = z
  .object({
    startOffset: nonNegSafeInt,
    endOffset: nonNegSafeInt,
    timeFromMs: nonNegSafeInt,
    timeToMs: nonNegSafeInt,
  })
  .refine((s) => s.endOffset >= s.startOffset, {
    message: '偏移结束不能早于开始',
    path: ['endOffset'],
  })
  .refine((s) => s.timeToMs >= s.timeFromMs, {
    message: '时码结束不能早于开始',
    path: ['timeToMs'],
  });

export const knowledgeAudioMetadataSchema = z.object({
  protocol: z.literal('openai_transcriptions'),
  profileName: reqStr,
  model: reqStr,
  durationMs: nonNegSafeInt.nullable(),
  segments: z.array(knowledgeAudioSegmentSchema),
});
export type KnowledgeAudioMetadata = z.infer<typeof knowledgeAudioMetadataSchema>;

export const knowledgeDocumentSummaryStatusSchema = z.enum([
  'none',
  'pending',
  'generating',
  'ready',
  'failed',
]);
export type KnowledgeDocumentSummaryStatus = z.infer<typeof knowledgeDocumentSummaryStatusSchema>;

export const knowledgeDocumentSchema = z.object({
  ...entityMeta,
  baseId: z.string(),
  folderId: nullStr,
  title: z.string(),
  sourceType: knowledgeSourceTypeSchema,
  sourceUrl: nullStr,
  sourcePath: nullStr,
  mimeType: z.string(),
  sizeBytes: int,
  status: knowledgeDocumentStatusSchema,
  contentKind: knowledgeContentKindSchema.default('document'),
  disabledReason: knowledgeDisabledReasonSchema.nullable().default(null),
  sourceConnectionId: nullStr.default(null),
  currentVersionId: nullStr,
  summary: nullStr.default(null),
  summaryStatus: knowledgeDocumentSummaryStatusSchema.default('none'),
  summaryGeneratedAt: nullStr.default(null),
  summaryError: nullStr.default(null),
  tags: strList,
  lastSyncedAt: nullStr,
});
export type KnowledgeDocument = z.infer<typeof knowledgeDocumentSchema>;

export const knowledgeVersionOriginSchema = z.enum(['source', 'manual', 'faq', 'wiki']);
export const knowledgeParseStatusSchema = z.enum(['parsed', 'parse_failed']);
export type KnowledgeParseStatus = z.infer<typeof knowledgeParseStatusSchema>;

export const knowledgeDocumentVersionSchema = z.object({
  id: z.string(),
  documentId: z.string(),
  version: int,
  origin: knowledgeVersionOriginSchema,
  parentVersionId: nullStr,
  metadata: jsonRecord.default({}),
  faq: knowledgeFaqSchema.nullable().default(null),
  sourceRevision: nullStr,
  parseStatus: knowledgeParseStatusSchema,
  originalFilename: z.string(),
  mimeType: z.string(),
  sizeBytes: int,
  isCurrent: z.boolean(),
  createdAt: z.string(),
});
export type KnowledgeDocumentVersion = z.infer<typeof knowledgeDocumentVersionSchema>;

export const knowledgeChunkKindSchema = z.enum(['text', 'table', 'image']);
export const knowledgeChunkIndexRoleSchema = z.enum(['leaf', 'parent']);

export const knowledgeChunkSchema = z.object({
  id: z.string(),
  documentId: z.string(),
  versionId: z.string(),
  ordinal: int,
  parentOrdinal: int.nullable().default(null),
  indexRole: knowledgeChunkIndexRoleSchema.default('leaf'),
  kind: knowledgeChunkKindSchema,
  heading: nullStr,
  content: z.string(),
  enabled: z.boolean(),
  editedByUser: z.boolean(),
  pageFrom: int.nullable(),
  pageTo: int.nullable(),
  locator: knowledgeLocatorSchema.nullable().default(null),
  metadata: jsonRecord.default({}),
});
export type KnowledgeChunk = z.infer<typeof knowledgeChunkSchema>;
