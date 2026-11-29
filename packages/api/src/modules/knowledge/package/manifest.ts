import { fail, isAppError, sha256Hex } from '@agentport/core';
import * as sp from '@agentport/shared';
import { z } from 'zod';
import {
  assertPackagePath,
  invalid,
  PACKAGE_PATH_SEGMENT_MESSAGE,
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
export const ZIP_READ_LIMITS = {
  maxEntries: 5_000,
  maxUncompressedBytes: 128 * 1024 * 1024,
  maxEntryBytes: MAX_MANIFEST_BYTES,
};

function bad(msg: string, path?: string): never {
  return invalid(msg, path);
}

const s = z.string();
const id = s.min(1);
const str120 = id.max(120);
const str200 = id.max(200);
const str255 = id.max(255);
const str300 = id.max(300);
const zi = z.number().int();
const nn = zi.nonnegative();
const pos = zi.positive();
const zb = z.boolean();
const zo = z.object;
const za = z.array;
const sha256 = s.regex(/^[a-f0-9]{64}$/);
const meta = z.record(s, z.unknown()).default({});

const chunkSchema = zo({
  id,
  ordinal: nn,
  parentOrdinal: nn.nullable().default(null),
  indexRole: sp.knowledgeChunkIndexRoleSchema.default('leaf'),
  kind: sp.knowledgeChunkKindSchema,
  heading: s.max(300).nullable(),
  content: s,
  enabled: zb,
  editedByUser: zb,
  pageFrom: zi.nullable(),
  pageTo: zi.nullable(),
  locator: sp.knowledgeLocatorSchema.nullable().default(null),
  tokenCount: nn,
  metadata: meta,
});

const versionSchema = zo({
  id,
  version: pos,
  origin: sp.knowledgeVersionOriginSchema.default('source'),
  parentVersionId: id.nullable().default(null),
  metadata: meta,
  faq: sp.knowledgeFaqSchema.nullable().default(null),
  originalPath: s,
  markdownPath: s.nullable(),
  originalFilename: str255,
  mimeType: str255,
  sizeBytes: nn.max(MAX_ORIGINAL_BYTES),
  blobSha256: sha256,
  markdownSha256: sha256.nullable(),
  sourceRevision: s.nullable(),
  parseStatus: sp.knowledgeParseStatusSchema,
  pageMap: za(zo({ page: pos, startOffset: nn, endOffset: nn })),
  images: za(
    zo({
      name: str255,
      sha256,
      mimeType: str255,
      page: zi,
      warnings: za(s.max(500)).default([]),
      path: s,
    }),
  ),
  chunks: za(chunkSchema),
});

const documentSchema = zo({
  id,
  folderId: id.nullable(),
  title: str300,
  sourceType: sp.knowledgeSourceTypeSchema,
  sourceId: s.max(500).nullable().default(null),
  sourceUrl: s.nullable(),
  sourcePath: s.nullable(),
  mimeType: str255,
  sizeBytes: nn,
  status: sp.knowledgeDocumentStatusSchema,
  disabledReason: sp.knowledgeDisabledReasonSchema.nullable().default(null),
  contentKind: sp.knowledgeContentKindSchema.default('document'),
  currentVersionId: id.nullable(),
  tags: za(id.max(64)),
  metadata: meta,
  lastSyncedAt: s.nullable().default(null),
  versions: za(versionSchema).default([]),
  pending: zo({
    originalPath: s,
    originalFilename: str255,
    mimeType: str255,
    sizeBytes: nn.max(MAX_ORIGINAL_BYTES),
    blobSha256: sha256,
  })
    .nullable()
    .default(null),
});

const wikiPageSchema = zo({
  id,
  slug: sp.slugSchema,
  title: str300,
  parentId: id.nullable().default(null),
  position: zi.default(0),
  status: sp.knowledgeWikiPageStatusSchema,
  currentVersionId: id.nullable(),
  versions: za(
    zo({
      id,
      version: pos,
      markdown: s,
      sourceChunkIds: za(id),
      unresolvedSourceChunkIds: za(id).default([]),
      model: str200,
      generatedBy: sp.knowledgeWikiGeneratedBySchema,
    }),
  ),
  sources: za(
    zo({ documentId: id.nullable(), versionId: id.nullable(), chunkId: id.nullable(), stale: zb }),
  ),
});

export const manifestSchema = zo({
  format: z.literal(KNOWLEDGE_PACKAGE_FORMAT),
  version: z.literal(1),
  exportedAt: s,
  base: zo({
    slug: sp.slugSchema,
    name: str120,
    description: s.max(500),
    status: sp.knowledgeBaseStatusSchema,
    settings: sp.knowledgeBaseSettingsSchema,
    embeddingProfileName: str120,
    rerankProfileName: str120.nullable(),
    embeddingProfile: zo({
      model: str200,
      embeddingProtocol: sp.knowledgeEmbeddingProtocolSchema,
      imageInputEnabled: zb,
    }),
    asrProfileName: str120.nullable().default(null),
    asrProfile: zo({ protocol: z.literal('openai_transcriptions'), model: str200 })
      .nullable()
      .default(null),
  }).refine((v) => (v.asrProfileName === null) === (v.asrProfile === null), {
    message: 'ASR profile 名称与协议必须同时存在或同时缺省',
    path: ['asrProfile'],
  }),
  folders: za(zo({ id, parentId: id.nullable(), name: str120, path: s })).max(MAX_FOLDERS),
  tags: za(zo({ id, name: id.max(64) })).max(MAX_TAGS),
  documents: za(documentSchema).max(MAX_DOCUMENTS),
  wikiPages: za(wikiPageSchema).max(MAX_WIKI_PAGES),
  files: za(zo({ path: s, sha256, size: nn })).default([]),
});

export type Manifest = z.infer<typeof manifestSchema>;

export const withoutRuntimeMetadata = ({
  faqImport: _b,
  faqImportJobId: _j,
  ...rest
}: Record<string, unknown>) => rest;
export function assertEntryPath(path: string) {
  assertPackagePath(path);
  if (path.endsWith('/')) bad(PACKAGE_PATH_SEGMENT_MESSAGE, path);
}
export function imageNameProblem(name: string): string | null {
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\'))
    return '图片名不能包含路径分隔符';
  return [...name].some((ch) => (ch.codePointAt(0) ?? 0) < 0x20) ? '图片名不能包含控制字符' : null;
}
export function isVectorRole(metadata: Record<string, unknown>) {
  const parsed = sp.knowledgeImageChunkMetadataSchema.safeParse(metadata);
  return parsed.success && parsed.data.imageRole === 'vector';
}
export const imagePathFor = (versionDir: string, name: string) => `${versionDir}/images/${name}`;

export function folderPath(folder: Manifest['folders'][number], manifest: Manifest): string {
  const byId = new Map(manifest.folders.map((e) => [e.id, e]));
  const segments: string[] = [];
  const seen = new Set<string>();
  for (
    let cur: Manifest['folders'][number] | undefined = folder;
    cur;
    cur = cur.parentId ? byId.get(cur.parentId) : undefined
  ) {
    if (seen.has(cur.id)) bad(`文件夹「${folder.name}」层级存在循环`);
    seen.add(cur.id);
    segments.unshift(cur.name);
  }
  return `/${segments.join('/')}`;
}

export async function validateAudioPackage(
  manifest: Manifest,
  contents: Map<string, Uint8Array>,
  mode: 'export' | 'import',
  inspectAudio: (input: {
    data: Uint8Array;
    filename: string;
    mimeType: string;
  }) => Promise<{ mimeType: string } | null>,
): Promise<void> {
  function problem(msg: string, path: string): never {
    if (mode === 'export') fail('CONFLICT', `知识包音频校验失败：${msg}（${path}）`);
    return bad(msg, path);
  }
  const check = async (data: Uint8Array, filename: string, mimeType: string, path: string) => {
    let audio: { mimeType: string } | null;
    try {
      audio = await inspectAudio({ data, filename, mimeType });
    } catch (err) {
      if (!isAppError(err)) throw err;
      const msg = `「${path}」${err.message}`;
      if (mode === 'export') fail('CONFLICT', `知识包音频校验失败：${msg}`);
      fail(err.code, msg, { path });
    }
    if (audio && audio.mimeType !== mimeType)
      problem(`「${path}」实际音频格式与 MIME ${mimeType} 不一致`, path);
  };

  for (const doc of manifest.documents) {
    for (const ver of doc.versions) {
      const orig = contents.get(ver.originalPath);
      if (!orig) continue;
      await check(orig, ver.originalFilename, ver.mimeType, ver.originalPath);
      if (!('audio' in ver.metadata)) continue;
      const parsed = sp.knowledgeAudioMetadataSchema.safeParse(ver.metadata.audio);
      if (!parsed.success)
        problem(
          `版本「${ver.id}」的 metadata.audio 不合法：${parsed.error.issues[0]?.message ?? ''}`,
          ver.originalPath,
        );
      if (!parsed.data.segments.length) continue;
      const mdBytes = ver.markdownPath === null ? undefined : contents.get(ver.markdownPath);
      if (mdBytes === undefined)
        problem(`版本「${ver.id}」有时码段但缺少解析正文`, ver.originalPath);
      const md = new TextDecoder('utf-8', { ignoreBOM: true }).decode(mdBytes);
      let prevEnd = 0;
      for (const seg of parsed.data.segments) {
        if (seg.endOffset > md.length)
          problem(`版本「${ver.id}」的音频段偏移超出解析正文长度 ${md.length}`, ver.originalPath);
        if (seg.startOffset < prevEnd)
          problem(`版本「${ver.id}」的音频段偏移未按顺序或互相重叠`, ver.originalPath);
        prevEnd = seg.endOffset;
      }
    }
    if (doc.pending !== null) {
      const orig = contents.get(doc.pending.originalPath);
      if (orig)
        await check(
          orig,
          doc.pending.originalFilename,
          doc.pending.mimeType,
          doc.pending.originalPath,
        );
    }
  }
}

function collectUnique<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  errorOf: (item: T) => string,
) {
  const seen = new Set<string>();
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) bad(errorOf(item));
    seen.add(key);
  }
  return seen;
}
const addUnique = (seen: Set<string>, key: string, msg: string, path?: string) => {
  if (seen.has(key)) bad(msg, path);
  seen.add(key);
};
const assertKnown = (known: Set<string>, ref: string | null, msg: string) => {
  if (ref !== null && !known.has(ref)) bad(msg);
};
const chk = (cond: boolean, msg: string, path?: string) => {
  if (cond) bad(msg, path);
};

