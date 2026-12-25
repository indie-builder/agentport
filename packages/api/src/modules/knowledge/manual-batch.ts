import { mkdir } from 'node:fs/promises';
import { basename, extname } from 'node:path';

import * as C from '@agentport/core';
import { assertSafeUrl } from '@agentport/core/net-guard';
import { newId, repo, schema } from '@agentport/db';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';

import { requirePermission } from '../../http/access.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { withIdempotency } from '../../http/idempotency.js';
import * as M from './common.js';
import { deleteDocument, reprocessDocument, updateDocument } from './documents.js';
import { searchKnowledge } from './retrieval.js';

const [K, H] = [repo.knowledge, M.os];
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

const assertManual = (doc: M.DocumentRow) =>
  doc.sourceType === 'manual' && doc.contentKind === 'document' ? doc : M.bad('只有手写文档可以编辑正文');

const V = schema.knowledgeDocumentVersions;
const pendingDraft = async (c: Ctx, doc: M.DocumentRow) =>
  (
    await c.db
      .select({ id: V.id })
      .from(V)
      .where(
        and(
          eq(V.documentId, doc.id),
          sql`${V.metadata} ->> 'publication' = 'draft'`,
          ...(doc.currentVersionId === null ? [] : [ne(V.id, doc.currentVersionId)]),
        ),
      )
      .orderBy(desc(V.version))
      .limit(1)
  )[0] ?? null;

async function copyDocument(c: Ctx, doc: M.DocumentRow): Promise<string> {
  if (doc.contentKind === 'wiki') M.conf('Wiki 索引文档不能复制为普通文档');
  const ver =
    (doc.currentVersionId ? await K.getVersion(c.db, doc.currentVersionId) : null) ??
    M.conf('文档还没有成功解析的版本，无法复制');
  if (doc.sourceConnectionId !== null && !(await K.sourceScopeAllowsDocumentById(c.db, doc.id)))
    M.conf('来源授权已失效，不能复制该文档');
  await repo.governance.assertKnowledgeDocumentQuota(c.db, doc.baseId);
  const chunks = await M.collectChunks(c.db, ver.id);
  const [newDocId, newVerId, dir] = [newId('knowledgeDocument'), newId('knowledgeVersion'), c.config.KNOWLEDGE_DIR];
  await M.withTrackedCleanup(async (track) => {
    track(C.knowledgeDocumentDir(dir, newDocId));
    await mkdir(C.knowledgeVersionDir(dir, newDocId, newVerId), { recursive: true });
    const md = (await M.readVersionMarkdown(dir, doc.id, ver.id)) ?? chunks.map((x) => x.content).join('\n\n');
    await Bun.write(C.knowledgeVersionMarkdownPath(dir, newDocId, newVerId), md);
    await M.copyVersionImages(
      C.knowledgeVersionImagesDir(dir, doc.id, ver.id),
      C.knowledgeVersionImagesDir(dir, newDocId, newVerId),
      ver.images ?? [],
    );
    const { baseId, folderId, title, mimeType, sizeBytes, contentKind, status, disabledReason } = doc;
    await c.db.transaction(async (tx) => {
      await M.lockBaseForQuotaTx(tx, baseId);
      await repo.governance.assertKnowledgeDocumentQuota(tx, baseId);
      const tags = (await K.getDocumentTagNames(tx, [doc.id])).get(doc.id) ?? [];
      await K.copyDocumentSnapshot(tx, {
        newDocumentId: newDocId,
        newVersionId: newVerId,
        sourceDocumentId: doc.id,
        baseId,
        folderId,
        title,
        mimeType,
        sizeBytes,
        contentKind,
        status: status === 'disabled' ? 'disabled' : chunks.length ? 'ready' : 'pending',
        disabledReason: status === 'disabled' ? disabledReason : null,
        markdownSha256: C.sha256Hex(Buffer.from(md, 'utf8')),
        sourceVersion: ver,
        chunks: chunks.map(
          ({ id: _i, baseId: _b, documentId: _d, versionId: _v, createdAt: _c, searchVector: _s, ...r }) => r,
        ),
        tags,
        audit: { actor: actorOf(c), requestId: c.requestId },
      });
    });
  });
  await repo.governance
    .notifyKnowledgeDocumentQuota(c.db, doc.baseId)
    .catch((err: unknown) => c.log.warn({ err, documentId: newDocId }, 'knowledge copy quota notification failed'));
  return newDocId;
}

