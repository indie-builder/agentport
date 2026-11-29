import * as core from '@agentport/core';
import { fail, isAppError } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import * as sp from '@agentport/shared';
import { eq } from 'drizzle-orm';
import { type PageQuery, pageOptions, requireCursorPage } from '../../http/pagination.js';
import { mapCursorPage, serializeDates } from '../../http/route-helpers.js';
import { folderForPath } from './bases.js';
import * as s from './shared.js';

export const KNOWLEDGE_UPLOAD_BODY_LIMIT = 48 * 1024 * 1024;
const rk = repo.knowledge;

export const requireDoc = async (d: s.KnowledgeDeps, documentId: string) =>
  (await rk.getDocument(d.db, documentId)) ?? s.notFound('文档');

export async function getVersionMarkdown(d: s.KnowledgeDeps, v: s.VersionRow, doc: s.DocumentRow) {
  const path = core.knowledgeVersionMarkdownPath(d.config.KNOWLEDGE_DIR, v.documentId, v.id);
  const markdown = await Bun.file(path)
    .text()
    .catch(() => null);
  if (markdown === null) s.notFound('解析正文');
  return { markdown, status: doc.status };
}

export const documentWithTags = async (d: s.KnowledgeDeps, row: s.DocumentRow) =>
  s.documentWire(row, (await rk.getDocumentTagNames(d.db, [row.id])).get(row.id) ?? []);

export async function listDocuments(
  d: s.KnowledgeDeps,
  id: string,
  q: s.KIn['bases']['documents']['query'],
) {
  const { folderId, tag, status, q: search, sort, order, ...rest } = q;
  const fId = folderId === undefined ? undefined : folderId === 'null' ? null : folderId;
  const opts = {
    ...pageOptions(rest),
    baseId: id,
    contentKind: 'document' as const,
    ...s.compactPatch({ folderId: fId, tag, status, q: search, sort, order }),
  };
  const page = requireCursorPage(await rk.listDocuments(d.db, opts));
  const tags = await rk.getDocumentTagNames(
    d.db,
    page.items.map((r) => r.id),
  );
  return {
    items: page.items.map((r) => s.documentWire(r, tags.get(r.id) ?? [])),
    nextCursor: page.nextCursor,
  };
}

export const listImageAssets = async (
  d: s.KnowledgeDeps,
  id: string,
  query: s.KIn['bases']['images']['query'],
) =>
  mapCursorPage(
    await rk.listImageAssets(d.db, id, {
      ...pageOptions(query),
      ...s.compactPatch({ q: query.q }),
    }),
    serializeDates,
  );

async function requireReadableDocVersion(
  d: s.KnowledgeDeps,
  documentId: string,
  disabledMsg: string,
  noVerMsg: string,
) {
  const doc = await requireDoc(d, documentId);
  if (doc.status === 'disabled' || doc.disabledReason !== null) fail('CONFLICT', disabledMsg);
  if (!doc.currentVersionId) fail('CONFLICT', noVerMsg);
  return { doc, versionId: doc.currentVersionId };
}

export async function generateDocumentSummary(d: s.KnowledgeDeps, documentId: string) {
  const { doc, versionId } = await requireReadableDocVersion(
    d,
    documentId,
    sp.SUMMARY_DOCUMENT_DISABLED_MESSAGE,
    sp.SUMMARY_DOCUMENT_NO_VERSION_MESSAGE,
  );
  const job = await d.db.transaction(async (tx) => {
    await rk.beginDocumentSummary(tx, doc.id, versionId, 'pending');
    const payload = { type: 'summary' as const, baseId: doc.baseId, documentId: doc.id, versionId };
    return s.createJob(tx, { baseId: doc.baseId, documentId: doc.id, payload });
  });
  await s.enqueueKnowledgeJobs(d.log, [job]);
  return { jobId: job.id };
}

export async function generateDocumentTags(d: s.KnowledgeDeps, documentId: string) {
  const { doc } = await requireReadableDocVersion(
    d,
    documentId,
    sp.TAGGING_DOCUMENT_DISABLED_MESSAGE,
    sp.TAGGING_DOCUMENT_NO_VERSION_MESSAGE,
  );
  if (!(await rk.isDocumentReadable(d.db, doc.id)))
    fail('CONFLICT', '文档当前不可读，不能生成标签');
  const payload: sp.KnowledgeJobPayload = {
    type: 'tag_generate',
    baseId: doc.baseId,
    documentId: doc.id,
  };
  return { jobId: (await s.enqueue(d, payload, { baseId: doc.baseId, documentId: doc.id })).id };
}

const sameTagSet = (left: string[], right: string[]) => {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((name, idx) => name === b[idx]);
};

