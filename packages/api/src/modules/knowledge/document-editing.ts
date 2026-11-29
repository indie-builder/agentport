import { basename, extname } from 'node:path';
import * as core from '@agentport/core';
import { fail } from '@agentport/core';
import { assertSafeUrl } from '@agentport/core/net-guard';
import { newId, repo } from '@agentport/db';
import { knowledgeImageChunkMetadataSchema } from '@agentport/shared';
import { invalidCursor, pageOptions, requireCursorPage } from '../../http/pagination.js';
import { mapCursorPage } from '../../http/route-helpers.js';
import { documentWithTags, ingestNewDocument, requireDoc } from './documents.js';
import * as s from './shared.js';

const URL_FETCH_TIMEOUT_MS = 20_000;
const MAX_URL_BYTES = 32 * 1024 * 1024;
const MANUAL_LIMIT = 2 * 1024 * 1024;
const DISABLED_IMPORT_MESSAGE = '知识库已禁用，启用后再导入';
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
const rk = repo.knowledge;

const safeDecode = (v: string) => {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};

async function fetchSource(rawUrl: string) {
  let res: Response;
  try {
    res = await fetch(rawUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(URL_FETCH_TIMEOUT_MS),
      headers: {
        'user-agent': 'agentport-knowledge-url/1.0',
        accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5',
      },
    });
  } catch (err) {
    return fail('UPSTREAM_FAILED', '抓取目标地址失败，请确认地址可访问后重试', {
      cause: err,
      retryable: true,
    });
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    fail('INVALID_URL', '目标地址返回重定向；请直接填写最终地址');
  }
  if (!res.ok) {
    await res.body?.cancel();
    fail('UPSTREAM_FAILED', `目标地址返回 HTTP ${res.status}`, { retryable: res.status >= 500 });
  }
  const mimeType =
    (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const ext = ACCEPTED_TYPES[mimeType];
  if (ext === undefined) {
    await res.body?.cancel();
    fail(
      'UNSUPPORTED_MEDIA_TYPE',
      `不支持的类型 ${mimeType || '(未声明)'}；仅支持网页、PDF 与纯文本类文件`,
    );
  }
  const data = await core.readCappedBytes(res, MAX_URL_BYTES, '目标文件', {
    onExceeded: () => fail('PAYLOAD_TOO_LARGE', '目标文件超过 32MiB 上限'),
  });
  if (!data.length) fail('UPSTREAM_FAILED', '目标地址返回空内容');
  const rawName = basename(new URL(rawUrl).pathname);
  const name = rawName && rawName !== '/' ? safeDecode(rawName) : 'index';
  return { data, mimeType, filename: extname(name) === '' ? `${name}.${ext}` : name };
}

async function manualDocument(d: s.KnowledgeDeps, documentId: string) {
  const doc = await requireDoc(d, documentId);
  if (doc.sourceType !== 'manual' || doc.contentKind !== 'document')
    fail('INVALID_INPUT', '只有手写文档可以编辑正文');
  return doc;
}

const readVersionContent = (d: s.KnowledgeDeps, docId: string, verId: string) =>
  Bun.file(core.knowledgeVersionMarkdownPath(d.config.KNOWLEDGE_DIR, docId, verId))
    .text()
    .catch(() => null);

async function pendingDraftVersion(d: s.KnowledgeDeps, doc: s.DocumentRow) {
  const versions = requireCursorPage(await rk.listDocumentVersions(d.db, doc.id, { limit: 200 }));
  return (
    versions.items.find(
      (r) => r.metadata.publication === 'draft' && r.id !== doc.currentVersionId,
    ) ?? null
  );
}

export async function getManualDocument(d: s.KnowledgeDeps, documentId: string) {
  const doc = await manualDocument(d, documentId);
  const [pendingJobId, draft] = await Promise.all([
    rk.findActiveIngestJobId(d.db, doc.id),
    pendingDraftVersion(d, doc),
  ]);
  const vid = draft?.id ?? doc.currentVersionId;
  if (!vid) fail('CONFLICT', '文档还没有可编辑的正文');
  const content = await readVersionContent(d, doc.id, vid);
  if (content === null)
    fail('NOT_FOUND', draft ? '草稿正文缺失，请重新保存' : '正文文件缺失，请重新解析该版本');
  return {
    content,
    versionId: vid,
    status: draft ? ('draft' as const) : ('published' as const),
    pendingJobId,
  };
}