function assertVersionAssets(
  ver: z.infer<typeof versionSchema>,
  contents: Map<string, Uint8Array>,
  chunkIds: Set<string>,
) {
  const p = `版本「${ver.id}」`;
  const orig = contents.get(ver.originalPath);
  if (!orig) bad(`${p}缺少原件`, ver.originalPath);
  chk(ver.sizeBytes !== orig.length, `${p}声明大小与原件不符`, ver.originalPath);
  chk(
    ver.markdownPath !== null && !contents.has(ver.markdownPath),
    `${p}缺少解析正文`,
    ver.markdownPath ?? undefined,
  );
  chk(
    ver.markdownPath !== null && ver.markdownSha256 === null,
    `${p}有解析正文但缺少 sha256`,
    ver.markdownPath ?? undefined,
  );

  const imageByName = new Map<string, (typeof ver.images)[number]>();
  const verDir = ver.originalPath.slice(0, ver.originalPath.lastIndexOf('/'));
  let imageBytes = 0;
  for (const img of ver.images) {
    const prob = imageNameProblem(img.name);
    chk(prob !== null, `${p}的${prob}`, img.path);
    chk(imageByName.has(img.name), `${p}的图片「${img.name}」重复`, img.path);
    imageByName.set(img.name, img);
    assertEntryPath(img.path);
    chk(
      img.path !== imagePathFor(verDir, img.name),
      `${p}的图片路径必须是同版本 images/ 目录下的文件名`,
      img.path,
    );
    const data = contents.get(img.path);
    if (!data) bad(`${p}缺少图片「${img.name}」`, img.path);
    chk(data.length > MAX_IMAGE_BYTES, `图片「${img.name}」超过 ${MAX_IMAGE_BYTES} 字节`, img.path);
    imageBytes += data.length;
    chk(
      imageBytes > MAX_VERSION_IMAGE_BYTES,
      `${p}的图片总大小超过 ${MAX_VERSION_IMAGE_BYTES} 字节`,
      img.path,
    );
    chk(sha256Hex(data) !== img.sha256, `图片「${img.name}」内容与清单 sha256 不符`, img.path);
  }

  const ordinals = new Set<number>();
  for (const c of ver.chunks) {
    addUnique(chunkIds, c.id, `分块「${c.id}」ID 重复`);
    chk(ordinals.has(c.ordinal), `${p}的分块序号 ${c.ordinal} 重复`);
    ordinals.add(c.ordinal);
    const hasImage = 'image' in c.metadata;
    if (!hasImage && !('imageRole' in c.metadata)) continue;
    const parsed = sp.knowledgeImageChunkMetadataSchema.safeParse(c.metadata);
    if (!parsed.success) bad(`${p}的分块图片定位不合法：${parsed.error.issues[0]?.message ?? ''}`);
    chk(c.kind !== 'image', `${p}的分块 ${c.ordinal} 带图片 metadata 但 kind 不是 image`);
    chk(!hasImage, `${p}的分块 ${c.ordinal} 有 imageRole 但缺少 image`);
    const img = imageByName.get(parsed.data.image.name);
    if (!img) bad(`${p}的分块引用了清单外的图片「${parsed.data.image.name}」`);
    chk(img.mimeType !== parsed.data.image.mimeType, `${p}的分块 MIME 与图片清单不符`);
    chk(img.page !== parsed.data.image.page, `${p}的分块页码与图片清单不符`);
  }
}

