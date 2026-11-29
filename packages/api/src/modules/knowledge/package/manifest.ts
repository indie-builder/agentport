import { fail, sha256Hex } from '@agentport/core';
import {
  knowledgeBaseSettingsSchema,
  knowledgeBaseStatusSchema,
  knowledgeChunkIndexRoleSchema,
  knowledgeChunkKindSchema,
  knowledgeContentKindSchema,
  knowledgeDisabledReasonSchema,
  knowledgeDocumentStatusSchema,
  knowledgeEmbeddingProtocolSchema,
  knowledgeFaqSchema,
  knowledgeImageChunkMetadataSchema,
  knowledgeLocatorSchema,
  knowledgeParseStatusSchema,
  knowledgeSourceTypeSchema,
  knowledgeVersionOriginSchema,
  knowledgeWikiGeneratedBySchema,
  knowledgeWikiPageStatusSchema,
  slugSchema,
} from '@agentport/shared';
import { z } from 'zod';
import {
  assertPackagePath,
  assertZipCapacity,
  invalid,
  PACKAGE_PATH_SEGMENT_MESSAGE,
  type ZipReadLimits,
} from '../../../lib/package-zip.js';

export const KNOWLEDGE_PACKAGE_FORMAT = 'pace/knowledge@1';
export const KNOWLEDGE_PACKAGE_MAX_BYTES = 64 * 1024 * 1024;
export const MAX_ORIGINAL_BYTES = 32 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_VERSION_IMAGE_BYTES = 64 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
export const MAX_FOLDERS = 2_000;
export const MAX_TAGS = 2_000;
export const MAX_DOCUMENTS = 2_000;
export const MAX_WIKI_PAGES = 1_000;
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export const ZIP_READ_LIMITS: ZipReadLimits = {
  maxEntries: 5_000,
  maxUncompressedBytes: 128 * 1024 * 1024,
  maxEntryBytes: MAX_MANIFEST_BYTES,
};

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

const chunkSchema = z.object({
  id: z.string().min(1),
  ordinal: z.number().int().nonnegative(),
  parentOrdinal: z.number().int().nonnegative().nullable().default(null),
  indexRole: knowledgeChunkIndexRoleSchema.default('leaf'),
  kind: knowledgeChunkKindSchema,
  heading: z.string().max(300).nullable(),
  content: z.string(),
  enabled: z.boolean(),
  editedByUser: z.boolean(),
  pageFrom: z.number().int().nullable(),
  pageTo: z.number().int().nullable(),
  locator: knowledgeLocatorSchema.nullable().default(null),
  tokenCount: z.number().int().nonnegative(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

const versionSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  origin: knowledgeVersionOriginSchema.default('source'),
  parentVersionId: z.string().min(1).nullable().default(null),
  metadata: z.record(z.string(), z.unknown()).default({}),
  faq: knowledgeFaqSchema.nullable().default(null),
  originalPath: z.string(),
  markdownPath: z.string().nullable(),
  originalFilename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(255),
  sizeBytes: z.number().int().nonnegative().max(MAX_ORIGINAL_BYTES),
  blobSha256: sha256Schema,
  markdownSha256: sha256Schema.nullable(),
  sourceRevision: z.string().nullable(),
  parseStatus: knowledgeParseStatusSchema,
  pageMap: z.array(
    z.object({
      page: z.number().int().positive(),
      startOffset: z.number().int().nonnegative(),
      endOffset: z.number().int().nonnegative(),
    }),
  ),
  images: z.array(
    z.object({
      name: z.string().min(1).max(255),
      sha256: sha256Schema,
      mimeType: z.string().min(1).max(255),
      page: z.number().int(),
      warnings: z.array(z.string().max(500)).default([]),
      path: z.string(),
    }),
  ),
  chunks: z.array(chunkSchema),
});

const documentSchema = z.object({
  id: z.string().min(1),
  folderId: z.string().min(1).nullable(),
  title: z.string().min(1).max(300),
  sourceType: knowledgeSourceTypeSchema,
  sourceId: z.string().max(500).nullable().default(null),
  sourceUrl: z.string().nullable(),
  sourcePath: z.string().nullable(),
  mimeType: z.string().min(1).max(255),
  sizeBytes: z.number().int().nonnegative(),
  status: knowledgeDocumentStatusSchema,
  disabledReason: knowledgeDisabledReasonSchema.nullable().default(null),
  contentKind: knowledgeContentKindSchema.default('document'),
  currentVersionId: z.string().min(1).nullable(),
  tags: z.array(z.string().min(1).max(64)),
  metadata: z.record(z.string(), z.unknown()).default({}),
  lastSyncedAt: z.string().nullable().default(null),
  versions: z.array(versionSchema).default([]),
  pending: z
    .object({
      originalPath: z.string(),
      originalFilename: z.string().min(1).max(255),
      mimeType: z.string().min(1).max(255),
      sizeBytes: z.number().int().nonnegative().max(MAX_ORIGINAL_BYTES),
      blobSha256: sha256Schema,
    })
    .nullable()
    .default(null),
});

const wikiPageSchema = z.object({
  id: z.string().min(1),
  slug: slugSchema,
  title: z.string().min(1).max(300),
  parentId: z.string().min(1).nullable().default(null),
  position: z.number().int().default(0),
  status: knowledgeWikiPageStatusSchema,
  currentVersionId: z.string().min(1).nullable(),
  versions: z.array(
    z.object({
      id: z.string().min(1),
      version: z.number().int().positive(),
      markdown: z.string(),
      sourceChunkIds: z.array(z.string().min(1)),
      unresolvedSourceChunkIds: z.array(z.string().min(1)).default([]),
      model: z.string().min(1).max(200),
      generatedBy: knowledgeWikiGeneratedBySchema,
    }),
  ),
  sources: z.array(
    z.object({
      documentId: z.string().min(1).nullable(),
      versionId: z.string().min(1).nullable(),
      chunkId: z.string().min(1).nullable(),
      stale: z.boolean(),
    }),
  ),
});

export const manifestSchema = z.object({
  format: z.literal(KNOWLEDGE_PACKAGE_FORMAT),
  version: z.literal(1),
  exportedAt: z.string(),
  base: z
    .object({
      slug: slugSchema,
      name: z.string().min(1).max(120),
      description: z.string().max(500),
      status: knowledgeBaseStatusSchema,
      settings: knowledgeBaseSettingsSchema,
      embeddingProfileName: z.string().min(1).max(120),
      rerankProfileName: z.string().min(1).max(120).nullable(),
      embeddingProfile: z.object({
        model: z.string().min(1).max(200),
        embeddingProtocol: knowledgeEmbeddingProtocolSchema,
        imageInputEnabled: z.boolean(),
      }),
      asrProfileName: z.string().min(1).max(120).nullable().default(null),
      asrProfile: z
        .object({
          protocol: z.literal('openai_transcriptions'),
          model: z.string().min(1).max(200),
        })
        .nullable()
        .default(null),
    })
    .refine(
      (value) =>
        (value.asrProfileName === null && value.asrProfile === null) ||
        (value.asrProfileName !== null && value.asrProfile !== null),
      { message: 'ASR profile 名称与协议必须同时存在或同时缺省', path: ['asrProfile'] },
    ),
  folders: z
    .array(
      z.object({
        id: z.string().min(1),
        parentId: z.string().min(1).nullable(),
        name: z.string().min(1).max(120),
        path: z.string(),
      }),
    )
    .max(MAX_FOLDERS),
  tags: z.array(z.object({ id: z.string().min(1), name: z.string().min(1).max(64) })).max(MAX_TAGS),
  documents: z.array(documentSchema).max(MAX_DOCUMENTS),
  wikiPages: z.array(wikiPageSchema).max(MAX_WIKI_PAGES),
  files: z
    .array(
      z.object({ path: z.string(), sha256: sha256Schema, size: z.number().int().nonnegative() }),
    )
    .default([]),
});

export type Manifest = z.infer<typeof manifestSchema>;
export type DocumentPackage = z.infer<typeof documentSchema>;

export function withoutRuntimeMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const { faqImport: _batch, faqImportJobId: _job, ...rest } = metadata;
  return rest;
}

