import { fail, isAppError, sha256Hex } from '@agentport/core';
import { knowledgeAudioMetadataSchema, knowledgeImageChunkMetadataSchema } from '@agentport/shared';
import { invalid } from '../../../lib/package-zip.js';
import {
  assertEntryPath,
  folderPath,
  imageNameProblem,
  imagePathFor,
  MAX_IMAGE_BYTES,
  MAX_VERSION_IMAGE_BYTES,
  type Manifest,
} from './manifest.js';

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
  const problem = (message: string, path: string): never => {
    if (mode === 'export') fail('CONFLICT', `知识包音频校验失败：${message}（${path}）`);
    invalid(message, path);
  };
  const checkOriginal = async (
    data: Uint8Array,
    filename: string,
    mimeType: string,
    path: string,
  ) => {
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
      return problem(`「${path}」实际音频格式与 MIME ${mimeType} 不一致`, path);
  };

  for (const doc of manifest.documents) {
    for (const ver of doc.versions) {
      const original = contents.get(ver.originalPath);
      if (!original) continue;
      await checkOriginal(original, ver.originalFilename, ver.mimeType, ver.originalPath);
      if (!('audio' in ver.metadata)) continue;
      const parsed = knowledgeAudioMetadataSchema.safeParse(ver.metadata.audio);
      if (!parsed.success)
        return problem(
          `版本「${ver.id}」的 metadata.audio 不合法：${parsed.error.issues[0]?.message ?? ''}`,
          ver.originalPath,
        );
      if (!parsed.data.segments.length) continue;
      const markdownBytes = ver.markdownPath === null ? undefined : contents.get(ver.markdownPath);
      if (markdownBytes === undefined)
        return problem(`版本「${ver.id}」有时码段但缺少解析正文`, ver.originalPath);
      const markdown = new TextDecoder('utf-8', { ignoreBOM: true }).decode(markdownBytes);
      let prevEnd = 0;
      for (const seg of parsed.data.segments) {
        if (seg.endOffset > markdown.length)
          return problem(
            `版本「${ver.id}」的音频段偏移超出解析正文长度 ${markdown.length}`,
            ver.originalPath,
          );
        if (seg.startOffset < prevEnd)
          return problem(`版本「${ver.id}」的音频段偏移未按顺序或互相重叠`, ver.originalPath);
        prevEnd = seg.endOffset;
      }
    }
    if (doc.pending !== null) {
      const original = contents.get(doc.pending.originalPath);
      if (original)
        await checkOriginal(
          original,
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
): Set<string> {
  const seen = new Set<string>();
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) invalid(errorOf(item));
    seen.add(key);
  }
  return seen;
}

const assertKnown = (known: Set<string>, ref: string | null, msg: string) => {
  if (ref !== null && !known.has(ref)) invalid(msg);
};