export async function saveManualDraft(
  d: s.KnowledgeDeps,
  documentId: string,
  body: s.KIn['documents']['saveManual']['body'],
) {
  const doc = await manualDocument(d, documentId);
  const base = (await rk.getBase(d.db, doc.baseId)) ?? s.notFound('知识库');
  s.assertBodyBytes(body.content, MANUAL_LIMIT);
  const editableId = (await pendingDraftVersion(d, doc))?.id ?? doc.currentVersionId;
  if (!editableId || body.expectedVersionId !== editableId)
    fail('CONFLICT_STALE', '正文已被修改，请刷新后重试');
  const sha = await s.storeBlob(d.config.KNOWLEDGE_DIR, Buffer.from(body.content, 'utf8'));
  const filename =
    typeof doc.metadata.originalFilename === 'string'
      ? doc.metadata.originalFilename
      : `${doc.title}.md`;
  const input = {
    blobSha256: sha,
    filename,
    mimeType: doc.mimeType,
    expectedCurrentVersionId: doc.currentVersionId,
  };
  const payload = { type: 'ingest' as const, documentId: doc.id, publish: 'draft' as const, input };
  const job = await d.db.transaction((tx) =>
    s.createJob(tx, { baseId: base.id, documentId: doc.id, payload }),
  );
  await s.enqueueKnowledgeJobs(d.log, [job]);
  await s.auditKnowledge(d, 'knowledge.document.manual_draft_saved', doc.id, {
    versionId: body.expectedVersionId,
  });
  return { documentId: doc.id, jobId: job.id };
}

export async function publishManualDocument(
  d: s.KnowledgeDeps,
  documentId: string,
  body: s.KIn['documents']['publish']['body'],
) {
  const doc = await manualDocument(d, documentId);
  const version = await rk.getVersion(d.db, body.versionId);
  if (!version || version.documentId !== doc.id)
    fail('NOT_FOUND', s.VERSION_NOT_IN_DOCUMENT_MESSAGE);
  const row = await rk.activateDocumentVersion(d.db, {
    documentId: doc.id,
    versionId: version.id,
    expectedVersionId: body.expectedVersionId,
  });
  const pub =
    row.status === 'ready' && row.disabledReason === null
      ? row
      : ((await rk.updateDocument(d.db, row.id, { status: 'ready', disabledReason: null })) ?? row);
  return documentWithTags(d, pub);
}

export async function createManualDocument(
  d: s.KnowledgeDeps,
  id: string,
  body: s.KIn['bases']['createManual']['body'],
) {
  const base = await s.requireActiveBase(d, id, DISABLED_IMPORT_MESSAGE);
  await s.assertFolderInBase(d, base.id, body.folderId);
  s.assertBodyBytes(body.content, MANUAL_LIMIT);
  return ingestNewDocument(d, {
    baseId: base.id,
    folderId: body.folderId,
    title: body.title,
    sourceType: 'manual',
    sourceUrl: null,
    mimeType: 'text/markdown',
    originalFilename: `${body.title.replace(/[/\\]/g, '-')}.md`,
    data: Buffer.from(body.content, 'utf8'),
    tags: body.tags,
    publish: 'draft',
    includeSnapshot: true,
  });
}

export async function createUrlDocument(
  d: s.KnowledgeDeps,
  id: string,
  body: s.KIn['bases']['createUrl']['body'],
) {
  const base = await s.requireActiveBase(d, id, DISABLED_IMPORT_MESSAGE);
  await s.assertFolderInBase(d, base.id, body.folderId);
  const sourceUrl = new URL(body.url).href;
  await assertSafeUrl(sourceUrl, d.config.NODE_ENV);
  const fetched = await fetchSource(sourceUrl);
  return ingestNewDocument(d, {
    baseId: base.id,
    folderId: body.folderId,
    title: body.title ?? s.fileTitle(fetched.filename),
    sourceType: 'url',
    sourceUrl,
    mimeType: fetched.mimeType,
    originalFilename: fetched.filename,
    data: fetched.data,
    tags: [],
    includeSnapshot: true,
  });
}

const assertChunkEditable = (doc: s.DocumentRow) => {
  if (doc.contentKind !== 'document')
    fail('CONFLICT', 'FAQ/Wiki 内部索引不能直接编辑分块，请使用各自入口');
};

async function currentVersionForChunk(
  d: s.KnowledgeDeps,
  chunk: NonNullable<Awaited<ReturnType<typeof rk.getChunk>>>,
  expectedVersionId: string,
) {
  const doc = await requireDoc(d, chunk.documentId);
  assertChunkEditable(doc);
  if (
    !doc.currentVersionId ||
    chunk.versionId !== doc.currentVersionId ||
    expectedVersionId !== doc.currentVersionId
  )
    fail('CONFLICT_STALE', '只能修改当前版本的分块，请刷新后重试');
  const version =
    (await rk.getVersion(d.db, doc.currentVersionId)) ?? fail('CONFLICT', '文档当前版本已失效');
  return { document: doc, version };
}

async function commitChunkMutation(
  d: s.KnowledgeDeps,
  documentId: string,
  v: s.VersionRow,
  expectedVersionId: string,
  markdown: string,
  mutation: Parameters<typeof rk.editDocumentChunks>[1]['mutation'],
) {
  const versionId = newId('knowledgeVersion');
  const src = { documentId, versionId: v.id, images: v.images };
  const dir = await s.stageVersionFiles(
    d.config.KNOWLEDGE_DIR,
    documentId,
    versionId,
    markdown,
    src,
  );
  try {
    const baseVer = s.omitKeys(
      v,
      'documentId',
      'version',
      'origin',
      'parentVersionId',
      'createdAt',
    );
    const preparedVersion = {
      ...baseVer,
      id: versionId,
      markdownSha256: core.sha256Hex(Buffer.from(markdown, 'utf8')),
      metadata: {},
      faq: null,
    };
    return await rk.editDocumentChunks(d.db, {
      documentId,
      expectedVersionId,
      mutation,
      preparedVersion,
    });
  } catch (err) {
    await s.discardUncommittedVersion(d.db, dir, versionId);
    throw err;
  }
}

