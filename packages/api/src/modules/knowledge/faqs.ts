import { fail, isAppError } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import * as sp from '@agentport/shared';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { pageOptions, requireCursorPage } from '../../http/pagination.js';
import * as fq from './faq.js';
import * as s from './shared.js';

const IMPORT_LIMIT = 3 * 1024 * 1024;
const rk = repo.knowledge;
const gov = repo.governance;
const td = schema.knowledgeDocuments;
const tv = schema.knowledgeDocumentVersions;
const tj = schema.knowledgeJobs;
const keysOf = (faq: sp.KnowledgeFaq) =>
  [faq.question, ...faq.similarQuestions].map(fq.normalizeFaqQuestion);

const requireBase = async (d: s.KnowledgeDeps, id: string) =>
  (await rk.getBase(d.db, id)) ?? s.notFound('知识库');

async function loadFaqDoc(d: s.KnowledgeDeps, documentId: string) {
  const doc = await rk.getDocument(d.db, documentId);
  if (doc?.contentKind !== 'faq' || doc.sourceType !== 'manual') s.notFound('FAQ');
  return doc;
}

function faqEnabled(doc: s.DocumentRow, ver: s.VersionRow): boolean {
  if (ver.id !== doc.currentVersionId && ver.metadata?.publication === 'draft') {
    const imp = sp.knowledgeFaqImportMetadataSchema.safeParse(ver.metadata?.faqImport);
    if (imp.success) return imp.data.enabled;
  }
  return doc.status !== 'disabled' && doc.disabledReason === null;
}

const queryFaqVersions = (db: s.KnowledgeDeps['db'], docIds: string[], draftsOnly = false) =>
  !docIds.length
    ? Promise.resolve([] as s.VersionRow[])
    : db
        .select()
        .from(tv)
        .where(
          and(
            inArray(tv.documentId, docIds),
            draftsOnly ? sql`${tv.metadata} ->> 'publication' = 'draft'` : isNotNull(tv.faq),
          ),
        )
        .orderBy(desc(tv.version));

function collectDrafts(
  docs: Array<{ id: string; currentVersionId: string | null }>,
  versions: s.VersionRow[],
) {
  const cur = new Map(docs.map((d) => [d.id, d.currentVersionId]));
  const drafts = new Map<string, s.VersionRow>();
  for (const v of versions) {
    const isDraft = v.metadata.publication === 'draft' && v.id !== cur.get(v.documentId);
    if (isDraft && !drafts.has(v.documentId)) drafts.set(v.documentId, v);
  }
  return drafts;
}

async function loadBaseFaqDocs(db: s.KnowledgeDeps['db'], baseId: string, maxRows?: number) {
  const q = db
    .select()
    .from(td)
    .where(and(eq(td.baseId, baseId), eq(td.contentKind, 'faq')));
  const docs = await (maxRows
    ? q.orderBy(desc(td.createdAt), desc(td.id)).limit(maxRows)
    : q.orderBy(td.id));
  const versions = await queryFaqVersions(
    db,
    docs.map((d) => d.id),
  );
  return {
    docs,
    versionById: new Map(versions.map((v) => [v.id, v])),
    draftByDoc: collectDrafts(docs, versions),
  };
}

async function loadExistingFaqs(d: s.KnowledgeDeps, baseId: string) {
  const { docs, versionById, draftByDoc } = await loadBaseFaqDocs(d.db, baseId);
  return docs.flatMap((doc) => {
    const draft = draftByDoc.get(doc.id) ?? null;
    const pub = doc.currentVersionId ? versionById.get(doc.currentVersionId) : undefined;
    const cur = draft ?? pub;
    return cur?.faq
      ? [
          {
            documentId: doc.id,
            faq: cur.faq,
            enabled: faqEnabled(doc, cur),
            latestDraftVersionId: draft?.id ?? null,
            publishedVersionId: doc.currentVersionId,
            updatedAt: doc.updatedAt.toISOString(),
          },
        ]
      : [];
  });
}

