import { mkdir, rm, stat } from 'node:fs/promises';
import * as core from '@agentport/core';
import { type Database, newId, repo } from '@agentport/db';
import { type KnowledgeModelProfileKind, supportsKnowledgeImageVectors } from '@agentport/shared';
import { isPgCode } from '../../../http/errors.js';
import { collectPages } from '../../../http/pagination.js';
import { encodeZipArchive, invalid, readZipArchive } from '../../../lib/package-zip.js';
import * as s from '../shared.js';
import * as m from './manifest.js';

const rk = repo.knowledge;
function cfail(msg: string): never {
  core.fail('CONFLICT', msg);
}
const assertLimit = (count: number, max: number, label: string) => {
  if (count > max) cfail(`${label}数量超过 ${max} 个，请拆分知识库后重试`);
};
function bad(msg: string, path?: string): never {
  return invalid(msg, path);
}

async function requireAsset(path: string, sha: string, maxBytes: number, label: string) {
  const data = await Bun.file(path)
    .bytes()
    .catch(() => null);
  if (!data) cfail(`${label}缺失，无法导出`);
  if (core.sha256Hex(data) !== sha) cfail(`${label}与记录的 sha256 不符，无法导出`);
  if (data.length > maxBytes) cfail(`${label}超过 ${maxBytes} 字节，无法导出`);
  return data;
}

async function exportDocVersion(
  db: Database,
  kDir: string,
  doc: s.DocumentRow,
  ver: s.VersionRow,
  addFile: (path: string, data: Uint8Array) => void,
  exportedChunkIds: Set<string>,
) {
  const verLbl = `文档「${doc.title}」`;
  const orig = await requireAsset(
    core.knowledgeBlobPath(kDir, ver.blobSha256),
    ver.blobSha256,
    m.MAX_ORIGINAL_BYTES,
    `${verLbl}的原件（版本 ${ver.version}）`,
  );
  const md = await Bun.file(core.knowledgeVersionMarkdownPath(kDir, doc.id, ver.id))
    .text()
    .catch(() => null);
  const chunks = await collectPages((o) => rk.listChunkSummaries(db, ver.id, o));
  for (const c of chunks) exportedChunkIds.add(c.id);
  const dir = `documents/${doc.id}/${ver.id}`;
  addFile(`${dir}/original`, orig);
  if (md !== null) addFile(`${dir}/markdown.md`, Buffer.from(md, 'utf8'));
  const images = [];
  const seen = new Set<string>();
  let imageBytes = 0;
  for (const img of ver.images) {
    const prob = m.imageNameProblem(img.name);
    if (prob !== null) cfail(`${verLbl}的图片名「${img.name}」${prob}，无法导出`);
    if (seen.has(img.name)) cfail(`${verLbl}的图片「${img.name}」重复，无法导出`);
    seen.add(img.name);
    const imgPath = core.knowledgeVersionImagePath(kDir, doc.id, ver.id, img.name);
    const data = await requireAsset(
      imgPath,
      img.sha256,
      m.MAX_IMAGE_BYTES,
      `${verLbl}的图片「${img.name}」（版本 ${ver.version}）`,
    );
    imageBytes += data.length;
    if (imageBytes > m.MAX_VERSION_IMAGE_BYTES)
      cfail(
        `${verLbl}的图片总大小超过 ${m.MAX_VERSION_IMAGE_BYTES} 字节（版本 ${ver.version}），无法导出`,
      );
    const path = m.imagePathFor(dir, img.name);
    addFile(path, data);
    images.push({ ...img, path });
  }
  return {
    ...ver,
    metadata: m.withoutRuntimeMetadata(ver.metadata),
    originalPath: `${dir}/original`,
    markdownPath: md === null ? null : `${dir}/markdown.md`,
    markdownSha256: md === null ? null : core.sha256Hex(Buffer.from(md, 'utf8')),
    images,
    chunks: chunks.map((c) => s.omitKeys(c, 'documentId', 'versionId')),
  };
}