const chunkReply = async (
  d: s.KnowledgeDeps,
  res: Awaited<ReturnType<typeof commitChunkMutation>>,
  jobId: string | null,
) => ({
  document: await documentWithTags(d, res.document),
  chunk: res.chunk ? s.toChunk(res.chunk) : null,
  jobId,
});

export async function listChunks(
  d: s.KnowledgeDeps,
  documentId: string,
  query: s.KIn['documents']['chunks']['query'],
) {
  const row = await requireDoc(d, documentId);
  const versionId = query.versionId ?? row.currentVersionId;
  if (!versionId) {
    if (query.cursor !== undefined) invalidCursor();
    return { items: [], nextCursor: null };
  }
  if (versionId !== row.currentVersionId) {
    const version = await rk.getVersion(d.db, versionId);
    if (!version || version.documentId !== row.id)
      fail('INVALID_INPUT', s.VERSION_NOT_IN_DOCUMENT_MESSAGE);
  }
  return mapCursorPage(await rk.listChunkSummaries(d.db, versionId, pageOptions(query)), s.toChunk);
}

export async function createChunk(
  d: s.KnowledgeDeps,
  documentId: string,
  body: s.KIn['documents']['createChunk']['body'],
) {
  const row = await requireDoc(d, documentId);
  assertChunkEditable(row);
  if (!row.currentVersionId) fail('CONFLICT', '文档还没有可用版本');
  if (body.expectedVersionId !== row.currentVersionId)
    fail('CONFLICT_STALE', core.DOCUMENT_VERSION_STALE_MESSAGE);
  const current =
    (await rk.getVersion(d.db, row.currentVersionId)) ?? fail('CONFLICT', '文档当前版本已失效');
  const currentChunks = await s.collectChunks(d.db, current.id);
  const added = {
    kind: body.kind,
    heading: body.heading,
    content: body.content,
    searchText: core.segmentForSearch(body.content),
    embedding: null,
    tokenCount: 0,
    metadata: {},
    enabled: body.enabled,
  };
  const md = [...currentChunks.map((c) => c.content), added.content].join('\n\n');
  const result = await commitChunkMutation(d, row.id, current, body.expectedVersionId, md, {
    type: 'add',
    chunk: added,
  });
  return chunkReply(d, result, await s.enqueueChunkReindex(d, row.baseId, row.id));
}

export async function updateChunk(
  d: s.KnowledgeDeps,
  chunkId: string,
  body: s.KIn['chunks']['update']['body'],
) {
  const current = (await rk.getChunk(d.db, chunkId)) ?? s.notFound('分块');
  const imgMeta = knowledgeImageChunkMetadataSchema.safeParse(current.metadata);
  if (
    imgMeta.success &&
    imgMeta.data.imageRole === 'vector' &&
    (body.content !== undefined || body.heading !== undefined)
  )
    fail('CONFLICT', '图片向量分块只能启停，正文来自原图描述，不能手改');
  const target = await currentVersionForChunk(d, current, body.expectedVersionId);
  const chunks = await s.collectChunks(d.db, target.version.id);
  if (!chunks.some((c) => c.id === current.id)) s.notFound('分块');
  const contentChanged = body.content !== undefined && body.content !== current.content;
  const headingChanged = body.heading !== undefined && body.heading !== current.heading;
  const md = chunks
    .map((c) => (c.id === current.id ? (body.content ?? c.content) : c.content))
    .join('\n\n');
  const patch = {
    ...(contentChanged && body.content !== undefined
      ? { content: body.content, searchText: core.segmentForSearch(body.content), embedding: null }
      : {}),
    ...(headingChanged ? { heading: body.heading ?? null } : {}),
    ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
  };
  const mut = { type: 'update' as const, chunkId: current.id, patch };
  const result = await commitChunkMutation(
    d,
    target.document.id,
    target.version,
    body.expectedVersionId,
    md,
    mut,
  );
  const jobId = contentChanged
    ? await s.enqueueChunkReindex(d, target.document.baseId, target.document.id)
    : null;
  return chunkReply(d, result, jobId);
}

export async function deleteChunk(
  d: s.KnowledgeDeps,
  chunkId: string,
  body: s.KIn['chunks']['remove']['body'],
) {
  const chunk = (await rk.getChunk(d.db, chunkId)) ?? s.notFound('分块');
  const target = await currentVersionForChunk(d, chunk, body.expectedVersionId);
  const md = (await s.collectChunks(d.db, target.version.id))
    .filter((r) => r.id !== chunk.id)
    .map((r) => r.content)
    .join('\n\n');
  const mut = { type: 'delete' as const, chunkId: chunk.id };
  const result = await commitChunkMutation(
    d,
    target.document.id,
    target.version,
    body.expectedVersionId,
    md,
    mut,
  );
  return chunkReply(d, result, null);
}
