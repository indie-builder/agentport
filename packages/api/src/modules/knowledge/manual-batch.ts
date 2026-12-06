import { mkdir, rm } from 'node:fs/promises';
import { basename, extname } from 'node:path';

import * as C from '@agentport/core';
import { assertSafeUrl } from '@agentport/core/net-guard';
import { newId, repo, schema } from '@agentport/db';
import { and, eq, inArray, sql } from 'drizzle-orm';

import { requirePermission } from '../../http/access.js';
import { withIdempotency } from '../../http/idempotency.js';
import { requireCursorPage } from '../../http/pagination.js';
import * as M from './common.js';
import { deleteDocument, reprocessDocument, updateDocument } from './documents.js';
import { searchKnowledge } from './retrieval.js';

const K = repo.knowledge;
const MANUAL_BODY_LIMIT = 2 * 1024 * 1024;
const ACCEPTED_TYPES: Record<string, string> = {
  'text/html': 'html',
  'application/xhtml+xml': 'html',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/x-markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json',
};

function assertManual(doc: M.DocumentRow) {
  if (doc.sourceType !== 'manual' || doc.contentKind !== 'document')
    C.fail('INVALID_INPUT', '只有手写文档可以编辑正文');
  return doc;
}

const pendingDraft = async (d: M.KnowledgeDeps, doc: M.DocumentRow) =>
  requireCursorPage(await K.listDocumentVersions(d.db, doc.id, { limit: 200 })).items.find(
    (r) => r.metadata.publication === 'draft' && r.id !== doc.currentVersionId,
  ) ?? null;

async function importDoc(
  d: M.KnowledgeDeps,
  i: {
    baseId: string;
    folderId: string | null;
    title: string;
    sourceType: 'manual' | 'url';
    sourceUrl: string | null;
    mimeType: string;
    originalFilename: string;
    data: Buffer;
    tags: string[];
    publish?: 'draft' | 'automatic';
  },
) {
  await repo.governance.assertKnowledgeDocumentQuota(d.db, i.baseId);
  const sha = await M.storeBlob(d.config.KNOWLEDGE_DIR, i.data);
  const { doc, job } = await d.db.transaction(async (tx) => {
    const doc = await K.createDocument(tx, {
      baseId: i.baseId,
      folderId: i.folderId,
      title: i.title,
      sourceType: i.sourceType,
      sourceId: null,
      sourceUrl: i.sourceUrl,
      sourcePath: null,
      mimeType: i.mimeType,
      sizeBytes: i.data.length,
      contentHash: sha,
      metadata: { originalFilename: i.originalFilename },
    });
    if (i.tags.length)
      await K.setDocumentTags(
        tx,
        doc.id,
        (await K.upsertTags(tx, i.baseId, i.tags)).map((t) => t.id),
      );
    const job = await M.createJob(tx, {
      baseId: i.baseId,
      documentId: doc.id,
      payload: {
        type: 'ingest',
        documentId: doc.id,
        publish: i.publish ?? 'automatic',
        input: {
          blobSha256: sha,
          filename: i.originalFilename,
          mimeType: i.mimeType,
          expectedCurrentVersionId: null,
        },
      },
    });
    await M.writeAuditTx(tx, d, `knowledge.document.${i.sourceType}_imported`, doc.id, {
      sourceType: i.sourceType,
      sourceUrl: i.sourceUrl,
      sizeBytes: i.data.length,
    });
    return { doc, job };
  });
  await M.enqueueAfterCommit(d.log, job);
  await repo.governance.notifyKnowledgeDocumentQuota(d.db, i.baseId);
  return { documentId: doc.id, jobId: job.id };
}

