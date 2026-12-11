import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

import * as C from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';

import { requirePermission, resourceAccessFilter } from '../../http/access.js';
import { publicErrorMessage, toAppError } from '../../http/errors.js';
import { pageOptions, requireCursorPage } from '../../http/pagination.js';
import * as M from './common.js';
import * as F from './faq-io.js';
import { searchKnowledge } from './retrieval.js';

const K = repo.knowledge;
const D = schema.knowledgeDocuments;
const V = schema.knowledgeDocumentVersions;
const FAQ_IMPORT_BODY_LIMIT = 3 * 1024 * 1024;
const FAQ_BASE_DISABLED = '知识库已禁用，启用后再编辑 FAQ';

const faqMd = (f: S.KnowledgeFaq) => [`# ${f.question}`, ...f.answers.filter((a) => a.trim())].join('\n\n');
const toFaqDoc = (
  {
    id,
    baseId,
    folderId,
    title,
    contentKind,
    status,
    disabledReason,
    currentVersionId,
    createdAt,
    updatedAt,
  }: M.DocumentRow,
  tags: string[],
) =>
  M.withDates({
    id,
    baseId,
    folderId,
    title,
    contentKind,
    status,
    disabledReason,
    currentVersionId,
    tags,
    createdAt,
    updatedAt,
  });
const toFaqVer = (
  { id, documentId, version, origin, parentVersionId, metadata, faq, createdAt }: M.VersionRow,
  isCurrent: boolean,
) =>
  M.withCreated({
    id,
    documentId,
    version,
    origin,
    parentVersionId,
    metadata,
    faq,
    isCurrent,
    createdAt,
  });
const authFaq = async (
  ctx: Parameters<typeof M.authDoc>[0],
  id: string,
  perm: Parameters<typeof M.authDoc>[2] = 'knowledge.read',
) => {
  const doc = await M.authDoc(ctx, id, perm);
  if (doc.contentKind !== 'faq' || doc.sourceType !== 'manual') M.notFound('FAQ');
  return doc;
};
const faqDocWithTags = async (db: M.KnowledgeDeps['db'], doc: M.DocumentRow) =>
  toFaqDoc(doc, (await K.getDocumentTagNames(db, [doc.id])).get(doc.id) ?? []);

async function latestDraft(d: M.KnowledgeDeps, docId: string, curId: string | null) {
  const [row] = await d.db
    .select()
    .from(V)
    .where(
      and(
        eq(V.documentId, docId),
        curId ? sql`${V.id} <> ${curId}` : undefined,
        sql`${V.metadata} ->> 'publication' = 'draft'`,
      ),
    )
    .orderBy(desc(V.version))
    .limit(1);
  return row ?? null;
}

function faqEnabled(doc: M.DocumentRow, v: M.VersionRow) {
  if (v.id !== doc.currentVersionId && v.metadata?.publication === 'draft') {
    const imp = S.knowledgeFaqImportMetadataSchema.safeParse(v.metadata?.faqImport);
    if (imp.success) return imp.data.enabled;
  }
  return doc.status !== 'disabled' && doc.disabledReason === null;
}

function cleanFaq(input: F.FaqInput) {
  const n = F.normalizeFaqEntry(input);
  if (!n.entry) C.fail('INVALID_INPUT', n.issues[0]?.message ?? 'FAQ 内容不合法');
  const { enabled: _e, ...faq } = n.entry;
  return { faq, issues: n.issues };
}

async function loadVersions(
  db: M.KnowledgeDeps['db'],
  docs: ReadonlyArray<{ id: string; currentVersionId: string | null }>,
  draftOnly = false,
) {
  const [byId, draftByDoc, latestByDoc] = [
    new Map<string, M.VersionRow>(),
    new Map<string, M.VersionRow>(),
    new Map<string, M.VersionRow>(),
  ];
  if (!docs.length) return { byId, draftByDoc, latestByDoc };
  const vers = await db
    .select()
    .from(V)
    .where(
      and(
        inArray(
          V.documentId,
          docs.map((x) => x.id),
        ),
        draftOnly ? sql`${V.metadata} ->> 'publication' = 'draft'` : isNotNull(V.faq),
      ),
    )
    .orderBy(desc(V.version));
  const curMap = new Map(docs.map((x) => [x.id, x.currentVersionId]));
  for (const v of vers) {
    byId.set(v.id, v);
    if (!latestByDoc.has(v.documentId)) latestByDoc.set(v.documentId, v);
    if (v.metadata.publication === 'draft' && v.id !== curMap.get(v.documentId) && !draftByDoc.has(v.documentId))
      draftByDoc.set(v.documentId, v);
  }
  return { byId, draftByDoc, latestByDoc };
}