export async function exportKnowledgePackage(db: Database, kDir: string, baseId: string) {
  const base = await rk.getBase(db, baseId);
  if (!base) return null;
  const [embedding, rerank, asr] = await Promise.all([
    rk.getModelProfileWithSecret(db, base.embeddingProfileId),
    base.rerankProfileId ? rk.getModelProfileWithSecret(db, base.rerankProfileId) : null,
    base.asrProfileId ? rk.getModelProfileWithSecret(db, base.asrProfileId) : null,
  ]);
  if (!embedding) cfail('知识库引用的 embedding profile 不存在，无法导出');
  if (base.rerankProfileId && !rerank) cfail('知识库引用的 rerank profile 不存在，无法导出');
  if (base.asrProfileId && asr?.kind !== 'asr')
    cfail('知识库引用的 ASR profile 不存在或类型不符，无法导出');

  const [folders, tags, documents, wikiPages] = await Promise.all([
    collectPages((o) => rk.listFolders(db, baseId, o)),
    rk.listTags(db, baseId),
    collectPages((o) => rk.listDocuments(db, { ...o, baseId })),
    collectPages((o) => rk.listWikiPages(db, baseId, o)),
  ]);
  assertLimit(folders.length, m.MAX_FOLDERS, '文件夹');
  assertLimit(tags.length, m.MAX_TAGS, '标签');
  assertLimit(documents.length, m.MAX_DOCUMENTS, '文档');
  assertLimit(wikiPages.length, m.MAX_WIKI_PAGES, 'Wiki 页面');

  const [tagNames, wikiSources] = await Promise.all([
    rk.getDocumentTagNames(
      db,
      documents.map((r) => r.id),
    ),
    rk.listWikiSourcesByPageIds(
      db,
      wikiPages.map((r) => r.id),
    ),
  ]);
  const entries: Record<string, Uint8Array> = {};
  const files: m.Manifest['files'] = [];
  const addFile = (path: string, data: Uint8Array) => {
    entries[path] = data;
    files.push({ path, sha256: core.sha256Hex(data), size: data.length });
  };
  const docPackages: unknown[] = [];
  const exportedChunkIds = new Set<string>();

  for (const doc of documents) {
    const versions = await collectPages((o) => rk.listVersions(db, doc.id, o));
    const { knowledgeSourceId: _source, ...docMeta } = doc.metadata;
    const baseDoc = {
      ...doc,
      tags: tagNames.get(doc.id) ?? [],
      metadata: docMeta,
      lastSyncedAt: doc.lastSyncedAt?.toISOString() ?? null,
    };
    if (!versions.length) {
      if (doc.contentKind === 'wiki') continue;
      if (doc.currentVersionId !== null) cfail(`文档「${doc.title}」的当前版本缺失，无法导出`);
      if (!doc.contentHash) cfail(`文档「${doc.title}」没有待处理的原件，无法导出`);
      const blob = core.knowledgeBlobPath(kDir, doc.contentHash);
      const orig = await requireAsset(
        blob,
        doc.contentHash,
        m.MAX_ORIGINAL_BYTES,
        `文档「${doc.title}」的待处理原件`,
      );
      if (doc.sizeBytes !== orig.length)
        cfail(`文档「${doc.title}」的声明大小与待处理原件不符，无法导出`);
      const origName = docMeta.originalFilename;
      const name =
        typeof origName === 'string' && origName.length > 0 ? origName : `${doc.title}.md`;
      const originalPath = `documents/${doc.id}/pending/original`;
      addFile(originalPath, orig);
      const pending = {
        originalPath,
        originalFilename: name.slice(0, 255),
        mimeType: doc.mimeType,
        sizeBytes: orig.length,
        blobSha256: doc.contentHash,
      };
      docPackages.push({ ...baseDoc, currentVersionId: null, versions: [], pending });
      continue;
    }
    const verPackages = [];
    for (const ver of versions)
      verPackages.push(await exportDocVersion(db, kDir, doc, ver, addFile, exportedChunkIds));
    docPackages.push({ ...baseDoc, versions: verPackages, pending: null });
  }

  const wikiExport = await Promise.all(
    wikiPages.map(async (page) => ({
      ...page,
      versions: (await collectPages((o) => rk.listWikiVersions(db, page.id, o))).map((v) => ({
        ...v,
        sourceChunkIds: v.sourceChunkIds.filter((id) => exportedChunkIds.has(id)),
        unresolvedSourceChunkIds: v.sourceChunkIds.filter((id) => !exportedChunkIds.has(id)),
      })),
      sources: wikiSources.filter((r) => r.pageId === page.id),
    })),
  );
  const checked = m.manifestSchema.safeParse({
    format: m.KNOWLEDGE_PACKAGE_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    base: {
      ...base,
      embeddingProfileName: embedding.name,
      rerankProfileName: rerank?.name ?? null,
      embeddingProfile: embedding,
      asrProfileName: asr?.name ?? null,
      asrProfile: asr ? { protocol: 'openai_transcriptions' as const, model: asr.model } : null,
    },
    folders,
    tags,
    documents: docPackages,
    wikiPages: wikiExport,
    files,
  });
  if (!checked.success) {
    const first = checked.error.issues[0];
    cfail(
      `知识库内容不符合导入格式：${first?.path.join('.') ?? ''} ${first?.message ?? ''}`.trim(),
    );
  }
  const contents = new Map(Object.entries(entries));
  m.validateReferences(checked.data, contents);
  await m.validateAudioPackage(checked.data, contents, 'export', core.inspectKnowledgeAudio);
  entries['manifest.json'] = Buffer.from(JSON.stringify(checked.data), 'utf8');
  return {
    filename: `${base.slug}.knowledge.zip`,
    body: await encodeZipArchive(entries, {
      ...m.ZIP_READ_LIMITS,
      maxArchiveBytes: m.KNOWLEDGE_PACKAGE_MAX_BYTES,
      verify: true,
    }),
  };
}

