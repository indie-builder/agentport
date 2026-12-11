import * as C from '@agentport/core';
import * as S from '@agentport/shared';
import { z } from 'zod';

import * as Z from '../../lib/package-zip.js';

export const PKG_FMT = 'pace/knowledge@1';
export const MAX_ORIG = 32 * 1024 * 1024;
const MAX_IMG = 16 * 1024 * 1024;
const MAX_VER_IMG = 64 * 1024 * 1024;
const bad: typeof Z.invalid = Z.invalid;
const conf: typeof Z.conflict = Z.conflict;

const [s, nn, pi, int] = [z.string(), z.number().int().nonnegative(), z.number().int().positive(), z.number().int()];
const [idS, optS, sha, rec] = [s.min(1), s.nullable(), s.regex(/^[a-f0-9]{64}$/), z.record(s, z.unknown())];
const [optId, idMax, dNull] = [
  idS.nullable(),
  (n: number) => idS.max(n),
  <T extends z.ZodType>(t: T) => t.nullable().default(null),
];
const blobF = {
  originalPath: s,
  originalFilename: idMax(255),
  mimeType: idMax(255),
  sizeBytes: nn.max(MAX_ORIG),
  blobSha256: sha,
};
const baseS = z
  .object({
    slug: S.slugSchema,
    name: idMax(120),
    description: s.max(500),
    status: S.knowledgeBaseStatusSchema,
    settings: S.knowledgeBaseSettingsSchema,
    embeddingProfileName: idMax(120),
    rerankProfileName: idMax(120).nullable(),
    embeddingProfile: z.object({
      model: idMax(200),
      embeddingProtocol: S.knowledgeEmbeddingProtocolSchema,
      imageInputEnabled: z.boolean(),
    }),
    asrProfileName: dNull(idMax(120)),
    asrProfile: dNull(z.object({ protocol: z.literal('openai_transcriptions'), model: idMax(200) })),
  })
  .refine((v) => (v.asrProfileName === null) === (v.asrProfile === null), {
    message: 'ASR profile 名称与协议必须同时存在或同时缺省',
    path: ['asrProfile'],
  });
const imgS = z.object({
  name: idMax(255),
  sha256: sha,
  mimeType: idMax(255),
  page: int,
  warnings: z.array(s.max(500)).default([]),
  path: s,
});
const chunkS = S.knowledgeChunkSchema.omit({ documentId: true, versionId: true }).extend({
  id: idS,
  ordinal: nn,
  parentOrdinal: dNull(nn),
  heading: s.max(300).nullable(),
  tokenCount: nn,
});
const verS = z.object({
  id: idS,
  version: pi,
  origin: S.knowledgeVersionOriginSchema.default('source'),
  parentVersionId: dNull(idS),
  metadata: rec.default({}),
  faq: dNull(S.knowledgeFaqSchema),
  ...blobF,
  markdownPath: optS,
  markdownSha256: sha.nullable(),
  sourceRevision: optS,
  parseStatus: S.knowledgeParseStatusSchema,
  pageMap: z.array(z.object({ page: pi, startOffset: nn, endOffset: nn })),
  images: z.array(imgS),
  chunks: z.array(chunkS),
});
const docS = z.object({
  id: idS,
  folderId: optId,
  title: idMax(300),
  sourceType: S.knowledgeSourceTypeSchema,
  sourceId: dNull(s.max(500)),
  sourceUrl: optS,
  sourcePath: optS,
  mimeType: idMax(255),
  sizeBytes: nn,
  status: S.knowledgeDocumentStatusSchema,
  disabledReason: dNull(S.knowledgeDisabledReasonSchema),
  contentKind: S.knowledgeContentKindSchema.default('document'),
  currentVersionId: optId,
  tags: z.array(idMax(64)),
  metadata: rec.default({}),
  lastSyncedAt: dNull(s),
  versions: z.array(verS).default([]),
  pending: dNull(z.object(blobF)),
});
const wikiVerS = z.object({
  id: idS,
  version: pi,
  markdown: s,
  sourceChunkIds: z.array(idS),
  unresolvedSourceChunkIds: z.array(idS).default([]),
  model: idMax(200),
  generatedBy: S.knowledgeWikiGeneratedBySchema,
});
const wikiS = z.object({
  id: idS,
  slug: S.slugSchema,
  title: idMax(300),
  parentId: dNull(idS),
  position: int.default(0),
  status: S.knowledgeWikiPageStatusSchema,
  currentVersionId: optId,
  versions: z.array(wikiVerS),
  sources: z.array(z.object({ documentId: optId, versionId: optId, chunkId: optId, stale: z.boolean() })),
});