async function loadExisting(d: M.KnowledgeDeps, baseId: string): Promise<F.FaqExistingEntry[]> {
  const docs = await d.db
    .select()
    .from(D)
    .where(and(eq(D.baseId, baseId), eq(D.contentKind, 'faq')))
    .orderBy(D.id);
  const { byId, draftByDoc } = await loadVersions(d.db, docs);
  return docs.flatMap((doc) => {
    const draft = draftByDoc.get(doc.id) ?? null;
    const cur = draft ?? (doc.currentVersionId ? byId.get(doc.currentVersionId) : undefined);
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

async function assertNoConflict(d: M.KnowledgeDeps, baseId: string, faq: S.KnowledgeFaq, ignoreId?: string) {
  const incoming = new Set([faq.question, ...faq.similarQuestions].map(F.normalizeFaqQuestion));
  for (const e of await loadExisting(d, baseId))
    if (
      e.documentId !== ignoreId &&
      [e.faq.question, ...e.faq.similarQuestions].some((q) => incoming.has(F.normalizeFaqQuestion(q)))
    )
      C.fail('CONFLICT', 'FAQ 正向问已存在，请修改问题或答案');
}

async function buildArtifact(d: M.KnowledgeDeps, docId: string, faq: S.KnowledgeFaq, title: string) {
  const id = newId('knowledgeVersion');
  const [md, json] = [faqMd(faq), JSON.stringify(faq, null, 2)];
  const mdPath = C.knowledgeVersionMarkdownPath(d.config.KNOWLEDGE_DIR, docId, id);
  await M.storeBlob(d.config.KNOWLEDGE_DIR, Buffer.from(json, 'utf8'));
  await mkdir(dirname(mdPath), { recursive: true });
  await Bun.write(mdPath, md);
  return {
    id,
    blobSha256: C.sha256Hex(json),
    markdownSha256: C.sha256Hex(md),
    originalFilename: `${title}.faq.json`,
    mimeType: 'application/json',
    sizeBytes: Buffer.byteLength(json, 'utf8'),
    sourceRevision: null,
    parseStatus: 'parsed' as const,
    pageMap: [],
    images: [],
  };
}

async function writeFaqVer(
  d: M.KnowledgeDeps,
  p: {
    base: M.BaseRow;
    docId: string;
    faq: S.KnowledgeFaq;
    title: string;
    tags: string[] | undefined;
    parentId: string | null;
    action: string;
    createDoc?: Omit<
      Parameters<typeof K.createDocument>[1],
      'baseId' | 'sourceType' | 'sourceId' | 'sourceUrl' | 'sourcePath' | 'contentKind'
    >;
    docPatch?: Parameters<typeof K.updateDocument>[2];
  },
) {
  const art = await buildArtifact(d, p.docId, p.faq, p.title);
  let job: Awaited<ReturnType<typeof M.createJob>>;
  try {
    job = await d.db.transaction(async (tx) => {
      if (p.createDoc) {
        await K.createDocument(tx, {
          ...p.createDoc,
          id: p.docId,
          baseId: p.base.id,
          sourceType: 'manual',
          sourceId: null,
          sourceUrl: null,
          sourcePath: null,
          contentKind: 'faq',
        });
      } else if (p.docPatch && Object.keys(p.docPatch).length) {
        await K.updateDocument(tx, p.docId, p.docPatch);
      }
      if (p.tags !== undefined)
        await K.setDocumentTags(
          tx,
          p.docId,
          p.tags.length ? (await K.upsertTags(tx, p.base.id, p.tags)).map((t) => t.id) : [],
        );
      const j = await M.createJob(tx, {
        baseId: p.base.id,
        documentId: p.docId,
        payload: {
          type: 'ingest',
          documentId: p.docId,
          publish: 'draft',
          versionId: art.id,
          input: {
            blobSha256: art.blobSha256,
            filename: art.originalFilename,
            mimeType: art.mimeType,
            expectedCurrentVersionId: p.parentId,
          },
        },
      });
      await K.createVersion(tx, {
        ...art,
        documentId: p.docId,
        origin: 'faq',
        parentVersionId: p.parentId,
        metadata: { publication: 'draft', indexingJobId: j.id },
        faq: p.faq,
        embeddingProfileId: p.base.embeddingProfileId,
      });
      await M.writeAuditTx(tx, d, p.action, p.docId, { title: p.title, question: p.faq.question });
      return j;
    });
  } catch (err) {
    const dir = p.createDoc
      ? C.knowledgeDocumentDir(d.config.KNOWLEDGE_DIR, p.docId)
      : C.knowledgeVersionDir(d.config.KNOWLEDGE_DIR, p.docId, art.id);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  await M.enqueueAfterCommit(d.log, job);
  return job.id;
}

async function publishVer(d: M.KnowledgeDeps, doc: M.DocumentRow, verId: string, expId: string | null) {
  if (doc.currentVersionId !== expId) C.fail('CONFLICT_STALE', 'FAQ 版本已变化，请刷新后重试');
  const ver = await K.getVersion(d.db, verId);
  if (!ver || ver.documentId !== doc.id || ver.faq === null) C.fail('NOT_FOUND', '版本不存在或不属于该 FAQ');
  const J = schema.knowledgeJobs;
  const [ij] = await d.db
    .select({ status: J.status })
    .from(J)
    .where(and(eq(J.documentId, doc.id), eq(J.type, 'ingest'), sql`${J.payload} ->> 'versionId' = ${verId}`))
    .orderBy(desc(J.createdAt), desc(J.id))
    .limit(1);
  if (ij?.status !== 'succeeded') C.fail('CONFLICT', 'FAQ 草稿索引尚未完成，完成后再发布');
  const [cnt] = await d.db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.knowledgeChunks)
    .where(eq(schema.knowledgeChunks.versionId, verId));
  if (!cnt?.count) C.fail('CONFLICT', 'FAQ 草稿索引尚未就绪，完成后再发布');
  const upd = await K.setCurrentVersion(d.db, doc.id, verId, undefined, {
    expectedCurrentVersionId: expId,
    audit: M.auditEntry(d, 'knowledge.faq.published', doc.id, { baseId: doc.baseId, versionId: verId }),
  });
  if (!upd) C.fail('CONFLICT', 'FAQ 已停用、批次草稿或版本不可发布，请刷新后重试');
  return upd;
}

async function setEnabled(d: M.KnowledgeDeps, doc: M.DocumentRow, enabled: boolean) {
  const upd = await K.updateDocument(
    d.db,
    doc.id,
    {
      status: enabled ? (doc.currentVersionId ? 'ready' : 'pending') : 'disabled',
      disabledReason: enabled ? null : 'manual',
    },
    M.auditEntry(d, 'knowledge.faq.status_updated', doc.id, { baseId: doc.baseId, enabled }),
  );
  if (!upd) C.fail('NOT_FOUND', 'FAQ 不存在，可能已被删除');
  return upd;
}

const reqPublishIds = (i: {
  documentId: string;
  versionId?: string | undefined;
  expectedVersionId?: string | null | undefined;
}) => {
  if (i.versionId === undefined || i.expectedVersionId === undefined)
    C.fail('INVALID_INPUT', '发布需要 versionId 与 expectedVersionId');
  return {
    documentId: i.documentId,
    versionId: i.versionId,
    expectedVersionId: i.expectedVersionId,
  };
};

export const baseFaqHandlers = {
  faqs: M.os.bases.faqs.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id);
    const { folderId, status, q, isRecommended, ...rest } = input.query;
    const page = requireCursorPage(
      await K.listFaqDocuments(context.db, {
        ...pageOptions(rest),
        baseId: base.id,
        ...M.defined({ folderId: folderId === 'null' ? null : folderId, status, q, isRecommended }),
      }),
    );
    const [tags, { latestByDoc }] = await Promise.all([
      K.getDocumentTagNames(
        context.db,
        page.items.map((r) => r.id),
      ),
      loadVersions(context.db, page.items),
    ]);
    return {
      items: page.items.map((r) => ({
        ...toFaqDoc(r, tags.get(r.id) ?? []),
        faq: latestByDoc.get(r.id)?.faq ?? null,
      })),
      nextCursor: page.nextCursor,
    };
  }),
  createFaq: M.os.bases.createFaq.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id, 'knowledge.content.manage');
    if (base.status !== 'active') C.fail('CONFLICT', FAQ_BASE_DISABLED);
    const d = M.depsOf(context);
    const b = input.body;
    await M.assertFolderInBase(d, base.id, b.folderId);
    const cleaned = cleanFaq(b.faq);
    await assertNoConflict(d, base.id, cleaned.faq);
    const title = b.title ?? cleaned.faq.question.slice(0, 300);
    await repo.governance.assertKnowledgeDocumentQuota(d.db, base.id);
    const docId = newId('knowledgeDocument');
    const jobId = await writeFaqVer(d, {
      base,
      docId,
      faq: cleaned.faq,
      title,
      tags: b.tags,
      parentId: null,
      action: 'knowledge.faq.created',
      createDoc: {
        folderId: b.folderId,
        title,
        mimeType: 'application/json',
        sizeBytes: Buffer.byteLength(JSON.stringify(cleaned.faq), 'utf8'),
        metadata: { originalFilename: `${title}.faq.json` },
      },
    });
    await repo.governance.notifyKnowledgeDocumentQuota(d.db, base.id);
    return { documentId: docId, jobId, ...(cleaned.issues.length && { issues: cleaned.issues }) };
  }),
  faqBatch: M.os.bases.faqBatch.handler(async ({ input, context }) => {
    const b = input.body;
    const perm = b.action === 'publish' ? 'knowledge.publish' : 'knowledge.content.manage';
    await requirePermission(context, perm);
    const base = await M.authBase(context, input.params.id, perm);
    const d = M.depsOf(context);
    try {
      if (b.importBatchId !== undefined) {
        if (b.action !== 'publish' || b.items.length > 500)
          C.fail('INVALID_INPUT', '导入批次只能整批发布，最多 500 条');
        const pub = await K.publishFaqImport(d.db, {
          baseId: base.id,
          importBatchId: b.importBatchId,
          items: b.items.map(reqPublishIds),
          audit: M.auditEntry(d, 'knowledge.faq.batch_published', base.id, {
            importBatchId: b.importBatchId,
            count: b.items.length,
          }),
        });
        return {
          status: 200,
          body: {
            results: pub.map((doc) => ({ documentId: doc.id, status: 'succeeded' as const })),
          },
        };
      }
      if (b.items.length > 100) C.fail('INVALID_INPUT', '普通批量操作最多 100 条');
      const results: Array<{
        documentId: string;
        status: 'succeeded' | 'failed';
        code?: string;
        message?: string;
      }> = [];
      const docs = await K.getDocumentsByIds(
        d.db,
        b.items.map((i) => i.documentId),
      ).catch(() => new Map<string, M.DocumentRow>());
      const missing = (id: string) =>
        results.push({
          documentId: id,
          status: 'failed',
          code: 'NOT_FOUND',
          message: 'FAQ 不存在或不属于该知识库',
        });
      for (const item of b.items) {
        const doc = docs.get(item.documentId);
        if (!doc || doc.baseId !== base.id || doc.contentKind !== 'faq') {
          missing(item.documentId);
          continue;
        }
        try {
          if (b.action === 'publish') {
            const p = reqPublishIds(item);
            docs.set(doc.id, await publishVer(d, doc, p.versionId, p.expectedVersionId));
          } else if (b.action === 'delete') {
            const del = await K.deleteDocument(
              d.db,
              doc.id,
              M.auditEntry(d, 'knowledge.faq.deleted', doc.id, { baseId: base.id }),
            );
            if (!del.deleted) {
              missing(doc.id);
              continue;
            }
          } else await setEnabled(d, doc, b.action === 'enable');
          results.push({ documentId: doc.id, status: 'succeeded' });
        } catch (err) {
          results.push({
            documentId: doc.id,
            status: 'failed',
            code: C.isAppError(err) ? err.code : 'INTERNAL_ERROR',
            message: C.isAppError(err) ? err.message : '操作失败',
          });
        }
      }
      return { status: 200, body: { results } };
    } catch (err) {
      if (b.importBatchId === undefined) throw err;
      const appErr = toAppError(err);
      const message = publicErrorMessage(appErr);
      const results: S.KnowledgeFaqImportResult[] = b.items.map((item, idx) => ({
        row: idx + 1,
        status: 'failed',
        operation: null,
        documentId: item.documentId,
        issues: [{ field: 'batch', code: appErr.code, message }],
      }));
      throw new C.AppError(appErr.code, message, {
        path: appErr.path,
        resource: appErr.resource,
        resourceId: appErr.resourceId,
        hint: appErr.hint,
        retryable: appErr.retryable,
        cause: err,
        extra: { ...appErr.extra, results },
      });
    }
  }),
  importFaqs: M.os.bases.importFaqs.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id, 'knowledge.import');
    if (base.status !== 'active') C.fail('CONFLICT', FAQ_BASE_DISABLED);
    const d = M.depsOf(context);
    const b = input.body;
    M.assertBodyBytes(b.content, FAQ_IMPORT_BODY_LIMIT);
    const rows = await F.parseFaqImport({ format: b.format, content: b.content });
    const existing = await loadExisting(d, base.id);
    const plan = F.planFaqImport({
      mode: b.mode,
      rows,
      existing,
      newDocumentId: () => newId('knowledgeDocument'),
    });
    const res: S.KnowledgeFaqImportResponse = {
      dryRun: b.dryRun,
      mode: b.mode,
      committed: false,
      importBatchId: null,
      counts: plan.counts,
      results: plan.results,
    };
    if (b.dryRun || plan.counts.failed > 0) return { status: 200, body: res };
    if (!plan.drafts.length) {
      if (b.mode === 'replace') C.fail('INVALID_INPUT', '替换批次为空，未执行删除');
      return { status: 200, body: res };
    }
    await repo.governance.assertKnowledgeDocumentQuota(
      d.db,
      base.id,
      plan.drafts.filter((x) => x.operation === 'add').length,
    );
    const importBatchId = F.newFaqImportBatchId();
    const byId = new Map(existing.map((e) => [e.documentId, e]));
    const targets =
      b.mode === 'replace'
        ? existing
        : plan.drafts.flatMap((x) => {
            const e = byId.get(x.documentId);
            return e ? [e] : [];
          });
    const prepared: repo.knowledge.FaqImportDraftInput[] = await Promise.all(
      plan.drafts.map(async (draft) => {
        const title = draft.faq.question.slice(0, 300);
        return {
          ...draft,
          version: await buildArtifact(d, draft.documentId, draft.faq, title),
          ...(draft.operation === 'add' && { title, folderId: null }),
        };
      }),
    );
    const saved = await K.saveFaqImportDrafts(d.db, {
      baseId: base.id,
      importBatchId,
      mode: b.mode,
      drafts: prepared,
      expectedState: targets.map((e) => ({
        documentId: e.documentId,
        currentVersionId: e.publishedVersionId,
        latestDraftVersionId: e.latestDraftVersionId,
        updatedAt: e.updatedAt,
      })),
      audit: M.auditEntry(d, 'knowledge.faq.imported', base.id, {
        importBatchId,
        mode: b.mode,
        counts: plan.counts,
      }),
    });
    const jobs = new Map(saved.items.map((i) => [i.documentId, i]));
    await M.enqueueAfterCommit(
      d.log,
      saved.items.map((i) => ({ id: i.jobId })),
    );
    await repo.governance.notifyKnowledgeDocumentQuota(d.db, base.id);
    const results = plan.results.map((r) => {
      const it = r.documentId ? jobs.get(r.documentId) : undefined;
      return it ? { ...r, expectedVersionId: it.expectedVersionId, jobId: it.jobId } : r;
    });
    return { status: 202, body: { ...res, committed: true, importBatchId, results } };
  }),
  testFaqs: M.os.bases.testFaqs.handler(async ({ input, context }) => {
    await M.authBase(context, input.params.id, 'knowledge.execute');
    return searchKnowledge(
      context.db,
      input.params.id,
      { ...input.body, kinds: ['faq'], folders: [], tags: [], diagnostics: false },
      { secretKey: context.config.APP_SECRET_KEY },
    );
  }),
};

