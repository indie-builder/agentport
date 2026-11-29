import { mkdir, rm, stat } from 'node:fs/promises';
import {
  fail,
  inspectKnowledgeAudio,
  knowledgeBlobPath,
  knowledgeVersionDir,
  knowledgeVersionImagePath,
  knowledgeVersionImagesDir,
  knowledgeVersionMarkdownPath,
  segmentForSearch,
  sha256Hex,
} from '@agentport/core';
import { type Database, newId, repo } from '@agentport/db';
import { supportsKnowledgeImageVectors } from '@agentport/shared';
import { isPgCode } from '../../../http/errors.js';
import { invalid, readZipArchive } from '../../../lib/package-zip.js';
import { storeBlob as storeDocumentBlob } from '../service.js';
import { CHUNK_OVERLAP_INVALID_MESSAGE } from '../use-cases/shared.js';
import {
  assertEntryPath,
  EMPTY_SHA256,
  folderPath,
  isVectorRole,
  KNOWLEDGE_PACKAGE_MAX_BYTES,
  MAX_MANIFEST_BYTES,
  type Manifest,
  manifestSchema,
  withoutRuntimeMetadata,
  ZIP_READ_LIMITS,
} from './manifest.js';
import { validateAudioPackage, validateReferences } from './validate.js';

function parseManifest(raw: Uint8Array | undefined): Manifest {
  if (!raw) invalid('知识包缺少 manifest.json', 'manifest.json');
  if (raw.length > MAX_MANIFEST_BYTES) invalid('manifest.json 超过大小上限', 'manifest.json');
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(raw).toString('utf8'));
  } catch {
    invalid('manifest.json 不是合法 JSON', 'manifest.json');
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    invalid(
      `manifest.json 不合法：${first?.path.join('.') ?? ''} ${first?.message ?? ''}`.trim(),
      'manifest.json',
    );
  }
  return parsed.data;
}

function verifiedFiles(
  files: Map<string, { data: Buffer }>,
  manifest: Manifest,
): Map<string, Uint8Array> {
  const listed = new Map<string, { sha256: string; size: number }>();
  for (const file of manifest.files) {
    assertEntryPath(file.path);
    if (file.path === 'manifest.json') invalid('manifest.json 不能登记在 files 中', file.path);
    if (listed.has(file.path)) invalid(`manifest 中文件「${file.path}」重复`, file.path);
    listed.set(file.path, file);
  }
  for (const [path, entry] of files) {
    if (path === 'manifest.json') continue;
    const expected = listed.get(path);
    if (!expected) invalid(`知识包包含未登记的条目「${path}」`, path);
    if (expected.size !== entry.data.length) invalid(`「${path}」大小与 manifest 不符`, path);
    if (expected.sha256 !== sha256Hex(entry.data)) invalid(`「${path}」内容与 sha256 不符`, path);
  }
  const verified = new Map<string, Uint8Array>();
  for (const path of listed.keys()) {
    const entry = files.get(path);
    if (!entry) invalid(`知识包缺少文件「${path}」`, path);
    verified.set(path, entry.data);
  }
  return verified;
}

async function storeBlob(
  knowledgeDir: string,
  expectedSha: string,
  data: Uint8Array,
): Promise<void> {
  if (sha256Hex(data) !== expectedSha) invalid('原件内容与 manifest 的 sha256 不符');
  if (await stat(knowledgeBlobPath(knowledgeDir, expectedSha)).catch(() => null)) return;
  await storeDocumentBlob(knowledgeDir, data);
}

const req = <T>(value: T | undefined, key: string): T => {
  if (value === undefined) throw new Error(`知识库包导入缺少条目：${key}`);
  return value;
};
const reqMap = (map: Map<string, string>, key: string) => req(map.get(key), key);
const optMap = (map: Map<string, string>, key: string | null) =>
  key === null ? null : reqMap(map, key);