export const manifestSchema = z.object({
  format: z.literal(PKG_FMT),
  version: z.literal(1),
  exportedAt: s,
  base: baseS,
  folders: z.array(z.object({ id: idS, parentId: optId, name: idMax(120), path: s })).max(2_000),
  tags: z.array(z.object({ id: idS, name: idMax(64) })).max(2_000),
  documents: z.array(docS).max(2_000),
  wikiPages: z.array(wikiS).max(1_000),
  files: z.array(z.object({ path: s, sha256: sha, size: nn })).default([]),
});
export type Manifest = z.infer<typeof manifestSchema>;

export const assertEntry = (p: string) => {
  Z.assertPackagePath(p);
  if (p.endsWith('/')) bad(Z.PACKAGE_PATH_SEGMENT_MESSAGE, p);
};
const uniq = <T>(set: Set<T>, val: T, msg: string, p?: string) => {
  if (set.has(val)) bad(msg, p);
  set.add(val);
};

export async function checkImages<T extends { name: string; sha256: string }>(
  imgs: readonly T[],
  opts: {
    getData: (img: T) => Promise<Uint8Array | null> | Uint8Array | null;
    pathOf?: (img: T) => string;
    expectedDir: string;
    prefix: string;
    verSuf?: string;
    fail: (msg: string, path?: string) => never;
    onValid?: (img: T, data: Uint8Array, path: string) => void;
  },
) {
  const byName = new Map<string, T>();
  let total = 0;
  for (const img of imgs) {
    const p = opts.pathOf ? opts.pathOf(img) : `${opts.expectedDir}/images/${img.name}`;
    if (img.name === '.' || img.name === '..' || /[\\/]/.test(img.name))
      opts.fail(`${opts.prefix}图片「${img.name}」图片名不能包含路径分隔符`, p);
    if (Z.hasControlChar(img.name)) opts.fail(`${opts.prefix}图片「${img.name}」图片名不能包含控制字符`, p);
    if (byName.has(img.name)) opts.fail(`${opts.prefix}图片「${img.name}」重复`, p);
    byName.set(img.name, img);
    if (opts.pathOf) {
      assertEntry(p);
      if (p !== `${opts.expectedDir}/images/${img.name}`)
        opts.fail(`${opts.prefix}图片路径必须是同版本 images/ 目录下的文件名`, p);
    }
    const data = await opts.getData(img);
    if (!data) opts.fail(`${opts.prefix}缺少图片「${img.name}」${opts.verSuf ?? ''}`, p);
    if (data.length > MAX_IMG) opts.fail(`图片「${img.name}」超过 ${MAX_IMG} 字节`, p);
    if ((total += data.length) > MAX_VER_IMG)
      opts.fail(`${opts.prefix}图片总大小超过 ${MAX_VER_IMG} 字节${opts.verSuf ?? ''}`, p);
    if (C.sha256Hex(data) !== img.sha256) opts.fail(`图片「${img.name}」内容与清单 sha256 不符`, p);
    opts.onValid?.(img, data, p);
  }
  return byName;
}

export async function validateAudio(m: Manifest, contents: Map<string, Uint8Array>, isExport: boolean) {
  function err(msg: string, p: string): never {
    if (isExport) conf(`知识包音频校验失败：${msg}（${p}）`);
    bad(msg, p);
  }
  const check = async (data: Uint8Array, fn: string, mime: string, path: string) => {
    let audio: Awaited<ReturnType<typeof C.inspectKnowledgeAudio>>;
    try {
      audio = await C.inspectKnowledgeAudio({ data, filename: fn, mimeType: mime });
    } catch (e) {
      if (!C.isAppError(e)) throw e;
      if (isExport) conf(`知识包音频校验失败：「${path}」${e.message}`);
      C.fail(e.code, `「${path}」${e.message}`, { path });
    }
    if (audio && audio.mimeType !== mime) err(`「${path}」实际音频格式与 MIME ${mime} 不一致`, path);
  };
  const bomUtf8 = new TextDecoder('utf-8', { ignoreBOM: true });
  for (const doc of m.documents) {
    for (const v of doc.versions) {
      const orig = contents.get(v.originalPath);
      if (!orig) continue;
      await check(orig, v.originalFilename, v.mimeType, v.originalPath);
      if (!('audio' in v.metadata)) continue;
      const p = S.knowledgeAudioMetadataSchema.safeParse(v.metadata.audio);
      if (!p.success)
        err(`版本「${v.id}」的 metadata.audio 不合法：${p.error.issues[0]?.message ?? ''}`, v.originalPath);
      if (!p.data.segments.length) continue;
      const mdB = v.markdownPath === null ? undefined : contents.get(v.markdownPath);
      if (!mdB) err(`版本「${v.id}」有时码段但缺少解析正文`, v.originalPath);
      const mdLen = bomUtf8.decode(mdB).length;
      let prev = 0;
      for (const seg of p.data.segments) {
        if (seg.endOffset > mdLen) err(`版本「${v.id}」的音频段偏移超出解析正文长度 ${mdLen}`, v.originalPath);
        if (seg.startOffset < prev) err(`版本「${v.id}」的音频段偏移未按顺序或互相重叠`, v.originalPath);
        prev = seg.endOffset;
      }
    }
    const orig = doc.pending && contents.get(doc.pending.originalPath);
    if (doc.pending && orig)
      await check(orig, doc.pending.originalFilename, doc.pending.mimeType, doc.pending.originalPath);
  }
}