function parseManifest(raw: Uint8Array | undefined): m.Manifest {
  if (!raw) bad('知识包缺少 manifest.json', 'manifest.json');
  if (raw.length > m.MAX_MANIFEST_BYTES) bad('manifest.json 超过大小上限', 'manifest.json');
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(raw).toString('utf8'));
  } catch {
    bad('manifest.json 不是合法 JSON', 'manifest.json');
  }
  const parsed = m.manifestSchema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    bad(
      `manifest.json 不合法：${first?.path.join('.') ?? ''} ${first?.message ?? ''}`.trim(),
      'manifest.json',
    );
  }
  return parsed.data;
}

function verifiedFiles(files: Map<string, { data: Buffer }>, manifest: m.Manifest) {
  const listed = new Map<string, { sha256: string; size: number }>();
  for (const file of manifest.files) {
    m.assertEntryPath(file.path);
    if (file.path === 'manifest.json') bad('manifest.json 不能登记在 files 中', file.path);
    if (listed.has(file.path)) bad(`manifest 中文件「${file.path}」重复`, file.path);
    listed.set(file.path, file);
  }
  for (const [path, entry] of files) {
    if (path === 'manifest.json') continue;
    const expected = listed.get(path);
    if (!expected) bad(`知识包包含未登记的条目「${path}」`, path);
    if (expected.size !== entry.data.length) bad(`「${path}」大小与 manifest 不符`, path);
    if (expected.sha256 !== core.sha256Hex(entry.data)) bad(`「${path}」内容与 sha256 不符`, path);
  }
  const verified = new Map<string, Uint8Array>();
  for (const path of listed.keys()) {
    const entry = files.get(path);
    if (!entry) bad(`知识包缺少文件「${path}」`, path);
    verified.set(path, entry.data);
  }
  return verified;
}

async function storeBlob(knowledgeDir: string, expectedSha: string, data: Uint8Array) {
  if (core.sha256Hex(data) !== expectedSha) bad('原件内容与 manifest 的 sha256 不符');
  if (!(await stat(core.knowledgeBlobPath(knowledgeDir, expectedSha)).catch(() => null)))
    await s.storeBlob(knowledgeDir, data);
}

const req = <T>(value: T | undefined, key: string): T => {
  if (value === undefined) throw new Error(`知识库包导入缺少条目：${key}`);
  return value;
};
const reqMap = (map: Map<string, string>, key: string) => req(map.get(key), key);
const optMap = (map: Map<string, string>, key: string | null) =>
  key === null ? null : reqMap(map, key);
const idMap = <T extends { id: string }>(
  items: readonly T[],
  prefix: Parameters<typeof newId>[0],
) => new Map(items.map((x) => [x.id, newId(prefix)]));

function remapMetadata(
  metadata: Record<string, unknown>,
  maps: Record<string, Map<string, string>>,
) {
  const next = { ...metadata };
  for (const [key, map] of Object.entries(maps)) {
    const val = next[key];
    if (typeof val !== 'string') continue;
    const mapped = map.get(val);
    if (mapped === undefined) delete next[key];
    else next[key] = mapped;
  }
  return next;
}

async function needProfile(db: Database, kind: KnowledgeModelProfileKind, name: string) {
  return (
    (await rk.findModelProfileByName(db, kind, name)) ??
    cfail(`缺少 ${kind} 模型 profile「${name}」；请先创建同名 profile 再导入`)
  );
}