export const baseManualBatchHandlers = {
  createManual: H.bases.createManual.handler(async ({ input: { params, body: b }, context: c }) => {
    const base = await M.authBase(c, params.id, 'knowledge.content.manage');
    M.assertBodyBytes(b.content, MANUAL_BODY_LIMIT);
    const payload = {
      baseId: base.id,
      title: b.title,
      folderId: b.folderId,
      tags: b.tags,
      ...(b.overrides !== undefined && { overrides: b.overrides }),
      contentHash: C.sha256Hex(b.content),
    };
    return withIdempotency(c, { scope: 'knowledge.manual', actor: actorOf(c), payload }, async () => {
      if (base.status !== 'active') M.conf('知识库已禁用，启用后再导入');
      M.assertEffectiveChunkSettings(base, b.overrides);
      await M.assertFolderInBase(c.db, base.id, b.folderId);
      const data = Buffer.from(b.content, 'utf8');
      return M.ingestNewDocument(c, {
        baseId: base.id,
        folderId: b.folderId,
        title: b.title,
        sourceType: 'manual',
        mimeType: 'text/markdown',
        originalFilename: `${b.title.replace(/[/\\]/g, '-')}.md`,
        data,
        tags: b.tags,
        overrides: b.overrides,
        publish: 'draft',
        withInput: true,
        auditAction: 'knowledge.document.manual_imported',
        auditInput: {
          sourceType: 'manual',
          sourceUrl: null,
          sizeBytes: data.length,
          ...(b.overrides && Object.keys(b.overrides).length ? { overrides: b.overrides } : {}),
        },
      });
    });
  }),
  createUrl: H.bases.createUrl.handler(async ({ input: { params, body: b }, context: c }) => {
    const base = await M.authBase(c, params.id, 'knowledge.content.manage');
    const payload = {
      baseId: base.id,
      url: b.url,
      title: b.title ?? null,
      folderId: b.folderId,
      ...(b.overrides !== undefined && { overrides: b.overrides }),
    };
    return withIdempotency(c, { scope: 'knowledge.url', actor: actorOf(c), payload }, async () => {
      if (base.status !== 'active') M.conf('知识库已禁用，启用后再导入');
      M.assertEffectiveChunkSettings(base, b.overrides);
      await M.assertFolderInBase(c.db, base.id, b.folderId);
      const sourceUrl = new URL(b.url).href;
      await assertSafeUrl(sourceUrl, c.config.NODE_ENV);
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
        return C.fail('UPSTREAM_FAILED', '抓取目标地址失败，请确认地址可访问后重试', { cause: err, retryable: true });
      }
      const drop = async (
        code: Parameters<typeof C.fail>[0],
        msg: string,
        opts?: Parameters<typeof C.fail>[2],
      ): Promise<never> => {
        await res.body?.cancel();
        C.fail(code, msg, opts);
      };
      if (res.status >= 300 && res.status < 400) await drop('INVALID_URL', '目标地址返回重定向；请直接填写最终地址');
      if (!res.ok) await drop('UPSTREAM_FAILED', `目标地址返回 HTTP ${res.status}`, { retryable: res.status >= 500 });
      const mimeType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      const ext =
        ACCEPTED_TYPES[mimeType] ??
        (await drop(
          'UNSUPPORTED_MEDIA_TYPE',
          `不支持的类型 ${mimeType || '(未声明)'}；仅支持网页、PDF 与纯文本类文件`,
        ));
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
      const originalFilename = extname(name) ? name : `${name}.${ext}`;
      return M.ingestNewDocument(c, {
        baseId: base.id,
        folderId: b.folderId,
        title: b.title ?? M.fileTitle(originalFilename),
        sourceType: 'url',
        sourceUrl,
        mimeType,
        originalFilename,
        data,
        overrides: b.overrides,
        withInput: true,
        auditAction: 'knowledge.document.url_imported',
        auditInput: {
          sourceType: 'url',
          sourceUrl,
          sizeBytes: data.length,
          ...(b.overrides && Object.keys(b.overrides).length ? { overrides: b.overrides } : {}),
        },
      });
    });
  }),
  search: H.bases.search.handler(async ({ input: { params, query }, context: c }) => {
    await M.authBase(c, params.id, 'knowledge.execute');
    const sp = new URL(c.request.url).searchParams;
    const fromHttp = sp.has('q');
    const searchInput = fromHttp
      ? {
          q: query.q,
          folders: query.folders,
          tags: query.tags,
          diagnostics: query.diagnostics,
          ...(sp.has('kinds') && { kinds: query.kinds }),
          ...(sp.has('limit') && { limit: query.limit }),
          ...(sp.has('rerank') && { rerank: query.rerank }),
          ...(sp.has('minVectorScore') && { minVectorScore: query.minVectorScore }),
          ...(sp.has('onlyRecommended') && { onlyRecommended: query.onlyRecommended }),
          ...(sp.has('faqPriority') && { faqPriority: query.faqPriority }),
          ...(sp.has('faqDirectAnswerThreshold') && { faqDirectAnswerThreshold: query.faqDirectAnswerThreshold }),
        }
      : query;
    return searchKnowledge(c.db, params.id, searchInput, { secretKey: c.config.APP_SECRET_KEY });
  }),
  rebuild: H.bases.rebuild.handler(async ({ input: { params, body: b }, context: c }) => {
    const base = await M.authBase(c, params.id, 'knowledge.execute');
    const [D, Ck] = [schema.knowledgeDocuments, schema.knowledgeChunks];
    const ids = b.documentIds ? [...new Set(b.documentIds)] : null;
    if (
      ids?.length &&
      (
        await c.db
          .select({ id: D.id })
          .from(D)
          .where(and(eq(D.baseId, base.id), inArray(D.id, ids)))
      ).length !== ids.length
    )
      M.bad('存在不属于该知识库的文档');
    if (!b.chunksOnly && !b.confirmOverwriteManualChunks) {
      const [edited] = await c.db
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
      if (edited?.count) M.conf(`存在 ${edited.count} 个人工编辑的分块，完整重建会丢弃这些修改；请确认后重试`);
    }
    const job = await c.db.transaction(async (tx) => {
      const { chunksOnly, confirmOverwriteManualChunks } = b;
      const payload = {
        type: 'reindex' as const,
        baseId: base.id,
        ...(b.documentIds && { documentIds: b.documentIds }),
        chunksOnly,
        confirmOverwriteManualChunks,
      };
      const created = await M.createJob(tx, payload, base.id, null);
      await M.writeAuditTx(tx, c, 'knowledge.base.rebuilt', base.id, { chunksOnly, confirmOverwriteManualChunks });
      return created;
    });
    await M.enqueueAfterCommit(c.log, job);
    return { jobId: job.id };
  }),
  batch: H.bases.batch.handler(async ({ input: { params, body: b }, context: c }) => {
    const perm = b.action === 'reprocess' ? 'knowledge.execute' : 'knowledge.content.manage';
    await requirePermission(c, perm);
    const base = await M.authBase(c, params.id, perm);
    if (b.action === 'move') {
      if (b.folderId === undefined) M.bad('移动文档需要 folderId（根目录传 null）');
      if (b.folderId !== null) await M.assertFolderInBase(c.db, base.id, b.folderId);
    }
    if (b.action === 'tag' && (!b.tags || !b.tagMode)) M.bad('批量标签需要 tags 与 tagMode');

    const results: Array<{
      documentId: string;
      status: 'succeeded' | 'failed';
      newDocumentId?: string;
      jobId?: string;
      code?: string;
      message?: string;
    }> = [];
    const docs = await K.getDocumentsByIds(c.db, b.documentIds);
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
        if (b.action === 'move') await updateDocument(c, doc.id, { folderId: b.folderId ?? null });
        else if (b.action === 'copy') extra = { newDocumentId: await copyDocument(c, doc) };
        else if (b.action === 'delete') await deleteDocument(c, doc.id, doc.baseId);
        else if (b.action === 'tag') {
          const tags = b.tags ?? [];
          const cur = b.tagMode === 'replace' ? [] : ((await K.getDocumentTagNames(c.db, [doc.id])).get(doc.id) ?? []);
          const names =
            b.tagMode === 'replace'
              ? tags
              : b.tagMode === 'remove'
                ? cur.filter((n) => !tags.includes(n))
                : [...new Set([...cur, ...tags])];
          await updateDocument(c, doc.id, { tags: names });
        } else extra = { jobId: (await reprocessDocument(c, doc.id, b.confirmOverwriteManualChunks)).jobId };
        results.push({ documentId, status: 'succeeded', ...extra });
      } catch (err) {
        results.push(M.failItem(documentId, err));
        if (!C.isAppError(err)) c.log.error({ err, documentId }, 'knowledge batch item failed');
      }
    }
    return { results };
  }),
};