async function copyDocument(d: M.KnowledgeDeps, doc: M.DocumentRow): Promise<string> {
  if (doc.contentKind === 'wiki') C.fail('CONFLICT', 'Wiki 索引文档不能复制为普通文档');
  const ver = doc.currentVersionId ? await K.getVersion(d.db, doc.currentVersionId) : null;
  if (!ver) C.fail('CONFLICT', '文档还没有成功解析的版本，无法复制');
  if (doc.sourceConnectionId !== null && !(await K.sourceScopeAllowsDocumentById(d.db, doc.id)))
    C.fail('CONFLICT', '来源授权已失效，不能复制该文档');
  await repo.governance.assertKnowledgeDocumentQuota(d.db, doc.baseId);
  const chunks = await M.collectChunks(d.db, ver.id);
  const [newDocId, newVerId, dir] = [newId('knowledgeDocument'), newId('knowledgeVersion'), d.config.KNOWLEDGE_DIR];
  await mkdir(C.knowledgeVersionDir(dir, newDocId, newVerId), { recursive: true });
  try {
    const md = (await M.readVersionMarkdown(dir, doc.id, ver.id)) ?? chunks.map((c) => c.content).join('\n\n');
    await Bun.write(C.knowledgeVersionMarkdownPath(dir, newDocId, newVerId), md);
    await M.copyVersionImages(
      C.knowledgeVersionImagesDir(dir, doc.id, ver.id),
      C.knowledgeVersionImagesDir(dir, newDocId, newVerId),
      ver.images ?? [],
    );
    const tags = (await K.getDocumentTagNames(d.db, [doc.id])).get(doc.id) ?? [];
    await K.copyDocumentSnapshot(d.db, {
      newDocumentId: newDocId,
      newVersionId: newVerId,
      sourceDocumentId: doc.id,
      baseId: doc.baseId,
      folderId: doc.folderId,
      title: doc.title,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      status: doc.status === 'disabled' ? 'disabled' : chunks.length ? 'ready' : 'pending',
      contentKind: doc.contentKind,
      disabledReason: doc.status === 'disabled' ? doc.disabledReason : null,
      markdownSha256: C.sha256Hex(Buffer.from(md, 'utf8')),
      sourceVersion: ver,
      chunks: chunks.map(
        ({ id: _i, baseId: _b, documentId: _d, versionId: _v, createdAt: _c, searchVector: _s, ...r }) => r,
      ),
      tags,
      audit: { actor: d.actor, requestId: d.requestId },
    });
  } catch (err) {
    await rm(C.knowledgeDocumentDir(dir, newDocId), { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  await repo.governance
    .notifyKnowledgeDocumentQuota(d.db, doc.baseId)
    .catch((err: unknown) => d.log.warn({ err, documentId: newDocId }, 'knowledge copy quota notification failed'));
  return newDocId;
}

export const baseManualBatchHandlers = {
  createManual: M.os.bases.createManual.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id, 'knowledge.content.manage');
    const d = M.depsOf(context);
    const b = input.body;
    M.assertBodyBytes(b.content, MANUAL_BODY_LIMIT);
    return withIdempotency(
      context,
      {
        scope: 'knowledge.manual',
        actor: d.actor,
        payload: {
          baseId: base.id,
          title: b.title,
          folderId: b.folderId,
          tags: b.tags,
          contentHash: C.sha256Hex(b.content),
        },
      },
      async () => {
        if (base.status !== 'active') C.fail('CONFLICT', '知识库已禁用，启用后再导入');
        await M.assertFolderInBase(d, base.id, b.folderId);
        return importDoc(d, {
          baseId: base.id,
          folderId: b.folderId,
          title: b.title,
          sourceType: 'manual',
          sourceUrl: null,
          mimeType: 'text/markdown',
          originalFilename: `${b.title.replace(/[/\\]/g, '-')}.md`,
          data: Buffer.from(b.content, 'utf8'),
          tags: b.tags,
          publish: 'draft',
        });
      },
    );
  }),
  createUrl: M.os.bases.createUrl.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id, 'knowledge.content.manage');
    const d = M.depsOf(context);
    const b = input.body;
    return withIdempotency(
      context,
      {
        scope: 'knowledge.url',
        actor: d.actor,
        payload: { baseId: base.id, url: b.url, title: b.title ?? null, folderId: b.folderId },
      },
      async () => {
        if (base.status !== 'active') C.fail('CONFLICT', '知识库已禁用，启用后再导入');
        await M.assertFolderInBase(d, base.id, b.folderId);
        const sourceUrl = new URL(b.url).href;
        await assertSafeUrl(sourceUrl, d.config.NODE_ENV);
        let res: Response;
        try {
          res = await fetch(sourceUrl, {
            redirect: 'manual',
            signal: AbortSignal.timeout(20_000),
            headers: {
              'user-agent': 'agentport-knowledge-url/1.0',
              accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5',
            },
          });
        } catch (err) {
          return C.fail('UPSTREAM_FAILED', '抓取目标地址失败，请确认地址可访问后重试', {
            cause: err,
            retryable: true,
          });
        }
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel();
          C.fail('INVALID_URL', '目标地址返回重定向；请直接填写最终地址');
        }
        if (!res.ok) {
          await res.body?.cancel();
          C.fail('UPSTREAM_FAILED', `目标地址返回 HTTP ${res.status}`, {
            retryable: res.status >= 500,
          });
        }
        const mimeType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        const ext = ACCEPTED_TYPES[mimeType];
        if (ext === undefined) {
          await res.body?.cancel();
          C.fail('UNSUPPORTED_MEDIA_TYPE', `不支持的类型 ${mimeType || '(未声明)'}；仅支持网页、PDF 与纯文本类文件`);
        }
        const data = await C.readCappedBytes(res, 32 * 1024 * 1024, '目标文件', {
          onExceeded: () => C.fail('PAYLOAD_TOO_LARGE', '目标文件超过 32MiB 上限'),
        });
        if (!data.length) C.fail('UPSTREAM_FAILED', '目标地址返回空内容');
        const rawName = basename(new URL(sourceUrl).pathname);
        let name = 'index';
        if (rawName && rawName !== '/') {
          try {
            name = decodeURIComponent(rawName);
          } catch {
            name = rawName;
          }
        }
        const filename = extname(name) ? name : `${name}.${ext}`;
        return importDoc(d, {
          baseId: base.id,
          folderId: b.folderId,
          title: b.title ?? M.fileTitle(filename),
          sourceType: 'url',
          sourceUrl,
          mimeType,
          originalFilename: filename,
          data,
          tags: [],
        });
      },
    );
  }),
  search: M.os.bases.search.handler(async ({ input, context }) => {
    await M.authBase(context, input.params.id, 'knowledge.execute');
    return searchKnowledge(context.db, input.params.id, input.query, {
      secretKey: context.config.APP_SECRET_KEY,
    });
  }),
  rebuild: M.os.bases.rebuild.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id, 'knowledge.execute');
    const d = M.depsOf(context);
    const b = input.body;
    const [D, Ck] = [schema.knowledgeDocuments, schema.knowledgeChunks];
    const ids = b.documentIds ? [...new Set(b.documentIds)] : null;
    if (ids?.length) {
      const rows = await d.db
        .select({ id: D.id })
        .from(D)
        .where(and(eq(D.baseId, base.id), inArray(D.id, ids)));
      if (rows.length !== ids.length) C.fail('INVALID_INPUT', '存在不属于该知识库的文档');
    }
    if (!b.chunksOnly && !b.confirmOverwriteManualChunks) {
      const [edited] = await d.db
        .select({ count: sql<number>`count(*)::int` })
        .from(Ck)
        .innerJoin(D, eq(D.id, Ck.documentId))
        .where(
          and(
            eq(D.baseId, base.id),
            eq(Ck.editedByUser, true),
            eq(Ck.versionId, D.currentVersionId),
            ...(ids?.length ? [inArray(D.id, ids)] : []),
          ),
        );
      if (edited?.count)
        C.fail('CONFLICT', `存在 ${edited.count} 个人工编辑的分块，完整重建会丢弃这些修改；请确认后重试`);
    }
    const job = await d.db.transaction(async (tx) => {
      const created = await M.createJob(tx, {
        baseId: base.id,
        documentId: null,
        payload: {
          type: 'reindex',
          baseId: base.id,
          ...(b.documentIds && { documentIds: b.documentIds }),
          chunksOnly: b.chunksOnly,
          confirmOverwriteManualChunks: b.confirmOverwriteManualChunks,
        },
      });
      await M.writeAuditTx(tx, d, 'knowledge.base.rebuilt', base.id, {
        chunksOnly: b.chunksOnly,
        confirmOverwriteManualChunks: b.confirmOverwriteManualChunks,
      });
      return created;
    });
    await M.enqueueAfterCommit(d.log, job);
    return { jobId: job.id };
  }),
  batch: M.os.bases.batch.handler(async ({ input, context }) => {
    const b = input.body;
    const perm = b.action === 'reprocess' ? 'knowledge.execute' : 'knowledge.content.manage';
    await requirePermission(context, perm);
    const base = await M.authBase(context, input.params.id, perm);
    const d = M.depsOf(context);
    if (b.action === 'move') {
      if (b.folderId === undefined) C.fail('INVALID_INPUT', '移动文档需要 folderId（根目录传 null）');
      if (b.folderId !== null) await M.assertFolderInBase(d, base.id, b.folderId);
    }
    if (b.action === 'tag' && (!b.tags || !b.tagMode)) C.fail('INVALID_INPUT', '批量标签需要 tags 与 tagMode');

    const results: Array<{
      documentId: string;
      status: 'succeeded' | 'failed';
      newDocumentId?: string;
      jobId?: string;
      code?: string;
      message?: string;
    }> = [];
    const docs = await K.getDocumentsByIds(d.db, b.documentIds);
    for (const documentId of b.documentIds) {
      const doc = docs.get(documentId);
      if (!doc || doc.baseId !== base.id) {
        results.push({
          documentId,
          status: 'failed',
          code: doc ? 'INVALID_INPUT' : 'NOT_FOUND',
          message: doc ? '文档不属于该知识库' : '文档不存在',
        });
        continue;
      }
      try {
        let extra: { newDocumentId?: string; jobId?: string } = {};
        if (b.action === 'move') await updateDocument(d, doc.id, { folderId: b.folderId ?? null });
        else if (b.action === 'copy') extra = { newDocumentId: await copyDocument(d, doc) };
        else if (b.action === 'delete') await deleteDocument(d, doc.id);
        else if (b.action === 'tag') {
          const tags = b.tags ?? [];
          const cur = b.tagMode === 'replace' ? [] : ((await K.getDocumentTagNames(d.db, [doc.id])).get(doc.id) ?? []);
          const names =
            b.tagMode === 'replace'
              ? tags
              : b.tagMode === 'remove'
                ? cur.filter((n) => !tags.includes(n))
                : [...new Set([...cur, ...tags])];
          await updateDocument(d, doc.id, { tags: names });
        } else
          extra = {
            jobId: (await reprocessDocument(d, doc.id, b.confirmOverwriteManualChunks)).jobId,
          };
        results.push({ documentId, status: 'succeeded', ...extra });
      } catch (err) {
        results.push({
          documentId,
          status: 'failed',
          code: C.isAppError(err) ? err.code : 'INTERNAL_ERROR',
          message: C.isAppError(err) ? err.message : '操作失败',
        });
        if (!C.isAppError(err)) d.log.error({ err, documentId }, 'knowledge batch item failed');
      }
    }
    return { results };
  }),
};

