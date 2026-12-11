import { mkdir, rm } from 'node:fs/promises';

import * as C from '@agentport/core';
import { type Database, newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq } from 'drizzle-orm';

import { isPgCode } from '../../http/errors.js';
import { withIdempotency } from '../../http/idempotency.js';
import { invalidCursor, pageOptions, requireCursorPage } from '../../http/pagination.js';
import { hasControlChar } from '../../lib/package-zip.js';
import * as M from './common.js';

export const KNOWLEDGE_UPLOAD_BODY_LIMIT = 48 * 1024 * 1024;
const K = repo.knowledge;
function bad(m: string): never {
  C.fail('INVALID_INPUT', m);
}
function conf(m: string): never {
  C.fail('CONFLICT', m);
}
function stale(m: string): never {
  C.fail('CONFLICT_STALE', m);
}

const toVer = (
  { blobSha256: _b, markdownSha256: _m, pageMap: _p, images: _i, embeddingProfileId: _e, ...r }: M.VersionRow,
  curId: string | null,
) => M.withCreated({ ...r, isCurrent: r.id === curId });

async function folderForPath(db: Database, baseId: string, rootId: string | null, parts: string[]) {
  let parentId = rootId;
  let parentPath = '';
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
        if (!isPgCode(err, '23505')) throw err;
        const raced = await find(path);
        if (!raced) throw err;
        parentId = raced.id;
      }
    }
    parentPath = path;
  }
  return parentId;
}