async function publishFaqVer(
  d: s.KnowledgeDeps,
  doc: s.DocumentRow,
  verId: string,
  expVerId: string | null,
) {
  if (doc.currentVersionId !== expVerId) fail('CONFLICT_STALE', 'FAQ 版本已变化，请刷新后重试');
  const ver = await rk.getVersion(d.db, verId);
  if (!ver || ver.documentId !== doc.id || ver.faq === null)
    fail('NOT_FOUND', '版本不存在或不属于该 FAQ');
  const verSql = sql`${tj.payload} ->> 'versionId' = ${verId}`;
  const [job] = await d.db
    .select({ status: tj.status })
    .from(tj)
    .where(and(eq(tj.documentId, doc.id), eq(tj.type, 'ingest'), verSql))
    .orderBy(desc(tj.createdAt), desc(tj.id))
    .limit(1);
  if (job?.status !== 'succeeded') fail('CONFLICT', 'FAQ 草稿索引尚未完成，完成后再发布');
  const [chunks] = await d.db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.knowledgeChunks)
    .where(eq(schema.knowledgeChunks.versionId, verId));
  if (!chunks?.count) fail('CONFLICT', 'FAQ 草稿索引尚未就绪，完成后再发布');
  const updated = await rk.setCurrentVersion(d.db, doc.id, verId, undefined, {
    expectedCurrentVersionId: expVerId,
  });
  return updated ?? fail('CONFLICT', 'FAQ 已停用、批次草稿或版本不可发布，请刷新后重试');
}

const setFaqEnabled = async (d: s.KnowledgeDeps, doc: s.DocumentRow, enabled: boolean) =>
  (await rk.updateDocument(d.db, doc.id, {
    status: enabled ? (doc.currentVersionId ? 'ready' : 'pending') : 'disabled',
    disabledReason: enabled ? null : 'manual',
  })) ?? fail('NOT_FOUND', 'FAQ 不存在，可能已被删除');

function cleanFaq(input: fq.FaqInput) {
  const norm = fq.normalizeFaqEntry(input);
  if (!norm.entry) fail('INVALID_INPUT', norm.issues[0]?.message ?? 'FAQ 内容不合法');
  const { enabled: _e, ...faq } = norm.entry;
  return { faq, issues: norm.issues };
}

async function assertUniqueQuestions(
  d: s.KnowledgeDeps,
  baseId: string,
  faq: sp.KnowledgeFaq,
  ignoreId?: string,
) {
  const incoming = new Set(keysOf(faq));
  for (const e of await loadExistingFaqs(d, baseId))
    if (e.documentId !== ignoreId && keysOf(e.faq).some((k) => incoming.has(k)))
      fail('CONFLICT', 'FAQ 正向问已存在，请修改问题或答案');
}

const faqMeta = (
  title: string,
  staged: { blobSha: string; markdownSha256: string; sizeBytes: number },
) => ({
  blobSha256: staged.blobSha,
  markdownSha256: staged.markdownSha256,
  originalFilename: `${title}.faq.json`,
  mimeType: 'application/json',
  sizeBytes: staged.sizeBytes,
  sourceRevision: null,
  parseStatus: 'parsed' as const,
  pageMap: [],
  images: [],
});

async function writeFaqVersion(
  d: s.KnowledgeDeps,
  base: s.BaseRow,
  doc: s.DocumentRow,
  faq: sp.KnowledgeFaq,
  title: string,
  tags: string[] | undefined,
  parentId: string | null,
  action: string,
) {
  if (tags !== undefined) await s.assignDocumentTags(d.db, base.id, doc.id, tags);
  const versionId = newId('knowledgeVersion');
  const meta = faqMeta(title, await s.stageFaqVersionFiles(d, doc.id, versionId, faq));
  const job = await d.db.transaction(async (tx) => {
    const input = {
      blobSha256: meta.blobSha256,
      filename: meta.originalFilename,
      mimeType: meta.mimeType,
      expectedCurrentVersionId: parentId,
    };
    const j = await s.createJob(tx, {
      baseId: base.id,
      documentId: doc.id,
      payload: { type: 'ingest', documentId: doc.id, publish: 'draft', versionId, input },
    });
    await rk.createVersion(tx, {
      id: versionId,
      documentId: doc.id,
      ...meta,
      origin: 'faq',
      parentVersionId: parentId,
      metadata: { publication: 'draft', indexingJobId: j.id },
      faq,
      embeddingProfileId: base.embeddingProfileId,
    });
    return j;
  });
  await s.enqueueKnowledgeJobs(d.log, [job]);
  await s.auditKnowledge(d, action, doc.id, { title, question: faq.question });
  return job.id;
}

