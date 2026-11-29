import {
  fail,
  inspectKnowledgeAudio,
  knowledgeBlobPath,
  knowledgeVersionImagePath,
  knowledgeVersionMarkdownPath,
  sha256Hex,
} from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import { collectPages } from '../../../http/pagination.js';
import { encodeZipArchive } from '../../../lib/package-zip.js';
import {
  type DocumentPackage,
  imageNameProblem,
  imagePathFor,
  KNOWLEDGE_PACKAGE_FORMAT,
  KNOWLEDGE_PACKAGE_MAX_BYTES,
  MAX_DOCUMENTS,
  MAX_FOLDERS,
  MAX_IMAGE_BYTES,
  MAX_ORIGINAL_BYTES,
  MAX_TAGS,
  MAX_VERSION_IMAGE_BYTES,
  MAX_WIKI_PAGES,
  type Manifest,
  manifestSchema,
  requireVerifiedAsset,
  withoutRuntimeMetadata,
  ZIP_READ_LIMITS,
} from './manifest.js';
import { validateAudioPackage, validateReferences } from './validate.js';

const assertLimit = (count: number, max: number, label: string) => {
  if (count > max) fail('CONFLICT', `${label}数量超过 ${max} 个，请拆分知识库后重试`);
};

export async function exportKnowledgePackage(db: Database, knowledgeDir: string, baseId: string) {
  const base = await repo.knowledge.getBase(db, baseId);
  if (!base) return null;

  const [embedding, rerank, asr] = await Promise.all([
    repo.knowledge.getModelProfileWithSecret(db, base.embeddingProfileId),
    base.rerankProfileId
      ? repo.knowledge.getModelProfileWithSecret(db, base.rerankProfileId)
      : null,
    base.asrProfileId ? repo.knowledge.getModelProfileWithSecret(db, base.asrProfileId) : null,
  ]);
  if (!embedding) fail('CONFLICT', '知识库引用的 embedding profile 不存在，无法导出');
  if (base.rerankProfileId && !rerank)
    fail('CONFLICT', '知识库引用的 rerank profile 不存在，无法导出');
  if (base.asrProfileId && asr?.kind !== 'asr')
    fail('CONFLICT', '知识库引用的 ASR profile 不存在或类型不符，无法导出');

  const [folders, tags, documents, wikiPages] = await Promise.all([
    collectPages((o) => repo.knowledge.listFolders(db, baseId, o)),
    repo.knowledge.listTags(db, baseId),
    collectPages((o) => repo.knowledge.listDocuments(db, { ...o, baseId })),
    collectPages((o) => repo.knowledge.listWikiPages(db, baseId, o)),
  ]);
  assertLimit(folders.length, MAX_FOLDERS, '文件夹');
  assertLimit(tags.length, MAX_TAGS, '标签');
  assertLimit(documents.length, MAX_DOCUMENTS, '文档');
  assertLimit(wikiPages.length, MAX_WIKI_PAGES, 'Wiki 页面');

  const [tagNames, wikiSources] = await Promise.all([
    repo.knowledge.getDocumentTagNames(
      db,
      documents.map((r) => r.id),
    ),
    repo.knowledge.listWikiSourcesByPageIds(
      db,
      wikiPages.map((r) => r.id),
    ),
  ]);

  const entries: Record<string, Uint8Array> = {};
  const files: Manifest['files'] = [];
  const addFile = (path: string, data: Uint8Array) => {
    entries[path] = data;
    files.push({ path, sha256: sha256Hex(data), size: data.length });
  };

  const documentPackages: Manifest['documents'] = [];
  const exportedChunkIds = new Set<string>();

  for (const doc of documents) {
    const versions = await collectPages((o) => repo.knowledge.listVersions(db, doc.id, o));
    const { knowledgeSourceId: _source, ...documentMetadata } = doc.metadata;
    const baseDoc = {
      id: doc.id,
      folderId: doc.folderId,
      title: doc.title,
      sourceType: doc.sourceType,
      sourceId: doc.sourceId,
      sourceUrl: doc.sourceUrl,
      sourcePath: doc.sourcePath,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      status: doc.status,
      contentKind: doc.contentKind,
      disabledReason: doc.disabledReason,
      tags: tagNames.get(doc.id) ?? [],
      metadata: documentMetadata,
      lastSyncedAt: doc.lastSyncedAt?.toISOString() ?? null,
    };

    if (!versions.length) {
      if (doc.contentKind === 'wiki') continue;
      if (doc.currentVersionId !== null)
        fail('CONFLICT', `文档「${doc.title}」的当前版本缺失，无法导出`);
      if (!doc.contentHash) fail('CONFLICT', `文档「${doc.title}」没有待处理的原件，无法导出`);
      const original = await requireVerifiedAsset({
        path: knowledgeBlobPath(knowledgeDir, doc.contentHash),
        expectedSha256: doc.contentHash,
        maxBytes: MAX_ORIGINAL_BYTES,
        label: `文档「${doc.title}」的待处理原件`,
      });
      if (doc.sizeBytes !== original.length)
        fail('CONFLICT', `文档「${doc.title}」的声明大小与待处理原件不符，无法导出`);
      const storedName =
        typeof documentMetadata.originalFilename === 'string' &&
        documentMetadata.originalFilename.length > 0
          ? documentMetadata.originalFilename
          : `${doc.title}.md`;
      const originalPath = `documents/${doc.id}/pending/original`;
      addFile(originalPath, original);
      documentPackages.push({
        ...baseDoc,
        currentVersionId: null,
        versions: [],
        pending: {
          originalPath,
          originalFilename: storedName.slice(0, 255),
          mimeType: doc.mimeType,
          sizeBytes: original.length,
          blobSha256: doc.contentHash,
        },
      });
      continue;
    }

    const versionPackages: DocumentPackage['versions'] = [];
    for (const ver of versions) {
      const original = await requireVerifiedAsset({
        path: knowledgeBlobPath(knowledgeDir, ver.blobSha256),
        expectedSha256: ver.blobSha256,
        maxBytes: MAX_ORIGINAL_BYTES,
        label: `文档「${doc.title}」的原件（版本 ${ver.version}）`,
      });
      const markdown = await Bun.file(knowledgeVersionMarkdownPath(knowledgeDir, doc.id, ver.id))
        .text()
        .catch(() => null);
      const chunks = await collectPages((o) => repo.knowledge.listChunkSummaries(db, ver.id, o));
      for (const c of chunks) exportedChunkIds.add(c.id);
      const dir = `documents/${doc.id}/${ver.id}`;
      addFile(`${dir}/original`, original);
      if (markdown !== null) addFile(`${dir}/markdown.md`, Buffer.from(markdown, 'utf8'));

      const images: DocumentPackage['versions'][number]['images'] = [];
      const imageNames = new Set<string>();
      let imageBytes = 0;
      for (const img of ver.images) {
        const problem = imageNameProblem(img.name);
        if (problem !== null)
          fail('CONFLICT', `文档「${doc.title}」的图片名「${img.name}」${problem}，无法导出`);
        if (imageNames.has(img.name))
          fail('CONFLICT', `文档「${doc.title}」的图片「${img.name}」重复，无法导出`);
        imageNames.add(img.name);
        const data = await requireVerifiedAsset({
          path: knowledgeVersionImagePath(knowledgeDir, doc.id, ver.id, img.name),
          expectedSha256: img.sha256,
          maxBytes: MAX_IMAGE_BYTES,
          label: `文档「${doc.title}」的图片「${img.name}」（版本 ${ver.version}）`,
        });
        imageBytes += data.length;
        if (imageBytes > MAX_VERSION_IMAGE_BYTES) {
          fail(
            'CONFLICT',
            `文档「${doc.title}」的图片总大小超过 ${MAX_VERSION_IMAGE_BYTES} 字节（版本 ${ver.version}），无法导出`,
          );
        }
        const path = imagePathFor(dir, img.name);
        addFile(path, data);
        images.push({ ...img, path });
      }
      versionPackages.push({
        id: ver.id,
        version: ver.version,
        origin: ver.origin,
        parentVersionId: ver.parentVersionId,
        metadata: withoutRuntimeMetadata(ver.metadata),
        faq: ver.faq,
        originalPath: `${dir}/original`,
        markdownPath: markdown === null ? null : `${dir}/markdown.md`,
        originalFilename: ver.originalFilename,
        mimeType: ver.mimeType,
        sizeBytes: ver.sizeBytes,
        blobSha256: ver.blobSha256,
        markdownSha256: markdown === null ? null : sha256Hex(Buffer.from(markdown, 'utf8')),
        sourceRevision: ver.sourceRevision,
        parseStatus: ver.parseStatus,
        pageMap: ver.pageMap,
        images,
        chunks: chunks.map(
          ({
            id,
            ordinal,
            parentOrdinal,
            indexRole,
            kind,
            heading,
            content,
            enabled,
            editedByUser,
            pageFrom,
            pageTo,
            locator,
            tokenCount,
            metadata,
          }) => ({
            id,
            ordinal,
            parentOrdinal,
            indexRole,
            kind,
            heading,
            content,
            enabled,
            editedByUser,
            pageFrom,
            pageTo,
            locator,
            tokenCount,
            metadata,
          }),
        ),
      });
    }
    documentPackages.push({
      ...baseDoc,
      currentVersionId: doc.currentVersionId,
      versions: versionPackages,
      pending: null,
    });
  }

  const wikiPagePackages: Manifest['wikiPages'] = [];
  for (const page of wikiPages) {
    const versions = await collectPages((o) => repo.knowledge.listWikiVersions(db, page.id, o));
    wikiPagePackages.push({
      id: page.id,
      slug: page.slug,
      title: page.title,
      parentId: page.parentId,
      position: page.position,
      status: page.status,
      currentVersionId: page.currentVersionId,
      versions: versions.map((v) => ({
        id: v.id,
        version: v.version,
        markdown: v.markdown,
        sourceChunkIds: v.sourceChunkIds.filter((id) => exportedChunkIds.has(id)),
        unresolvedSourceChunkIds: v.sourceChunkIds.filter((id) => !exportedChunkIds.has(id)),
        model: v.model,
        generatedBy: v.generatedBy,
      })),
      sources: wikiSources
        .filter((row) => row.pageId === page.id)
        .map(({ documentId, versionId, chunkId, stale }) => ({
          documentId,
          versionId,
          chunkId,
          stale,
        })),
    });
  }

  const checked = manifestSchema.safeParse({
    format: KNOWLEDGE_PACKAGE_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    base: {
      slug: base.slug,
      name: base.name,
      description: base.description,
      status: base.status,
      settings: base.settings,
      embeddingProfileName: embedding.name,
      rerankProfileName: rerank?.name ?? null,
      embeddingProfile: {
        model: embedding.model,
        embeddingProtocol: embedding.embeddingProtocol,
        imageInputEnabled: embedding.imageInputEnabled,
      },
      asrProfileName: asr?.name ?? null,
      asrProfile: asr ? { protocol: 'openai_transcriptions' as const, model: asr.model } : null,
    },
    folders: folders.map(({ id, parentId, name, path }) => ({ id, parentId, name, path })),
    tags: tags.map(({ id, name }) => ({ id, name })),
    documents: documentPackages,
    wikiPages: wikiPagePackages,
    files,
  });
  if (!checked.success) {
    const first = checked.error.issues[0];
    fail(
      'CONFLICT',
      `知识库内容不符合导入格式：${first?.path.join('.') ?? ''} ${first?.message ?? ''}`.trim(),
    );
  }
  const contents = new Map(Object.entries(entries));
  validateReferences(checked.data, contents);
  await validateAudioPackage(checked.data, contents, 'export', inspectKnowledgeAudio);
  entries['manifest.json'] = Buffer.from(JSON.stringify(checked.data), 'utf8');

  const body = await encodeZipArchive(entries, {
    ...ZIP_READ_LIMITS,
    maxArchiveBytes: KNOWLEDGE_PACKAGE_MAX_BYTES,
    verify: true,
  });
  return { filename: `${base.slug}.knowledge.zip`, body };
}
