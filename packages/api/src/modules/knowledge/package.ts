import { rm } from 'node:fs/promises';

import * as C from '@agentport/core';
import { type Database, newId, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { isPgCode } from '../../http/errors.js';
import { collectPages } from '../../http/pagination.js';
import * as Z from '../../lib/package-zip.js';
import * as M from './common.js';
import {
  assertEntry,
  checkImages,
  folderPath,
  type Manifest,
  manifestSchema,
  MAX_ORIG,
  PKG_FMT,
  validateAudio,
  validateRefs,
} from './package-schema.js';

export const KNOWLEDGE_PACKAGE_MAX_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST = 64 * 1024 * 1024;
const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const ZIP_LIM: Z.ZipReadLimits = {
  maxEntries: 5_000,
  maxUncompressedBytes: 128 * 1024 * 1024,
  maxEntryBytes: MAX_MANIFEST,
};

const K = repo.knowledge;
const bad: typeof Z.invalid = Z.invalid;
const conf: typeof Z.conflict = Z.conflict;
const stripRuntime = ({ faqImport: _b, faqImportJobId: _j, indexingJobId: _ij, ...r }: Record<string, unknown>) => r;
const isVec = (m: Record<string, unknown>) => {
  const p = S.knowledgeImageChunkMetadataSchema.safeParse(m);
  return p.success && p.data.imageRole === 'vector';
};

async function readBlob(dir: string, shaHex: string, title: string, ver?: number) {
  const data = await Bun.file(C.knowledgeBlobPath(dir, shaHex))
    .bytes()
    .catch(() => null);
  const [suf, kind] = ver === undefined ? ['', '待处理原件'] : [`（版本 ${ver}）`, '原件'];
  if (!data) conf(`文档「${title}」的${kind}缺失${suf}，无法导出`);
  if (C.sha256Hex(data) !== shaHex) conf(`文档「${title}」的${kind}与记录的 sha256 不符，无法导出`);
  if (data.length > MAX_ORIG) conf(`文档「${title}」的原件超过 ${MAX_ORIG} 字节${suf}，无法导出`);
  return data;
}

export async function exportKnowledgePackage(db: Database, dir: string, baseId: string) {
  const base = await K.getBase(db, baseId);
  if (!base) return null;
  const [emb, rer, asr, folders, tags, docs, wikiPages] = await Promise.all([
    K.getModelProfileWithSecret(db, base.embeddingProfileId),
    base.rerankProfileId ? K.getModelProfileWithSecret(db, base.rerankProfileId) : null,
    base.asrProfileId ? K.getModelProfileWithSecret(db, base.asrProfileId) : null,
    collectPages((o) => K.listFolders(db, baseId, o)),
    K.listTags(db, baseId),
    collectPages((o) => K.listDocuments(db, { ...o, baseId })),
    collectPages((o) => K.listWikiPages(db, baseId, o)),
  ]);
  if (!emb) conf('知识库引用的 embedding profile 不存在，无法导出');
  if (base.rerankProfileId && !rer) conf('知识库引用的 rerank profile 不存在，无法导出');
  if (base.asrProfileId && asr?.kind !== 'asr') conf('知识库引用的 ASR profile 不存在或类型不符，无法导出');

  const [tagNames, wikiSrcs] = await Promise.all([
    K.getDocumentTagNames(
      db,
      docs.map((d) => d.id),
    ),
    K.listWikiSourcesByPageIds(
      db,
      wikiPages.map((p) => p.id),
    ),
  ]);
  for (const [n, max, label] of [
    [folders.length, 2_000, '文件夹'],
    [tags.length, 2_000, '标签'],
    [docs.length, 2_000, '文档'],
    [wikiPages.length, 1_000, 'Wiki 页面'],
  ] as const)
    Z.assertLimit(n, max, `${label}数量超过 ${max} 个，请拆分知识库后重试`, 'CONFLICT');

  const entries: Record<string, Uint8Array> = {};
  const files: Manifest['files'] = [];
  const addFile = (path: string, data: Uint8Array) => {
    entries[path] = data;
    files.push({ path, sha256: C.sha256Hex(data), size: data.length });
  };

  const docPkgs: unknown[] = [];
  const exportedChunks = new Set<string>();
  for (const doc of docs) {
    const vers = await collectPages((o) => K.listVersions(db, doc.id, o));
    const { knowledgeSourceId: _ks, ...meta } = doc.metadata;
    const common = {
      ...doc,
      tags: tagNames.get(doc.id) ?? [],
      metadata: meta,
      lastSyncedAt: doc.lastSyncedAt?.toISOString() ?? null,
    };
    if (!vers.length) {
      if (doc.contentKind === 'wiki') continue;
      if (doc.currentVersionId !== null) conf(`文档「${doc.title}」的当前版本缺失，无法导出`);
      if (!doc.contentHash) conf(`文档「${doc.title}」没有待处理的原件，无法导出`);
      const orig = await readBlob(dir, doc.contentHash, doc.title);
      if (doc.sizeBytes !== orig.length) conf(`文档「${doc.title}」的声明大小与待处理原件不符，无法导出`);
      const origFn =
        typeof meta.originalFilename === 'string' && meta.originalFilename ? meta.originalFilename : `${doc.title}.md`;
      const originalPath = `documents/${doc.id}/pending/original`;
      addFile(originalPath, orig);
      docPkgs.push({
        ...common,
        currentVersionId: null,
        versions: [],
        pending: {
          originalPath,
          originalFilename: origFn.slice(0, 255),
          mimeType: doc.mimeType,
          sizeBytes: orig.length,
          blobSha256: doc.contentHash,
        },
      });
      continue;
    }
    const verPkgs: unknown[] = [];
    for (const v of vers) {
      const orig = await readBlob(dir, v.blobSha256, doc.title, v.version);
      const md = await M.readVersionMarkdown(dir, doc.id, v.id);
      const mdBuf = md === null ? null : Buffer.from(md, 'utf8');
      const chunks = await collectPages((o) => K.listChunkSummaries(db, v.id, o));
      for (const c of chunks) exportedChunks.add(c.id);
      const vDir = `documents/${doc.id}/${v.id}`;
      addFile(`${vDir}/original`, orig);
      if (mdBuf !== null) addFile(`${vDir}/markdown.md`, mdBuf);

      const images: unknown[] = [];
      await checkImages(v.images, {
        getData: (img) =>
          Bun.file(C.knowledgeVersionImagePath(dir, doc.id, v.id, img.name))
            .bytes()
            .catch(() => null),
        expectedDir: vDir,
        prefix: `文档「${doc.title}」的`,
        verSuf: `（版本 ${v.version}）`,
        fail: (msg) => conf(`${msg}，无法导出`),
        onValid: (img, data, path) => {
          addFile(path, data);
          images.push({ ...img, path });
        },
      });
      verPkgs.push({
        ...v,
        metadata: stripRuntime(v.metadata),
        originalPath: `${vDir}/original`,
        markdownPath: mdBuf === null ? null : `${vDir}/markdown.md`,
        markdownSha256: mdBuf === null ? null : C.sha256Hex(mdBuf),
        images,
        chunks,
      });
    }
    docPkgs.push({ ...common, versions: verPkgs, pending: null });
  }

  const wikiSrcByPage = Map.groupBy(wikiSrcs, (r) => r.pageId);
  const wikiPkgs = await Promise.all(
    wikiPages.map(async (p) => ({
      ...p,
      versions: (await collectPages((o) => K.listWikiVersions(db, p.id, o))).map(({ sourceChunkIds, ...v }) => ({
        ...v,
        sourceChunkIds: sourceChunkIds.filter((id) => exportedChunks.has(id)),
        unresolvedSourceChunkIds: sourceChunkIds.filter((id) => !exportedChunks.has(id)),
      })),
      sources: wikiSrcByPage.get(p.id) ?? [],
    })),
  );

  const checked = Z.parseSchemaOrFail(
    manifestSchema,
    {
      format: PKG_FMT,
      version: 1,
      exportedAt: new Date().toISOString(),
      base: {
        ...base,
        embeddingProfileName: emb.name,
        rerankProfileName: rer?.name ?? null,
        embeddingProfile: emb,
        asrProfileName: asr?.name ?? null,
        asrProfile: asr ? { protocol: 'openai_transcriptions' as const, model: asr.model } : null,
      },
      folders,
      tags,
      documents: docPkgs,
      wikiPages: wikiPkgs,
      files,
    },
    (i) => ({
      code: 'CONFLICT',
      message: `知识库内容不符合导入格式：${i?.path.join('.') ?? ''} ${i?.message ?? ''}`.trim(),
    }),
  );
  const contents = new Map(Object.entries(entries));
  await validateRefs(checked, contents);
  await validateAudio(checked, contents, true);
  entries['manifest.json'] = Buffer.from(JSON.stringify(checked), 'utf8');

  const body = Z.packBinaryZipVerified(entries, {
    maxBytes: KNOWLEDGE_PACKAGE_MAX_BYTES,
    limits: ZIP_LIM,
    label: '知识包',
    splitHint: '请拆分知识库后重试',
    verifyPrefix: '导出的知识包不符合导入约束：',
  });
  return { filename: `${base.slug}.knowledge.zip`, body };
}

const get = <T>(m: Map<string, T>, k: string): T => {
  const v = m.get(k);
  if (v === undefined) throw new Error(`知识库包导入缺少条目：${k}`);
  return v;
};
const opt = (m: Map<string, string>, k: string | null) => (k === null ? null : get(m, k));
const idMap = (xs: ReadonlyArray<{ id: string }>, kind: Parameters<typeof newId>[0]) =>
  new Map(xs.map((x) => [x.id, newId(kind)]));

export async function importKnowledgePackage(
  db: Database,
  dir: string,
  archive: Buffer,
  opts: { ownerBusinessId?: string; canPublish: boolean; audit?: { actor: string; requestId?: string } },
) {
  if (!archive.length) bad('知识包是空的');
  if (archive.length > KNOWLEDGE_PACKAGE_MAX_BYTES)
    C.fail('PAYLOAD_TOO_LARGE', `知识包超过 ${KNOWLEDGE_PACKAGE_MAX_BYTES} 字节`);
  const files = Z.decodeZipEntries(archive, ZIP_LIM);
  const rawM = files.get('manifest.json')?.data;
  if (!rawM) bad('知识包缺少 manifest.json', 'manifest.json');
  if (rawM.length > MAX_MANIFEST) bad('manifest.json 超过大小上限', 'manifest.json');
  const m = Z.parseSchemaOrFail(
    manifestSchema,
    Z.parseJsonStrict(rawM.toString('utf8'), 'manifest.json 不是合法 JSON', 'manifest.json'),
    (i) => ({
      message: `manifest.json 不合法：${i?.path.join('.') ?? ''} ${i?.message ?? ''}`.trim(),
      path: 'manifest.json',
    }),
  );
  if (m.base.settings.chunkOverlap >= m.base.settings.chunkTokens) bad(M.CHUNK_OVERLAP_INVALID_MESSAGE);

  const contents = new Map<string, Uint8Array>();
  for (const f of m.files) {
    assertEntry(f.path);
    if (f.path === 'manifest.json') bad('manifest.json 不能登记在 files 中', f.path);
    if (contents.has(f.path)) bad(`manifest 中文件「${f.path}」重复`, f.path);
    const data = files.get(f.path)?.data;
    if (data === undefined) bad(`知识包缺少文件「${f.path}」`, f.path);
    if (f.size !== data.length) bad(`「${f.path}」大小与 manifest 不符`, f.path);
    if (f.sha256 !== C.sha256Hex(data)) bad(`「${f.path}」内容与 sha256 不符`, f.path);
    contents.set(f.path, data);
  }
  for (const p of files.keys()) if (p !== 'manifest.json' && !contents.has(p)) bad(`知识包包含未登记的条目「${p}」`, p);
  await validateRefs(m, contents);
  await validateAudio(m, contents, false);
  if (
    !opts.canPublish &&
    (m.documents.some((d) => d.currentVersionId !== null) ||
      m.wikiPages.some((p) => p.currentVersionId !== null || p.status === 'published' || p.status === 'stale'))
  )
    C.fail('FORBIDDEN', '导入包含已发布文档或 Wiki 指针的知识包需要 knowledge.publish 权限');

  const { base: mb } = m;
  const [emb, rer, asr] = await Promise.all([
    K.findModelProfileByName(db, 'embedding', mb.embeddingProfileName),
    mb.rerankProfileName !== null ? K.findModelProfileByName(db, 'rerank', mb.rerankProfileName) : null,
    mb.asrProfileName !== null ? K.findModelProfileByName(db, 'asr', mb.asrProfileName) : null,
  ]);
  if (!emb) conf(`缺少 embedding 模型 profile「${mb.embeddingProfileName}」；请先创建同名 profile 再导入`);
  const needsImg =
    mb.settings.imageProcessing.enabled ||
    m.documents.some((d) => d.versions.some((v) => v.chunks.some((c) => c.kind === 'image')));
  if (
    needsImg &&
    (mb.embeddingProfile.model !== emb.model || mb.embeddingProfile.embeddingProtocol !== emb.embeddingProtocol)
  )
    conf(
      `本机 profile「${emb.name}」与包内 embedding 协议/模型不一致；光描述可用但向量空间不同，请先创建匹配的 profile`,
    );
  if (
    mb.settings.imageProcessing.imageVectorEnabled &&
    !S.supportsKnowledgeImageVectors({
      protocol: emb.embeddingProtocol,
      model: emb.model,
      supportsImageInput: emb.imageInputEnabled,
    })
  )
    conf(`包内启用了图片向量，但本机 profile「${emb.name}」不具备 cohere_v2 + embed-v4.0 图片能力`);
  if (mb.rerankProfileName !== null && !rer)
    conf(`缺少 rerank 模型 profile「${mb.rerankProfileName}」；请先创建同名 profile 再导入`);
  if (mb.asrProfileName !== null) {
    const expModel = mb.asrProfile?.model;
    if (expModel === undefined) bad('包内 ASR profile 名称缺少协议与模型，无法匹配本机配置');
    if (!asr?.enabled || asr.model !== expModel)
      conf(
        `缺少匹配的 ASR 模型 profile「${mb.asrProfileName}」（需启用且 model=${expModel}）；请先创建同名 profile 再导入`,
      );
  }
  if (await K.baseSlugExists(db, mb.slug)) conf(`知识库 slug「${mb.slug}」已被占用；请先删除同名知识库再导入`);

  const allVers = m.documents.flatMap((d) => d.versions);
  const [fId, tId, dId, wpId, vId, cId] = [
    idMap(m.folders, 'knowledgeFolder'),
    idMap(m.tags, 'knowledgeTag'),
    idMap(m.documents, 'knowledgeDocument'),
    idMap(m.wikiPages, 'knowledgeWikiPage'),
    idMap(allVers, 'knowledgeVersion'),
    idMap(
      allVers.flatMap((v) => v.chunks),
      'knowledgeChunk',
    ),
  ];
  const wvEntries = m.wikiPages.flatMap((p) =>
    p.versions.map((v) => [p.id, v.id, newId('knowledgeWikiVersion')] as const),
  );
  const wvId = new Map(wvEntries.map(([p, v, id]) => [`${p}/${v}`, id]));
  const wvOld = new Map(wvEntries.map(([, v, id]) => [v, id]));
  const remap = (meta: Record<string, unknown>, maps: Record<string, Map<string, string>>) => {
    const out = { ...meta };
    for (const [k, map] of Object.entries(maps)) {
      if (typeof out[k] !== 'string') continue;
      const mapped = map.get(out[k] as string);
      if (mapped === undefined) delete out[k];
      else out[k] = mapped;
    }
    return out;
  };
  const saveBlob = async (expectedSha: string, data: Uint8Array) => {
    if (C.sha256Hex(data) !== expectedSha) bad('原件内容与 manifest 的 sha256 不符');
    await M.touchOrStoreBlob(dir, expectedSha, data);
  };

  const [baseId, serverId, createdDirs] = [newId('knowledgeBase'), newId('server'), new Set<string>()];
  const counts = {
    folders: m.folders.length,
    tags: m.tags.length,
    documents: m.documents.length,
    versions: vId.size,
    chunks: cId.size,
    wikiPages: m.wikiPages.length,
  };
  try {
    for (const doc of m.documents) {
      const nd = get(dId, doc.id);
      for (const v of doc.versions) {
        await saveBlob(v.blobSha256, get(contents, v.originalPath));
        const nv = get(vId, v.id);
        const vDir = C.knowledgeVersionDir(dir, nd, nv);
        if (v.markdownPath !== null) {
          createdDirs.add(vDir);
          await Bun.write(C.knowledgeVersionMarkdownPath(dir, nd, nv), get(contents, v.markdownPath));
        }
        if (v.images.length) {
          createdDirs.add(vDir);
          for (const img of v.images)
            await Bun.write(C.knowledgeVersionImagePath(dir, nd, nv, img.name), get(contents, img.path));
        }
      }
      if (doc.pending) await saveBlob(doc.pending.blobSha256, get(contents, doc.pending.originalPath));
    }
    const fById = new Map(m.folders.map((f) => [f.id, f]));
    const tagByName = new Map(m.tags.map((t) => [t.name, tId.get(t.id)]));
    await K.importKnowledgePackage(db, {
      baseId,
      serverId,
      ownerBusinessId: opts.ownerBusinessId ?? null,
      base: {
        ...Z.pick(mb, ['slug', 'name', 'description', 'status', 'settings']),
        embeddingProfileId: emb.id,
        rerankProfileId: rer?.id ?? null,
        asrProfileId: asr?.id ?? null,
      },
      folders: m.folders.map((f) => ({
        id: get(fId, f.id),
        parentId: opt(fId, f.parentId),
        name: f.name,
        path: folderPath(f, fById),
      })),
      tags: m.tags.map((t) => ({ id: get(tId, t.id), name: t.name })),
      documents: m.documents.map(({ tags: dTags, pending, versions, lastSyncedAt, ...doc }) => {
        const cur = versions.find((v) => v.id === doc.currentVersionId);
        const st = doc.status === 'disabled' ? 'disabled' : cur?.chunks.some((c) => c.enabled) ? 'ready' : 'pending';
        return {
          ...doc,
          id: get(dId, doc.id),
          folderId: opt(fId, doc.folderId),
          status: st,
          disabledReason: st === 'disabled' ? (doc.disabledReason ?? 'manual') : null,
          currentVersionId: cur ? get(vId, cur.id) : null,
          contentHash: pending?.blobSha256 ?? cur?.blobSha256 ?? null,
          metadata: remap(pending ? { ...doc.metadata, originalFilename: pending.originalFilename } : doc.metadata, {
            wikiPageId: wpId,
          }),
          lastSyncedAt: lastSyncedAt === null ? null : new Date(lastSyncedAt),
          tagIds: [...new Set(dTags.map((n) => tagByName.get(n)).filter((id) => id !== undefined))],
          versions: versions.map(({ originalPath: _op, markdownPath: _mp, ...v }) => ({
            ...v,
            id: get(vId, v.id),
            parentVersionId: opt(vId, v.parentVersionId),
            metadata: remap(stripRuntime(v.metadata), { wikiPageId: wpId, wikiVersionId: wvOld }),
            markdownSha256: v.markdownSha256 ?? EMPTY_SHA,
            images: v.images.map(({ path: _p, ...img }) => img),
            chunks: v.chunks.map((c) => ({
              ...c,
              id: get(cId, c.id),
              searchText: isVec(c.metadata) ? '' : C.segmentForSearch(c.content),
            })),
          })),
        };
      }),
      wikiPages: m.wikiPages.map((p) => ({
        ...p,
        id: get(wpId, p.id),
        parentId: opt(wpId, p.parentId),
        currentVersionId: p.currentVersionId === null ? null : get(wvId, `${p.id}/${p.currentVersionId}`),
        versions: p.versions.map(({ unresolvedSourceChunkIds, sourceChunkIds, ...v }) => ({
          ...v,
          id: get(wvId, `${p.id}/${v.id}`),
          sourceChunkIds: [...sourceChunkIds.map((id) => get(cId, id)), ...unresolvedSourceChunkIds],
        })),
        sources: p.sources.map((src) => ({
          documentId: opt(dId, src.documentId),
          versionId: opt(vId, src.versionId),
          chunkId: opt(cId, src.chunkId),
          stale: src.stale,
        })),
      })),
      ...(opts.audit ? { audit: { ...opts.audit, action: 'knowledge.base.imported', input: counts } } : {}),
    });
  } catch (err) {
    await Promise.all([...createdDirs].map((d) => rm(d, { recursive: true, force: true })));
    if (isPgCode(err, '23505')) conf(`知识库 slug「${mb.slug}」或内置 server 名称已被占用`);
    throw err;
  }
  return { baseId, serverId, counts };
}