export async function listFaqs(d: s.KnowledgeDeps, id: string, q: s.KIn['bases']['faqs']['query']) {
  const base = await requireBase(d, id);
  const folderId = q.folderId === undefined ? undefined : q.folderId === 'null' ? null : q.folderId;
  const opts = {
    ...pageOptions(q),
    baseId: base.id,
    ...s.compactPatch({ folderId, status: q.status, q: q.q, isRecommended: q.isRecommended }),
  };
  const page = requireCursorPage(await rk.listFaqDocuments(d.db, opts));
  const ids = page.items.map((r) => r.id);
  const [tags, versions] = await Promise.all([
    rk.getDocumentTagNames(d.db, ids),
    queryFaqVersions(d.db, ids),
  ]);
  const latest = new Map<string, s.VersionRow>();
  for (const v of versions) if (!latest.has(v.documentId)) latest.set(v.documentId, v);
  return {
    items: page.items.map((r) => ({
      ...s.toFaqDocument(r, tags.get(r.id) ?? []),
      faq: latest.get(r.id)?.faq ?? null,
    })),
    nextCursor: page.nextCursor,
  };
}

const faqAck = (documentId: string, jobId: string, issues: sp.KnowledgeFaqImportIssue[]) => ({
  documentId,
  jobId,
  ...(issues.length > 0 ? { issues } : {}),
});

export async function createFaq(
  d: s.KnowledgeDeps,
  id: string,
  body: s.KIn['bases']['createFaq']['body'],
) {
  const base = await s.requireActiveBase(d, id, s.FAQ_DISABLED_BASE_MESSAGE);
  await s.assertFolderInBase(d, base.id, body.folderId);
  const { faq, issues } = cleanFaq(body.faq);
  await assertUniqueQuestions(d, base.id, faq);
  await gov.assertKnowledgeDocumentQuota(d.db, base.id);
  const title = body.title ?? faq.question.slice(0, 300);
  const doc = await rk.createDocument(d.db, {
    baseId: base.id,
    folderId: body.folderId,
    title,
    sourceType: 'manual',
    sourceId: null,
    sourceUrl: null,
    sourcePath: null,
    mimeType: 'application/json',
    sizeBytes: Buffer.byteLength(JSON.stringify(faq), 'utf8'),
    contentKind: 'faq',
    metadata: { originalFilename: `${title}.faq.json` },
  });
  let jobId: string;
  try {
    jobId = await writeFaqVersion(
      d,
      base,
      doc,
      faq,
      title,
      body.tags,
      null,
      'knowledge.faq.created',
    );
  } catch (err) {
    await rk.deleteDocument(d.db, doc.id).catch(() => undefined);
    throw err;
  }
  await gov.notifyKnowledgeDocumentQuota(d.db, base.id);
  return faqAck(doc.id, jobId, issues);
}

export async function getFaq(d: s.KnowledgeDeps, documentId: string) {
  const doc = await loadFaqDoc(d, documentId);
  const [pub, drafts, tags] = await Promise.all([
    doc.currentVersionId ? rk.getVersion(d.db, doc.currentVersionId) : null,
    queryFaqVersions(d.db, [doc.id], true),
    rk.getDocumentTagNames(d.db, [doc.id]),
  ]);
  const draft = drafts.find((v) => v.id !== doc.currentVersionId) ?? null;
  return {
    document: s.toFaqDocument(doc, tags.get(doc.id) ?? []),
    draftVersion: draft ? s.toFaqVersion(draft, false) : null,
    publishedVersion: pub ? s.toFaqVersion(pub, pub.id === doc.currentVersionId) : null,
    faq: draft?.faq ?? pub?.faq ?? null,
  };
}

export async function faqDrafts(
  d: s.KnowledgeDeps,
  documentIds: string[],
  access: sp.ResourceAccessFilter,
) {
  const tb = schema.knowledgeBases;
  const scope = repo.access.resourceScopeWhere(access, tb.id, tb.ownerBusinessId);
  const docs = await d.db
    .select({ id: td.id, baseId: tb.id, currentVersionId: td.currentVersionId })
    .from(td)
    .innerJoin(tb, eq(td.baseId, tb.id))
    .where(
      and(
        inArray(td.id, documentIds),
        eq(td.contentKind, 'faq'),
        eq(td.sourceType, 'manual'),
        scope,
      ),
    );
  if (!docs.length) return [];
  const drafts = collectDrafts(
    docs,
    await queryFaqVersions(
      d.db,
      docs.map((x) => x.id),
      true,
    ),
  );
  return docs.map((x) => {
    const draft = drafts.get(x.id);
    return {
      documentId: x.id,
      baseId: x.baseId,
      draft: draft ? s.toFaqVersion(draft, false) : null,
    };
  });
}