export async function updateDocument(
  d: s.KnowledgeDeps,
  documentId: string,
  body: s.KIn['documents']['update']['body'],
) {
  const current = await requireDoc(d, documentId);
  const { tags, ...patch } = body;
  if (current.status === 'disabled' && patch.status === 'ready') {
    if (current.sourceConnectionId && !(await rk.sourceScopeAllowsDocumentById(d.db, current.id)))
      fail('CONFLICT', '来源授权已失效，需成功同步重新确认范围后才能启用');
    const chunks = current.currentVersionId
      ? requireCursorPage(await rk.listChunkSummaries(d.db, current.currentVersionId, { limit: 1 }))
      : null;
    if (!chunks?.items.length) fail('CONFLICT', '当前版本没有可用分块，请先重新摄取');
  }
  if (patch.folderId) await s.assertFolderInBase(d, current.baseId, patch.folderId);
  const currentTags =
    tags === undefined
      ? []
      : ((await rk.getDocumentTagNames(d.db, [current.id])).get(current.id) ?? []);
  const fields = [
    ...(['title', 'folderId', 'status'] as const).filter(
      (k) => body[k] !== undefined && body[k] !== current[k],
    ),
    ...(tags !== undefined && !sameTagSet(tags, currentTags) ? ['tags'] : []),
  ];
  if (tags !== undefined && patch.status === undefined && !fields.length)
    return documentWithTags(d, current);
  const reasonPatch =
    patch.status === 'disabled'
      ? { disabledReason: 'manual' as const }
      : patch.status === 'ready'
        ? { disabledReason: null }
        : {};
  const row =
    (await rk.updateDocument(d.db, current.id, s.compactPatch({ ...patch, ...reasonPatch }))) ??
    s.notFound('文档');
  if (patch.status === 'disabled' && current.status !== 'disabled')
    await rk.markWikiStaleByDocument(d.db, row.id);
  if (tags !== undefined && fields.includes('tags'))
    await rk.reconcileDocumentTags(d.db, row.id, current.baseId, tags);
  if (fields.length > 0)
    await s.auditKnowledge(d, 'knowledge.document.updated', row.id, { baseId: row.baseId, fields });
  return documentWithTags(d, row);
}

export async function deleteDocument(d: s.KnowledgeDeps, documentId: string) {
  const row = await requireDoc(d, documentId);
  const wikiPagesMarkedStale = await rk.markWikiStaleByDocument(d.db, row.id);
  await rk.deleteDocument(d.db, row.id);
  await s.auditKnowledge(d, 'knowledge.document.deleted', row.id, { wikiPagesMarkedStale });
  return { wikiPagesMarkedStale };
}

export async function listVersions(d: s.KnowledgeDeps, documentId: string, query: PageQuery) {
  const doc = await requireDoc(d, documentId);
  const page = await rk.listDocumentVersions(d.db, doc.id, pageOptions(query));
  return mapCursorPage(page, (r) => s.toDocumentVersion(r, doc.currentVersionId));
}

export async function documentDiff(
  d: s.KnowledgeDeps,
  documentId: string,
  query: s.KIn['documents']['diff']['query'],
) {
  const [doc, from, to] = await Promise.all([
    rk.getDocument(d.db, documentId),
    rk.getVersion(d.db, query.fromVersionId),
    rk.getVersion(d.db, query.toVersionId),
  ]);
  if (!doc || doc.status === 'disabled' || doc.disabledReason !== null) s.notFound('文档');
  if (!from || !to || from.documentId !== documentId || to.documentId !== documentId)
    s.notFound('版本');
  if (from.parseStatus === 'parse_failed' || to.parseStatus === 'parse_failed')
    fail('INVALID_INPUT', '该版本正文不可用，无法对比');
  const [fromMd, toMd] = await Promise.all([
    getVersionMarkdown(d, from, doc),
    getVersionMarkdown(d, to, doc),
  ]);
  const { added, removed } = core.diffLinesOrdered(fromMd.markdown, toMd.markdown);
  return { fromVersionId: from.id, toVersionId: to.id, addedLines: added, removedLines: removed };
}

export async function rollbackDocument(
  d: s.KnowledgeDeps,
  documentId: string,
  body: s.KIn['documents']['rollback']['body'],
) {
  const doc = await requireDoc(d, documentId);
  const version = await rk.getVersion(d.db, body.versionId);
  if (!version || version.documentId !== doc.id)
    fail('NOT_FOUND', s.VERSION_NOT_IN_DOCUMENT_MESSAGE);
  const base = (await rk.getBase(d.db, doc.baseId)) ?? s.notFound('知识库');
  if (version.embeddingProfileId !== base.embeddingProfileId)
    fail('CONFLICT', '该版本来自不同 embedding 空间，需重建后才能切换');
  const activated = await rk.activateDocumentVersion(d.db, {
    documentId: doc.id,
    versionId: version.id,
    expectedVersionId: body.expectedVersionId,
  });
  return documentWithTags(d, activated);
}

