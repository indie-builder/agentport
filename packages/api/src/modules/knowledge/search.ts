import { rm } from 'node:fs/promises';
import * as core from '@agentport/core';
import { fail, isAppError } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import type { KnowledgeSearchWarning, KnowledgeTarget } from '@agentport/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { deleteDocument, reprocessDocument, updateDocument } from './documents.js';
import { searchKnowledge } from './retrieval.js';
import * as s from './shared.js';

const EVAL_MAX_CASES = 100;
const EVAL_MAX_BYTES = 1024 * 1024;
const rk = repo.knowledge;

export async function rebuildBase(
  d: s.KnowledgeDeps,
  id: string,
  body: s.KIn['bases']['rebuild']['body'],
) {
  const base = (await rk.getBase(d.db, id)) ?? s.notFound('知识库');
  const ids = body.documentIds ? [...new Set(body.documentIds)] : null;
  const td = schema.knowledgeDocuments;
  const tc = schema.knowledgeChunks;
  if (ids?.length) {
    const rows = await d.db
      .select({ id: td.id })
      .from(td)
      .where(and(eq(td.baseId, base.id), inArray(td.id, ids)));
    if (rows.length !== ids.length) fail('INVALID_INPUT', '存在不属于该知识库的文档');
  }
  if (!body.chunksOnly && !body.confirmOverwriteManualChunks) {
    const idFilter = ids?.length ? [inArray(td.id, ids)] : [];
    const [edited] = await d.db
      .select({ count: sql<number>`count(*)::int` })
      .from(tc)
      .innerJoin(td, eq(td.id, tc.documentId))
      .where(
        and(
          eq(td.baseId, base.id),
          eq(tc.editedByUser, true),
          eq(tc.versionId, td.currentVersionId),
          ...idFilter,
        ),
      );
    const count = edited?.count ?? 0;
    if (count > 0)
      fail('CONFLICT', `存在 ${count} 个人工编辑的分块，完整重建会丢弃这些修改；请确认后重试`);
  }
  const payload = {
    type: 'reindex' as const,
    baseId: base.id,
    ...s.compactPatch({ documentIds: body.documentIds }),
    chunksOnly: body.chunksOnly,
    confirmOverwriteManualChunks: body.confirmOverwriteManualChunks,
  };
  const job = await s.enqueue(d, payload, { baseId: base.id, documentId: null });
  const auditMeta = {
    chunksOnly: body.chunksOnly,
    confirmOverwriteManualChunks: body.confirmOverwriteManualChunks,
  };
  await s.auditKnowledge(d, 'knowledge.base.rebuilt', base.id, auditMeta);
  return { jobId: job.id };
}