export function validateReferences(manifest: Manifest, contents: Map<string, Uint8Array>): void {
  const folderIds = collectUnique(
    manifest.folders,
    (f) => f.id,
    (f) => `文件夹「${f.name}」ID 重复`,
  );
  for (const f of manifest.folders) {
    chk(!/^[^/]+$/.test(f.name), `文件夹名「${f.name}」不能包含 /`);
    assertKnown(folderIds, f.parentId, `文件夹「${f.name}」引用了包内不存在的父文件夹`);
  }
  collectUnique(
    manifest.folders,
    (f) => folderPath(f, manifest),
    (f) => `文件夹路径「${folderPath(f, manifest)}」重复`,
  );
  const tagNames = collectUnique(
    manifest.tags,
    (t) => t.name,
    (t) => `标签「${t.name}」重复`,
  );

  const docIds = new Set<string>();
  const verIds = new Set<string>();
  const chunkIds = new Set<string>();
  for (const doc of manifest.documents) {
    const dp = `文档「${doc.title}」`;
    addUnique(docIds, doc.id, `${dp}ID 重复`);
    assertKnown(folderIds, doc.folderId, `${dp}引用了包内不存在的文件夹`);
    for (const tag of doc.tags) assertKnown(tagNames, tag, `${dp}引用了未声明的标签「${tag}」`);
    if (!doc.versions.length) {
      if (!doc.pending) bad(`${dp}没有版本或待处理原件`);
      chk(doc.currentVersionId !== null, `${dp}没有版本却声明了当前版本`);
      chk(doc.contentKind === 'wiki', `Wiki 索引文档「${doc.title}」不能只有待处理原件`);
      assertEntryPath(doc.pending.originalPath);
      const orig = contents.get(doc.pending.originalPath);
      if (!orig) bad(`${dp}的待处理原件缺失`, doc.pending.originalPath);
      const sizeMismatch = doc.sizeBytes !== orig.length || doc.pending.sizeBytes !== orig.length;
      chk(sizeMismatch, `${dp}的声明大小与待处理原件不符`, doc.pending.originalPath);
      chk(
        sha256Hex(orig) !== doc.pending.blobSha256,
        `${dp}的待处理原件与 sha256 不符`,
        doc.pending.originalPath,
      );
    } else chk(Boolean(doc.pending), `${dp}同时包含版本与待处理原件`);

    const docVerIds = new Set(doc.versions.map((v) => v.id));
    const numbers = new Set<number>();
    for (const ver of doc.versions) {
      addUnique(verIds, ver.id, `版本「${ver.id}」ID 重复`);
      chk(numbers.has(ver.version), `${dp}版本号重复`);
      numbers.add(ver.version);
      assertKnown(docVerIds, ver.parentVersionId, `版本「${ver.id}」的父版本不在同一文档内`);
      assertVersionAssets(ver, contents, chunkIds);
    }
    assertKnown(docVerIds, doc.currentVersionId, `${dp}的当前版本不在包内`);
    chk(
      doc.contentKind === 'faq' && !doc.pending && !doc.versions.some((v) => v.faq !== null),
      `FAQ 文档「${doc.title}」缺少问答数据`,
    );
  }

  const wikiIds = collectUnique(
    manifest.wikiPages,
    (p) => p.id,
    (p) => `Wiki 页面「${p.slug}」ID 重复`,
  );
  const parentById = new Map(manifest.wikiPages.map((p) => [p.id, p.parentId]));
  for (const p of manifest.wikiPages) {
    const wp = `Wiki 页面「${p.slug}」`;
    collectUnique(
      p.versions,
      (v) => String(v.version),
      () => `${wp}版本号重复`,
    );
    const pVerIds = collectUnique(
      p.versions,
      (v) => v.id,
      () => `${wp}版本 ID 重复`,
    );
    for (const v of p.versions) {
      for (const cid of v.sourceChunkIds) assertKnown(chunkIds, cid, `${wp}引用了包内不存在的分块`);
      for (const cid of v.unresolvedSourceChunkIds)
        chk(chunkIds.has(cid), `${wp}的失效引用「${cid}」仍在包内`);
    }
    assertKnown(pVerIds, p.currentVersionId, `${wp}的当前版本不在包内`);
    const srcChunks = new Set<string>();
    for (const s of p.sources) {
      assertKnown(docIds, s.documentId, `${wp}引用了包内不存在的文档`);
      assertKnown(verIds, s.versionId, `${wp}引用了包内不存在的版本`);
      if (s.chunkId !== null) {
        assertKnown(chunkIds, s.chunkId, `${wp}引用了包内不存在的分块`);
        addUnique(srcChunks, s.chunkId, `${wp}重复引用同一分块`);
      }
    }
    assertKnown(wikiIds, p.parentId, `${wp}的父页面不在包内`);
    const seen = new Set<string>();
    for (let cur: string | null = p.id; cur !== null; cur = parentById.get(cur) ?? null)
      addUnique(seen, cur, `${wp}的目录关系存在循环`);
  }
}
