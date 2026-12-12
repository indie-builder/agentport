import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import * as C from '@agentport/core';
import { type Database, newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';

import { requirePermission, resourceAccessFilter } from '../../http/access.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { publicErrorMessage, toAppError } from '../../http/errors.js';
import { pageOptions, requireCursorPage } from '../../http/pagination.js';
import * as M from './common.js';
import * as F from './faq-io.js';
import { searchKnowledge } from './retrieval.js';

const [K, H, D, V] = [repo.knowledge, M.os, schema.knowledgeDocuments, schema.knowledgeDocumentVersions];
const [FAQ_IMPORT_BODY_LIMIT, FAQ_BASE_DISABLED] = [3 * 1024 * 1024, '知识库已禁用，启用后再编辑 FAQ'];
const faqMd = (f: S.KnowledgeFaq) => [`# ${f.question}`, ...f.answers.filter((a) => a.trim())].join('\n\n');
const toFaqVer = (v: M.VersionRow, isCurrent: boolean) => ({ ...v, isCurrent });
const authFaq = async (c: Ctx, id: string, perm: Parameters<typeof M.authDoc>[2] = 'knowledge.read') => {
  const doc = await M.authDoc(c, id, perm);
  if (doc.contentKind !== 'faq' || doc.sourceType !== 'manual') M.notFound('FAQ');
  return doc;
};
function faqEnabled(doc: M.DocumentRow, v: M.VersionRow) {
  if (v.id !== doc.currentVersionId && v.metadata?.publication === 'draft') {
    const imp = S.knowledgeFaqImportMetadataSchema.safeParse(v.metadata?.faqImport);
    if (imp.success) return imp.data.enabled;
  }
  return doc.status !== 'disabled' && doc.disabledReason === null;
}
function cleanFaq(input: F.FaqInput) {
  const n = F.normalizeFaqEntry(input);
  if (!n.entry) M.bad(n.issues[0]?.message ?? 'FAQ 内容不合法');
  const { enabled: _e, ...faq } = n.entry;
  return { faq, issues: n.issues };
}
async function loadVersions(
  db: Database,
  docs: ReadonlyArray<{ id: string; currentVersionId: string | null }>,
  draftOnly = false,
) {
  const [byId, draftByDoc, latestByDoc] = [
    new Map<string, M.VersionRow>(),
    new Map<string, M.VersionRow>(),
    new Map<string, M.VersionRow>(),
  ];
  if (!docs.length) return { byId, draftByDoc, latestByDoc };
  const filter = draftOnly ? sql`${V.metadata} ->> 'publication' = 'draft'` : isNotNull(V.faq);
  const vers = await db
    .select()
    .from(V)
    .where(
      and(
        inArray(
          V.documentId,
          docs.map((x) => x.id),
        ),
        filter,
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
const latestDraft = async (db: Database, doc: M.DocumentRow) =>
  (await loadVersions(db, [doc], true)).draftByDoc.get(doc.id) ?? null;

async function loadExisting(db: Database, baseId: string): Promise<F.FaqExistingEntry[]> {
  const docs = await db
    .select()
    .from(D)
    .where(and(eq(D.baseId, baseId), eq(D.contentKind, 'faq')))
    .orderBy(D.id);
  const { byId, draftByDoc } = await loadVersions(db, docs);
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
async function assertNoConflict(db: Database, baseId: string, faq: S.KnowledgeFaq, ignoreId?: string) {
  const incoming = new Set([faq.question, ...faq.similarQuestions].map(F.normalizeFaqQuestion));
  for (const e of await loadExisting(db, baseId))
    if (
      e.documentId !== ignoreId &&
      [e.faq.question, ...e.faq.similarQuestions].some((q) => incoming.has(F.normalizeFaqQuestion(q)))
    )
      M.conf('FAQ 正向问已存在，请修改问题或答案');
}
async function buildArtifact(
  dir: string,
  docId: string,
  faq: S.KnowledgeFaq,
  title: string,
  track: (path: string) => void,
  creating: boolean,
) {
  const [id, md, json] = [newId('knowledgeVersion'), faqMd(faq), JSON.stringify(faq, null, 2)];
  const mdPath = C.knowledgeVersionMarkdownPath(dir, docId, id);
  const blobSha256 = await M.storeBlob(dir, Buffer.from(json, 'utf8'));
  track(creating ? C.knowledgeDocumentDir(dir, docId) : C.knowledgeVersionDir(dir, docId, id));
  await mkdir(dirname(mdPath), { recursive: true });
  await Bun.write(mdPath, md);
  return {
    id,
    blobSha256,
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
  c: Ctx,
  p: {
    base: M.BaseRow;
    docId: string;
    faq: S.KnowledgeFaq;
    title: string;
    tags: string[] | undefined;
    parentId: string | null;
    action: string;
    createFolderId?: string | null;
    docPatch?: Parameters<typeof K.updateDocument>[2];
  },
) {
  const creating = p.createFolderId !== undefined;
  const job = await M.withTrackedCleanup(async (track) => {
    const art = await buildArtifact(c.config.KNOWLEDGE_DIR, p.docId, p.faq, p.title, track, creating);
    return c.db.transaction(async (tx) => {
      if (creating) {
        await M.lockBaseForQuotaTx(tx, p.base.id);
        await repo.governance.assertKnowledgeDocumentQuota(tx, p.base.id);
        await K.createDocument(tx, {
          id: p.docId,
          baseId: p.base.id,
          folderId: p.createFolderId ?? null,
          title: p.title,
          sourceType: 'manual',
          contentKind: 'faq',
          mimeType: 'application/json',
          sizeBytes: Buffer.byteLength(JSON.stringify(p.faq), 'utf8'),
          metadata: { originalFilename: art.originalFilename },
        });
      } else if (p.docPatch && Object.keys(p.docPatch).length) await K.updateDocument(tx, p.docId, p.docPatch);
      if (p.tags !== undefined)
        await K.setDocumentTags(
          tx,
          p.docId,
          p.tags.length ? (await K.upsertTags(tx, p.base.id, p.tags)).map((t) => t.id) : [],
        );
      const input = {
        blobSha256: art.blobSha256,
        filename: art.originalFilename,
        mimeType: art.mimeType,
        expectedCurrentVersionId: p.parentId,
      };
      const j = await M.createJob(
        tx,
        { type: 'ingest', documentId: p.docId, publish: 'draft', versionId: art.id, input },
        p.base.id,
        p.docId,
      );
      await K.createVersion(tx, {
        ...art,
        documentId: p.docId,
        origin: 'faq',
        parentVersionId: p.parentId,
        metadata: { publication: 'draft', indexingJobId: j.id },
        faq: p.faq,
        embeddingProfileId: p.base.embeddingProfileId,
      });
      await M.writeAuditTx(tx, c, p.action, p.docId, { title: p.title, question: p.faq.question });
      return j;
    });
  });
  await M.enqueueAfterCommit(c.log, job);
  return job.id;
}
async function publishVer(c: Ctx, doc: M.DocumentRow, verId: string, expId: string | null) {
  if (doc.currentVersionId !== expId) M.stale('FAQ 版本已变化，请刷新后重试');
  const ver = await K.getVersion(c.db, verId);
  if (!ver || ver.documentId !== doc.id || ver.faq === null) C.fail('NOT_FOUND', '版本不存在或不属于该 FAQ');
  const J = schema.knowledgeJobs;
  const [ij] = await c.db
    .select({ status: J.status })
    .from(J)
    .where(and(eq(J.documentId, doc.id), eq(J.type, 'ingest'), sql`${J.payload} ->> 'versionId' = ${verId}`))
    .orderBy(desc(J.createdAt), desc(J.id))
    .limit(1);
  if (ij?.status !== 'succeeded') M.conf('FAQ 草稿索引尚未完成，完成后再发布');
  const [cnt] = await c.db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.knowledgeChunks)
    .where(eq(schema.knowledgeChunks.versionId, verId));
  if (!cnt?.count) M.conf('FAQ 草稿索引尚未就绪，完成后再发布');
  const audit = M.auditEntry(c, 'knowledge.faq.published', doc.id, { baseId: doc.baseId, versionId: verId });
  return (
    (await K.setCurrentVersion(c.db, doc.id, verId, undefined, { expectedCurrentVersionId: expId, audit })) ??
    M.conf('FAQ 已停用、批次草稿或版本不可发布，请刷新后重试')
  );
}
const setEnabled = async (c: Ctx, doc: M.DocumentRow, enabled: boolean) => {
  const patch = {
    status: enabled ? (doc.currentVersionId ? ('ready' as const) : ('pending' as const)) : ('disabled' as const),
    disabledReason: enabled ? null : ('manual' as const),
  };
  const audit = M.auditEntry(c, 'knowledge.faq.status_updated', doc.id, { baseId: doc.baseId, enabled });
  return (await K.updateDocument(c.db, doc.id, patch, audit)) ?? C.fail('NOT_FOUND', 'FAQ 不存在，可能已被删除');
};
const reqPublishIds = (i: {
  documentId: string;
  versionId?: string | undefined;
  expectedVersionId?: string | null | undefined;
}) =>
  i.versionId === undefined || i.expectedVersionId === undefined
    ? M.bad('发布需要 versionId 与 expectedVersionId')
    : { documentId: i.documentId, versionId: i.versionId, expectedVersionId: i.expectedVersionId };

export const baseFaqHandlers = {
  faqs: H.bases.faqs.handler(
    async ({
      input: {
        params,
        query: { folderId, status, q, isRecommended, ...rest },
      },
      context: c,
    }) => {
      const base = await M.authBase(c, params.id);
      const opts = {
        ...pageOptions(rest),
        baseId: base.id,
        ...M.defined({ folderId: folderId === 'null' ? null : folderId, status, q, isRecommended }),
      };
      const page = requireCursorPage(await K.listFaqDocuments(c.db, opts));
      const [tags, { latestByDoc }] = await Promise.all([
        K.getDocumentTagNames(
          c.db,
          page.items.map((r) => r.id),
        ),
        loadVersions(c.db, page.items),
      ]);
      return {
        items: page.items.map((r) => ({ ...r, tags: tags.get(r.id) ?? [], faq: latestByDoc.get(r.id)?.faq ?? null })),
        nextCursor: page.nextCursor,
      };
    },
  ),
  createFaq: H.bases.createFaq.handler(async ({ input: { params, body: b }, context: c }) => {
    const base = await M.authBase(c, params.id, 'knowledge.content.manage');
    if (base.status !== 'active') M.conf(FAQ_BASE_DISABLED);
    await M.assertFolderInBase(c.db, base.id, b.folderId);
    const cleaned = cleanFaq(b.faq);
    await assertNoConflict(c.db, base.id, cleaned.faq);
    const [title, docId] = [b.title ?? cleaned.faq.question.slice(0, 300), newId('knowledgeDocument')];
    await repo.governance.assertKnowledgeDocumentQuota(c.db, base.id);
    const jobId = await writeFaqVer(c, {
      base,
      docId,
      faq: cleaned.faq,
      title,
      tags: b.tags,
      parentId: null,
      action: 'knowledge.faq.created',
      createFolderId: b.folderId,
    });
    await repo.governance.notifyKnowledgeDocumentQuota(c.db, base.id);
    return { documentId: docId, jobId, ...(cleaned.issues.length && { issues: cleaned.issues }) };
  }),
  faqBatch: H.bases.faqBatch.handler(async ({ input: { params, body: b }, context: c }) => {
    const perm = b.action === 'publish' ? 'knowledge.publish' : 'knowledge.content.manage';
    await requirePermission(c, perm);
    const base = await M.authBase(c, params.id, perm);
    try {
      if (b.importBatchId !== undefined) {
        if (b.action !== 'publish' || b.items.length > 500) M.bad('导入批次只能整批发布，最多 500 条');
        const audit = M.auditEntry(c, 'knowledge.faq.batch_published', base.id, {
          importBatchId: b.importBatchId,
          count: b.items.length,
        });
        const pub = await K.publishFaqImport(c.db, {
          baseId: base.id,
          importBatchId: b.importBatchId,
          items: b.items.map(reqPublishIds),
          audit,
        });
        return {
          status: 200,
          body: { results: pub.map((doc) => ({ documentId: doc.id, status: 'succeeded' as const })) },
        };
      }
      if (b.items.length > 100) M.bad('普通批量操作最多 100 条');
      const results: Array<{ documentId: string; status: 'succeeded' | 'failed'; code?: string; message?: string }> =
        [];
      const docs = await K.getDocumentsByIds(
        c.db,
        b.items.map((i) => i.documentId),
      );
      const missing = (documentId: string) =>
        results.push({ documentId, status: 'failed', code: 'NOT_FOUND', message: 'FAQ 不存在或不属于该知识库' });
      for (const item of b.items) {
        const doc = docs.get(item.documentId);
        if (!doc || doc.baseId !== base.id || doc.contentKind !== 'faq') {
          missing(item.documentId);
          continue;
        }
        try {
          if (b.action === 'publish') {
            const p = reqPublishIds(item);
            docs.set(doc.id, await publishVer(c, doc, p.versionId, p.expectedVersionId));
          } else if (b.action === 'delete') {
            if (
              !(
                await K.deleteDocument(
                  c.db,
                  doc.id,
                  M.auditEntry(c, 'knowledge.faq.deleted', doc.id, { baseId: base.id }),
                )
              ).deleted
            ) {
              missing(doc.id);
              continue;
            }
          } else await setEnabled(c, doc, b.action === 'enable');
          results.push({ documentId: doc.id, status: 'succeeded' });
        } catch (err) {
          results.push(M.failItem(doc.id, err));
        }
      }
      return { status: 200, body: { results } };
    } catch (err) {
      if (b.importBatchId === undefined) throw err;
      const appErr = toAppError(err);
      const { code, path, resource, resourceId, hint, retryable, extra } = appErr;
      const message = publicErrorMessage(appErr);
      const results: S.KnowledgeFaqImportResult[] = b.items.map((item, idx) => ({
        row: idx + 1,
        status: 'failed',
        operation: null,
        documentId: item.documentId,
        issues: [{ field: 'batch', code, message }],
      }));
      throw new C.AppError(code, message, {
        path,
        resource,
        resourceId,
        hint,
        retryable,
        cause: err,
        extra: { ...extra, results },
      });
    }
  }),
  importFaqs: H.bases.importFaqs.handler(async ({ input: { params, body: b }, context: c }) => {
    const base = await M.authBase(c, params.id, 'knowledge.import');
    if (base.status !== 'active') M.conf(FAQ_BASE_DISABLED);
    M.assertBodyBytes(b.content, FAQ_IMPORT_BODY_LIMIT);
    const [rows, existing] = [
      await F.parseFaqImport({ format: b.format, content: b.content }),
      await loadExisting(c.db, base.id),
    ];
    const plan = F.planFaqImport({ mode: b.mode, rows, existing, newDocumentId: () => newId('knowledgeDocument') });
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
      if (b.mode === 'replace') M.bad('替换批次为空，未执行删除');
      return { status: 200, body: res };
    }
    const addCount = plan.drafts.filter((x) => x.operation === 'add').length;
    await repo.governance.assertKnowledgeDocumentQuota(c.db, base.id, addCount);
    const [importBatchId, byId] = [F.newFaqImportBatchId(), new Map(existing.map((e) => [e.documentId, e]))];
    const targets =
      b.mode === 'replace'
        ? existing
        : plan.drafts.flatMap((x) => {
            const e = byId.get(x.documentId);
            return e ? [e] : [];
          });
    const expectedState = targets.map(
      ({ documentId, publishedVersionId: currentVersionId, latestDraftVersionId, updatedAt }) => ({
        documentId,
        currentVersionId,
        latestDraftVersionId,
        updatedAt,
      }),
    );
    const audit = M.auditEntry(c, 'knowledge.faq.imported', base.id, {
      importBatchId,
      mode: b.mode,
      counts: plan.counts,
    });
    const saved = await M.withTrackedCleanup(async (track) => {
      const drafts: repo.knowledge.FaqImportDraftInput[] = await Promise.all(
        plan.drafts.map(async (d) => {
          const title = d.faq.question.slice(0, 300);
          return {
            ...d,
            version: await buildArtifact(
              c.config.KNOWLEDGE_DIR,
              d.documentId,
              d.faq,
              title,
              track,
              d.operation === 'add',
            ),
            ...(d.operation === 'add' && { title, folderId: null }),
          };
        }),
      );
      return c.db.transaction(async (tx) => {
        if (addCount > 0) {
          await M.lockBaseForQuotaTx(tx, base.id);
          await repo.governance.assertKnowledgeDocumentQuota(tx, base.id, addCount);
        }
        return K.saveFaqImportDrafts(tx, {
          baseId: base.id,
          importBatchId,
          mode: b.mode,
          drafts,
          expectedState,
          audit,
        });
      });
    });
    const jobs = new Map(saved.items.map((i) => [i.documentId, i]));
    await M.enqueueAfterCommit(
      c.log,
      saved.items.map((i) => ({ id: i.jobId })),
    );
    await repo.governance.notifyKnowledgeDocumentQuota(c.db, base.id);
    const results = plan.results.map((r) => {
      const it = r.documentId ? jobs.get(r.documentId) : undefined;
      return it ? { ...r, expectedVersionId: it.expectedVersionId, jobId: it.jobId } : r;
    });
    return { status: 202, body: { ...res, committed: true, importBatchId, results } };
  }),
  testFaqs: H.bases.testFaqs.handler(async ({ input: { params, body }, context: c }) => {
    await M.authBase(c, params.id, 'knowledge.execute');
    return searchKnowledge(
      c.db,
      params.id,
      { ...body, kinds: ['faq'], folders: [], tags: [], diagnostics: false },
      { secretKey: c.config.APP_SECRET_KEY },
    );
  }),
};

export const faqHandlers = {
  drafts: H.faqs.drafts.handler(async ({ input: { body }, context: c }) => {
    const access = await resourceAccessFilter(c, 'knowledge.read', 'knowledge_base', 'read');
    const B = schema.knowledgeBases;
    const where = and(
      inArray(D.id, body.documentIds),
      eq(D.contentKind, 'faq'),
      eq(D.sourceType, 'manual'),
      repo.access.resourceScopeWhere(access, B.id, B.ownerBusinessId),
    );
    const docs = await c.db
      .select({ id: D.id, baseId: B.id, currentVersionId: D.currentVersionId })
      .from(D)
      .innerJoin(B, eq(D.baseId, B.id))
      .where(where);
    if (!docs.length) return [];
    const { draftByDoc } = await loadVersions(c.db, docs, true);
    await Promise.all([...new Set(docs.map((x) => x.baseId))].map((id) => M.authBase(c, id)));
    return docs.map((x) => {
      const dr = draftByDoc.get(x.id);
      return { documentId: x.id, draft: dr ? toFaqVer(dr, false) : null };
    });
  }),
  remove: H.faqs.remove.handler(async ({ input: { params }, context: c }) => {
    const doc = await authFaq(c, params.documentId, 'knowledge.content.manage');
    if (
      !(await K.deleteDocument(c.db, doc.id, M.auditEntry(c, 'knowledge.faq.deleted', doc.id, { baseId: doc.baseId })))
        .deleted
    )
      M.notFound('FAQ');
  }),
  get: H.faqs.get.handler(async ({ input: { params }, context: c }) => {
    const doc = await authFaq(c, params.documentId);
    const [pub, draft, tags] = await Promise.all([
      doc.currentVersionId ? K.getVersion(c.db, doc.currentVersionId) : null,
      latestDraft(c.db, doc),
      K.getDocumentTagNames(c.db, [doc.id]),
    ]);
    return {
      document: { ...doc, tags: tags.get(doc.id) ?? [] },
      draftVersion: draft ? toFaqVer(draft, false) : null,
      publishedVersion: pub ? toFaqVer(pub, pub.id === doc.currentVersionId) : null,
      faq: draft?.faq ?? pub?.faq ?? null,
    };
  }),
  update: H.faqs.update.handler(async ({ input: { params, body: b }, context: c }) => {
    const doc = await authFaq(c, params.documentId, 'knowledge.content.manage');
    const base = await M.requireBase(c.db, doc.baseId, FAQ_BASE_DISABLED);
    if (((await latestDraft(c.db, doc))?.id ?? doc.currentVersionId) !== b.expectedVersionId)
      M.stale('FAQ 已被修改，请刷新后重试');
    await M.assertFolderInBase(c.db, base.id, b.folderId ?? doc.folderId);
    const cleaned = cleanFaq(b.faq);
    await assertNoConflict(c.db, base.id, cleaned.faq, doc.id);
    const docPatch = M.defined({ title: b.title, folderId: b.folderId });
    const jobId = await writeFaqVer(c, {
      base,
      docId: doc.id,
      faq: cleaned.faq,
      title: b.title ?? doc.title,
      tags: b.tags,
      parentId: b.expectedVersionId,
      action: 'knowledge.faq.updated',
      ...(Object.keys(docPatch).length && { docPatch }),
    });
    return { documentId: doc.id, jobId, ...(cleaned.issues.length && { issues: cleaned.issues }) };
  }),
  publish: H.faqs.publish.handler(async ({ input: { params, body }, context: c }) =>
    M.documentWithTags(
      c.db,
      await publishVer(
        c,
        await authFaq(c, params.documentId, 'knowledge.publish'),
        body.versionId,
        body.expectedVersionId,
      ),
    ),
  ),
  status: H.faqs.status.handler(async ({ input: { params, body }, context: c }) =>
    M.documentWithTags(
      c.db,
      await setEnabled(c, await authFaq(c, params.documentId, 'knowledge.content.manage'), body.enabled),
    ),
  ),
};

export async function exportFaqs(
  db: Database,
  id: string,
  q: { format: 'json' | 'csv'; version: 'published' | 'draft' },
) {
  const base = await M.requireBase(db, id);
  const docs = await db
    .select()
    .from(D)
    .where(and(eq(D.baseId, base.id), eq(D.contentKind, 'faq')))
    .orderBy(desc(D.createdAt), desc(D.id))
    .limit(501);
  if (docs.length > 500) M.conf('FAQ 超过 500 条，无法一次导出');
  const { byId, draftByDoc } = await loadVersions(db, docs);
  const items: F.FaqTransferEntry[] = docs.flatMap((doc) => {
    const pub = doc.currentVersionId ? byId.get(doc.currentVersionId) : undefined;
    const v = q.version === 'published' ? pub : (draftByDoc.get(doc.id) ?? pub);
    return v?.faq ? [{ ...v.faq, enabled: faqEnabled(doc, v) }] : [];
  });
  const content = F.serializeFaqExport(q.format, items);
  if (Buffer.byteLength(content, 'utf8') > F.FAQ_MAX_BYTES) M.conf('FAQ 导出内容超过 2MiB，请缩小范围');
  return {
    content,
    contentType: q.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json',
    filename: `faqs.${q.format}`,
  };
}