export async function updateFaq(
  d: s.KnowledgeDeps,
  documentId: string,
  body: s.KIn['faqs']['update']['body'],
) {
  const doc = await loadFaqDoc(d, documentId);
  const base = await s.requireActiveBase(d, doc.baseId, s.FAQ_DISABLED_BASE_MESSAGE);
  const drafts = await queryFaqVersions(d.db, [doc.id], true);
  const draft = drafts.find((v) => v.id !== doc.currentVersionId) ?? null;
  if ((draft?.id ?? doc.currentVersionId) !== body.expectedVersionId)
    fail('CONFLICT_STALE', 'FAQ 已被修改，请刷新后重试');
  await s.assertFolderInBase(d, base.id, body.folderId ?? doc.folderId);
  const { faq, issues } = cleanFaq(body.faq);
  await assertUniqueQuestions(d, base.id, faq, doc.id);
  const title = body.title ?? doc.title;
  const jobId = await writeFaqVersion(
    d,
    base,
    doc,
    faq,
    title,
    body.tags,
    body.expectedVersionId,
    'knowledge.faq.updated',
  );
  const patch = s.compactPatch({ title: body.title, folderId: body.folderId });
  if (Object.keys(patch).length > 0) await rk.updateDocument(d.db, doc.id, patch);
  return faqAck(doc.id, jobId, issues);
}

export const deleteFaq = async (d: s.KnowledgeDeps, documentId: string) => {
  await rk.deleteDocument(d.db, (await loadFaqDoc(d, documentId)).id);
};

const faqDocResult = async (d: s.KnowledgeDeps, doc: s.DocumentRow) =>
  s.toFaqDocument(doc, (await rk.getDocumentTagNames(d.db, [doc.id])).get(doc.id) ?? []);

export const publishFaq = async (
  d: s.KnowledgeDeps,
  documentId: string,
  body: s.KIn['faqs']['publish']['body'],
) =>
  faqDocResult(
    d,
    await publishFaqVer(d, await loadFaqDoc(d, documentId), body.versionId, body.expectedVersionId),
  );

export const setFaqStatus = async (d: s.KnowledgeDeps, documentId: string, enabled: boolean) =>
  faqDocResult(d, await setFaqEnabled(d, await loadFaqDoc(d, documentId), enabled));

export async function faqBatch(
  d: s.KnowledgeDeps,
  id: string,
  input: s.KIn['bases']['faqBatch']['body'],
) {
  const base = await requireBase(d, id);
  const reqVer = (i: (typeof input.items)[number]) =>
    i.versionId === undefined || i.expectedVersionId === undefined
      ? fail('INVALID_INPUT', s.VERSION_PUBLISH_REQUIRED_MESSAGE)
      : {
          documentId: i.documentId,
          versionId: i.versionId,
          expectedVersionId: i.expectedVersionId,
        };

  if (input.importBatchId !== undefined) {
    if (input.action !== 'publish' || input.items.length > 500)
      fail('INVALID_INPUT', '导入批次只能整批发布，最多 500 条');
    const published = await rk.publishFaqImport(d.db, {
      baseId: base.id,
      importBatchId: input.importBatchId,
      items: input.items.map(reqVer),
    });
    return { results: published.map((x) => ({ documentId: x.id, status: 'succeeded' as const })) };
  }
  if (input.items.length > 100) fail('INVALID_INPUT', '普通批量操作最多 100 条');

  const results: Array<{
    documentId: string;
    status: 'succeeded' | 'failed';
    code?: string;
    message?: string;
  }> = [];
  const pushErr = (documentId: string, code: string, message: string) =>
    results.push({ documentId, status: 'failed', code, message });
  const docs = await rk
    .getDocumentsByIds(
      d.db,
      input.items.map((i) => i.documentId),
    )
    .catch(() => new Map<string, repo.knowledge.KnowledgeDocumentRow>());
  for (const item of input.items) {
    const doc = docs.get(item.documentId);
    if (!doc || doc.baseId !== base.id || doc.contentKind !== 'faq') {
      pushErr(item.documentId, 'NOT_FOUND', s.FAQ_NOT_IN_BASE_MESSAGE);
      continue;
    }
    try {
      if (input.action === 'publish') {
        const v = reqVer(item);
        docs.set(doc.id, await publishFaqVer(d, doc, v.versionId, v.expectedVersionId));
      } else if (input.action === 'delete') {
        if (!(await rk.deleteDocument(d.db, doc.id))) {
          pushErr(doc.id, 'NOT_FOUND', s.FAQ_NOT_IN_BASE_MESSAGE);
          continue;
        }
      } else await setFaqEnabled(d, doc, input.action === 'enable');
      results.push({ documentId: doc.id, status: 'succeeded' });
    } catch (err) {
      const code = isAppError(err) ? err.code : 'INTERNAL_ERROR';
      const msg = isAppError(err) ? err.message : s.BATCH_ITEM_FAILED_MESSAGE;
      pushErr(doc.id, code, msg);
    }
  }
  return { results };
}

