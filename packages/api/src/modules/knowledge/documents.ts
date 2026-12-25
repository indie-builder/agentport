import { mkdir, rm } from 'node:fs/promises';

import * as C from '@agentport/core';
import { type Database, newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq, inArray } from 'drizzle-orm';

import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { isPgCode } from '../../http/errors.js';
import { withIdempotency } from '../../http/idempotency.js';
import { invalidCursor, mapPage, pageOptions, requireCursorPage } from '../../http/pagination.js';
import { hasControlChar } from '../../lib/package-zip.js';
import * as M from './common.js';
import { invalidatePendingWikiCount } from './retrieval.js';

export const KNOWLEDGE_UPLOAD_BODY_LIMIT = 48 * 1024 * 1024;
const [K, H] = [repo.knowledge, M.os];
const toVer = (r: M.VersionRow, curId: string | null) => ({ ...r, isCurrent: r.id === curId });

async function folderForPath(db: Database, baseId: string, rootId: string | null, parts: string[]) {
  let [parentId, parentPath] = [rootId, ''];
  if (rootId !== null) {
    const root = await K.getFolder(db, rootId);
    if (!root || root.baseId !== baseId) throw new Error('root folder missing');
    parentPath = root.path;
  }
  const F = schema.knowledgeFolders;
  const find = async (path: string) =>
    (
      await db
        .select({ id: F.id })
        .from(F)
        .where(and(eq(F.baseId, baseId), eq(F.path, path)))
        .limit(1)
    )[0];
  for (const name of parts) {
    const path = `${parentPath}/${name}`;
    const ex = await find(path);
    if (ex) parentId = ex.id;
    else {
      try {
        parentId = (await K.createFolder(db, { baseId, parentId, name, path })).id;
      } catch (err) {
        const raced = isPgCode(err, '23505') ? await find(path) : undefined;
        if (!raced) throw err;
        parentId = raced.id;
      }
    }
    parentPath = path;
  }
  return parentId;
}