async function editDocChunks(
  d: M.KnowledgeDeps,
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
  if (doc.contentKind !== 'document') conf('FAQ/Wiki 内部索引不能直接编辑分块，请使用各自入口');
  if (opts.chunkVerId !== undefined) {
    if (!doc.currentVersionId || opts.chunkVerId !== doc.currentVersionId || expectedVersionId !== doc.currentVersionId)
      stale('只能修改当前版本的分块，请刷新后重试');
  } else {
    if (!doc.currentVersionId) conf('文档还没有可用版本');
    if (expectedVersionId !== doc.currentVersionId) stale(C.DOCUMENT_VERSION_STALE_MESSAGE);
  }
  const baseVer = await K.getVersion(d.db, doc.currentVersionId);
  if (!baseVer) conf('文档当前版本已失效');
  const { markdown, mutation, reindex } = opts.build(await M.collectChunks(d.db, baseVer.id));

  const versionId = newId('knowledgeVersion');
  const dir = C.knowledgeVersionDir(d.config.KNOWLEDGE_DIR, doc.id, versionId);
  try {
    await mkdir(dir, { recursive: true });
    await Bun.write(C.knowledgeVersionMarkdownPath(d.config.KNOWLEDGE_DIR, doc.id, versionId), markdown);
    await M.copyVersionImages(
      C.knowledgeVersionImagesDir(d.config.KNOWLEDGE_DIR, doc.id, baseVer.id),
      C.knowledgeVersionImagesDir(d.config.KNOWLEDGE_DIR, doc.id, versionId),
      baseVer.images,
    );
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  let res: Awaited<ReturnType<typeof K.editDocumentChunks>>;
  try {
    const { id: _i, documentId: _d, version: _v, origin: _o, parentVersionId: _p, createdAt: _c, ...v } = baseVer;
    res = await K.editDocumentChunks(d.db, {
      documentId: doc.id,
      expectedVersionId,
      mutation,
      preparedVersion: {
        ...v,
        id: versionId,
        markdownSha256: C.sha256Hex(Buffer.from(markdown, 'utf8')),
        metadata: {},
        faq: null,
      },
      audit: M.auditEntry(d, 'knowledge.document.chunks_edited', doc.id, {
        baseId: doc.baseId,
        versionId,
        mutation: mutation.type,
      }),
    });
  } catch (err) {
    try {
      if (!(await K.getVersion(d.db, versionId)))
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    } catch {}
    throw err;
  }
  const jobId = reindex
    ? (
        await M.enqueue(
          d,
          {
            type: 'reindex',
            baseId: doc.baseId,
            documentIds: [doc.id],
            chunksOnly: true,
            confirmOverwriteManualChunks: false,
          },
          { baseId: doc.baseId, documentId: doc.id },
        )
      ).id
    : null;
  return { document: await M.documentWithTags(d, res.document), chunk: res.chunk ?? null, jobId };
}

export async function updateDocument(
  d: M.KnowledgeDeps,
  documentId: string,
  body: {
    title?: string | undefined;
    folderId?: string | null | undefined;
    status?: 'ready' | 'disabled' | undefined;
    tags?: string[] | undefined;
  },
) {
  const cur = await K.getDocument(d.db, documentId);
  if (!cur) M.notFound('文档');
  const { tags, ...patch } = body;
  if (cur.status === 'disabled' && patch.status === 'ready') {
    if (cur.sourceConnectionId && !(await K.sourceScopeAllowsDocumentById(d.db, cur.id)))
      conf('来源授权已失效，需成功同步重新确认范围后才能启用');
    const chunks = cur.currentVersionId
      ? requireCursorPage(await K.listChunkSummaries(d.db, cur.currentVersionId, { limit: 1 }))
      : null;
    if (!chunks?.items.length) conf('当前版本没有可用分块，请先重新摄取');
  }
  if (patch.folderId) await M.assertFolderInBase(d, cur.baseId, patch.folderId);
  const curTags = tags === undefined ? [] : ((await K.getDocumentTagNames(d.db, [cur.id])).get(cur.id) ?? []);
  const norm = (a: string[]) => [...new Set(a)].sort().join('\0');
  const fields: string[] = (['title', 'folderId', 'status'] as const).filter(
    (k) => body[k] !== undefined && body[k] !== cur[k],
  );
  if (tags !== undefined && norm(tags) !== norm(curTags)) fields.push('tags');
  if (tags !== undefined && patch.status === undefined && !fields.length) return M.documentWithTags(d, cur);

  const row = await d.db.transaction(async (tx) => {
    const updated = await K.updateDocument(tx, cur.id, {
      ...patch,
      ...(patch.status === 'disabled' && { disabledReason: 'manual' }),
      ...(patch.status === 'ready' && { disabledReason: null }),
    });
    if (!updated) M.notFound('文档');
    if (patch.status === 'disabled' && cur.status !== 'disabled') await K.markWikiStaleByDocumentsTx(tx, [updated.id]);
    if (tags !== undefined && fields.includes('tags')) await K.reconcileDocumentTags(tx, updated.id, cur.baseId, tags);
    if (fields.length) {
      await M.writeAuditTx(tx, d, 'knowledge.document.updated', updated.id, {
        baseId: updated.baseId,
        fields,
      });
    }
    return updated;
  });
  return M.documentWithTags(d, row);
}

export async function deleteDocument(d: M.KnowledgeDeps, documentId: string) {
  const res = await K.deleteDocument(d.db, documentId, M.auditEntry(d, 'knowledge.document.deleted', documentId));
  if (!res.deleted) M.notFound('文档');
  return { wikiPagesMarkedStale: res.wikiPagesMarkedStale };
}

export async function reprocessDocument(d: M.KnowledgeDeps, documentId: string, confirmOverwrite: boolean) {
  const [D, B] = [schema.knowledgeDocuments, schema.knowledgeBases];
  const job = await d.db.transaction(async (tx) => {
    const [init] = await tx.select({ baseId: D.baseId }).from(D).where(eq(D.id, documentId)).limit(1);
    if (!init) M.notFound('文档');
    const [base] = await tx.select({ id: B.id }).from(B).where(eq(B.id, init.baseId)).limit(1).for('key share');
    if (!base) M.notFound('文档');
    const [row] = await tx.select().from(D).where(eq(D.id, documentId)).limit(1).for('update');
    if (!row) M.notFound('文档');
    if (row.status === 'disabled' || row.disabledReason !== null)
      conf('文档已停用，不能通过重解析恢复；请先完成来源同步或显式启用');
    if (await K.hasUnpublishedDraft(tx, row)) conf('文档存在未发布的草稿，请先发布或放弃草稿后再重解析');
    if ((await K.findActiveReprocessJobId(tx, row.id)) !== null) conf(S.DOCUMENT_JOB_IN_PROGRESS_MESSAGE);
    if (row.currentVersionId) {
      const edited = await K.countEditedChunks(tx, row.currentVersionId);
      if (edited > 0 && !confirmOverwrite) conf(`存在 ${edited} 个人工编辑的分块，重解析会丢弃这些修改；请确认后重试`);
    }
    const firstManual = row.sourceType === 'manual' && row.contentKind === 'document' && row.currentVersionId === null;
    if (firstManual && row.status !== 'failed') conf('文档正在首次入库，请稍后重试');
    let created: Awaited<ReturnType<typeof M.createJob>>;
    if (firstManual) {
      const p = S.knowledgeIngestInputSnapshotSchema.safeParse({
        blobSha256: row.contentHash,
        filename: row.metadata.originalFilename,
        mimeType: row.mimeType,
        expectedCurrentVersionId: null,
      });
      if (!p.success) conf('文档缺少原始内容，无法重解析；请删除后重新上传');
      created = await M.createJob(tx, {
        baseId: row.baseId,
        documentId: row.id,
        payload: { type: 'ingest', documentId: row.id, publish: 'draft', input: p.data },
      });
    } else {
      created = await M.createJob(tx, {
        baseId: row.baseId,
        documentId: row.id,
        payload: {
          type: 'reindex',
          baseId: row.baseId,
          documentIds: [row.id],
          chunksOnly: false,
          confirmOverwriteManualChunks: confirmOverwrite,
        },
      });
    }
    await M.writeAuditTx(tx, d, 'knowledge.document.reprocessed', row.id, { baseId: row.baseId });
    return created;
  });
  await M.enqueueAfterCommit(d.log, job);
  return { jobId: job.id };
}

export const baseDocHandlers = {
  documents: M.os.bases.documents.handler(async ({ input, context }) => {
    await M.authBase(context, input.params.id);
    const { folderId, tag, status, q, sort, order, ...rest } = input.query;
    const page = requireCursorPage(
      await K.listDocuments(context.db, {
        ...pageOptions(rest),
        baseId: input.params.id,
        contentKind: 'document',
        ...M.defined({
          folderId: folderId === 'null' ? null : folderId,
          tag,
          status,
          q,
          sort,
          order,
        }),
      }),
    );
    const tags = await K.getDocumentTagNames(
      context.db,
      page.items.map((r) => r.id),
    );
    return {
      items: page.items.map((r) => M.documentWire(r, tags.get(r.id) ?? [])),
      nextCursor: page.nextCursor,
    };
  }),
  images: M.os.bases.images.handler(async ({ input, context }) => {
    await M.authBase(context, input.params.id);
    return M.pageOf(
      await K.listImageAssets(context.db, input.params.id, {
        ...pageOptions(input.query),
        ...M.defined({ q: input.query.q }),
      }),
      M.withCreated,
    );
  }),
  upload: M.os.bases.upload.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id, 'knowledge.content.manage');
    const d = M.depsOf(context);
    const b = input.body;
    M.assertBodyBytes(b.dataBase64, KNOWLEDGE_UPLOAD_BODY_LIMIT);
    const data = Buffer.from(b.dataBase64, 'base64');
    if (!data.length || data.toString('base64').replace(/=+$/, '') !== b.dataBase64.replace(/=+$/, ''))
      bad('dataBase64 不是合法的 base64');
    if (data.length > S.KNOWLEDGE_DOCUMENT_MAX_BYTES) C.fail('PAYLOAD_TOO_LARGE', '文件解码后超过 32MiB 上限');

    const contentHash = C.sha256Hex(data);
    return withIdempotency(
      context,
      {
        scope: 'knowledge.upload',
        actor: d.actor,
        payload: {
          baseId: base.id,
          filename: b.filename,
          mimeType: b.mimeType,
          folderId: b.folderId,
          title: b.title ?? null,
          relativePath: b.relativePath ?? null,
          contentHash,
        },
      },
      async () => {
        const audio = await C.inspectKnowledgeAudio({
          data,
          filename: b.filename,
          mimeType: b.mimeType,
        });
        if (audio) {
          if (base.status !== 'active') conf('知识库未启用，不能上传音频');
          if (!base.asrProfileId) conf('知识库未绑定音频转录模型，不能上传音频');
          const asr = await K.getModelProfileWithSecret(d.db, base.asrProfileId);
          if (asr?.kind !== 'asr' || !asr.enabled) conf('知识库绑定的音频转录模型不存在或已禁用');
        }
        if (b.folderId) await M.assertFolderInBase(d, base.id, b.folderId);
        let folderId = b.folderId;
        let title = b.title ?? M.fileTitle(b.filename);
        if (b.relativePath !== undefined) {
          const raw = b.relativePath;
          const parts = raw.split('/');
          if (
            raw.includes('\\') ||
            raw.startsWith('/') ||
            /^[A-Za-z]:/.test(raw) ||
            hasControlChar(raw) ||
            parts.some((p) => !p || p === '.' || p === '..')
          )
            bad('relativePath 必须是安全的相对路径（不能是绝对路径、.. 或空段）');
          folderId = parts.length > 1 ? await folderForPath(d.db, base.id, b.folderId, parts.slice(0, -1)) : b.folderId;
          const fn = parts.at(-1);
          if (fn === undefined) bad('relativePath 缺少文件名');
          title = b.title ?? M.fileTitle(fn);
        }
        await repo.governance.assertKnowledgeDocumentQuota(d.db, base.id);
        const sha = await M.storeBlob(d.config.KNOWLEDGE_DIR, data);
        const { doc, job } = await d.db.transaction(async (tx) => {
          const doc = await K.createDocument(tx, {
            baseId: base.id,
            folderId,
            title,
            sourceType: 'upload',
            sourceId: null,
            sourceUrl: null,
            sourcePath: null,
            mimeType: audio?.mimeType ?? b.mimeType,
            sizeBytes: data.length,
            contentHash: sha,
            metadata: {
              originalFilename: b.filename,
              ...(b.relativePath !== undefined && { relativePath: b.relativePath }),
            },
          });
          const job = await M.createJob(tx, {
            baseId: base.id,
            documentId: doc.id,
            payload: { type: 'ingest', documentId: doc.id, publish: 'automatic' },
          });
          await M.writeAuditTx(tx, d, 'knowledge.document.uploaded', doc.id, {
            filename: b.filename,
            sizeBytes: data.length,
          });
          return { doc, job };
        });
        await M.enqueueAfterCommit(d.log, job);
        await repo.governance.notifyKnowledgeDocumentQuota(d.db, base.id);
        return { documentId: doc.id, jobId: job.id };
      },
    );
  }),
};