export async function ingestNewDocument(
  d: s.KnowledgeDeps,
  inData: {
    baseId: string;
    folderId: string | null;
    title: string;
    sourceType: 'upload' | 'manual' | 'url';
    sourceUrl: string | null;
    mimeType: string;
    originalFilename: string;
    relativePath?: string;
    data: Uint8Array;
    tags: string[];
    publish?: 'draft' | 'automatic';
    includeSnapshot?: boolean;
  },
) {
  await repo.governance.assertKnowledgeDocumentQuota(d.db, inData.baseId);
  const sha = await s.storeBlob(d.config.KNOWLEDGE_DIR, inData.data);
  const doc = await rk.createDocument(d.db, {
    baseId: inData.baseId,
    folderId: inData.folderId,
    title: inData.title,
    sourceType: inData.sourceType,
    sourceId: null,
    sourceUrl: inData.sourceUrl,
    sourcePath: null,
    mimeType: inData.mimeType,
    sizeBytes: inData.data.length,
    metadata: {
      originalFilename: inData.originalFilename,
      ...(inData.relativePath === undefined ? {} : { relativePath: inData.relativePath }),
    },
  });
  let jobId: string;
  try {
    await rk.updateDocument(d.db, doc.id, { contentHash: sha });
    if (inData.tags.length > 0)
      await s.assignDocumentTags(d.db, inData.baseId, doc.id, inData.tags);
    const input = {
      blobSha256: sha,
      filename: inData.originalFilename,
      mimeType: inData.mimeType,
      expectedCurrentVersionId: null,
    };
    const payload: sp.KnowledgeJobPayload = {
      type: 'ingest',
      documentId: doc.id,
      publish: inData.publish ?? 'automatic',
      ...(inData.includeSnapshot ? { input } : {}),
    };
    jobId = (await s.enqueue(d, payload, { baseId: inData.baseId, documentId: doc.id })).id;
    const isUpload = inData.sourceType === 'upload';
    const act = isUpload
      ? 'knowledge.document.uploaded'
      : `knowledge.document.${inData.sourceType}_imported`;
    const meta = isUpload
      ? { filename: inData.originalFilename, sizeBytes: inData.data.length }
      : {
          sourceType: inData.sourceType,
          sourceUrl: inData.sourceUrl,
          sizeBytes: inData.data.length,
        };
    await s.auditKnowledge(d, act, doc.id, meta);
  } catch (err) {
    if (inData.sourceType !== 'upload') {
      await rk.deleteDocument(d.db, doc.id).catch(() => undefined);
      if (isAppError(err)) throw err;
      fail('SERVICE_UNAVAILABLE', '导入任务未能提交，请稍后重试', { cause: err, retryable: true });
    }
    throw err;
  }
  await repo.governance.notifyKnowledgeDocumentQuota(d.db, inData.baseId);
  return { documentId: doc.id, jobId };
}

function decodeBase64(value: string): Buffer | null {
  const data = Buffer.from(value, 'base64');
  return data.length && data.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '')
    ? data
    : null;
}

function relativePathParts(raw: string): string[] | null {
  if (
    raw.includes('\\') ||
    raw.startsWith('/') ||
    /^[A-Za-z]:/.test(raw) ||
    [...raw].some((c) => (c.codePointAt(0) ?? 0) < 0x20)
  )
    return null;
  const parts = raw.split('/');
  return parts.some((p) => p === '' || p === '.' || p === '..') ? null : parts;
}