async function resolveImportProfiles(db: Database, manifest: m.Manifest) {
  const b = manifest.base;
  const emb = await needProfile(db, 'embedding', b.embeddingProfileName);
  const hasImages = manifest.documents.some((d) =>
    d.versions.some((v) => v.chunks.some((c) => c.kind === 'image')),
  );
  if (
    (b.settings.imageProcessing.enabled || hasImages) &&
    (b.embeddingProfile.model !== emb.model ||
      b.embeddingProfile.embeddingProtocol !== emb.embeddingProtocol)
  )
    cfail(
      `本机 profile「${emb.name}」与包内 embedding 协议/模型不一致；光描述可用但向量空间不同，请先创建匹配的 profile`,
    );
  if (
    b.settings.imageProcessing.imageVectorEnabled &&
    !supportsKnowledgeImageVectors({
      protocol: emb.embeddingProtocol,
      model: emb.model,
      supportsImageInput: emb.imageInputEnabled,
    })
  )
    cfail(
      `包内启用了图片向量，但本机 profile「${emb.name}」不具备 cohere_v2 + embed-v4.0 图片能力`,
    );
  const rerankId =
    b.rerankProfileName === null ? null : (await needProfile(db, 'rerank', b.rerankProfileName)).id;
  let asrId: string | null = null;
  if (b.asrProfileName !== null) {
    const expectedModel = b.asrProfile?.model;
    if (expectedModel === undefined)
      core.fail('INVALID_INPUT', '包内 ASR profile 名称缺少协议与模型，无法匹配本机配置');
    const asr = await rk.findModelProfileByName(db, 'asr', b.asrProfileName);
    if (!asr?.enabled || asr.model !== expectedModel)
      cfail(
        `缺少匹配的 ASR 模型 profile「${b.asrProfileName}」（需启用且 model=${expectedModel}）；请先创建同名 profile 再导入`,
      );
    asrId = asr.id;
  }
  return { embeddingId: emb.id, rerankId, asrId };
}