function assertVersionAssets(
  ver: Manifest['documents'][number]['versions'][number],
  contents: Map<string, Uint8Array>,
  chunkIds: Set<string>,
) {
  const original = contents.get(ver.originalPath);
  if (!original) invalid(`版本「${ver.id}」缺少原件`, ver.originalPath);
  if (ver.sizeBytes !== original.length)
    invalid(`版本「${ver.id}」声明大小与原件不符`, ver.originalPath);
  if (ver.markdownPath !== null && !contents.has(ver.markdownPath))
    invalid(`版本「${ver.id}」缺少解析正文`, ver.markdownPath);
  if (ver.markdownPath !== null && ver.markdownSha256 === null)
    invalid(`版本「${ver.id}」有解析正文但缺少 sha256`, ver.markdownPath);

  const imageByName = new Map<string, (typeof ver.images)[number]>();
  const versionDir = ver.originalPath.slice(0, ver.originalPath.lastIndexOf('/'));
  let imageBytes = 0;
  for (const img of ver.images) {
    const prob = imageNameProblem(img.name);
    if (prob !== null) invalid(`版本「${ver.id}」的${prob}`, img.path);
    if (imageByName.has(img.name)) invalid(`版本「${ver.id}」的图片「${img.name}」重复`, img.path);
    imageByName.set(img.name, img);
    assertEntryPath(img.path);
    if (img.path !== imagePathFor(versionDir, img.name))
      invalid(`版本「${ver.id}」的图片路径必须是同版本 images/ 目录下的文件名`, img.path);
    const data = contents.get(img.path);
    if (!data) invalid(`版本「${ver.id}」缺少图片「${img.name}」`, img.path);
    if (data.length > MAX_IMAGE_BYTES)
      invalid(`图片「${img.name}」超过 ${MAX_IMAGE_BYTES} 字节`, img.path);
    imageBytes += data.length;
    if (imageBytes > MAX_VERSION_IMAGE_BYTES)
      invalid(`版本「${ver.id}」的图片总大小超过 ${MAX_VERSION_IMAGE_BYTES} 字节`, img.path);
    if (sha256Hex(data) !== img.sha256)
      invalid(`图片「${img.name}」内容与清单 sha256 不符`, img.path);
  }

  const ordinals = new Set<number>();
  for (const chunk of ver.chunks) {
    if (chunkIds.has(chunk.id)) invalid(`分块「${chunk.id}」ID 重复`);
    chunkIds.add(chunk.id);
    if (ordinals.has(chunk.ordinal)) invalid(`版本「${ver.id}」的分块序号 ${chunk.ordinal} 重复`);
    ordinals.add(chunk.ordinal);
    const hasImage = 'image' in chunk.metadata;
    const hasRole = 'imageRole' in chunk.metadata;
    if (!hasImage && !hasRole) continue;
    const parsed = knowledgeImageChunkMetadataSchema.safeParse(chunk.metadata);
    if (!parsed.success)
      invalid(`版本「${ver.id}」的分块图片定位不合法：${parsed.error.issues[0]?.message ?? ''}`);
    if (chunk.kind !== 'image')
      invalid(`版本「${ver.id}」的分块 ${chunk.ordinal} 带图片 metadata 但 kind 不是 image`);
    if (!hasImage) invalid(`版本「${ver.id}」的分块 ${chunk.ordinal} 有 imageRole 但缺少 image`);
    const img = imageByName.get(parsed.data.image.name);
    if (!img) invalid(`版本「${ver.id}」的分块引用了清单外的图片「${parsed.data.image.name}」`);
    if (img.mimeType !== parsed.data.image.mimeType)
      invalid(`版本「${ver.id}」的分块 MIME 与图片清单不符`);
    if (img.page !== parsed.data.image.page) invalid(`版本「${ver.id}」的分块页码与图片清单不符`);
  }
}