async function editDocChunks(
  c: Ctx,
  doc: M.DocumentRow,
  expectedVersionId: string,
  opts: {
    chunkVerId?: string;
    build: (chunks: Awaited<ReturnType<typeof M.collectChunks>>) => {
      markdown: string;
      mutation: Parameters<typeof K.editDocumentChunks>[1]['mutation'];
      reindex: boolean;
    };
  },
) {
  if (doc.contentKind !== 'document') M.conf('FAQ/Wiki 内部索引不能直接编辑分块，请使用各自入口');
  if (opts.chunkVerId !== undefined) {
    if (!doc.currentVersionId || opts.chunkVerId !== doc.currentVersionId || expectedVersionId !== doc.currentVersionId)
      M.stale('只能修改当前版本的分块，请刷新后重试');
  } else {
    if (!doc.currentVersionId) M.conf('文档还没有可用版本');
    if (expectedVersionId !== doc.currentVersionId) M.stale(C.DOCUMENT_VERSION_STALE_MESSAGE);
  }
  const baseVer = (await K.getVersion(c.db, doc.currentVersionId)) ?? M.conf('文档当前版本已失效');
  const { markdown, mutation, reindex } = opts.build(await M.collectChunks(c.db, baseVer.id));

  const [versionId, kbDir] = [newId('knowledgeVersion'), c.config.KNOWLEDGE_DIR];
  const dir = C.knowledgeVersionDir(kbDir, doc.id, versionId);
  try {
    await mkdir(dir, { recursive: true });
    await Bun.write(C.knowledgeVersionMarkdownPath(kbDir, doc.id, versionId), markdown);
    await M.copyVersionImages(
      C.knowledgeVersionImagesDir(kbDir, doc.id, baseVer.id),
      C.knowledgeVersionImagesDir(kbDir, doc.id, versionId),
      baseVer.images,
    );
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  let res: Awaited<ReturnType<typeof K.editDocumentChunks>>;
  try {
    const { id: _i, documentId: _d, version: _v, origin: _o, parentVersionId: _p, createdAt: _c, ...v } = baseVer;
    const preparedVersion = {
      ...v,
      id: versionId,
      markdownSha256: C.sha256Hex(Buffer.from(markdown, 'utf8')),
      metadata: {},
      faq: null,
    };
    const audit = M.auditEntry(c, 'knowledge.document.chunks_edited', doc.id, {
      baseId: doc.baseId,
      versionId,
      mutation: mutation.type,
    });
    res = await K.editDocumentChunks(c.db, { documentId: doc.id, expectedVersionId, mutation, preparedVersion, audit });
  } catch (err) {
    try {
      if (!(await K.getVersion(c.db, versionId)))
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    } catch {}
    throw err;
  }
  const jobId = reindex
    ? (
        await M.enqueue(
          c,
          {
            type: 'reindex',
            baseId: doc.baseId,
            documentIds: [doc.id],
            chunksOnly: true,
            confirmOverwriteManualChunks: false,
          },
          doc.baseId,
          doc.id,
        )
      ).id
    : null;
  return { document: await M.documentWithTags(c.db, res.document), chunk: res.chunk ?? null, jobId };
}

export async function updateDocument(
  c: Ctx,
  documentId: string,
  body: {
    title?: string | undefined;
    folderId?: string | null | undefined;
    status?: 'ready' | 'disabled' | undefined;
    tags?: string[] | undefined;
  },
) {
  const cur = (await K.getDocument(c.db, documentId)) ?? M.notFound('文档');
  const { tags, ...patch } = body;
  if (cur.status === 'disabled' && patch.status === 'ready') {
    if (cur.sourceConnectionId && !(await K.sourceScopeAllowsDocumentById(c.db, cur.id)))
      M.conf('来源授权已失效，需成功同步重新确认范围后才能启用');
    const chunks = cur.currentVersionId
      ? requireCursorPage(await K.listChunkSummaries(c.db, cur.currentVersionId, { limit: 1 }))
      : null;
    if (!chunks?.items.length) M.conf('当前版本没有可用分块，请先重新摄取');
  }
  if (patch.folderId) await M.assertFolderInBase(c.db, cur.baseId, patch.folderId);
  const curTags = tags === undefined ? [] : ((await K.getDocumentTagNames(c.db, [cur.id])).get(cur.id) ?? []);
  const norm = (a: string[]) => [...new Set(a)].sort().join('\0');
  const fields: string[] = (['title', 'folderId', 'status'] as const).filter(
    (k) => body[k] !== undefined && body[k] !== cur[k],
  );
  if (tags !== undefined && norm(tags) !== norm(curTags)) fields.push('tags');
  if (tags !== undefined && patch.status === undefined && !fields.length) return M.documentWithTags(c.db, cur);

  const disabledDoc = patch.status === 'disabled' && cur.status !== 'disabled';
  const row = await c.db.transaction(async (tx) => {
    const updPatch = {
      ...patch,
      ...(patch.status === 'disabled' && { disabledReason: 'manual' as const }),
      ...(patch.status === 'ready' && { disabledReason: null }),
    };
    const updated = (await K.updateDocument(tx, cur.id, updPatch)) ?? M.notFound('文档');
    if (disabledDoc) await K.markWikiStaleByDocumentsTx(tx, [updated.id]);
    if (tags !== undefined && fields.includes('tags')) await K.reconcileDocumentTags(tx, updated.id, cur.baseId, tags);
    if (fields.length)
      await M.writeAuditTx(tx, c, 'knowledge.document.updated', updated.id, { baseId: updated.baseId, fields });
    return updated;
  });
  if (disabledDoc) invalidatePendingWikiCount(c.db, cur.baseId);
  return M.documentWithTags(c.db, row);
}

export async function deleteDocument(c: Ctx, documentId: string, baseId: string) {
  const res = await K.deleteDocument(c.db, documentId, M.auditEntry(c, 'knowledge.document.deleted', documentId));
  if (!res.deleted) M.notFound('文档');
  invalidatePendingWikiCount(c.db, baseId);
  return { wikiPagesMarkedStale: res.wikiPagesMarkedStale };
}

export async function reprocessDocument(
  c: Ctx,
  documentId: string,
  confirmOverwrite: boolean,
  overrides?: S.KnowledgeProcessOverrides,
) {
  const [D, B] = [schema.knowledgeDocuments, schema.knowledgeBases];
  const cleanOverrides = overrides && Object.keys(overrides).length ? overrides : undefined;
  const job = await c.db.transaction(async (tx) => {
    const [init] = await tx.select({ baseId: D.baseId }).from(D).where(eq(D.id, documentId)).limit(1);
    if (!init) M.notFound('文档');
    const [base] = await tx
      .select({ id: B.id, settings: B.settings })
      .from(B)
      .where(eq(B.id, init.baseId))
      .limit(1)
      .for('key share');
    if (!base) M.notFound('文档');
    M.assertEffectiveChunkSettings(base, cleanOverrides);
    const [row] = await tx.select().from(D).where(eq(D.id, documentId)).limit(1).for('update');
    if (!row) M.notFound('文档');
    if (row.status === 'disabled' || row.disabledReason !== null)
      M.conf('文档已停用，不能通过重解析恢复；请先完成来源同步或显式启用');
    if (await K.hasUnpublishedDraft(tx, row)) M.conf('文档存在未发布的草稿，请先发布或放弃草稿后再重解析');
    if ((await K.findActiveReprocessJobId(tx, row.id)) !== null) M.conf(S.DOCUMENT_JOB_IN_PROGRESS_MESSAGE);
    if (row.currentVersionId) {
      const edited = await K.countEditedChunks(tx, row.currentVersionId);
      if (edited > 0 && !confirmOverwrite)
        M.conf(`存在 ${edited} 个人工编辑的分块，重解析会丢弃这些修改；请确认后重试`);
    }
    const firstManual = row.sourceType === 'manual' && row.contentKind === 'document' && row.currentVersionId === null;
    if (firstManual && row.status !== 'failed') M.conf('文档正在首次入库，请稍后重试');
    if (cleanOverrides) {
      await K.updateDocument(tx, row.id, { metadata: { ...row.metadata, processOverrides: cleanOverrides } });
    }
    let payload: S.KnowledgeJobPayload;
    if (firstManual) {
      const p = S.knowledgeIngestInputSnapshotSchema.safeParse({
        blobSha256: row.contentHash,
        filename: row.metadata.originalFilename,
        mimeType: row.mimeType,
        expectedCurrentVersionId: null,
      });
      if (!p.success) M.conf('文档缺少原始内容，无法重解析；请删除后重新上传');
      payload = {
        type: 'ingest',
        documentId: row.id,
        publish: 'draft',
        input: p.data,
        ...(cleanOverrides && { overrides: cleanOverrides }),
      };
    } else
      payload = {
        type: 'reindex',
        baseId: row.baseId,
        documentIds: [row.id],
        chunksOnly: false,
        confirmOverwriteManualChunks: confirmOverwrite,
        ...(cleanOverrides && { overrides: cleanOverrides }),
      };
    const created = await M.createJob(tx, payload, row.baseId, row.id);
    await M.writeAuditTx(tx, c, 'knowledge.document.reprocessed', row.id, {
      baseId: row.baseId,
      ...(cleanOverrides && { overrides: cleanOverrides }),
    });
    return created;
  });
  await M.enqueueAfterCommit(c.log, job);
  return { jobId: job.id };
}

export async function uploadDocumentBytes(
  c: Ctx,
  base: M.BaseRow,
  input: {
    filename: string;
    mimeType: string;
    data: Uint8Array;
    title?: string | undefined;
    folderId: string | null;
    relativePath?: string | undefined;
    overrides?: S.KnowledgeProcessOverrides | undefined;
  },
) {
  M.assertEffectiveChunkSettings(base, input.overrides);
  const audio = await C.inspectKnowledgeAudio({
    data: input.data,
    filename: input.filename,
    mimeType: input.mimeType,
  });
  if (audio) {
    if (base.status !== 'active') M.conf('知识库未启用，不能上传音频');
    if (!base.asrProfileId) M.conf('知识库未绑定音频转录模型，不能上传音频');
    const asr = await K.getModelProfileWithSecret(c.db, base.asrProfileId);
    if (asr?.kind !== 'asr' || !asr.enabled) M.conf('知识库绑定的音频转录模型不存在或已禁用');
  }
  if (input.folderId) await M.assertFolderInBase(c.db, base.id, input.folderId);
  let [folderId, title] = [input.folderId, input.title ?? M.fileTitle(input.filename)];
  if (input.relativePath !== undefined) {
    const [raw, parts] = [input.relativePath, input.relativePath.split('/')];
    if (
      raw.includes('\\') ||
      raw.startsWith('/') ||
      /^[A-Za-z]:/.test(raw) ||
      hasControlChar(raw) ||
      parts.some((p) => !p || p === '.' || p === '..')
    )
      M.bad('relativePath 必须是安全的相对路径（不能是绝对路径、.. 或空段）');
    folderId =
      parts.length > 1 ? await folderForPath(c.db, base.id, input.folderId, parts.slice(0, -1)) : input.folderId;
    title = input.title ?? M.fileTitle(parts.at(-1) ?? M.bad('relativePath 缺少文件名'));
  }
  return M.ingestNewDocument(c, {
    baseId: base.id,
    folderId,
    title,
    sourceType: 'upload',
    mimeType: audio?.mimeType ?? input.mimeType,
    originalFilename: input.filename,
    ...(input.relativePath !== undefined && { relativePath: input.relativePath }),
    ...(input.overrides !== undefined && { overrides: input.overrides }),
    data: input.data,
    withInput: false,
    auditAction: 'knowledge.document.uploaded',
    auditInput: {
      filename: input.filename,
      sizeBytes: input.data.length,
      ...(input.overrides && Object.keys(input.overrides).length ? { overrides: input.overrides } : {}),
    },
  });
}

const b64Sextet = (code: number): number => {
  if (code >= 65 && code <= 90) return code - 65; // A-Z
  if (code >= 97 && code <= 122) return code - 71; // a-z
  if (code >= 48 && code <= 57) return code + 4; // 0-9
  if (code === 43) return 62; // +
  if (code === 47) return 63; // /
  return -1;
};

function isCanonicalBase64(input: string): number {
  let end = input.length;
  while (end > 0 && input.charCodeAt(end - 1) === 61) end -= 1;
  const pad = input.length - end;
  const rem = end & 3;
  if (end === 0 || rem === 1 || (pad > 0 && (pad > 2 || (end + pad) % 4 !== 0))) return -1;
  for (let i = 0; i < end; i += 1) if (b64Sextet(input.charCodeAt(i)) < 0) return -1;
  if (rem === 2 && (b64Sextet(input.charCodeAt(end - 1)) & 0x0f) !== 0) return -1;
  if (rem === 3 && (b64Sextet(input.charCodeAt(end - 1)) & 0x03) !== 0) return -1;
  return (end >> 2) * 3 + (rem === 0 ? 0 : rem - 1);
}

export const baseDocHandlers = {
  documents: H.bases.documents.handler(async ({ input: { params, query }, context: c }) => {
    await M.authBase(c, params.id);
    const { folderId, tag, metadataKey, metadataValue, status, q, sort, order, ...rest } = query;
    const opts = {
      ...pageOptions(rest),
      baseId: params.id,
      contentKind: 'document' as const,
      ...M.defined({
        folderId: folderId === 'null' ? null : folderId,
        tag,
        metadataKey,
        metadataValue,
        status,
        q,
        sort,
        order,
      }),
    };
    const page = requireCursorPage(await K.listDocuments(c.db, opts));
    const versionIds = page.items.map((r) => r.currentVersionId).filter((v): v is string => v !== null);
    const [tags, chunkCounts] = await Promise.all([
      K.getDocumentTagNames(
        c.db,
        page.items.map((r) => r.id),
      ),
      K.getDocumentChunkCounts(c.db, versionIds),
    ]);
    return {
      items: page.items.map((r) =>
        M.documentWire(r, tags.get(r.id) ?? [], r.currentVersionId ? (chunkCounts.get(r.currentVersionId) ?? 0) : 0),
      ),
      nextCursor: page.nextCursor,
    };
  }),
  images: H.bases.images.handler(async ({ input: { params, query }, context: c }) => {
    await M.authBase(c, params.id);
    return requireCursorPage(
      await K.listImageAssets(c.db, params.id, {
        ...pageOptions(query),
        ...M.defined({ q: query.q, documentId: query.documentId, sort: query.sort }),
      }),
    );
  }),
  updateImageEvidence: H.bases.updateImageEvidence.handler(async ({ input: { params, body }, context: c }) => {
    const base = await M.authBase(c, params.baseId, 'knowledge.content.manage');
    if (body.documentId !== undefined) {
      const doc = await K.getDocument(c.db, body.documentId);
      if (!doc || doc.baseId !== base.id) M.notFound('文档');
    }
    const updated = await K.updateImageChunkEvidence(c.db, {
      baseId: base.id,
      assetKey: params.assetKey,
      ...M.defined({ documentId: body.documentId, ocrText: body.ocrText, caption: body.caption }),
      audit: M.auditEntry(c, 'knowledge.image_evidence.updated', undefined, {
        baseId: base.id,
        assetKey: params.assetKey,
      }),
    });
    if (!updated) M.notFound('图片');
    const kc = schema.knowledgeChunks;
    const rows = updated.updatedChunkIds.length
      ? await c.db
          .select({ id: kc.id, content: kc.content, generatedQuestions: kc.generatedQuestions })
          .from(kc)
          .where(inArray(kc.id, updated.updatedChunkIds))
      : [];
    const indexItems = rows.map((r) => ({
      id: r.id,
      text: C.composeChunkIndexText(r.content, r.generatedQuestions),
    }));
    await M.reembedChunksBestEffort(c, base, indexItems);
    return updated;
  }),
  upload: H.bases.upload.handler(async ({ input: { params, body: b }, context: c }) => {
    const base = await M.authBase(c, params.id, 'knowledge.content.manage');
    M.assertBodyBytes(b.dataBase64, KNOWLEDGE_UPLOAD_BODY_LIMIT);
    const decodedBytes = isCanonicalBase64(b.dataBase64);
    if (decodedBytes <= 0) M.bad('dataBase64 不是合法的 base64');
    if (decodedBytes > S.KNOWLEDGE_DOCUMENT_MAX_BYTES) C.fail('PAYLOAD_TOO_LARGE', '文件解码后超过 32MiB 上限');
    const data = Buffer.from(b.dataBase64, 'base64');

    const payload = {
      baseId: base.id,
      filename: b.filename,
      mimeType: b.mimeType,
      folderId: b.folderId,
      title: b.title ?? null,
      relativePath: b.relativePath ?? null,
      ...(b.overrides !== undefined && { overrides: b.overrides }),
      contentHash: C.sha256Hex(data),
    };
    return withIdempotency(c, { scope: 'knowledge.upload', actor: actorOf(c), payload }, () =>
      uploadDocumentBytes(c, base, {
        filename: b.filename,
        mimeType: b.mimeType,
        data,
        title: b.title,
        folderId: b.folderId,
        relativePath: b.relativePath,
        overrides: b.overrides,
      }),
    );
  }),
};

export const documentHandlers = {
  get: H.documents.get.handler(async ({ input: { params }, context: c }) => {
    const doc = await M.authDoc(c, params.documentId);
    const [tags, chunkCounts] = await Promise.all([
      K.getDocumentTagNames(c.db, [doc.id]),
      doc.currentVersionId ? K.getDocumentChunkCounts(c.db, [doc.currentVersionId]) : new Map<string, number>(),
    ]);
    return M.documentWire(
      doc,
      tags.get(doc.id) ?? [],
      doc.currentVersionId ? (chunkCounts.get(doc.currentVersionId) ?? 0) : 0,
    );
  }),
  update: H.documents.update.handler(
    async ({ input: { params, body }, context: c }) => (
      await M.authDoc(c, params.documentId, 'knowledge.content.manage'),
      updateDocument(c, params.documentId, body)
    ),
  ),
  remove: H.documents.remove.handler(async ({ input: { params }, context: c }) => {
    const doc = await M.authDoc(c, params.documentId, 'knowledge.content.manage');
    return deleteDocument(c, params.documentId, doc.baseId);
  }),
  updateMetadata: H.documents.updateMetadata.handler(async ({ input: { params, body }, context: c }) => {
    const cur = await M.authDoc(c, params.documentId, 'knowledge.content.manage');
    const updated =
      (await K.updateDocumentCustomMetadata(
        c.db,
        cur.id,
        body.metadata,
        M.auditEntry(c, 'knowledge.document.metadata_updated', cur.id, {
          baseId: cur.baseId,
          keys: Object.keys(body.metadata),
        }),
      )) ?? M.notFound('文档');
    return M.documentWithTags(c.db, updated);
  }),
  reprocess: H.documents.reprocess.handler(
    async ({ input: { params, body }, context: c }) => (
      await M.authDoc(c, params.documentId, 'knowledge.execute'),
      reprocessDocument(c, params.documentId, body.confirmOverwriteManualChunks, body.overrides)
    ),
  ),
  summary: H.documents.summary.handler(async ({ input: { params }, context: c }) => {
    const doc = await M.authDoc(c, params.documentId, 'knowledge.content.manage');
    if (doc.status === 'disabled' || doc.disabledReason !== null) M.conf(S.SUMMARY_DOCUMENT_DISABLED_MESSAGE);
    const versionId = doc.currentVersionId ?? M.conf(S.SUMMARY_DOCUMENT_NO_VERSION_MESSAGE);
    const job = await c.db.transaction(async (tx) => {
      await K.beginDocumentSummary(tx, doc.id, versionId, 'pending');
      return M.createJob(
        tx,
        { type: 'summary', baseId: doc.baseId, documentId: doc.id, versionId },
        doc.baseId,
        doc.id,
      );
    });
    await M.enqueueAfterCommit(c.log, job);
    return { jobId: job.id };
  }),
  updateSummary: H.documents.updateSummary.handler(async ({ input: { params, body }, context: c }) => {
    const doc = await M.authDoc(c, params.documentId, 'knowledge.content.manage');
    const versionId = doc.currentVersionId ?? M.conf(S.SUMMARY_DOCUMENT_NO_VERSION_MESSAGE);
    const trimmed = body.summary.trim();
    const updated = await c.db.transaction(async (tx) => {
      const row = await K.setDocumentSummary(
        tx,
        doc.id,
        trimmed
          ? {
              summary: trimmed,
              summaryStatus: 'ready',
              summaryVersionId: versionId,
              summaryGeneratedAt: new Date(),
              summaryError: null,
            }
          : {
              summary: null,
              summaryStatus: 'none',
              summaryVersionId: versionId,
              summaryGeneratedAt: null,
              summaryError: null,
            },
        versionId,
      );
      if (!row) M.conf('文档版本已变化，请刷新后重试');
      await M.writeAuditTx(tx, c, 'knowledge.document.summary_updated', doc.id, {
        baseId: doc.baseId,
        versionId,
        cleared: !trimmed,
      });
      return row;
    });
    return M.documentWithTags(c.db, updated);
  }),
  moveToBase: H.documents.moveToBase.handler(async ({ input: { body }, context: c }) => {
    if (body.sourceBaseId === body.targetBaseId) M.bad('源知识库与目标知识库不能相同');
    const [sourceBase, targetBase] = await Promise.all([
      M.authBase(c, body.sourceBaseId, 'knowledge.content.manage'),
      M.authBase(c, body.targetBaseId, 'knowledge.content.manage'),
    ]);
    if (targetBase.status !== 'active') M.conf('目标知识库已禁用，无法移入文档');
    if (body.targetFolderId) await M.assertFolderInBase(c.db, targetBase.id, body.targetFolderId);
    const existing = await K.getDocumentsByIds(c.db, body.documentIds);
    const movable = body.documentIds.flatMap((id) => {
      const d = existing.get(id);
      return d && d.baseId === sourceBase.id ? [d] : [];
    });
    if (movable.some((d) => d.contentKind === 'wiki')) M.conf('Wiki 索引文档不能跨知识库移动');
    if (movable.length) await repo.governance.assertKnowledgeDocumentQuota(c.db, targetBase.id, movable.length);
    const verIds = movable.map((d) => d.currentVersionId).filter((v): v is string => v !== null);
    const vers = verIds.length ? await K.getVersionsByIds(c.db, verIds) : new Map();
    const needsReindex =
      sourceBase.embeddingProfileId !== targetBase.embeddingProfileId ||
      verIds.some((vid) => vers.get(vid)?.embeddingProfileId !== targetBase.embeddingProfileId);

    const { movedDocumentIds } = await c.db.transaction(async (tx) => {
      await M.lockBaseForQuotaTx(tx, targetBase.id);
      return K.moveDocumentsToBase(tx, {
        sourceBaseId: sourceBase.id,
        targetBaseId: targetBase.id,
        documentIds: body.documentIds,
        targetFolderId: body.targetFolderId ?? null,
        audit: M.auditEntry(c, 'knowledge.documents.moved_to_base', targetBase.id, {
          sourceBaseId: sourceBase.id,
          targetBaseId: targetBase.id,
          documentIds: body.documentIds,
        }),
      });
    });
    let reindexJobId: string | null = null;
    if (movedDocumentIds.length && needsReindex) {
      reindexJobId = (
        await M.enqueue(
          c,
          {
            type: 'reindex',
            baseId: targetBase.id,
            documentIds: movedDocumentIds,
            chunksOnly: false,
            confirmOverwriteManualChunks: true,
          },
          targetBase.id,
          null,
        )
      ).id;
    }
    if (movedDocumentIds.length) {
      await repo.governance
        .notifyKnowledgeDocumentQuota(c.db, targetBase.id)
        .catch((err: unknown) => c.log.warn({ err, targetBaseId: targetBase.id }, 'move quota notify failed'));
    }
    return { movedDocumentIds, reindexJobId };
  }),
  tagsGenerate: H.documents.tagsGenerate.handler(async ({ input: { params }, context: c }) => {
    const doc = await M.authDoc(c, params.documentId, 'knowledge.content.manage');
    if (doc.status === 'disabled' || doc.disabledReason !== null) M.conf(S.TAGGING_DOCUMENT_DISABLED_MESSAGE);
    if (!doc.currentVersionId) M.conf(S.TAGGING_DOCUMENT_NO_VERSION_MESSAGE);
    if (!(await K.isDocumentReadable(c.db, doc.id))) M.conf('文档当前不可读，不能生成标签');
    return {
      jobId: (await M.enqueue(c, { type: 'tag_generate', baseId: doc.baseId, documentId: doc.id }, doc.baseId, doc.id))
        .id,
    };
  }),
  chunks: H.documents.chunks.handler(async ({ input: { params, query }, context: c }) => {
    const row = await M.authDoc(c, params.documentId);
    const vId = query.versionId ?? row.currentVersionId;
    if (!vId) {
      if (query.cursor !== undefined) invalidCursor();
      return { items: [], nextCursor: null };
    }
    if (vId !== row.currentVersionId) {
      const v = await K.getVersion(c.db, vId);
      if (!v || v.documentId !== row.id) M.bad(M.VERSION_NOT_IN_DOCUMENT_MESSAGE);
    }
    return requireCursorPage(
      await K.listChunkSummaries(c.db, vId, { ...pageOptions(query), includeParentContent: true }),
    );
  }),
  createChunk: H.documents.createChunk.handler(async ({ input: { params, body }, context: c }) => {
    const row = await M.authDoc(c, params.documentId, 'knowledge.content.manage');
    const { kind, heading, content, enabled, expectedVersionId } = body;
    const chunk = {
      kind,
      heading,
      content,
      searchText: C.segmentForSearch(content),
      embedding: null,
      tokenCount: 0,
      metadata: {},
      enabled,
    };
    return editDocChunks(c, row, expectedVersionId, {
      build: (chunks) => ({
        markdown: [...chunks.map((x) => x.content), content].join('\n\n'),
        mutation: { type: 'add', chunk },
        reindex: true,
      }),
    });
  }),
  versions: H.documents.versions.handler(async ({ input: { params, query }, context: c }) => {
    const doc = await M.authDoc(c, params.documentId);
    return mapPage(await K.listDocumentVersions(c.db, doc.id, pageOptions(query)), (r) =>
      toVer(r, doc.currentVersionId),
    );
  }),
  diff: H.documents.diff.handler(async ({ input: { params, query }, context: c }) => {
    const doc = await M.authDoc(c, params.documentId);
    const [from, to] = await Promise.all([
      K.getVersion(c.db, query.fromVersionId),
      K.getVersion(c.db, query.toVersionId),
    ]);
    if (doc.status === 'disabled' || doc.disabledReason !== null) M.notFound('文档');
    if (!from || !to || from.documentId !== doc.id || to.documentId !== doc.id) M.notFound('版本');
    if (from.parseStatus === 'parse_failed' || to.parseStatus === 'parse_failed') M.bad('该版本正文不可用，无法对比');
    const [fMd, tMd] = await Promise.all([
      M.readVersionMarkdown(c.config.KNOWLEDGE_DIR, from.documentId, from.id),
      M.readVersionMarkdown(c.config.KNOWLEDGE_DIR, to.documentId, to.id),
    ]);
    if (fMd === null || tMd === null) M.notFound('解析正文');
    const { added, removed } = C.diffLinesOrdered(fMd, tMd);
    return { fromVersionId: from.id, toVersionId: to.id, addedLines: added, removedLines: removed };
  }),
  rollback: H.documents.rollback.handler(async ({ input: { params, body }, context: c }) => {
    const doc = await M.authDoc(c, params.documentId, 'knowledge.publish');
    const ver = await K.getVersion(c.db, body.versionId);
    if (!ver || ver.documentId !== doc.id) C.fail('NOT_FOUND', M.VERSION_NOT_IN_DOCUMENT_MESSAGE);
    if (ver.embeddingProfileId !== (await M.requireBase(c.db, doc.baseId)).embeddingProfileId)
      M.conf('该版本来自不同 embedding 空间，需重建后才能切换');
    const audit = M.auditEntry(c, 'knowledge.document.rolled_back', doc.id, {
      baseId: doc.baseId,
      versionId: ver.id,
      previousVersionId: doc.currentVersionId,
    });
    return M.documentWithTags(
      c.db,
      await K.activateDocumentVersion(c.db, {
        documentId: doc.id,
        versionId: ver.id,
        expectedVersionId: body.expectedVersionId,
        audit,
      }),
    );
  }),
};

export const chunkHandlers = {
  update: H.chunks.update.handler(async ({ input: { params, body: b }, context: c }) => {
    const cur = await M.authChunk(c, params.chunkId, 'knowledge.content.manage');
    const imgM = S.knowledgeImageChunkMetadataSchema.safeParse(cur.metadata);
    if (imgM.success && imgM.data.imageRole === 'vector' && (b.content !== undefined || b.heading !== undefined))
      M.conf('图片向量分块只能启停，正文来自原图描述，不能手改');
    const doc = (await K.getDocument(c.db, cur.documentId)) ?? M.notFound('文档');
    const contentChanged = b.content !== undefined && b.content !== cur.content;
    return editDocChunks(c, doc, b.expectedVersionId, {
      chunkVerId: cur.versionId,
      build: (chunks) => {
        if (!chunks.some((x) => x.id === cur.id)) M.notFound('分块');
        const patch = {
          ...(contentChanged &&
            b.content !== undefined && {
              content: b.content,
              searchText: C.segmentForSearch(b.content),
              embedding: null,
            }),
          ...(b.heading !== undefined && b.heading !== cur.heading && { heading: b.heading ?? null }),
          ...(b.enabled !== undefined && { enabled: b.enabled }),
        };
        return {
          markdown: chunks.map((x) => (x.id === cur.id ? (b.content ?? x.content) : x.content)).join('\n\n'),
          mutation: { type: 'update', chunkId: cur.id, patch },
          reindex: contentChanged,
        };
      },
    });
  }),
  updateQuestions: H.chunks.updateQuestions.handler(async ({ input: { params, body }, context: c }) => {
    const cur = await M.authChunk(c, params.chunkId, 'knowledge.content.manage');
    const base = await M.requireBase(c.db, cur.baseId);
    const questions = [...new Set(body.questions.map((q) => q.trim()).filter(Boolean))];
    const indexText = C.composeChunkIndexText(cur.content, questions);
    const searchText = C.segmentForSearch(indexText);
    const audit = M.auditEntry(c, 'knowledge.chunk.questions_updated', cur.id, {
      baseId: cur.baseId,
      documentId: cur.documentId,
      count: questions.length,
    });
    const updated =
      (await K.updateChunkQuestions(c.db, cur.id, questions, { searchText, audit })) ?? M.notFound('分块');
    const imgM = S.knowledgeImageChunkMetadataSchema.safeParse(cur.metadata);
    if (cur.indexRole !== 'parent' && !(imgM.success && imgM.data.imageRole === 'vector'))
      await M.reembedChunksBestEffort(c, base, [{ id: cur.id, text: indexText }]);
    return updated;
  }),
  remove: H.chunks.remove.handler(async ({ input: { params, body }, context: c }) => {
    const chunk = await M.authChunk(c, params.chunkId, 'knowledge.content.manage');
    const doc = (await K.getDocument(c.db, chunk.documentId)) ?? M.notFound('文档');
    return editDocChunks(c, doc, body.expectedVersionId, {
      chunkVerId: chunk.versionId,
      build: (chunks) => ({
        markdown: chunks
          .filter((r) => r.id !== chunk.id)
          .map((r) => r.content)
          .join('\n\n'),
        mutation: { type: 'delete', chunkId: chunk.id },
        reindex: false,
      }),
    });
  }),
};

export const versionHandlers = {
  details: H.versions.details.handler(async ({ input: { params }, context: c }) => {
    const { version: v } = await M.authVer(c, params.versionId);
    return { ...v, pageMap: v.pageMap as Array<Record<string, unknown>> };
  }),
};