export function folderPath(f: Manifest['folders'][number], byId: Map<string, Manifest['folders'][number]>) {
  const [segs, seen] = [[] as string[], new Set<string>()];
  for (
    let cur: Manifest['folders'][number] | undefined = f;
    cur;
    cur = cur.parentId === null ? undefined : byId.get(cur.parentId)
  ) {
    uniq(seen, cur.id, `文件夹「${f.name}」层级存在循环`);
    segs.unshift(cur.name);
  }
  return `/${segs.join('/')}`;
}

export async function validateRefs(m: Manifest, contents: Map<string, Uint8Array>) {
  const fById = new Map(m.folders.map((f) => [f.id, f]));
  const fIds = Z.assertUnique(
    m.folders,
    (f) => f.id,
    (f) => bad(`文件夹「${f.name}」ID 重复`),
  );
  for (const f of m.folders) {
    if (f.name.includes('/')) bad(`文件夹名「${f.name}」不能包含 /`);
    if (f.parentId !== null && !fIds.has(f.parentId)) bad(`文件夹「${f.name}」引用了包内不存在的父文件夹`);
  }
  Z.assertUnique(
    m.folders,
    (f) => folderPath(f, fById),
    (_, p) => bad(`文件夹路径「${p}」重复`),
  );
  const tagNames = Z.assertUnique(
    m.tags,
    (t) => t.name,
    (t) => bad(`标签「${t.name}」重复`),
  );

  const [docIds, verIds, chunkIds] = [new Set<string>(), new Set<string>(), new Set<string>()];
  for (const doc of m.documents) {
    const dp = `文档「${doc.title}」`;
    uniq(docIds, doc.id, `${dp}ID 重复`);
    if (doc.folderId !== null && !fIds.has(doc.folderId)) bad(`${dp}引用了包内不存在的文件夹`);
    for (const n of doc.tags) if (!tagNames.has(n)) bad(`${dp}引用了未声明的标签「${n}」`);
    if (!doc.versions.length) {
      const pend = doc.pending;
      if (!pend) bad(`${dp}没有版本或待处理原件`);
      if (doc.currentVersionId !== null) bad(`${dp}没有版本却声明了当前版本`);
      if (doc.contentKind === 'wiki') bad(`Wiki 索引${dp}不能只有待处理原件`);
      assertEntry(pend.originalPath);
      const orig = contents.get(pend.originalPath);
      if (!orig) bad(`${dp}的待处理原件缺失`, pend.originalPath);
      if (doc.sizeBytes !== orig.length || pend.sizeBytes !== orig.length)
        bad(`${dp}的声明大小与待处理原件不符`, pend.originalPath);
      if (C.sha256Hex(orig) !== pend.blobSha256) bad(`${dp}的待处理原件与 sha256 不符`, pend.originalPath);
    } else if (doc.pending) bad(`${dp}同时包含版本与待处理原件`);

    const [nums, dVerIds] = [new Set<number>(), new Set(doc.versions.map((v) => v.id))];
    for (const v of doc.versions) {
      const vp = `版本「${v.id}」`;
      uniq(verIds, v.id, `${vp}ID 重复`);
      uniq(nums, v.version, `${dp}版本号重复`);
      if (v.parentVersionId !== null && !dVerIds.has(v.parentVersionId)) bad(`${vp}的父版本不在同一文档内`);
      const orig = contents.get(v.originalPath);
      if (!orig) bad(`${vp}缺少原件`, v.originalPath);
      if (v.sizeBytes !== orig.length) bad(`${vp}声明大小与原件不符`, v.originalPath);
      if (v.markdownPath !== null) {
        const md = contents.get(v.markdownPath);
        if (!md) bad(`${vp}缺少解析正文`, v.markdownPath);
        if (v.markdownSha256 === null) bad(`${vp}有解析正文但缺少 sha256`, v.markdownPath);
        if (C.sha256Hex(md) !== v.markdownSha256) bad(`${vp}解析正文与 sha256 不符`, v.markdownPath);
      }
      const imgByName = await checkImages(v.images, {
        getData: (img) => contents.get(img.path) ?? null,
        pathOf: (img) => img.path,
        expectedDir: v.originalPath.slice(0, v.originalPath.lastIndexOf('/')),
        prefix: `${vp}的`,
        fail: bad,
      });
      const ords = new Set<number>();
      for (const c of v.chunks) {
        uniq(chunkIds, c.id, `分块「${c.id}」ID 重复`);
        uniq(ords, c.ordinal, `${vp}的分块序号 ${c.ordinal} 重复`);
        const hasImg = 'image' in c.metadata;
        if (!hasImg && !('imageRole' in c.metadata)) continue;
        const p = Z.parseSchemaOrFail(S.knowledgeImageChunkMetadataSchema, c.metadata, (i) => ({
          message: `${vp}的分块图片定位不合法：${i?.message ?? ''}`,
        }));
        if (c.kind !== 'image') bad(`${vp}的分块 ${c.ordinal} 带图片 metadata 但 kind 不是 image`);
        if (!hasImg) bad(`${vp}的分块 ${c.ordinal} 有 imageRole 但缺少 image`);
        const img = imgByName.get(p.image.name);
        if (!img) bad(`${vp}的分块引用了清单外的图片「${p.image.name}」`);
        if (img.mimeType !== p.image.mimeType) bad(`${vp}的分块 MIME 与图片清单不符`);
        if (img.page !== p.image.page) bad(`${vp}的分块页码与图片清单不符`);
      }
    }
    const curVer = doc.currentVersionId === null ? undefined : doc.versions.find((v) => v.id === doc.currentVersionId);
    if (doc.currentVersionId !== null && !curVer) bad(`${dp}的当前版本不在包内`);
    if (curVer && (curVer.metadata.publication === 'draft' || curVer.metadata.publication === 'superseded'))
      bad(`${dp}的当前版本不能指向草稿或已取代版本`);
    if (doc.status === 'ready') {
      if (!curVer) bad(`已就绪${dp}缺少当前版本`);
      if (!curVer.chunks.some((c) => c.enabled)) bad(`已就绪${dp}没有已启用的分块`);
    }
    if (doc.contentKind === 'faq' && doc.pending === null && !doc.versions.some((v) => v.faq !== null))
      bad(`FAQ ${dp}缺少问答数据`);
  }

  const wikiIds = Z.assertUnique(
    m.wikiPages,
    (p) => p.id,
    (p) => bad(`Wiki 页面「${p.slug}」ID 重复`),
  );
  const pParent = new Map(m.wikiPages.map((p) => [p.id, p.parentId]));
  for (const page of m.wikiPages) {
    const wp = `Wiki 页面「${page.slug}」`;
    const [nums, pVers, sChunks] = [new Set<number>(), new Set<string>(), new Set<string>()];
    for (const v of page.versions) {
      uniq(nums, v.version, `${wp}版本号重复`);
      uniq(pVers, v.id, `${wp}版本 ID 重复`);
      for (const id of v.sourceChunkIds) if (!chunkIds.has(id)) bad(`${wp}引用了包内不存在的分块`);
      for (const id of v.unresolvedSourceChunkIds) if (chunkIds.has(id)) bad(`${wp}的失效引用「${id}」仍在包内`);
    }
    if (page.currentVersionId !== null && !pVers.has(page.currentVersionId)) bad(`${wp}的当前版本不在包内`);
    for (const src of page.sources) {
      if (src.documentId !== null && !docIds.has(src.documentId)) bad(`${wp}引用了包内不存在的文档`);
      if (src.versionId !== null && !verIds.has(src.versionId)) bad(`${wp}引用了包内不存在的版本`);
      if (src.chunkId !== null) {
        if (!chunkIds.has(src.chunkId)) bad(`${wp}引用了包内不存在的分块`);
        uniq(sChunks, src.chunkId, `${wp}重复引用同一分块`);
      }
    }
    if (page.parentId !== null && !wikiIds.has(page.parentId)) bad(`${wp}的父页面不在包内`);
    const seen = new Set<string>();
    for (let cur: string | null = page.id; cur !== null; cur = pParent.get(cur) ?? null)
      uniq(seen, cur, `${wp}的目录关系存在循环`);
  }
}