export const faqHandlers = {
  drafts: M.os.faqs.drafts.handler(async ({ input, context }) => {
    const access = await resourceAccessFilter(context, 'knowledge.read', 'knowledge_base', 'read');
    const B = schema.knowledgeBases;
    const docs = await context.db
      .select({ id: D.id, baseId: B.id, currentVersionId: D.currentVersionId })
      .from(D)
      .innerJoin(B, eq(D.baseId, B.id))
      .where(
        and(
          inArray(D.id, input.body.documentIds),
          eq(D.contentKind, 'faq'),
          eq(D.sourceType, 'manual'),
          repo.access.resourceScopeWhere(access, B.id, B.ownerBusinessId),
        ),
      );
    if (!docs.length) return [];
    const { draftByDoc } = await loadVersions(context.db, docs, true);
    await Promise.all([...new Set(docs.map((x) => x.baseId))].map((id) => M.authBase(context, id)));
    return docs.map((x) => {
      const dr = draftByDoc.get(x.id);
      return { documentId: x.id, draft: dr ? toFaqVer(dr, false) : null };
    });
  }),
  remove: M.os.faqs.remove.handler(async ({ input, context }) => {
    const doc = await authFaq(context, input.params.documentId, 'knowledge.content.manage');
    const del = await K.deleteDocument(
      context.db,
      doc.id,
      M.auditEntry(M.depsOf(context), 'knowledge.faq.deleted', doc.id, { baseId: doc.baseId }),
    );
    if (!del.deleted) M.notFound('FAQ');
  }),
  get: M.os.faqs.get.handler(async ({ input, context }) => {
    const doc = await authFaq(context, input.params.documentId);
    const d = M.depsOf(context);
    const [pub, draft, tags] = await Promise.all([
      doc.currentVersionId ? K.getVersion(d.db, doc.currentVersionId) : null,
      latestDraft(d, doc.id, doc.currentVersionId),
      K.getDocumentTagNames(d.db, [doc.id]),
    ]);
    return {
      document: toFaqDoc(doc, tags.get(doc.id) ?? []),
      draftVersion: draft ? toFaqVer(draft, false) : null,
      publishedVersion: pub ? toFaqVer(pub, pub.id === doc.currentVersionId) : null,
      faq: draft?.faq ?? pub?.faq ?? null,
    };
  }),
  update: M.os.faqs.update.handler(async ({ input, context }) => {
    const doc = await authFaq(context, input.params.documentId, 'knowledge.content.manage');
    const d = M.depsOf(context);
    const b = input.body;
    const base = await M.requireBase(d, doc.baseId, FAQ_BASE_DISABLED);
    const draft = await latestDraft(d, doc.id, doc.currentVersionId);
    if ((draft?.id ?? doc.currentVersionId) !== b.expectedVersionId)
      C.fail('CONFLICT_STALE', 'FAQ 已被修改，请刷新后重试');
    await M.assertFolderInBase(d, base.id, b.folderId ?? doc.folderId);
    const cleaned = cleanFaq(b.faq);
    await assertNoConflict(d, base.id, cleaned.faq, doc.id);
    const docPatch = M.defined({ title: b.title, folderId: b.folderId });
    const jobId = await writeFaqVer(d, {
      base,
      docId: doc.id,
      faq: cleaned.faq,
      title: b.title ?? doc.title,
      tags: b.tags,
      parentId: b.expectedVersionId,
      action: 'knowledge.faq.updated',
      ...(Object.keys(docPatch).length ? { docPatch } : {}),
    });
    return { documentId: doc.id, jobId, ...(cleaned.issues.length && { issues: cleaned.issues }) };
  }),
  publish: M.os.faqs.publish.handler(async ({ input, context }) => {
    const doc = await authFaq(context, input.params.documentId, 'knowledge.publish');
    return faqDocWithTags(
      context.db,
      await publishVer(M.depsOf(context), doc, input.body.versionId, input.body.expectedVersionId),
    );
  }),
  status: M.os.faqs.status.handler(async ({ input, context }) => {
    const doc = await authFaq(context, input.params.documentId, 'knowledge.content.manage');
    return faqDocWithTags(context.db, await setEnabled(M.depsOf(context), doc, input.body.enabled));
  }),
};