export const documentManualHandlers = {
  manual: M.os.documents.manual.handler(async ({ input, context }) => {
    const doc = assertManual(await M.authDoc(context, input.params.documentId));
    const d = M.depsOf(context);
    const [pendingJobId, draft] = await Promise.all([K.findActiveIngestJobId(d.db, doc.id), pendingDraft(d, doc)]);
    const versionId = draft?.id ?? doc.currentVersionId;
    if (!versionId) C.fail('CONFLICT', '文档还没有可编辑的正文');
    const content = await M.readVersionMarkdown(d.config.KNOWLEDGE_DIR, doc.id, versionId);
    if (content === null) C.fail('NOT_FOUND', draft ? '草稿正文缺失，请重新保存' : '正文文件缺失，请重新解析该版本');
    return {
      content,
      versionId,
      status: draft ? ('draft' as const) : ('published' as const),
      pendingJobId,
    };
  }),
  saveManual: M.os.documents.saveManual.handler(async ({ input, context }) => {
    const doc = assertManual(await M.authDoc(context, input.params.documentId, 'knowledge.content.manage'));
    const d = M.depsOf(context);
    const base = await M.requireBase(d, doc.baseId);
    M.assertBodyBytes(input.body.content, MANUAL_BODY_LIMIT);
    const editableId = (await pendingDraft(d, doc))?.id ?? doc.currentVersionId;
    if (!editableId || input.body.expectedVersionId !== editableId)
      C.fail('CONFLICT_STALE', '正文已被修改，请刷新后重试');
    const sha = await M.storeBlob(d.config.KNOWLEDGE_DIR, Buffer.from(input.body.content, 'utf8'));
    const filename =
      typeof doc.metadata.originalFilename === 'string' ? doc.metadata.originalFilename : `${doc.title}.md`;
    const job = await d.db.transaction(async (tx) => {
      const created = await M.createJob(tx, {
        baseId: base.id,
        documentId: doc.id,
        payload: {
          type: 'ingest',
          documentId: doc.id,
          publish: 'draft',
          input: {
            blobSha256: sha,
            filename,
            mimeType: doc.mimeType,
            expectedCurrentVersionId: doc.currentVersionId,
          },
        },
      });
      await M.writeAuditTx(tx, d, 'knowledge.document.manual_draft_saved', doc.id, {
        versionId: input.body.expectedVersionId,
      });
      return created;
    });
    await M.enqueueAfterCommit(d.log, job);
    return { documentId: doc.id, jobId: job.id };
  }),
  publish: M.os.documents.publish.handler(async ({ input, context }) => {
    const doc = assertManual(await M.authDoc(context, input.params.documentId, 'knowledge.publish'));
    const d = M.depsOf(context);
    const ver = await K.getVersion(d.db, input.body.versionId);
    if (!ver || ver.documentId !== doc.id) C.fail('NOT_FOUND', M.VERSION_NOT_IN_DOCUMENT_MESSAGE);
    const row = await K.activateDocumentVersion(d.db, {
      documentId: doc.id,
      versionId: ver.id,
      expectedVersionId: input.body.expectedVersionId,
      clearDisabled: true,
      audit: M.auditEntry(d, 'knowledge.document.published', doc.id, {
        baseId: doc.baseId,
        versionId: ver.id,
      }),
    });
    return M.documentWithTags(d, row);
  }),
};