export const documentHandlers = {
  get: M.os.documents.get.handler(async ({ input, context }) =>
    M.documentWithTags(M.depsOf(context), await M.authDoc(context, input.params.documentId)),
  ),
  update: M.os.documents.update.handler(async ({ input, context }) => {
    await M.authDoc(context, input.params.documentId, 'knowledge.content.manage');
    return updateDocument(M.depsOf(context), input.params.documentId, input.body);
  }),
  remove: M.os.documents.remove.handler(async ({ input, context }) => {
    await M.authDoc(context, input.params.documentId, 'knowledge.content.manage');
    return deleteDocument(M.depsOf(context), input.params.documentId);
  }),
  reprocess: M.os.documents.reprocess.handler(async ({ input, context }) => {
    await M.authDoc(context, input.params.documentId, 'knowledge.execute');
    return reprocessDocument(M.depsOf(context), input.params.documentId, input.body.confirmOverwriteManualChunks);
  }),
  summary: M.os.documents.summary.handler(async ({ input, context }) => {
    const doc = await M.authDoc(context, input.params.documentId, 'knowledge.content.manage');
    if (doc.status === 'disabled' || doc.disabledReason !== null) conf(S.SUMMARY_DOCUMENT_DISABLED_MESSAGE);
    const vId = doc.currentVersionId;
    if (!vId) conf(S.SUMMARY_DOCUMENT_NO_VERSION_MESSAGE);
    const job = await context.db.transaction(async (tx) => {
      await K.beginDocumentSummary(tx, doc.id, vId, 'pending');
      return M.createJob(tx, {
        baseId: doc.baseId,
        documentId: doc.id,
        payload: { type: 'summary', baseId: doc.baseId, documentId: doc.id, versionId: vId },
      });
    });
    await M.enqueueAfterCommit(context.log, job);
    return { jobId: job.id };
  }),
  tagsGenerate: M.os.documents.tagsGenerate.handler(async ({ input, context }) => {
    const doc = await M.authDoc(context, input.params.documentId, 'knowledge.content.manage');
    if (doc.status === 'disabled' || doc.disabledReason !== null) conf(S.TAGGING_DOCUMENT_DISABLED_MESSAGE);
    if (!doc.currentVersionId) conf(S.TAGGING_DOCUMENT_NO_VERSION_MESSAGE);
    if (!(await K.isDocumentReadable(context.db, doc.id))) conf('文档当前不可读，不能生成标签');
    return {
      jobId: (
        await M.enqueue(
          M.depsOf(context),
          { type: 'tag_generate', baseId: doc.baseId, documentId: doc.id },
          { baseId: doc.baseId, documentId: doc.id },
        )
      ).id,
    };
  }),
  chunks: M.os.documents.chunks.handler(async ({ input, context }) => {
    const row = await M.authDoc(context, input.params.documentId);
    const vId = input.query.versionId ?? row.currentVersionId;
    if (!vId) {
      if (input.query.cursor !== undefined) invalidCursor();
      return { items: [], nextCursor: null };
    }
    if (vId !== row.currentVersionId) {
      const v = await K.getVersion(context.db, vId);
      if (!v || v.documentId !== row.id) bad(M.VERSION_NOT_IN_DOCUMENT_MESSAGE);
    }
    return M.pageOf(await K.listChunkSummaries(context.db, vId, pageOptions(input.query)), (r) => r);
  }),
  createChunk: M.os.documents.createChunk.handler(async ({ input, context }) => {
    const row = await M.authDoc(context, input.params.documentId, 'knowledge.content.manage');
    const b = input.body;
    const added = {
      kind: b.kind,
      heading: b.heading,
      content: b.content,
      searchText: C.segmentForSearch(b.content),
      embedding: null,
      tokenCount: 0,
      metadata: {},
      enabled: b.enabled,
    };
    return editDocChunks(M.depsOf(context), row, b.expectedVersionId, {
      build: (chunks) => ({
        markdown: [...chunks.map((c) => c.content), added.content].join('\n\n'),
        mutation: { type: 'add', chunk: added },
        reindex: true,
      }),
    });
  }),
  versions: M.os.documents.versions.handler(async ({ input, context }) => {
    const doc = await M.authDoc(context, input.params.documentId);
    return M.pageOf(await K.listDocumentVersions(context.db, doc.id, pageOptions(input.query)), (r) =>
      toVer(r, doc.currentVersionId),
    );
  }),
  diff: M.os.documents.diff.handler(async ({ input, context }) => {
    const doc = await M.authDoc(context, input.params.documentId);
    const [from, to] = await Promise.all([
      K.getVersion(context.db, input.query.fromVersionId),
      K.getVersion(context.db, input.query.toVersionId),
    ]);
    if (doc.status === 'disabled' || doc.disabledReason !== null) M.notFound('文档');
    if (!from || !to || from.documentId !== doc.id || to.documentId !== doc.id) M.notFound('版本');
    if (from.parseStatus === 'parse_failed' || to.parseStatus === 'parse_failed') bad('该版本正文不可用，无法对比');
    const [fMd, tMd] = await Promise.all([
      M.readVersionMarkdown(context.config.KNOWLEDGE_DIR, from.documentId, from.id),
      M.readVersionMarkdown(context.config.KNOWLEDGE_DIR, to.documentId, to.id),
    ]);
    if (fMd === null || tMd === null) M.notFound('解析正文');
    const { added, removed } = C.diffLinesOrdered(fMd, tMd);
    return { fromVersionId: from.id, toVersionId: to.id, addedLines: added, removedLines: removed };
  }),
  rollback: M.os.documents.rollback.handler(async ({ input, context }) => {
    const doc = await M.authDoc(context, input.params.documentId, 'knowledge.publish');
    const d = M.depsOf(context);
    const ver = await K.getVersion(d.db, input.body.versionId);
    if (!ver || ver.documentId !== doc.id) C.fail('NOT_FOUND', M.VERSION_NOT_IN_DOCUMENT_MESSAGE);
    const base = await M.requireBase(d, doc.baseId);
    if (ver.embeddingProfileId !== base.embeddingProfileId) conf('该版本来自不同 embedding 空间，需重建后才能切换');
    return M.documentWithTags(
      d,
      await K.activateDocumentVersion(d.db, {
        documentId: doc.id,
        versionId: ver.id,
        expectedVersionId: input.body.expectedVersionId,
        audit: M.auditEntry(d, 'knowledge.document.rolled_back', doc.id, {
          baseId: doc.baseId,
          versionId: ver.id,
          previousVersionId: doc.currentVersionId,
        }),
      }),
    );
  }),
};