export function validateReferences(manifest: Manifest, contents: Map<string, Uint8Array>): void {
  const folderIds = collectUnique(
    manifest.folders,
    (f) => f.id,
    (f) => `文件夹「${f.name}」ID 重复`,
  );
  for (const f of manifest.folders) {
    if (!/^[^/]+$/.test(f.name)) invalid(`文件夹名「${f.name}」不能包含 /`);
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

  const documentIds = new Set<string>();
  const versionIds = new Set<string>();
  const chunkIds = new Set<string>();

  for (const doc of manifest.documents) {
    if (documentIds.has(doc.id)) invalid(`文档「${doc.title}」ID 重复`);
    documentIds.add(doc.id);
    assertKnown(folderIds, doc.folderId, `文档「${doc.title}」引用了包内不存在的文件夹`);
    for (const tag of doc.tags)
      assertKnown(tagNames, tag, `文档「${doc.title}」引用了未声明的标签「${tag}」`);

    if (!doc.versions.length) {
      if (!doc.pending) invalid(`文档「${doc.title}」没有版本或待处理原件`);
      if (doc.currentVersionId !== null) invalid(`文档「${doc.title}」没有版本却声明了当前版本`);
      if (doc.contentKind === 'wiki') invalid(`Wiki 索引文档「${doc.title}」不能只有待处理原件`);
      assertEntryPath(doc.pending.originalPath);
      const original = contents.get(doc.pending.originalPath);
      if (!original) invalid(`文档「${doc.title}」的待处理原件缺失`, doc.pending.originalPath);
      if (doc.sizeBytes !== original.length || doc.pending.sizeBytes !== original.length) {
        invalid(`文档「${doc.title}」的声明大小与待处理原件不符`, doc.pending.originalPath);
      }
      if (sha256Hex(original) !== doc.pending.blobSha256)
        invalid(`文档「${doc.title}」的待处理原件与 sha256 不符`, doc.pending.originalPath);
    } else if (doc.pending) invalid(`文档「${doc.title}」同时包含版本与待处理原件`);

    const docVerIds = new Set(doc.versions.map((v) => v.id));
    const numbers = new Set<number>();
    for (const ver of doc.versions) {
      if (versionIds.has(ver.id)) invalid(`版本「${ver.id}」ID 重复`);
      versionIds.add(ver.id);
      if (numbers.has(ver.version)) invalid(`文档「${doc.title}」版本号重复`);
      numbers.add(ver.version);
      assertKnown(docVerIds, ver.parentVersionId, `版本「${ver.id}」的父版本不在同一文档内`);
      assertVersionAssets(ver, contents, chunkIds);
    }
    assertKnown(docVerIds, doc.currentVersionId, `文档「${doc.title}」的当前版本不在包内`);
    if (doc.contentKind === 'faq' && !doc.pending && !doc.versions.some((v) => v.faq !== null)) {
      invalid(`FAQ 文档「${doc.title}」缺少问答数据`);
    }
  }

  const wikiPageIds = collectUnique(
    manifest.wikiPages,
    (p) => p.id,
    (p) => `Wiki 页面「${p.slug}」ID 重复`,
  );
  const parentById = new Map(manifest.wikiPages.map((p) => [p.id, p.parentId]));
  for (const page of manifest.wikiPages) {
    collectUnique(
      page.versions,
      (v) => String(v.version),
      () => `Wiki 页面「${page.slug}」版本号重复`,
    );
    const pageVerIds = collectUnique(
      page.versions,
      (v) => v.id,
      () => `Wiki 页面「${page.slug}」版本 ID 重复`,
    );
    for (const ver of page.versions) {
      for (const id of ver.sourceChunkIds)
        assertKnown(chunkIds, id, `Wiki 页面「${page.slug}」引用了包内不存在的分块`);
      for (const id of ver.unresolvedSourceChunkIds)
        if (chunkIds.has(id)) invalid(`Wiki 页面「${page.slug}」的失效引用「${id}」仍在包内`);
    }
    assertKnown(pageVerIds, page.currentVersionId, `Wiki 页面「${page.slug}」的当前版本不在包内`);
    const sourceChunks = new Set<string>();
    for (const s of page.sources) {
      assertKnown(documentIds, s.documentId, `Wiki 页面「${page.slug}」引用了包内不存在的文档`);
      assertKnown(versionIds, s.versionId, `Wiki 页面「${page.slug}」引用了包内不存在的版本`);
      if (s.chunkId !== null) {
        assertKnown(chunkIds, s.chunkId, `Wiki 页面「${page.slug}」引用了包内不存在的分块`);
        if (sourceChunks.has(s.chunkId)) invalid(`Wiki 页面「${page.slug}」重复引用同一分块`);
        sourceChunks.add(s.chunkId);
      }
    }
    assertKnown(wikiPageIds, page.parentId, `Wiki 页面「${page.slug}」的父页面不在包内`);
    const seen = new Set<string>();
    for (let cur: string | null = page.id; cur !== null; cur = parentById.get(cur) ?? null) {
      if (seen.has(cur)) invalid(`Wiki 页面「${page.slug}」的目录关系存在循环`);
      seen.add(cur);
    }
  }
}