function remapMetadata(
  metadata: Record<string, unknown>,
  maps: Record<string, Map<string, string>>,
) {
  const next = { ...metadata };
  for (const [key, map] of Object.entries(maps)) {
    const value = next[key];
    if (typeof value !== 'string') continue;
    const mapped = map.get(value);
    if (mapped === undefined) delete next[key];
    else next[key] = mapped;
  }
  return next;
}

async function resolveImportProfiles(db: Database, manifest: Manifest) {
  const embedding = await repo.knowledge.findModelProfileByName(
    db,
    'embedding',
    manifest.base.embeddingProfileName,
  );
  if (!embedding) {
    fail(
      'CONFLICT',
      `缺少 embedding 模型 profile「${manifest.base.embeddingProfileName}」；请先创建同名 profile 再导入`,
    );
  }
  const hasImageChunks = manifest.documents.some((d) =>
    d.versions.some((v) => v.chunks.some((c) => c.kind === 'image')),
  );
  if (
    (manifest.base.settings.imageProcessing.enabled || hasImageChunks) &&
    (manifest.base.embeddingProfile.model !== embedding.model ||
      manifest.base.embeddingProfile.embeddingProtocol !== embedding.embeddingProtocol)
  ) {
    fail(
      'CONFLICT',
      `本机 profile「${embedding.name}」与包内 embedding 协议/模型不一致；光描述可用但向量空间不同，请先创建匹配的 profile`,
    );
  }
  if (
    manifest.base.settings.imageProcessing.imageVectorEnabled &&
    !supportsKnowledgeImageVectors({
      protocol: embedding.embeddingProtocol,
      model: embedding.model,
      supportsImageInput: embedding.imageInputEnabled,
    })
  ) {
    fail(
      'CONFLICT',
      `包内启用了图片向量，但本机 profile「${embedding.name}」不具备 cohere_v2 + embed-v4.0 图片能力`,
    );
  }
  let rerankId: string | null = null;
  if (manifest.base.rerankProfileName !== null) {
    const rerank = await repo.knowledge.findModelProfileByName(
      db,
      'rerank',
      manifest.base.rerankProfileName,
    );
    if (!rerank)
      fail(
        'CONFLICT',
        `缺少 rerank 模型 profile「${manifest.base.rerankProfileName}」；请先创建同名 profile 再导入`,
      );
    rerankId = rerank.id;
  }
  let asrId: string | null = null;
  if (manifest.base.asrProfileName !== null) {
    const expectedModel = manifest.base.asrProfile?.model;
    if (expectedModel === undefined)
      fail('INVALID_INPUT', '包内 ASR profile 名称缺少协议与模型，无法匹配本机配置');
    const asr = await repo.knowledge.findModelProfileByName(
      db,
      'asr',
      manifest.base.asrProfileName,
    );
    if (!asr?.enabled || asr.model !== expectedModel) {
      fail(
        'CONFLICT',
        `缺少匹配的 ASR 模型 profile「${manifest.base.asrProfileName}」（需启用且 model=${expectedModel}）；请先创建同名 profile 再导入`,
      );
    }
    asrId = asr.id;
  }
  return { embeddingId: embedding.id, rerankId, asrId };
}