export async function importKnowledgePackage(
  db: Database,
  knowledgeDir: string,
  archive: Buffer,
  ownerBusinessId?: string,
) {
  const files = await readZipArchive(archive, {
    ...m.ZIP_READ_LIMITS,
    maxArchiveBytes: m.KNOWLEDGE_PACKAGE_MAX_BYTES,
  });
  const manifest = parseManifest(files.get('manifest.json')?.data);
  if (manifest.base.settings.chunkOverlap >= manifest.base.settings.chunkTokens)
    core.fail('INVALID_INPUT', s.CHUNK_OVERLAP_INVALID_MESSAGE);
  const contents = verifiedFiles(files, manifest);
  m.validateReferences(manifest, contents);
  await m.validateAudioPackage(manifest, contents, 'import', core.inspectKnowledgeAudio);

  const { embeddingId, rerankId, asrId } = await resolveImportProfiles(db, manifest);
  if (await rk.getBase(db, manifest.base.slug))
    cfail(`知识库 slug「${manifest.base.slug}」已被占用；请先删除同名知识库再导入`);

  const folderId = idMap(manifest.folders, 'knowledgeFolder');
  const tagId = idMap(manifest.tags, 'knowledgeTag');
  const documentId = idMap(manifest.documents, 'knowledgeDocument');
  const versionId = new Map<string, string>();
  const chunkId = new Map<string, string>();
  for (const d of manifest.documents)
    for (const v of d.versions) {
      versionId.set(v.id, newId('knowledgeVersion'));
      for (const c of v.chunks) chunkId.set(c.id, newId('knowledgeChunk'));
    }
  const wikiPageId = idMap(manifest.wikiPages, 'knowledgeWikiPage');
  const wikiVersionId = new Map<string, string>();
  const wikiVersionByOldId = new Map<string, string>();
  for (const p of manifest.wikiPages)
    for (const v of p.versions) {
      const next = newId('knowledgeWikiVersion');
      wikiVersionId.set(`${p.id}/${v.id}`, next);
      wikiVersionByOldId.set(v.id, next);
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
        const dir = core.knowledgeVersionDir(knowledgeDir, newDocId, vId);
        if (ver.markdownPath !== null) {
          createdDirs.add(dir);
          await mkdir(dir, { recursive: true });
          const mdPath = core.knowledgeVersionMarkdownPath(knowledgeDir, newDocId, vId);
          await Bun.write(mdPath, req(contents.get(ver.markdownPath), ver.markdownPath));
        }
        if (ver.images.length > 0) {
          createdDirs.add(dir);
          await mkdir(core.knowledgeVersionImagesDir(knowledgeDir, newDocId, vId), {
            recursive: true,
          });
          for (const img of ver.images) {
            const imgPath = core.knowledgeVersionImagePath(knowledgeDir, newDocId, vId, img.name);
            await Bun.write(imgPath, req(contents.get(img.path), img.path));
          }
        }
      }
      if (doc.pending !== null)
        await storeBlob(
          knowledgeDir,
          doc.pending.blobSha256,
          req(contents.get(doc.pending.originalPath), doc.pending.originalPath),
        );
    }

    const tagByName = new Map(manifest.tags.map((t) => [t.name, tagId.get(t.id)]));
    const { slug, name, description, status, settings } = manifest.base;
    const mappedDocs = manifest.documents.map((doc) => {
      const current = doc.versions.find((v) => v.id === doc.currentVersionId);
      const docStatus: 'disabled' | 'ready' | 'pending' =
        doc.status === 'disabled'
          ? 'disabled'
          : current && current.chunks.length > 0
            ? 'ready'
            : 'pending';
      const { tags: _t, versions: _vs, pending, lastSyncedAt, metadata, ...docBase } = doc;
      return {
        ...docBase,
        id: reqMap(documentId, doc.id),
        folderId: optMap(folderId, doc.folderId),
        status: docStatus,
        disabledReason: docStatus === 'disabled' ? (doc.disabledReason ?? 'manual') : null,
        currentVersionId: current ? reqMap(versionId, current.id) : null,
        contentHash: pending?.blobSha256 ?? current?.blobSha256 ?? null,
        metadata: remapMetadata(
          pending === null ? metadata : { ...metadata, originalFilename: pending.originalFilename },
          { wikiPageId },
        ),
        lastSyncedAt: lastSyncedAt === null ? null : new Date(lastSyncedAt),
        tagIds: [
          ...new Set(doc.tags.map((n) => tagByName.get(n)).filter((id) => id !== undefined)),
        ],
        versions: doc.versions.map((ver) => ({
          ...s.omitKeys(ver, 'originalPath', 'markdownPath'),
          id: reqMap(versionId, ver.id),
          parentVersionId: optMap(versionId, ver.parentVersionId),
          metadata: remapMetadata(m.withoutRuntimeMetadata(ver.metadata), {
            wikiPageId,
            wikiVersionId: wikiVersionByOldId,
          }),
          markdownSha256: ver.markdownSha256 ?? m.EMPTY_SHA256,
          images: ver.images.map(({ path: _path, ...image }) => image),
          chunks: ver.chunks.map((c) => ({
            ...c,
            id: reqMap(chunkId, c.id),
            searchText: m.isVectorRole(c.metadata) ? '' : core.segmentForSearch(c.content),
          })),
        })),
      };
    });
    const mappedWiki = manifest.wikiPages.map((p) => ({
      id: reqMap(wikiPageId, p.id),
      slug: p.slug,
      title: p.title,
      parentId: optMap(wikiPageId, p.parentId),
      position: p.position,
      status: p.status,
      currentVersionId:
        p.currentVersionId === null ? null : reqMap(wikiVersionId, `${p.id}/${p.currentVersionId}`),
      versions: p.versions.map((v) => ({
        id: reqMap(wikiVersionId, `${p.id}/${v.id}`),
        version: v.version,
        markdown: v.markdown,
        model: v.model,
        generatedBy: v.generatedBy,
        sourceChunkIds: [
          ...v.sourceChunkIds.map((id) => reqMap(chunkId, id)),
          ...v.unresolvedSourceChunkIds,
        ],
      })),
      sources: p.sources.map((src) => ({
        documentId: optMap(documentId, src.documentId),
        versionId: optMap(versionId, src.versionId),
        chunkId: optMap(chunkId, src.chunkId),
        stale: src.stale,
      })),
    }));
    await rk.importKnowledgePackage(db, {
      baseId,
      serverId,
      ownerBusinessId: ownerBusinessId ?? null,
      base: {
        slug,
        name,
        description,
        status,
        settings,
        embeddingProfileId: embeddingId,
        rerankProfileId: rerankId,
        asrProfileId: asrId,
      },
      folders: manifest.folders.map((f) => ({
        id: reqMap(folderId, f.id),
        parentId: optMap(folderId, f.parentId),
        name: f.name,
        path: m.folderPath(f, manifest),
      })),
      tags: manifest.tags.map((t) => ({ id: reqMap(tagId, t.id), name: t.name })),
      documents: mappedDocs,
      wikiPages: mappedWiki,
    });
  } catch (err) {
    await Promise.all([...createdDirs].map((dir) => rm(dir, { recursive: true, force: true })));
    if (isPgCode(err, '23505'))
      cfail(`知识库 slug「${manifest.base.slug}」或内置 server 名称已被占用`);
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