export async function importFaqs(
  d: s.KnowledgeDeps,
  id: string,
  input: s.KIn['bases']['importFaqs']['body'],
): Promise<sp.KnowledgeFaqImportResponse> {
  const base = await s.requireActiveBase(d, id, s.FAQ_DISABLED_BASE_MESSAGE);
  s.assertBodyBytes(input.content, IMPORT_LIMIT);
  const rows = await fq.parseFaqImport({ format: input.format, content: input.content });
  const existing = await loadExistingFaqs(d, base.id);
  const plan = fq.planFaqImport({
    mode: input.mode,
    rows,
    existing,
    newDocumentId: () => newId('knowledgeDocument'),
  });
  const res: sp.KnowledgeFaqImportResponse = {
    dryRun: input.dryRun,
    mode: input.mode,
    committed: false,
    importBatchId: null,
    counts: plan.counts,
    results: plan.results,
  };
  if (input.dryRun || plan.counts.failed > 0) return res;
  if (!plan.drafts.length) {
    if (input.mode === 'replace') fail('INVALID_INPUT', '替换批次为空，未执行删除');
    return res;
  }
  await gov.assertKnowledgeDocumentQuota(
    d.db,
    base.id,
    plan.drafts.filter((x) => x.operation === 'add').length,
  );
  const importBatchId = fq.newFaqImportBatchId();
  const byId = new Map(existing.map((e) => [e.documentId, e]));
  const targets =
    input.mode === 'replace'
      ? existing
      : plan.drafts.flatMap((x) => {
          const hit = byId.get(x.documentId);
          return hit ? [hit] : [];
        });
  const prepared: repo.knowledge.FaqImportDraftInput[] = await Promise.all(
    plan.drafts.map(async (x) => {
      const versionId = newId('knowledgeVersion');
      const title = x.faq.question.slice(0, 300);
      const staged = await s.stageFaqVersionFiles(d, x.documentId, versionId, x.faq);
      return {
        operation: x.operation,
        documentId: x.documentId,
        faq: x.faq,
        enabled: x.enabled,
        version: { id: versionId, ...faqMeta(title, staged) },
        ...(x.operation === 'add' ? { title, folderId: null } : {}),
      };
    }),
  );
  const expectedState = targets.map((e) => ({
    documentId: e.documentId,
    currentVersionId: e.publishedVersionId,
    latestDraftVersionId: e.latestDraftVersionId,
    updatedAt: e.updatedAt,
  }));
  const saved = await rk.saveFaqImportDrafts(d.db, {
    baseId: base.id,
    importBatchId,
    mode: input.mode,
    expectedState,
    drafts: prepared,
  });
  const jobs = new Map(saved.items.map((item) => [item.documentId, item]));
  await s.enqueueKnowledgeJobs(
    d.log,
    saved.items.map((i) => ({ id: i.jobId })),
  );
  await gov.notifyKnowledgeDocumentQuota(d.db, base.id);
  const results = plan.results.map((r) => {
    const item = r.documentId ? jobs.get(r.documentId) : undefined;
    return item ? { ...r, expectedVersionId: item.expectedVersionId, jobId: item.jobId } : r;
  });
  await s.auditKnowledge(d, 'knowledge.faq.imported', base.id, {
    importBatchId,
    mode: input.mode,
    counts: plan.counts,
  });
  return { ...res, committed: true, importBatchId, results };
}

export async function exportFaqs(
  d: s.KnowledgeDeps,
  id: string,
  query: { format: 'json' | 'csv'; version: 'published' | 'draft' },
) {
  const base = await requireBase(d, id);
  const { docs, versionById, draftByDoc } = await loadBaseFaqDocs(d.db, base.id, 501);
  if (docs.length > 500) fail('CONFLICT', 'FAQ 超过 500 条，无法一次导出');
  const items = docs.flatMap((doc) => {
    const pub = doc.currentVersionId ? versionById.get(doc.currentVersionId) : undefined;
    const ver = query.version === 'published' ? pub : (draftByDoc.get(doc.id) ?? pub);
    return ver?.faq ? [{ ...ver.faq, enabled: faqEnabled(doc, ver) }] : [];
  });
  const content = fq.serializeFaqExport(query.format, items);
  if (Buffer.byteLength(content, 'utf8') > fq.FAQ_MAX_BYTES)
    fail('CONFLICT', 'FAQ 导出内容超过 2MiB，请缩小范围');
  return {
    content,
    contentType: query.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json',
    filename: `faqs.${query.format}`,
  };
}