export async function exportFaqs(
  d: M.KnowledgeDeps,
  id: string,
  q: { format: 'json' | 'csv'; version: 'published' | 'draft' },
) {
  const base = await M.requireBase(d, id);
  const docs = await d.db
    .select()
    .from(D)
    .where(and(eq(D.baseId, base.id), eq(D.contentKind, 'faq')))
    .orderBy(desc(D.createdAt), desc(D.id))
    .limit(501);
  if (docs.length > 500) C.fail('CONFLICT', 'FAQ 超过 500 条，无法一次导出');
  const { byId, draftByDoc } = await loadVersions(d.db, docs);
  const items: F.FaqTransferEntry[] = docs.flatMap((doc) => {
    const pub = doc.currentVersionId ? byId.get(doc.currentVersionId) : undefined;
    const v = q.version === 'published' ? pub : (draftByDoc.get(doc.id) ?? pub);
    return v?.faq ? [{ ...v.faq, enabled: faqEnabled(doc, v) }] : [];
  });
  const content = F.serializeFaqExport(q.format, items);
  if (Buffer.byteLength(content, 'utf8') > F.FAQ_MAX_BYTES) C.fail('CONFLICT', 'FAQ 导出内容超过 2MiB，请缩小范围');
  return {
    content,
    contentType: q.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json',
    filename: `faqs.${q.format}`,
  };
}