export async function uploadDocument(
  d: s.KnowledgeDeps,
  id: string,
  body: s.KIn['bases']['upload']['body'],
) {
  const base = (await rk.getBase(d.db, id)) ?? s.notFound('知识库');
  s.assertBodyBytes(body.dataBase64, KNOWLEDGE_UPLOAD_BODY_LIMIT);
  const data = decodeBase64(body.dataBase64);
  if (!data) fail('INVALID_INPUT', 'dataBase64 不是合法的 base64');
  if (data.length > sp.KNOWLEDGE_DOCUMENT_MAX_BYTES)
    fail('PAYLOAD_TOO_LARGE', '文件解码后超过 32MiB 上限');
  const audio = await core.inspectKnowledgeAudio({
    data,
    filename: body.filename,
    mimeType: body.mimeType,
  });
  if (audio) {
    if (base.status !== 'active') fail('CONFLICT', '知识库未启用，不能上传音频');
    if (!base.asrProfileId) fail('CONFLICT', '知识库未绑定音频转录模型，不能上传音频');
    const asr = await rk.getModelProfileWithSecret(d.db, base.asrProfileId);
    if (asr?.kind !== 'asr' || !asr.enabled)
      fail('CONFLICT', '知识库绑定的音频转录模型不存在或已禁用');
  }
  if (body.folderId) await s.assertFolderInBase(d, base.id, body.folderId);
  let folderId = body.folderId;
  let title = body.title ?? s.fileTitle(body.filename);
  if (body.relativePath !== undefined) {
    const parts = relativePathParts(body.relativePath);
    if (!parts)
      fail('INVALID_INPUT', 'relativePath 必须是安全的相对路径（不能是绝对路径、.. 或空段）');
    folderId =
      parts.length > 1
        ? await folderForPath(d.db, base.id, body.folderId, parts.slice(0, -1))
        : body.folderId;
    const filename = parts.at(-1);
    if (filename === undefined) fail('INVALID_INPUT', 'relativePath 缺少文件名');
    title = body.title ?? s.fileTitle(filename);
  }
  return ingestNewDocument(d, {
    baseId: base.id,
    folderId,
    title,
    sourceType: 'upload',
    sourceUrl: null,
    mimeType: audio?.mimeType ?? body.mimeType,
    originalFilename: body.filename,
    ...(body.relativePath === undefined ? {} : { relativePath: body.relativePath }),
    data,
    tags: [],
  });
}

export async function reprocessDocument(
  d: s.KnowledgeDeps,
  documentId: string,
  body: s.KIn['documents']['reprocess']['body'],
) {
  const td = schema.knowledgeDocuments;
  const tb = schema.knowledgeBases;
  const job = await d.db.transaction(async (tx) => {
    const [init] = await tx
      .select({ baseId: td.baseId })
      .from(td)
      .where(eq(td.id, documentId))
      .limit(1);
    if (!init) s.notFound('文档');
    const [base] = await tx
      .select({ id: tb.id })
      .from(tb)
      .where(eq(tb.id, init.baseId))
      .limit(1)
      .for('key share');
    if (!base) s.notFound('文档');
    const [row] = await tx.select().from(td).where(eq(td.id, documentId)).limit(1).for('update');
    if (!row) s.notFound('文档');
    if (row.status === 'disabled' || row.disabledReason !== null)
      fail('CONFLICT', '文档已停用，不能通过重解析恢复；请先完成来源同步或显式启用');
    if (await rk.hasUnpublishedDraft(tx, row))
      fail('CONFLICT', '文档存在未发布的草稿，请先发布或放弃草稿后再重解析');
    if ((await rk.findActiveReprocessJobId(tx, row.id)) !== null)
      fail('CONFLICT', sp.DOCUMENT_JOB_IN_PROGRESS_MESSAGE);
    if (row.currentVersionId) {
      const manual = await rk.countEditedChunks(tx, row.currentVersionId);
      if (manual > 0 && !body.confirmOverwriteManualChunks)
        fail('CONFLICT', `存在 ${manual} 个人工编辑的分块，重解析会丢弃这些修改；请确认后重试`);
    }
    const firstManual =
      row.sourceType === 'manual' &&
      row.contentKind === 'document' &&
      row.currentVersionId === null;
    if (firstManual && row.status !== 'failed') fail('CONFLICT', '文档正在首次入库，请稍后重试');
    if (firstManual) {
      const input = sp.knowledgeIngestInputSnapshotSchema.safeParse({
        blobSha256: row.contentHash,
        filename: row.metadata.originalFilename,
        mimeType: row.mimeType,
        expectedCurrentVersionId: null,
      });
      if (!input.success) fail('CONFLICT', '文档缺少原始内容，无法重解析；请删除后重新上传');
      return s.createJob(tx, {
        baseId: row.baseId,
        documentId: row.id,
        payload: { type: 'ingest', documentId: row.id, publish: 'draft', input: input.data },
      });
    }
    const payload = {
      type: 'reindex' as const,
      baseId: row.baseId,
      documentIds: [row.id],
      chunksOnly: false,
      confirmOverwriteManualChunks: body.confirmOverwriteManualChunks,
    };
    return s.createJob(tx, { baseId: row.baseId, documentId: row.id, payload });
  });
  await s.enqueueKnowledgeJobs(d.log, [job]);
  await s.auditKnowledge(d, 'knowledge.document.reprocessed', documentId, { baseId: job.baseId });
  return { jobId: job.id };
}