async function copyDocument(d: s.KnowledgeDeps, doc: s.DocumentRow): Promise<string> {
  if (doc.contentKind === 'wiki') fail('CONFLICT', 'Wiki 索引文档不能复制为普通文档');
  const version = doc.currentVersionId ? await rk.getVersion(d.db, doc.currentVersionId) : null;
  if (!version) fail('CONFLICT', '文档还没有成功解析的版本，无法复制');
  if (doc.sourceConnectionId !== null && !(await rk.sourceScopeAllowsDocumentById(d.db, doc.id)))
    fail('CONFLICT', '来源授权已失效，不能复制该文档');
  await repo.governance.assertKnowledgeDocumentQuota(d.db, doc.baseId);
  const chunks = await s.collectChunks(d.db, version.id);
  const newDocId = newId('knowledgeDocument');
  const newVerId = newId('knowledgeVersion');
  const kDir = d.config.KNOWLEDGE_DIR;
  try {
    const mdPath = core.knowledgeVersionMarkdownPath(kDir, doc.id, version.id);
    const md =
      (await Bun.file(mdPath)
        .text()
        .catch(() => null)) ?? chunks.map((c) => c.content).join('\n\n');
    await s.stageVersionFiles(kDir, newDocId, newVerId, md, {
      documentId: doc.id,
      versionId: version.id,
      images: version.images ?? [],
    });
    const tags = (await rk.getDocumentTagNames(d.db, [doc.id])).get(doc.id) ?? [];
    await rk.copyDocumentSnapshot(d.db, {
      newDocumentId: newDocId,
      newVersionId: newVerId,
      sourceDocumentId: doc.id,
      baseId: doc.baseId,
      folderId: doc.folderId,
      title: doc.title,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      status: doc.status === 'disabled' ? 'disabled' : chunks.length > 0 ? 'ready' : 'pending',
      contentKind: doc.contentKind,
      disabledReason: doc.status === 'disabled' ? doc.disabledReason : null,
      markdownSha256: core.sha256Hex(Buffer.from(md, 'utf8')),
      sourceVersion: version,
      chunks: chunks.map((c) =>
        s.omitKeys(
          c,
          'id',
          'baseId',
          'documentId',
          'versionId',
          'folderId',
          'searchVector',
          'createdAt',
          'updatedAt',
        ),
      ),
      tags,
      audit: { actor: d.actor, requestId: d.requestId },
    });
  } catch (err) {
    await rm(core.knowledgeDocumentDir(kDir, newDocId), { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw err;
  }
  await repo.governance
    .notifyKnowledgeDocumentQuota(d.db, doc.baseId)
    .catch((err: unknown) =>
      d.log.warn({ err, documentId: newDocId }, 'knowledge copy quota notification failed'),
    );
  return newDocId;
}

export async function batchDocuments(
  d: s.KnowledgeDeps,
  id: string,
  input: s.KIn['bases']['batch']['body'],
) {
  const base = (await rk.getBase(d.db, id)) ?? s.notFound('知识库');
  if (input.action === 'move') {
    if (input.folderId === undefined)
      fail('INVALID_INPUT', '移动文档需要 folderId（根目录传 null）');
    if (input.folderId !== null) await s.assertFolderInBase(d, base.id, input.folderId);
  }
  if (input.action === 'tag' && (!input.tags || !input.tagMode))
    fail('INVALID_INPUT', '批量标签需要 tags 与 tagMode');

  type BatchRes = {
    documentId: string;
    status: 'succeeded' | 'failed';
    newDocumentId?: string;
    jobId?: string;
    code?: string;
    message?: string;
  };
  const results: BatchRes[] = [];
  const pushFail = (documentId: string, code: string, message: string) =>
    results.push({ documentId, status: 'failed', code, message });
  const documents = await rk.getDocumentsByIds(d.db, input.documentIds);
  for (const documentId of input.documentIds) {
    const doc = documents.get(documentId);
    if (!doc) {
      pushFail(documentId, 'NOT_FOUND', '文档不存在');
      continue;
    }
    if (doc.baseId !== base.id) {
      pushFail(documentId, 'INVALID_INPUT', s.DOCUMENT_NOT_IN_BASE_MESSAGE);
      continue;
    }
    try {
      if (input.action === 'move') {
        await updateDocument(d, doc.id, { folderId: input.folderId ?? null });
        results.push({ documentId, status: 'succeeded' });
      } else if (input.action === 'copy') {
        results.push({
          documentId,
          status: 'succeeded',
          newDocumentId: await copyDocument(d, doc),
        });
      } else if (input.action === 'tag') {
        const tags = input.tags ?? [];
        const curNames =
          input.tagMode === 'replace'
            ? []
            : ((await rk.getDocumentTagNames(d.db, [doc.id])).get(doc.id) ?? []);
        const names =
          input.tagMode === 'replace'
            ? tags
            : input.tagMode === 'remove'
              ? curNames.filter((n) => !tags.includes(n))
              : [...new Set([...curNames, ...tags])];
        await updateDocument(d, doc.id, { tags: names });
        results.push({ documentId, status: 'succeeded' });
      } else if (input.action === 'delete') {
        await deleteDocument(d, doc.id);
        results.push({ documentId, status: 'succeeded' });
      } else {
        const job = await reprocessDocument(d, doc.id, {
          confirmOverwriteManualChunks: input.confirmOverwriteManualChunks,
        });
        results.push({ documentId, status: 'succeeded', jobId: job.jobId });
      }
    } catch (err) {
      pushFail(
        documentId,
        isAppError(err) ? err.code : 'INTERNAL_ERROR',
        isAppError(err) ? err.message : s.BATCH_ITEM_FAILED_MESSAGE,
      );
      if (!isAppError(err)) d.log.error({ err, documentId }, 'knowledge batch item failed');
    }
  }
  return { results };
}

const targetKey = (t: KnowledgeTarget) => `${t.kind}:${t.id}`;
const mean = (values: number[]) =>
  values.length ? values.reduce((acc, v) => acc + v, 0) / values.length : 0;

export async function evaluateBase(
  d: s.KnowledgeDeps,
  base: s.BaseRow,
  body: s.KIn['bases']['evaluate']['body'],
) {
  const id = base.id;
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > EVAL_MAX_BYTES)
    fail('PAYLOAD_TOO_LARGE', '评估内容超过 1MiB 上限');
  if (!body.cases.length) fail('INVALID_INPUT', '评估至少需要一条样本');
  if (body.cases.length > EVAL_MAX_CASES)
    fail('PAYLOAD_TOO_LARGE', `评估最多 ${EVAL_MAX_CASES} 条样本`);

  for (const tc of body.cases) {
    if (!tc.expectedTargets.length) fail('INVALID_INPUT', `样本「${tc.q}」没有期望目标`);
    for (const t of tc.expectedTargets) {
      if (t.kind === 'wiki') {
        const page = await rk.getWikiPage(d.db, t.id);
        if (!page || page.baseId !== id)
          fail('INVALID_INPUT', `期望 Wiki 页面不属于该知识库：${t.id}`);
        continue;
      }
      const doc = await rk.getDocument(d.db, t.id);
      if (!doc || doc.baseId !== id || doc.contentKind !== (t.kind === 'faq' ? 'faq' : 'document'))
        fail('INVALID_INPUT', `期望目标不属于该知识库：${t.id}`);
    }
    for (const cid of tc.expectedChunkIds ?? []) {
      const chunk = await rk.getChunk(d.db, cid);
      if (!chunk || chunk.baseId !== id) fail('INVALID_INPUT', `期望分块不属于该知识库：${cid}`);
    }
  }

  const results: Array<{
    q: string;
    hit: boolean;
    recallAtK: number;
    reciprocalRank: number;
    chunkRecallAtK: number | null;
    elapsedMs: number;
    degraded: boolean;
    warnings: KnowledgeSearchWarning[];
  }> = [];
  for (const tc of body.cases) {
    const expectedKeys = new Set(tc.expectedTargets.map(targetKey));
    const expectedChunks =
      tc.expectedChunkIds === undefined ? null : [...new Set(tc.expectedChunkIds)];
    const startedAt = Date.now();
    const query = {
      q: tc.q,
      kinds: ['document', 'faq', 'wiki'] as Array<'document' | 'faq' | 'wiki'>,
      folders: [],
      tags: [],
      limit: body.limit,
      rerank: body.rerank,
      minVectorScore: body.minVectorScore,
      diagnostics: false,
      onlyRecommended: false,
      faqPriority: false,
      faqDirectAnswerThreshold: 0.9,
    };
    const res = await searchKnowledge(d.db, id, query, { secretKey: d.config.APP_SECRET_KEY });
    let firstRank: number | null = null;
    const matched = new Set<string>();
    res.hits.forEach((hit, idx) => {
      const key = targetKey(hit.target);
      if (!expectedKeys.has(key)) return;
      matched.add(key);
      if (firstRank === null) firstRank = idx + 1;
    });
    const hitChunks = new Set(res.hits.map((h) => h.chunkId));
    results.push({
      q: tc.q,
      hit: matched.size > 0,
      recallAtK: matched.size / expectedKeys.size,
      reciprocalRank: firstRank === null ? 0 : 1 / firstRank,
      chunkRecallAtK: !expectedChunks?.length
        ? null
        : expectedChunks.filter((cid) => hitChunks.has(cid)).length / expectedChunks.length,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      degraded: res.degraded,
      warnings: res.warnings,
    });
  }
  const chunkValues = results.flatMap((r) => (r.chunkRecallAtK === null ? [] : [r.chunkRecallAtK]));
  return {
    results,
    recallAtK: mean(results.map((r) => r.recallAtK)),
    mrr: mean(results.map((r) => r.reciprocalRank)),
    chunkRecallAtK: chunkValues.length ? mean(chunkValues) : null,
  };
}