export async function importKnowledgePackage(
  db: Database,
  knowledgeDir: string,
  archive: Buffer,
  ownerBusinessId?: string,
) {
  const files = await readZipArchive(archive, {
    ...ZIP_READ_LIMITS,
    maxArchiveBytes: KNOWLEDGE_PACKAGE_MAX_BYTES,
  });
  const manifest = parseManifest(files.get('manifest.json')?.data);
  if (manifest.base.settings.chunkOverlap >= manifest.base.settings.chunkTokens) {
    fail('INVALID_INPUT', CHUNK_OVERLAP_INVALID_MESSAGE);
  }
  const contents = verifiedFiles(files, manifest);
  validateReferences(manifest, contents);
  await validateAudioPackage(manifest, contents, 'import', inspectKnowledgeAudio);

  const { embeddingId, rerankId, asrId } = await resolveImportProfiles(db, manifest);
  if (await repo.knowledge.getBase(db, manifest.base.slug)) {
    fail('CONFLICT', `知识库 slug「${manifest.base.slug}」已被占用；请先删除同名知识库再导入`);
  }

  const folderId = new Map(manifest.folders.map((f) => [f.id, newId('knowledgeFolder')]));
  const tagId = new Map(manifest.tags.map((t) => [t.id, newId('knowledgeTag')]));
  const documentId = new Map(manifest.documents.map((d) => [d.id, newId('knowledgeDocument')]));
  const versionId = new Map<string, string>();
  const chunkId = new Map<string, string>();
  for (const doc of manifest.documents) {
    for (const ver of doc.versions) {
      versionId.set(ver.id, newId('knowledgeVersion'));
      for (const chunk of ver.chunks) chunkId.set(chunk.id, newId('knowledgeChunk'));
    }
  }
  const wikiPageId = new Map(manifest.wikiPages.map((p) => [p.id, newId('knowledgeWikiPage')]));
  const wikiVersionId = new Map<string, string>();
  const wikiVersionByOldId = new Map<string, string>();
  for (const page of manifest.wikiPages) {
    for (const ver of page.versions) {
      const next = newId('knowledgeWikiVersion');
      wikiVersionId.set(`${page.id}/${ver.id}`, next);
      wikiVersionByOldId.set(ver.id, next);
    }
  }

  const baseId = newId('knowledgeBase');
  const serverId = newId('server');
  const createdDirs = new Set<string>();
  try {
    for (const doc of manifest.documents) {
      const newDocId = reqMap(documentId, doc.id);
      for (const ver of doc.versions) {
        await storeBlob(
          knowledgeDir,
          ver.blobSha256,
          req(contents.get(ver.originalPath), ver.originalPath),
        );
        const vId = reqMap(versionId, ver.id);
        const dir = knowledgeVersionDir(knowledgeDir, newDocId, vId);
        if (ver.markdownPath !== null) {
          createdDirs.add(dir);
          await mkdir(dir, { recursive: true });
          await Bun.write(
            knowledgeVersionMarkdownPath(knowledgeDir, newDocId, vId),
            req(contents.get(ver.markdownPath), ver.markdownPath),
          );
        }
        if (ver.images.length > 0) {
          createdDirs.add(dir);
          await mkdir(knowledgeVersionImagesDir(knowledgeDir, newDocId, vId), { recursive: true });
          for (const image of ver.images) {
            await Bun.write(
              knowledgeVersionImagePath(knowledgeDir, newDocId, vId, image.name),
              req(contents.get(image.path), image.path),
            );
          }
        }
      }
      if (doc.pending !== null) {
        await storeBlob(
          knowledgeDir,
          doc.pending.blobSha256,
          req(contents.get(doc.pending.originalPath), doc.pending.originalPath),
        );
      }
    }

    const tagByName = new Map(manifest.tags.map((tag) => [tag.name, tagId.get(tag.id)]));
    await repo.knowledge.importKnowledgePackage(db, {
      baseId,
      serverId,
      ownerBusinessId: ownerBusinessId ?? null,
      base: {
        slug: manifest.base.slug,
        name: manifest.base.name,
        description: manifest.base.description,
        status: manifest.base.status,
        settings: manifest.base.settings,
        embeddingProfileId: embeddingId,
        rerankProfileId: rerankId,
        asrProfileId: asrId,
      },
      folders: manifest.folders.map((f) => ({
        id: reqMap(folderId, f.id),
        parentId: optMap(folderId, f.parentId),
        name: f.name,
        path: folderPath(f, manifest),
      })),
      tags: manifest.tags.map((t) => ({ id: reqMap(tagId, t.id), name: t.name })),
      documents: manifest.documents.map((doc) => {
        const current = doc.versions.find((v) => v.id === doc.currentVersionId);
        const status =
          doc.status === 'disabled'
            ? 'disabled'
            : current && current.chunks.length > 0
              ? 'ready'
              : 'pending';
        return {
          id: reqMap(documentId, doc.id),
          folderId: optMap(folderId, doc.folderId),
          title: doc.title,
          sourceType: doc.sourceType,
          sourceId: doc.sourceId,
          sourceUrl: doc.sourceUrl,
          sourcePath: doc.sourcePath,
          mimeType: doc.mimeType,
          sizeBytes: doc.sizeBytes,
          status,
          contentKind: doc.contentKind,
          disabledReason: status === 'disabled' ? (doc.disabledReason ?? 'manual') : null,
          currentVersionId: current ? reqMap(versionId, current.id) : null,
          contentHash: doc.pending?.blobSha256 ?? current?.blobSha256 ?? null,
          metadata: remapMetadata(
            doc.pending === null
              ? doc.metadata
              : { ...doc.metadata, originalFilename: doc.pending.originalFilename },
            { wikiPageId },
          ),
          lastSyncedAt: doc.lastSyncedAt === null ? null : new Date(doc.lastSyncedAt),
          tagIds: [
            ...new Set(doc.tags.map((n) => tagByName.get(n)).filter((id) => id !== undefined)),
          ],
          versions: doc.versions.map((ver) => ({
            id: reqMap(versionId, ver.id),
            version: ver.version,
            origin: ver.origin,
            parentVersionId: optMap(versionId, ver.parentVersionId),
            metadata: remapMetadata(withoutRuntimeMetadata(ver.metadata), {
              wikiPageId,
              wikiVersionId: wikiVersionByOldId,
            }),
            faq: ver.faq,
            blobSha256: ver.blobSha256,
            markdownSha256: ver.markdownSha256 ?? EMPTY_SHA256,
            originalFilename: ver.originalFilename,
            mimeType: ver.mimeType,
            sizeBytes: ver.sizeBytes,
            sourceRevision: ver.sourceRevision,
            parseStatus: ver.parseStatus,
            pageMap: ver.pageMap,
            images: ver.images.map(({ path: _path, ...image }) => image),
            chunks: ver.chunks.map((c) => ({
              ...c,
              id: reqMap(chunkId, c.id),
              searchText: isVectorRole(c.metadata) ? '' : segmentForSearch(c.content),
            })),
          })),
        };
      }),
      wikiPages: manifest.wikiPages.map((page) => ({
        id: reqMap(wikiPageId, page.id),
        slug: page.slug,
        title: page.title,
        parentId: optMap(wikiPageId, page.parentId),
        position: page.position,
        status: page.status,
        currentVersionId:
          page.currentVersionId === null
            ? null
            : reqMap(wikiVersionId, `${page.id}/${page.currentVersionId}`),
        versions: page.versions.map((ver) => ({
          id: reqMap(wikiVersionId, `${page.id}/${ver.id}`),
          version: ver.version,
          markdown: ver.markdown,
          sourceChunkIds: [
            ...ver.sourceChunkIds.map((id) => reqMap(chunkId, id)),
            ...ver.unresolvedSourceChunkIds,
          ],
          model: ver.model,
          generatedBy: ver.generatedBy,
        })),
        sources: page.sources.map((s) => ({
          documentId: optMap(documentId, s.documentId),
          versionId: optMap(versionId, s.versionId),
          chunkId: optMap(chunkId, s.chunkId),
          stale: s.stale,
        })),
      })),
    });
  } catch (err) {
    await Promise.all([...createdDirs].map((dir) => rm(dir, { recursive: true, force: true })));
    if (isPgCode(err, '23505'))
      fail('CONFLICT', `知识库 slug「${manifest.base.slug}」或内置 server 名称已被占用`);
    throw err;
  }

  return {
    baseId,
    serverId,
    counts: {
      folders: manifest.folders.length,
      tags: manifest.tags.length,
      documents: manifest.documents.length,
      versions: versionId.size,
      chunks: chunkId.size,
      wikiPages: manifest.wikiPages.length,
    },
  };
}