export const documentManualHandlers = {
  manual: H.documents.manual.handler(async ({ input: { params }, context: c }) => {
    const doc = assertManual(await M.authDoc(c, params.documentId));
    const [pendingJobId, draft] = await Promise.all([K.findActiveIngestJobId(c.db, doc.id), pendingDraft(c, doc)]);
    const versionId = draft?.id ?? doc.currentVersionId ?? M.conf('文档还没有可编辑的正文');
    const content = await M.readVersionMarkdown(c.config.KNOWLEDGE_DIR, doc.id, versionId);
    if (content === null) C.fail('NOT_FOUND', draft ? '草稿正文缺失，请重新保存' : '正文文件缺失，请重新解析该版本');
    return { content, versionId, status: draft ? ('draft' as const) : ('published' as const), pendingJobId };
  }),
  saveManual: H.documents.saveManual.handler(async ({ input: { params, body }, context: c }) => {
    const doc = assertManual(await M.authDoc(c, params.documentId, 'knowledge.content.manage'));
    const base = await M.requireBase(c.db, doc.baseId);
    M.assertBodyBytes(body.content, MANUAL_BODY_LIMIT);
    const editableId = (await pendingDraft(c, doc))?.id ?? doc.currentVersionId;
    if (!editableId || body.expectedVersionId !== editableId) M.stale('正文已被修改，请刷新后重试');
    const filename =
      typeof doc.metadata.originalFilename === 'string' ? doc.metadata.originalFilename : `${doc.title}.md`;
    const sha = await M.storeBlob(c.config.KNOWLEDGE_DIR, Buffer.from(body.content, 'utf8'));
    const job = await c.db.transaction(async (tx) => {
      const input = {
        blobSha256: sha,
        filename,
        mimeType: doc.mimeType,
        expectedCurrentVersionId: doc.currentVersionId,
      };
      const created = await M.createJob(
        tx,
        { type: 'ingest', documentId: doc.id, publish: 'draft', input },
        base.id,
        doc.id,
      );
      await M.writeAuditTx(tx, c, 'knowledge.document.manual_draft_saved', doc.id, {
        versionId: body.expectedVersionId,
      });
      return created;
    });
    await M.enqueueAfterCommit(c.log, job);
    return { documentId: doc.id, jobId: job.id };
  }),
  publish: H.documents.publish.handler(async ({ input: { params, body }, context: c }) => {
    const doc = assertManual(await M.authDoc(c, params.documentId, 'knowledge.publish'));
    const ver = await K.getVersion(c.db, body.versionId);
    if (!ver || ver.documentId !== doc.id) C.fail('NOT_FOUND', M.VERSION_NOT_IN_DOCUMENT_MESSAGE);
    const audit = M.auditEntry(c, 'knowledge.document.published', doc.id, { baseId: doc.baseId, versionId: ver.id });
    const row = await K.activateDocumentVersion(c.db, {
      documentId: doc.id,
      versionId: ver.id,
      expectedVersionId: body.expectedVersionId,
      clearDisabled: true,
      audit,
    });
    return M.documentWithTags(c.db, row);
  }),
};