export function assertEntryPath(path: string): void {
  assertPackagePath(path);
  if (path.endsWith('/')) invalid(PACKAGE_PATH_SEGMENT_MESSAGE, path);
}

export function assertPackageCapacity(
  entries: Record<string, Uint8Array>,
  limits: ZipReadLimits = ZIP_READ_LIMITS,
): void {
  assertZipCapacity(entries, limits);
}

export function imageNameProblem(name: string): string | null {
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return '图片名不能包含路径分隔符';
  }
  if ([...name].some((character) => (character.codePointAt(0) ?? 0) < 0x20)) {
    return '图片名不能包含控制字符';
  }
  return null;
}

export function isVectorRole(metadata: Record<string, unknown>): boolean {
  const parsed = knowledgeImageChunkMetadataSchema.safeParse(metadata);
  return parsed.success && parsed.data.imageRole === 'vector';
}

export function imagePathFor(versionDir: string, name: string): string {
  return `${versionDir}/images/${name}`;
}

export function folderPath(folder: Manifest['folders'][number], manifest: Manifest): string {
  const byId = new Map(manifest.folders.map((entry) => [entry.id, entry]));
  const segments: string[] = [];
  const seen = new Set<string>();
  let current: Manifest['folders'][number] | undefined = folder;
  while (current) {
    if (seen.has(current.id)) invalid(`文件夹「${folder.name}」层级存在循环`);
    seen.add(current.id);
    segments.unshift(current.name);
    current = current.parentId === null ? undefined : byId.get(current.parentId);
  }
  return `/${segments.join('/')}`;
}

export async function requireVerifiedAsset(input: {
  path: string;
  expectedSha256: string;
  maxBytes: number;
  label: string;
}): Promise<Uint8Array> {
  const data = await Bun.file(input.path)
    .bytes()
    .catch(() => null);
  if (!data) fail('CONFLICT', `${input.label}缺失，无法导出`);
  if (sha256Hex(data) !== input.expectedSha256) {
    fail('CONFLICT', `${input.label}与记录的 sha256 不符，无法导出`);
  }
  if (data.length > input.maxBytes) {
    fail('CONFLICT', `${input.label}超过 ${input.maxBytes} 字节，无法导出`);
  }
  return data;
}