export const chunkHandlers = {
  update: M.os.chunks.update.handler(async ({ input, context }) => {
    const cur = await M.authChunk(context, input.params.chunkId, 'knowledge.content.manage');
    const b = input.body;
    const imgM = S.knowledgeImageChunkMetadataSchema.safeParse(cur.metadata);
    if (imgM.success && imgM.data.imageRole === 'vector' && (b.content !== undefined || b.heading !== undefined))
      conf('图片向量分块只能启停，正文来自原图描述，不能手改');
    const doc = await K.getDocument(context.db, cur.documentId);
    if (!doc) M.notFound('文档');
    const contentChanged = b.content !== undefined && b.content !== cur.content;
    const headingChanged = b.heading !== undefined && b.heading !== cur.heading;
    return editDocChunks(M.depsOf(context), doc, b.expectedVersionId, {
      chunkVerId: cur.versionId,
      build: (chunks) => {
        if (!chunks.some((c) => c.id === cur.id)) M.notFound('分块');
        return {
          markdown: chunks.map((c) => (c.id === cur.id ? (b.content ?? c.content) : c.content)).join('\n\n'),
          mutation: {
            type: 'update',
            chunkId: cur.id,
            patch: {
              ...(contentChanged &&
                b.content !== undefined && {
                  content: b.content,
                  searchText: C.segmentForSearch(b.content),
                  embedding: null,
                }),
              ...(headingChanged && { heading: b.heading ?? null }),
              ...(b.enabled !== undefined && { enabled: b.enabled }),
            },
          },
          reindex: contentChanged,
        };
      },
    });
  }),
  remove: M.os.chunks.remove.handler(async ({ input, context }) => {
    const chunk = await M.authChunk(context, input.params.chunkId, 'knowledge.content.manage');
    const doc = await K.getDocument(context.db, chunk.documentId);
    if (!doc) M.notFound('文档');
    return editDocChunks(M.depsOf(context), doc, input.body.expectedVersionId, {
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
  details: M.os.versions.details.handler(async ({ input, context }) => {
    const { version: v } = await M.authVer(context, input.params.versionId);
    const {
      blobSha256: _b,
      markdownSha256: _m,
      origin: _o,
      parentVersionId: _p,
      metadata: _md,
      faq: _f,
      embeddingProfileId: _e,
      pageMap,
      ...rest
    } = v;
    return M.withCreated({ ...rest, pageMap: pageMap as Array<Record<string, unknown>> });
  }),
};
