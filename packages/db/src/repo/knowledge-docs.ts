import {
  DOCUMENT_VERSION_STALE_MESSAGE,
  fail,
  isAppError,
  KNOWLEDGE_BASE_NOT_FOUND_MESSAGE,
  KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE,
} from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import {
  decodeCursor,
  encodeCursor,
  knowledgeBaseSettingsSchema,
  type KnowledgeFaq,
  type KnowledgeFaqImportMetadata,
  knowledgeFaqImportMetadataSchema,
  type KnowledgeFaqImportMode,
  type KnowledgeFaqImportState,
  knowledgeJobPayloadSchema,
} from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, inArray, isNull, notInArray, type SQL, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import * as KB from './knowledge-bases.js';
import { createJob } from './knowledge-sync.js';
import { containsPattern } from './like.js';

const { knowledgeBases: kb, knowledgeChunks: kc, knowledgeDocuments: kd } = S;
const { knowledgeDocumentVersions: kdv, knowledgeJobs: kj } = S;
const docs = C.childCrud(kd, kd.baseId);
const versions = C.childCrud(kdv, kdv.documentId);
const chunks = C.childCrud(kc, kc.versionId, [asc(kc.ordinal), asc(kc.id)]);

type DocRow = typeof kd.$inferSelect;
type VerRow = typeof kdv.$inferSelect;
type ChunkRow = typeof kc.$inferSelect;
type AuditEntry = KB.KnowledgeAuditEntry;
type DocFilter = KB.PageOptions & { baseId: string; folderId?: string | null; status?: DocRow['status']; q?: string };

const omit = <T extends object, K extends keyof T>(obj: T, keys: readonly K[]) =>
  Object.fromEntries(Object.entries(obj).filter(([k]) => !(keys as readonly string[]).includes(k))) as Omit<T, K>;
const conflict = (cond: boolean, msg: string) => {
  if (cond) fail('CONFLICT', msg);
};
const stale = (cond: boolean, msg: string) => {
  if (cond) fail('CONFLICT_STALE', msg);
};
const requireDoc = (row: DocRow | null) => {
  if (!row) throw new Error('knowledge document update returned no row');
  return row;
};
const sqlIn = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

const READY_CLEAR = { status: 'ready' as const, disabledReason: null };
const DISABLED_MANUAL = { status: 'disabled' as const, disabledReason: 'manual' as const };
const readableDocSql = KB.readableDocumentSql('knowledge_documents');
const isDraftSql = sql`${kdv.metadata} ->> 'publication' = 'draft'`;
const setDraftPubTx = (tx: Transaction, pub: 'published' | 'superseded', ...where: SQL[]) => {
  const metadata = sql`${kdv.metadata} || ${JSON.stringify({ publication: pub })}::jsonb`;
  return tx
    .update(kdv)
    .set({ metadata })
    .where(and(isDraftSql, ...where));
};

const docBaseWhere = (f: DocFilter) => [
  eq(kd.baseId, f.baseId),
  f.folderId === undefined ? undefined : f.folderId === null ? isNull(kd.folderId) : eq(kd.folderId, f.folderId),
  C.optEq(kd.status, f.status),
  f.q ? sql`${kd.title} ilike ${containsPattern(f.q)}` : undefined,
];

// ── Documents ──

type CreateDocInput = Omit<
  typeof kd.$inferInsert,
  'id' | 'status' | 'currentVersionId' | 'contentHash' | 'lastSyncedAt' | 'createdAt' | 'updatedAt'
> & { id?: string; contentHash?: string | null };

export const createDocument = (db: DbHandle, i: CreateDocInput, audit?: AuditEntry) =>
  KB.auditedRow(db, audit, (h) =>
    docs.insert(h, { id: i.id ?? newId('knowledgeDocument'), ...i, title: KB.clampDocumentTitle(i.title) }),
  );

export const getDocument = docs.get;
export const findSourceDocument = (db: Database, baseId: string, sourceType: DocRow['sourceType'], sourceId: string) =>
  C.getOne(db, kd, eq(kd.baseId, baseId), eq(kd.sourceType, sourceType), eq(kd.sourceId, sourceId));
export const getDocumentsByIds = docs.byIds;
export const isDocumentReadable = (db: Database, id: string) => C.existsWhere(db, kd, eq(kd.id, id), readableDocSql);

export async function sourceScopeAllowsDocumentById(db: Database, id: string) {
  const [r] = await db.execute<{ ok: boolean }>(sql`
    select ${KB.readableDocumentSql('probe')} as ok from (
      select d.id, 'ready'::text as status, d.current_version_id, null::text as disabled_reason,
             d.source_connection_id, d.base_id, d.source_path from knowledge_documents d where d.id = ${id}
    ) probe`);
  return r?.ok === true;
}

type ListDocsFilter = DocFilter & {
  tag?: string;
  sourceConnectionId?: string;
  contentKind?: DocRow['contentKind'];
  sort?: 'updated' | 'created' | 'title';
  order?: 'asc' | 'desc';
};

export async function listDocuments(db: Database, f: ListDocsFilter) {
  const sort = f.sort ?? 'created';
  const dir = f.order ?? (sort === 'title' ? 'asc' : 'desc');
  const defOrd = sort === 'created' && dir === 'desc';
  const anc = f.cursor == null ? null : decodeCursor(f.cursor, 3);
  const cursor =
    f.cursor == null ? undefined : anc ? (anc[0] === sort && anc[1] === dir ? anc[2] : null) : defOrd ? f.cursor : null;
  if (cursor === null) return null;
  const tagSql = f.tag
    ? sql`exists (select 1 from knowledge_document_tags dt join knowledge_tags t on t.id = dt.tag_id where dt.document_id = ${kd.id} and t.name = ${f.tag})`
    : undefined;
  const where = [
    ...docBaseWhere(f),
    C.optEq(kd.sourceConnectionId, f.sourceConnectionId),
    C.optEq(kd.contentKind, f.contentKind),
    tagSql,
  ];
  const opts = { direction: dir, cursor, limit: KB.pageLimit(f), where };
  const isUpd = sort === 'updated';
  const page =
    sort === 'created'
      ? await C.listKeyset(db, kd, { ...opts, column: kd.createdAt })
      : await C.listValueKeyset(db, kd, {
          ...opts,
          column: isUpd ? kd.updatedAt : kd.title,
          cursorKind: isUpd ? 'timestamp' : 'text',
        });
  if (!page) return null;
  const next = page.nextCursor;
  return { ...page, nextCursor: next && !defOrd ? encodeCursor([sort, dir, next]) : next };
}

export const listFaqDocuments = (db: Database, f: DocFilter & { isRecommended?: boolean }) => {
  const recSql =
    f.isRecommended === undefined
      ? undefined
      : sql`coalesce((select v.faq ->> 'isRecommended' from knowledge_document_versions v where v.document_id = ${kd.id} and v.faq is not null order by v.version desc limit 1), 'true') = ${String(f.isRecommended)}`;
  return C.listValueKeyset(db, kd, {
    column: kd.updatedAt,
    ...KB.pageOpts(f),
    where: [...docBaseWhere(f), eq(kd.contentKind, 'faq'), recSql],
  });
};

type DocPatchKeys =
  'title' | 'folderId' | 'status' | 'disabledReason' | 'sourceConnectionId' | 'metadata' | 'contentHash';
type DocPatch = C.PatchOf<Pick<DocRow, DocPatchKeys | 'lastSyncedAt' | 'currentVersionId'>>;

export const updateDocument = (db: DbHandle, id: string, patch: DocPatch, audit?: AuditEntry) => {
  const clamped = patch.title !== undefined ? { ...patch, title: KB.clampDocumentTitle(patch.title) } : patch;
  const vals = C.patchFields(clamped, { updatedAt: new Date() });
  return audit
    ? db.transaction(async (tx) => {
        const row = await docs.update(tx, id, vals);
        if (!row) return null;
        if (patch.status === 'disabled') await KB.markWikiStaleByDocumentsTx(tx, [row.id]);
        await KB.auditInTx(tx, audit, row.id);
        return row;
      })
    : docs.update(db, id, vals);
};

const EMPTY_SUMMARY = { summary: null, summaryGeneratedAt: null, summaryError: null } as const;
type SummaryPatch = Pick<DocRow, 'summaryStatus' | 'summaryVersionId'> &
  C.PatchOf<Pick<DocRow, 'summary' | 'summaryGeneratedAt' | 'summaryError'>>;

export const setDocumentSummary = (db: DbHandle, id: string, patch: SummaryPatch, expectedVersionId?: string) =>
  docs.update(db, id, C.patchFields(patch, { updatedAt: new Date() }), C.optEq(kd.currentVersionId, expectedVersionId));

export const beginDocumentSummary = (
  db: DbHandle,
  docId: string,
  verId: string,
  status: 'pending' | 'generating',
  expVerId?: string,
) => setDocumentSummary(db, docId, { ...EMPTY_SUMMARY, summaryStatus: status, summaryVersionId: verId }, expVerId);

export async function failDocumentSummary(db: DbHandle, docId: string, message: string, expVerId?: string) {
  const summaryVersionId = sql`coalesce(${kd.summaryVersionId}, ${kd.currentVersionId})`;
  const set = {
    ...EMPTY_SUMMARY,
    summaryStatus: 'failed' as const,
    summaryVersionId,
    summaryError: message,
    updatedAt: new Date(),
  };
  const inFlight = inArray(kd.summaryStatus, ['pending', 'generating']);
  await docs.update(db, docId, set, inFlight, C.optEq(kd.summaryVersionId, expVerId));
}

export async function settleProcessingDocument(db: Database, docId: string) {
  const status = sql`case when ${kd.currentVersionId} is null then 'failed' else 'ready' end`;
  const set = { status, updatedAt: new Date() };
  await docs.update(db, docId, set, eq(kd.status, 'processing'), isNull(kd.disabledReason));
}

export const deleteDocument = (db: Database, id: string, audit?: AuditEntry) =>
  db.transaction(async (tx) => {
    const row = await docs.lock(tx, id);
    if (!row) return { deleted: false as const, wikiPagesMarkedStale: 0 };
    const wikiPagesMarkedStale = await KB.markWikiStaleByDocumentsTx(tx, [id]);
    await tx.delete(kd).where(eq(kd.id, id));
    await KB.auditInTx(tx, audit, row.id, { baseId: row.baseId, wikiPagesMarkedStale });
    return { deleted: true as const, wikiPagesMarkedStale };
  });

export const getReadableDocument = (db: Database, baseId: string, docId: string) =>
  C.getOne(db, kd, eq(kd.id, docId), eq(kd.baseId, baseId), sql`${kd.contentKind} <> 'wiki'`, readableDocSql);

export const disableDocumentsBySource = (db: Database, sourceId: string) =>
  db.transaction(async (tx) => {
    const rows = await KB.disableDocumentsBySourceTx(tx, sourceId);
    await KB.markWikiStaleByDocumentsTx(
      tx,
      rows.map((r) => r.id),
    );
    return rows;
  });

type CopyDocInput = Pick<
  DocRow,
  'baseId' | 'folderId' | 'title' | 'mimeType' | 'sizeBytes' | 'status' | 'contentKind' | 'disabledReason'
> &
  Record<'newDocumentId' | 'newVersionId' | 'sourceDocumentId' | 'markdownSha256', string> & {
    sourceVersion: Omit<
      VerRow,
      'id' | 'documentId' | 'version' | 'markdownSha256' | 'sourceRevision' | 'origin' | 'parentVersionId' | 'createdAt'
    >;
    chunks: NewChunk[];
    tags: string[];
    audit: { actor: string; requestId?: string | undefined };
  };

const COPY_VER_DEF = { version: 1, sourceRevision: null, origin: 'manual' as const, parentVersionId: null };

export const copyDocumentSnapshot = (db: Database, i: CopyDocInput) =>
  db.transaction(async (tx) => {
    const { baseId, folderId, title, mimeType, sizeBytes, status, contentKind, disabledReason } = i;
    const { newDocumentId: id, newVersionId: vid, sourceVersion: sv } = i;
    const docBase = { baseId, folderId, title, mimeType, sizeBytes, status, contentKind, disabledReason };
    const docExtra = { id, sourceType: 'manual' as const, currentVersionId: vid, contentHash: sv.blobSha256 };
    await tx.insert(kd).values({ ...docBase, ...docExtra, metadata: { originalFilename: sv.originalFilename } });
    await tx.insert(kdv).values({ ...sv, ...COPY_VER_DEF, id: vid, documentId: id, markdownSha256: i.markdownSha256 });
    await insertDocChunks(tx, i, id, vid, i.chunks);
    if (i.tags.length) {
      const rows = await KB.upsertTags(tx, baseId, i.tags);
      await tx.insert(S.knowledgeDocumentTags).values(rows.map((t) => ({ documentId: id, tagId: t.id })));
    }
    const input = { baseId, sourceDocumentId: i.sourceDocumentId };
    await KB.auditInTx(tx, { ...i.audit, action: 'knowledge.document.copied', target: id, input });
  });

// ── Versions ──

type CreateVersionInput = Omit<typeof kdv.$inferInsert, 'id' | 'version' | 'createdAt'> & {
  id?: string;
  faq?: KnowledgeFaq | null;
};
type PublishGuard = Record<'jobId' | 'baseId' | 'embeddingProfileId' | 'imageProcessingJson', string> & {
  expectedCurrentVersionId: string | null;
  asrProfileId?: string | null | undefined;
  sourceSnapshot?: KB.SourceReadSnapshot | undefined;
  isAborted?: (() => boolean) | undefined;
};

async function latestUnpublishedDraft(db: DbHandle, doc: { id: string; currentVersionId: string | null }) {
  const notCur = doc.currentVersionId === null ? undefined : sql`${kdv.id} <> ${doc.currentVersionId}`;
  const where = C.whereAnd(eq(kdv.documentId, doc.id), isDraftSql, notCur);
  const cols = C.pickCols(kdv, 'id', 'version');
  return (await db.select(cols).from(kdv).where(where).orderBy(desc(kdv.version)).limit(1))[0];
}

export const hasUnpublishedDraft = async (db: DbHandle, doc: { id: string; currentVersionId: string | null }) =>
  (await latestUnpublishedDraft(db, doc)) !== undefined;

async function draftIndexJobAllowsVersionTx(tx: Transaction, doc: DocRow, ver: VerRow) {
  const jobId = ver.metadata.indexingJobId;
  const job = typeof jobId === 'string' && jobId ? await C.getById(tx, kj, jobId) : null;
  if (job?.type !== 'ingest' || job.baseId !== doc.baseId || job.documentId !== doc.id || job.status !== 'succeeded')
    return false;
  const p = knowledgeJobPayloadSchema.safeParse(job.payload);
  const d = p.success && p.data.type === 'ingest' ? p.data : null;
  const inp = d?.documentId === doc.id && d.publish === 'draft' ? d.input : null;
  return (
    inp?.blobSha256 === ver.blobSha256 &&
    inp.filename === ver.originalFilename &&
    inp.mimeType === ver.mimeType &&
    inp.expectedCurrentVersionId === (ver.parentVersionId ?? null)
  );
}

export const createVersion = (db: DbHandle, { id, ...rest }: CreateVersionInput) =>
  versions.insert(db, {
    id: id ?? newId('knowledgeVersion'),
    version: sql`(select coalesce(max(${kdv.version}), 0) + 1 from ${kdv} where ${kdv.documentId} = ${rest.documentId})`,
    ...rest,
  });

export const getVersion = versions.get;
export const getVersionsByIds = versions.byIds;

async function verifyWikiIndexTx(tx: Transaction, docId: string, verId: string, preview: DocRow) {
  const { knowledgeWikiPages: kwp, knowledgeWikiVersions: kwv } = S;
  const wt = await versions.get(tx, verId);
  if (wt?.documentId !== docId) fail('NOT_FOUND', '版本文档不属于该文档');
  conflict(wt.metadata.publication === 'superseded', '该版本已被新草稿取代');
  const { wikiPageId, wikiVersionId } = wt.metadata;
  if (typeof wikiPageId !== 'string' || typeof wikiVersionId !== 'string')
    fail('CONFLICT', 'Wiki 索引版本缺少关联页面信息');
  conflict(preview.metadata.wikiPageId !== wikiPageId, 'Wiki 索引版本与文档所属页面不一致');
  const wv =
    (await C.getOne(tx, kwv, eq(kwv.id, wikiVersionId), eq(kwv.pageId, wikiPageId))) ??
    fail('NOT_FOUND', 'Wiki 版本不存在');
  await KB.lockWikiSourceScope(tx, preview.baseId, wv.sourceChunkIds);
  const page = await C.forUpd(tx, kwp, eq(kwp.id, wikiPageId));
  if (page?.baseId !== preview.baseId || page.status !== 'published' || page.currentVersionId !== wikiVersionId)
    fail('CONFLICT', 'Wiki 页面当前已发布版本已变化');
  conflict((await KB.usableSourceChunks(tx, page, wv.sourceChunkIds)).unusable > 0, 'Wiki 引用来源已失效');
}

async function verifyPublishGuardTx(tx: Transaction, base: typeof kb.$inferSelect, doc: DocRow, guard: PublishGuard) {
  conflict(guard.asrProfileId !== undefined && (base.asrProfileId ?? null) !== guard.asrProfileId, 'ASR 配置已变化');
  conflict(doc.baseId !== guard.baseId, '文档所属知识库不匹配');
  conflict((await C.val(tx, kj, kj.status, eq(kj.id, guard.jobId))) !== 'running', '索引任务未处于运行状态');
  conflict(
    base.status !== 'active' || base.embeddingProfileId !== guard.embeddingProfileId,
    '知识库状态或 embedding 配置已变化',
  );
  const imgCfg = JSON.stringify(knowledgeBaseSettingsSchema.parse(base.settings).imageProcessing);
  conflict(imgCfg !== guard.imageProcessingJson, '知识库图片处理配置已变化');
  conflict(Boolean(guard.isAborted?.()), '发布任务已取消');
}

type ActivateOpts = {
  documentId: string;
  versionId: string;
  expectedCurrentVersionId?: string | null | undefined;
  forbidUnpublishedDraft?: boolean | undefined;
  guard?: PublishGuard | undefined;
  manual?: boolean | undefined;
  clearDisabled?: boolean | undefined;
  audit?: AuditEntry | undefined;
};

const runActivate = (db: DbHandle, o: ActivateOpts) =>
  db.transaction(async (tx) => {
    const { documentId: docId, versionId: verId, guard, manual } = o;
    const preview = (await docs.get(tx, docId)) ?? fail('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
    const base =
      (await C.forShare(tx, kb, eq(kb.id, preview.baseId))) ?? fail('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
    if (!manual && preview.contentKind === 'wiki') await verifyWikiIndexTx(tx, docId, verId, preview);
    if (preview.sourceConnectionId)
      await C.forShare(tx, S.knowledgeSources, eq(S.knowledgeSources.id, preview.sourceConnectionId));
    const snap = guard?.sourceSnapshot;
    if (snap) {
      conflict(preview.sourceConnectionId !== snap.sourceId, '文档来源连接与读取快照不一致');
      conflict(!(await KB.sourceSnapshotMatchesTx(tx, snap)), '来源读取快照已失效');
    } else conflict(Boolean(guard && preview.sourceConnectionId), '缺少来源读取快照');
    const doc = (await docs.lock(tx, docId)) ?? fail('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
    conflict(!manual && (doc.status === 'disabled' || doc.disabledReason !== null), '文档已停用');
    const badSnap = Boolean(snap && (doc.baseId !== snap.baseId || doc.sourceConnectionId !== snap.sourceId));
    conflict(badSnap, '文档来源信息与读取快照不一致');
    conflict(Boolean(guard?.isAborted?.()), '发布任务已取消');
    const staleVer =
      (guard && doc.currentVersionId !== guard.expectedCurrentVersionId) ||
      (o.expectedCurrentVersionId !== undefined && doc.currentVersionId !== o.expectedCurrentVersionId);
    stale(Boolean(staleVer), DOCUMENT_VERSION_STALE_MESSAGE);
    conflict(Boolean(o.forbidUnpublishedDraft && (await hasUnpublishedDraft(tx, doc))), '存在未发布的草稿');
    const ver = await versions.get(tx, verId);
    if (ver?.documentId !== docId) fail('NOT_FOUND', '版本文档不属于该文档');
    const pub = ver.metadata.publication;
    conflict(pub === 'superseded', '该版本已被新草稿取代');
    if (pub === 'draft') {
      const ld = await latestUnpublishedDraft(tx, doc);
      stale(Boolean(ld && ver.version < ld.version), '存在更新的草稿，请先发布或放弃后再切换');
    }
    conflict(ver.metadata.faqImport !== undefined && pub !== 'published', '该 FAQ 草稿尚未正式批发布，不能逐条上线');
    const needIdx = pub === 'draft' && ver.metadata.faqImport === undefined;
    const idxOk = !needIdx || (await draftIndexJobAllowsVersionTx(tx, doc, ver));
    conflict(!idxOk, '草稿缺少本版本已成功的索引任务，不能发布');
    conflict(base.embeddingProfileId !== ver.embeddingProfileId, '版本来自不同的 embedding 模型空间，请重建后再回退');
    conflict(!(await KB.sourceScopeAllowsDocument(tx, doc)), '来源权限已失效，不能切换到该版本');
    if (guard) await verifyPublishGuardTx(tx, base, doc, guard);
    await setDraftPubTx(tx, 'published', eq(kdv.id, verId));
    if (pub === 'draft') await setDraftPubTx(tx, 'superseded', eq(kdv.documentId, docId), sql`${kdv.id} <> ${verId}`);
    const st = o.clearDisabled ? READY_CLEAR : manual && doc.status === 'disabled' ? {} : { status: 'ready' as const };
    const verPatch = { currentVersionId: verId, contentHash: ver.blobSha256, ...st, updatedAt: new Date() };
    const row = await docs.update(tx, docId, verPatch);
    if (row) {
      if (manual && doc.currentVersionId !== verId) await KB.markWikiStaleByDocumentsTx(tx, [docId]);
      await KB.auditInTx(tx, o.audit, row.id);
    }
    return row;
  });

export async function setCurrentVersion(
  db: DbHandle,
  documentId: string,
  versionId: string,
  guard?: PublishGuard,
  options?: { expectedCurrentVersionId: string | null; forbidUnpublishedDraft?: boolean; audit?: AuditEntry },
) {
  try {
    return await runActivate(db, { documentId, versionId, guard, ...options });
  } catch (err) {
    if (isAppError(err)) return null;
    throw err;
  }
}

export const activateDocumentVersion = async (
  db: Database,
  i: {
    documentId: string;
    versionId: string;
    expectedVersionId: string | null;
    clearDisabled?: boolean;
    audit?: AuditEntry;
  },
) => requireDoc(await runActivate(db, { ...i, expectedCurrentVersionId: i.expectedVersionId, manual: true }));

export const listVersions = (db: Database, docId: string, o?: KB.PageOptions) =>
  versions.page(db, { where: [eq(kdv.documentId, docId)], ...KB.pageOpts(o) });

export async function listDocumentVersions(db: Database, docId: string, o?: KB.PageOptions) {
  const curQ = C.val(db, kd, kd.currentVersionId, eq(kd.id, docId));
  const [curId, page] = await Promise.all([curQ, listVersions(db, docId, o)]);
  return page && { ...page, items: page.items.map((r) => ({ ...r, isCurrent: r.id === curId })) };
}

// ── Chunks & Image Assets ──

export type NewChunk = Omit<
  typeof kc.$inferInsert,
  'id' | 'baseId' | 'documentId' | 'versionId' | 'folderId' | 'createdAt' | 'updatedAt'
>;
type InsertChunksInput = {
  baseId: string;
  documentId: string;
  versionId: string;
  folderId: string | null;
  chunks: NewChunk[];
};

export async function insertChunks(db: DbHandle, { chunks: list, ...scope }: InsertChunksInput): Promise<void> {
  if (!list.length) return;
  const rows = list.map((c) => ({ id: newId('knowledgeChunk'), ...scope, ...c }));
  await C.insertBatched(db, kc, rows);
}

const insertDocChunks = (
  tx: Transaction,
  doc: Pick<DocRow, 'baseId' | 'folderId'>,
  docId: string,
  versionId: string,
  list: NewChunk[],
) => insertChunks(tx, { baseId: doc.baseId, documentId: docId, versionId, folderId: doc.folderId, chunks: list });

export const replaceChunks = (db: Database, i: InsertChunksInput & { jobId: string; isAborted: () => boolean }) =>
  db.transaction(async (tx) => {
    const { baseId, documentId: docId, versionId: verId, jobId, isAborted } = i;
    const doc = await docs.lock(tx, docId, eq(kd.baseId, baseId));
    const ver = await versions.lock(tx, verId, eq(kdv.documentId, docId));
    const bound = ver?.metadata.faqImport === undefined ? ver?.metadata.indexingJobId : ver.metadata.faqImportJobId;
    const badDraft = !doc || doc.currentVersionId === verId || ver?.metadata.publication !== 'draft' || bound !== jobId;
    conflict(badDraft, '只能替换本任务绑定的未发布草稿分块');
    const jobWhere = [
      eq(kj.id, jobId),
      eq(kj.type, 'ingest'),
      eq(kj.baseId, baseId),
      eq(kj.documentId, docId),
      eq(kj.status, 'running'),
    ];
    const job = await C.forShare(tx, kj, ...jobWhere);
    const p = job?.payload;
    const badJob = p?.type !== 'ingest' || p.publish !== 'draft' || p.documentId !== docId || p.versionId !== verId;
    conflict(badJob || isAborted(), '草稿索引任务已失效或取消');
    await tx.delete(kc).where(eq(kc.versionId, verId));
    await insertChunks(tx, i);
    conflict(isAborted(), '草稿索引任务已取消');
  });

export async function readVersionText(db: Database, verId: string, maxChars: number) {
  const where = [eq(kc.versionId, verId), eq(kc.enabled, true)];
  const parts = await C.pluck(db, kc, kc.content, { where, orderBy: [asc(kc.ordinal), asc(kc.id)] });
  return parts
    .map((c) => c.trim())
    .filter(Boolean)
    .join('\n\n')
    .slice(0, maxChars);
}

export const listChunks = (db: Database, verId: string, o?: KB.PageOptions) =>
  chunks.page(db, { where: [eq(kc.versionId, verId)], column: kc.ordinal, direction: 'asc', ...KB.pageOpts(o) });

const CHUNK_OMIT = ['baseId', 'folderId', 'searchVector', 'createdAt', 'updatedAt'] as const;
const CHUNK_SUMMARY_COLS = omit(getTableColumns(kc), [...CHUNK_OMIT, 'searchText', 'embedding'] as const);
const CHUNK_SEED_OMIT = [...CHUNK_OMIT, 'id', 'documentId', 'versionId'] as const;
const chunkAsc = C.orderPair(kc.ordinal, kc.id, 'asc');

export const listChunkSummaries = (db: Database, verId: string, o?: KB.PageOptions) =>
  C.keysetPage(db, {
    table: kc,
    ...KB.pageOpts(o),
    column: kc.ordinal,
    direction: 'asc',
    where: [eq(kc.versionId, verId)],
    load: ({ where, limit }) =>
      db
        .select(CHUNK_SUMMARY_COLS)
        .from(kc)
        .where(where)
        .orderBy(...chunkAsc)
        .limit(limit),
  });

const okCursorStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && !v.includes('\u0000');
function decodeImageCursor(raw: string) {
  const p = C.decodeJsonCursor(raw);
  return p && typeof p.u === 'string' && C.isCanonicalTimestamp(p.u) && okCursorStr(p.d) && okCursorStr(p.n)
    ? { u: p.u, d: p.d, n: p.n }
    : null;
}

type ImgRow = Record<'documentId' | 'documentTitle' | 'versionId' | 'name' | 'mimeType' | 'updated_at_cursor', string> &
  Record<'page' | 'caption' | 'ocrText', string | null> & { is_anchor: boolean; updated_at: Date | string };

export async function listImageAssets(db: Database, baseId: string, f: KB.PageOptions & { q?: string } = {}) {
  const limit = KB.pageLimit(f);
  const cursor = f.cursor == null ? null : decodeImageCursor(f.cursor);
  if (f.cursor != null && !cursor) return null;
  const qWhere = f.q
    ? sql`where (img->>'name' ilike ${containsPattern(f.q)} or ct.caption ilike ${containsPattern(f.q)} or ct.ocr_text ilike ${containsPattern(f.q)})`
    : sql``;
  const baseCtes = sql`
    with docs as (
      select d.id as "documentId", d.title as "documentTitle", v.id as "versionId", v.images, d.updated_at, ${C.cursorValueSql(sql`d.updated_at`)} as updated_at_cursor
      from knowledge_documents d join knowledge_document_versions v on v.id = d.current_version_id and v.document_id = d.id
      where d.base_id = ${baseId} and d.content_kind = 'document' and ${KB.readableDocumentSql('d')} and v.images <> '[]'::jsonb
    ), chunk_text as (
      select c.version_id, c.metadata->'image'->>'name' as name,
        string_agg(c.content, E'\\n' order by c.ordinal) filter (where c.metadata->>'imageRole' = 'caption') as caption,
        string_agg(c.content, E'\\n' order by c.ordinal) filter (where c.metadata->>'imageRole' = 'ocr') as ocr_text
      from knowledge_chunks c where c.version_id in (select "versionId" from docs) and c.kind = 'image' and c.enabled and c.metadata->>'imageRole' in ('caption', 'ocr')
      group by c.version_id, c.metadata->'image'->>'name'
    ), imgs as (
      select d."documentId", d."documentTitle", d."versionId", img->>'name' as name, img->>'mimeType' as "mimeType",
        img->>'page' as page, ct.caption, ct.ocr_text as "ocrText", d.updated_at, d.updated_at_cursor
      from docs d cross join lateral jsonb_array_elements(d.images) as img
      left join chunk_text ct on ct.version_id = d."versionId" and ct.name = img->>'name' ${qWhere}
    )`;
  const rawRows = (await db.execute(
    cursor
      ? sql`${baseCtes}, anc as (select updated_at_cursor from imgs where "documentId" = ${cursor.d} and name = ${cursor.n} limit 1)
          (select false as is_anchor, x.* from imgs x join anc on (x.updated_at, x."documentId", x.name) < (anc.updated_at_cursor::timestamptz, ${cursor.d}, ${cursor.n})
           order by x.updated_at desc, x."documentId" desc, x.name desc limit ${limit + 1})
          union all select true, null, null, null, null, null, null, null, null, null, updated_at_cursor from anc
          order by is_anchor desc, updated_at desc, "documentId" desc, name desc`
      : sql`${baseCtes} select false as is_anchor, x.* from imgs x order by x.updated_at desc, x."documentId" desc, x.name desc limit ${limit + 1}`,
  )) as ImgRow[];
  if (cursor && rawRows[0]?.is_anchor !== true) return null;
  const rows = (cursor ? rawRows.slice(1) : rawRows).filter((r) => !r.is_anchor && r.documentId !== null);
  const page = rows.slice(0, limit);
  const last = rows.length > limit ? page.at(-1) : undefined;
  return {
    items: page.map(({ is_anchor: _, updated_at, updated_at_cursor: __, page: pg, ...r }) => {
      const n = pg !== null && /^-?[0-9]+$/u.test(pg) ? Number(pg) : Number.NaN;
      return { ...r, page: Number.isSafeInteger(n) ? n : null, createdAt: KB.toDate(updated_at) };
    }),
    nextCursor: last ? C.encodeJsonCursor({ u: last.updated_at_cursor, d: last.documentId, n: last.name }) : null,
  };
}

export async function countEditedChunks(db: DbHandle, verId: string) {
  const edited = await chunks.countByParent(db, verId, eq(kc.editedByUser, true));
  if (edited > 0) return edited;
  const meta = await C.val(db, kdv, kdv.metadata, eq(kdv.id, verId));
  return isRecord(meta?.manualChanges) && Object.keys(meta.manualChanges).length > 0 ? 1 : 0;
}

export const getChunk = chunks.get;

export async function patchChunkEmbeddings(
  db: DbHandle,
  updates: ReadonlyArray<{ id: string; embedding: number[] | null }>,
): Promise<void> {
  for (let off = 0; off < updates.length; off += 200) {
    const rows = updates
      .slice(off, off + 200)
      .map((u) => sql`(${u.id}, ${u.embedding ? `[${u.embedding.join(',')}]` : null})`);
    const vals = sql.join(rows, sql`, `);
    await db.execute(
      sql`update knowledge_chunks as c set embedding = v.embedding::vector, updated_at = now() from (values ${vals}) as v(id, embedding) where c.id = v.id`,
    );
  }
}

type AddChunk = Omit<
  NewChunk,
  'ordinal' | 'parentOrdinal' | 'indexRole' | 'locator' | 'pageFrom' | 'pageTo' | 'editedByUser'
>;
type ChunkPatch = C.PatchOf<Pick<ChunkRow, 'content' | 'heading' | 'searchText' | 'embedding' | 'enabled'>>;
type ChunkMutation =
  | { type: 'add'; chunk: AddChunk }
  | { type: 'update'; chunkId: string; patch: ChunkPatch }
  | { type: 'delete'; chunkId: string };

const MANUAL_CHUNK = { pageFrom: null, pageTo: null, locator: null, editedByUser: true } as const;
const ADD_CHUNK_DEF = { ...MANUAL_CHUNK, indexRole: 'leaf' as const, parentOrdinal: null };

function mutateChunkSeeds(existing: ChunkRow[], m: ChunkMutation) {
  const target =
    m.type === 'add'
      ? null
      : (existing.find((c) => c.id === m.chunkId) ?? fail('NOT_FOUND', '分块不存在或不属于当前版本'));
  const kept = m.type === 'delete' ? existing.filter((c) => c !== target) : existing;
  const ordMap = new Map(kept.map((c, idx) => [c.ordinal, idx]));
  const newChunks: NewChunk[] = kept.map((c, ordinal) => {
    const pOrd = c.parentOrdinal === null ? null : (ordMap.get(c.parentOrdinal) ?? null);
    const base: NewChunk = { ...omit(c, CHUNK_SEED_OMIT), ordinal, parentOrdinal: pOrd };
    if (m.type !== 'update' || c !== target) return base;
    const p = m.patch;
    const content = p.content !== undefined && p.content !== c.content ? p.content : undefined;
    const changed = content !== undefined || (p.heading !== undefined && p.heading !== c.heading);
    const { image: _, imageRole: __, ...meta } = c.metadata;
    const textPatch =
      content === undefined
        ? {}
        : {
            content,
            searchText: p.searchText ?? content,
            embedding: p.embedding ?? null,
            tokenCount: Math.ceil(content.length / 2),
          };
    const editPatch = changed ? { ...MANUAL_CHUNK, metadata: { ...meta, originalChunkId: c.id } } : {};
    return { ...base, ...C.patchFields({ heading: p.heading, enabled: p.enabled }), ...textPatch, ...editPatch };
  });
  if (m.type === 'add') {
    const { metadata = {}, enabled = true } = m.chunk;
    newChunks.push({ ...ADD_CHUNK_DEF, ...m.chunk, ordinal: newChunks.length, metadata, enabled });
  }
  const editedOrd =
    m.type === 'add' ? newChunks.length - 1 : m.type === 'update' && target ? kept.indexOf(target) : null;
  const textEdit = m.type === 'update' && (m.patch.content !== undefined || m.patch.heading !== undefined);
  const change = m.type === 'delete' ? 'deleted' : m.type === 'add' ? 'added' : textEdit ? 'edited' : 'enabled';
  return { newChunks, editedOrd, change };
}

export const editDocumentChunks = (
  db: Database,
  i: {
    documentId: string;
    expectedVersionId: string;
    mutation: ChunkMutation;
    preparedVersion: Omit<CreateVersionInput, 'documentId' | 'origin' | 'parentVersionId'> & { id: string };
    audit?: AuditEntry;
  },
) =>
  db.transaction(async (tx) => {
    const { documentId: id, expectedVersionId: expId, mutation, preparedVersion: pv, audit } = i;
    const doc = (await docs.lock(tx, id)) ?? fail('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
    stale(!doc.currentVersionId || doc.currentVersionId !== expId, DOCUMENT_VERSION_STALE_MESSAGE);
    const parentMeta = await C.val(tx, kdv, kdv.metadata, eq(kdv.id, expId));
    const { newChunks, editedOrd, change } = mutateChunkSeeds(await chunks.listByParent(tx, expId), mutation);
    const audio = parentMeta?.audio ?? pv.metadata?.audio;
    const prevMc = isRecord(pv.metadata?.manualChanges) ? pv.metadata.manualChanges : {};
    const manualChanges = { ...prevMc, [mutation.type === 'add' ? 'added' : mutation.chunkId]: change };
    const metadata = { ...pv.metadata, ...(isRecord(audio) && { audio: { ...audio, segments: [] } }), manualChanges };
    const ver = await createVersion(tx, { ...pv, documentId: id, origin: 'manual', parentVersionId: expId, metadata });
    await insertDocChunks(tx, doc, doc.id, ver.id, newChunks);
    const document = requireDoc(await docs.update(tx, doc.id, { currentVersionId: ver.id, updatedAt: new Date() }));
    const chunk =
      editedOrd === null ? null : await C.getOne(tx, kc, eq(kc.versionId, ver.id), eq(kc.ordinal, editedOrd));
    await KB.markWikiStaleByDocumentsTx(tx, [doc.id]);
    await KB.auditInTx(tx, audit, doc.id);
    return { document, chunk };
  });

// ── FAQ Import ──

const FAQ_MAX = 500;
const sameIdSet = (a: Iterable<string>, b: Set<string>) => {
  const arr = [...a];
  return arr.length === b.size && arr.every((id) => b.has(id));
};

function assertFaqBatch<T extends { documentId: string }>(items: T[], emptyMsg: string, dupMsg: string, max?: number) {
  if (!items.length) fail('INVALID_INPUT', emptyMsg);
  if (max !== undefined && items.length > max) fail('PAYLOAD_TOO_LARGE', `FAQ 导入最多 ${max} 条`);
  const ids = new Set(items.map((x) => x.documentId));
  if (ids.size !== items.length) fail('INVALID_INPUT', dupMsg);
  return ids;
}

function assertFaqReplaceSet(curIds: string[], expIds: Set<string>, total: number, retrySuffix: string) {
  conflict(total > FAQ_MAX, `旧 FAQ 超过 ${FAQ_MAX} 条，无法整批替换`);
  stale(!sameIdSet(curIds, expIds), `旧 FAQ 集合已变化，请${retrySuffix}`);
}

type FaqImportBase = { baseId: string; importBatchId: string; audit?: AuditEntry };
type FaqTxCtx = { tx: Transaction; base: typeof kb.$inferSelect; faqDocs: DocRow[]; docById: Map<string, DocRow> };

const faqTx = <T>(
  db: Database,
  base: FaqImportBase,
  inactiveMsg: string,
  fn: (ctx: FaqTxCtx) => Promise<T>,
  afterBase?: () => void,
) =>
  db.transaction(async (tx) => {
    const row =
      (await C.forShare(tx, kb, eq(kb.id, base.baseId))) ?? fail('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
    conflict(row.status !== 'active', inactiveMsg);
    afterBase?.();
    const faqDocs = await tx
      .select()
      .from(kd)
      .where(and(eq(kd.baseId, base.baseId), eq(kd.contentKind, 'faq')))
      .orderBy(asc(kd.id))
      .for('update');
    const res = await fn({ tx, base: row, faqDocs, docById: new Map(faqDocs.map((d) => [d.id, d])) });
    await KB.auditInTx(tx, base.audit, base.baseId);
    return res;
  });

type FaqStateRow = Omit<KnowledgeFaqImportState, 'updatedAt'> & { updatedAt: Date | string };
async function loadFaqStatesTx(tx: Transaction, baseId: string, excludeBatchId?: string) {
  const excl = excludeBatchId
    ? sql`and coalesce(v.metadata -> 'faqImport' ->> 'batchId', '') <> ${excludeBatchId}`
    : sql``;
  const rows = (await tx.execute(sql`
    select d.id as "documentId", d.current_version_id as "currentVersionId",
      (select v.id from knowledge_document_versions v
       where v.document_id = d.id and v.metadata ->> 'publication' = 'draft' ${excl}
       order by v.version desc limit 1) as "latestDraftVersionId",
      d.updated_at as "updatedAt"
    from knowledge_documents d where d.base_id = ${baseId} and d.content_kind = 'faq' order by d.id`)) as FaqStateRow[];
  const list = rows.map((r) => ({ ...r, updatedAt: new Date(r.updatedAt).toISOString() }));
  return { list, byId: new Map(list.map((s) => [s.documentId, s])) };
}

const sameFaqState = (a: KnowledgeFaqImportState, b?: KnowledgeFaqImportState) =>
  b?.currentVersionId === a.currentVersionId &&
  b.latestDraftVersionId === a.latestDraftVersionId &&
  Date.parse(b.updatedAt) === Date.parse(a.updatedAt);

const assertFaqStatesMatch = (
  exp: KnowledgeFaqImportState[],
  byId: Map<string, KnowledgeFaqImportState>,
  msg: string,
  skip?: Set<string>,
) =>
  stale(
    exp.some((s) => !skip?.has(s.documentId) && !sameFaqState(s, byId.get(s.documentId))),
    msg,
  );

export type FaqImportDraftInput = {
  operation: 'add' | 'merge';
  documentId: string;
  faq: KnowledgeFaq;
  enabled: boolean;
  version: Omit<
    CreateVersionInput,
    'documentId' | 'origin' | 'parentVersionId' | 'metadata' | 'faq' | 'embeddingProfileId'
  > & { id: string };
  title?: string;
  folderId?: string | null;
};

export const saveFaqImportDrafts = (
  db: Database,
  i: FaqImportBase & {
    mode: KnowledgeFaqImportMode;
    expectedState: KnowledgeFaqImportState[];
    drafts: FaqImportDraftInput[];
  },
) =>
  faqTx(
    db,
    i,
    '知识库已禁用，启用后再编辑 FAQ',
    async ({ tx, base, docById: existById }) => {
      const { list: snap, byId: snapById } = await loadFaqStatesTx(tx, i.baseId);
      const addIds = new Set(i.drafts.filter((d) => d.operation === 'add').map((d) => d.documentId));
      assertFaqStatesMatch(i.expectedState, snapById, 'FAQ 已变化，请重新读取后再导入', addIds);
      let replaceTargets: KnowledgeFaqImportState[] | undefined;
      if (i.mode === 'replace') {
        const expIds = new Set(i.expectedState.map((s) => s.documentId).filter((id) => !addIds.has(id)));
        const snapIds = snap.map((s) => s.documentId);
        assertFaqReplaceSet(snapIds, expIds, snap.length, '重新读取后再导入');
        replaceTargets = snap;
      }
      const docDef = { baseId: i.baseId, sourceType: 'manual' as const, contentKind: 'faq' as const };
      const addRows = [];
      for (const d of i.drafts) {
        const [ex, isAdd] = [existById.get(d.documentId), d.operation === 'add'];
        stale(isAdd ? Boolean(ex) : !ex, isAdd ? 'FAQ 已存在，请刷新后重试' : 'FAQ 不存在或已删除');
        if (!isAdd) continue;
        const [id, folderId, title] = [
          d.documentId,
          d.folderId ?? null,
          KB.clampDocumentTitle(d.title ?? d.faq.question),
        ];
        const { mimeType, sizeBytes, originalFilename } = d.version;
        addRows.push({ ...docDef, id, folderId, title, mimeType, sizeBytes, metadata: { originalFilename } });
      }
      if (addRows.length) await C.insertBatched(tx, kd, addRows);
      const baseMeta = { batchId: i.importBatchId, mode: i.mode, ...(replaceTargets && { replaceTargets }) };
      const jobDef = { type: 'ingest' as const, baseId: i.baseId, sourceId: null };
      const verDef = { origin: 'faq' as const, embeddingProfileId: base.embeddingProfileId };
      const items: Array<{ documentId: string; expectedVersionId: string | null; jobId: string }> = [];
      for (const d of i.drafts) {
        const { documentId, faq, version: ver } = d;
        const expectedVersionId = existById.get(documentId)?.currentVersionId ?? null;
        const parentVersionId =
          d.operation === 'merge' ? (snapById.get(documentId)?.latestDraftVersionId ?? expectedVersionId) : null;
        const payload = { type: 'ingest' as const, documentId, publish: 'draft' as const, versionId: ver.id };
        const job = await createJob(tx, { ...jobDef, documentId, payload });
        const faqImport: KnowledgeFaqImportMetadata = { ...baseMeta, enabled: d.enabled, expectedVersionId };
        const metadata = { publication: 'draft', faqImport, faqImportJobId: job.id };
        await createVersion(tx, { ...ver, ...verDef, documentId, parentVersionId, faq, metadata });
        items.push({ documentId, expectedVersionId, jobId: job.id });
      }
      return { items };
    },
    () => assertFaqBatch(i.drafts, '导入批次没有可写入的 FAQ', '导入批次存在重复 FAQ 文档', FAQ_MAX),
  );

type FaqPublishCheck = { id: string; hasChunks: boolean } & Record<
  'jobStatus' | 'latestBatchId' | 'latestDraftId',
  string | null
>;

export const publishFaqImport = (
  db: Database,
  i: FaqImportBase & { items: Array<{ documentId: string; versionId: string; expectedVersionId: string | null }> },
) => {
  const itemIds = assertFaqBatch(i.items, '没有可发布的 FAQ', '批发布存在重复 FAQ 文档');
  return faqTx(db, i, '知识库已停用，不能发布 FAQ 批次', async ({ tx, base, faqDocs, docById }) => {
    const verIds = i.items.map((x) => x.versionId);
    const verById = await versions.byIds(tx, verIds);
    const covRows = await tx.execute<{ documentId: string }>(sql`
      select distinct v.document_id as "documentId" from knowledge_document_versions v join knowledge_documents d on d.id = v.document_id
      where d.base_id = ${i.baseId} and d.content_kind = 'faq' and v.metadata -> 'faqImport' ->> 'batchId' = ${i.importBatchId} and v.id is distinct from d.current_version_id`);
    const covIds = covRows.map((r) => r.documentId);
    stale(!sameIdSet(covIds, itemIds), '导入批次不完整或已发布，请刷新后重试');
    const checkRows = (await tx.execute(sql`
      select v.id,
        (select j.status from knowledge_jobs j where j.base_id = ${i.baseId} and j.document_id = v.document_id and j.type = 'ingest' and j.payload ->> 'versionId' = v.id order by j.created_at desc, j.id desc limit 1) as "jobStatus",
        exists (select 1 from knowledge_chunks c where c.version_id = v.id) as "hasChunks",
        (select x.id from knowledge_document_versions x where x.document_id = v.document_id and x.metadata -> 'faqImport' ->> 'batchId' = ${i.importBatchId} order by x.version desc limit 1) as "latestBatchId",
        (select x.id from knowledge_document_versions x where x.document_id = v.document_id and x.metadata ->> 'publication' = 'draft' and x.id is distinct from d.current_version_id order by x.version desc limit 1) as "latestDraftId"
      from knowledge_document_versions v join knowledge_documents d on d.id = v.document_id where v.id in (${sqlIn(verIds)})`)) as FaqPublishCheck[];
    const checks = new Map(checkRows.map((r) => [r.id, r]));
    let mode: KnowledgeFaqImportMode | null = null;
    let replaceTargets: KnowledgeFaqImportState[] | undefined;
    const ready = i.items.map((item) => {
      const [doc, ver] = [docById.get(item.documentId), verById.get(item.versionId)];
      if (!doc || !ver || ver.documentId !== item.documentId) fail('NOT_FOUND', 'FAQ 草稿版本不存在或不属于该文档');
      conflict(ver.embeddingProfileId !== base.embeddingProfileId, 'FAQ 草稿与知识库 embedding 模型不一致，请重新导入');
      const parsed = knowledgeFaqImportMetadataSchema.safeParse(ver.metadata.faqImport);
      if (!parsed.success || parsed.data.batchId !== i.importBatchId) fail('CONFLICT', 'FAQ 版本不属于该导入批次');
      const meta = parsed.data;
      stale(meta.expectedVersionId !== item.expectedVersionId, 'FAQ 保存时的线上版本已变化，请刷新后重试');
      mode ??= meta.mode;
      conflict(mode !== meta.mode, '同一批次不能混用 append 与 replace');
      replaceTargets ??= meta.replaceTargets;
      const st = checks.get(ver.id);
      conflict(st?.jobStatus !== 'succeeded', 'FAQ 草稿索引尚未完成');
      conflict(!st?.hasChunks, 'FAQ 草稿索引尚未就绪');
      stale(doc.currentVersionId !== item.expectedVersionId, 'FAQ 线上版本已变化，请刷新后重试');
      stale(st?.latestBatchId !== ver.id, 'FAQ 批次存在更新的草稿，请刷新后重试');
      stale(st?.latestDraftId !== ver.id, 'FAQ 草稿已被更新的草稿取代，请刷新后重试');
      return { item, doc, ver, meta };
    });
    let delIds: string[] = [];
    if (mode === 'replace') {
      const rt = replaceTargets ?? fail('CONFLICT', '替换批次缺少旧 FAQ 快照');
      const targetIds = new Set(rt.map((s) => s.documentId));
      const curOldIds = faqDocs.filter((d) => targetIds.has(d.id) || !itemIds.has(d.id)).map((d) => d.id);
      assertFaqReplaceSet(curOldIds, targetIds, rt.length, '刷新后重试');
      assertFaqStatesMatch(
        rt,
        (await loadFaqStatesTx(tx, i.baseId, i.importBatchId)).byId,
        '旧 FAQ 已变化，请刷新后重试',
      );
      delIds = [...targetIds].filter((id) => !itemIds.has(id));
    }
    await setDraftPubTx(tx, 'published', inArray(kdv.id, verIds));
    await setDraftPubTx(tx, 'superseded', inArray(kdv.documentId, [...itemIds]), notInArray(kdv.id, verIds));
    const now = new Date();
    const published: DocRow[] = [];
    for (const { item, doc, ver, meta } of ready) {
      const on = !(doc.status === 'disabled' && doc.disabledReason === 'manual') && meta.enabled;
      const st = on ? READY_CLEAR : DISABLED_MANUAL;
      const set = { currentVersionId: item.versionId, contentHash: ver.blobSha256, ...st, updatedAt: now };
      published.push((await docs.update(tx, item.documentId, set)) ?? fail('NOT_FOUND', 'FAQ 不存在，可能已被删除'));
    }
    await KB.markWikiStaleByDocumentsTx(tx, [...published.map((r) => r.id), ...delIds]);
    if (delIds.length) await tx.delete(kd).where(inArray(kd.id, delIds));
    return published;
  });
};
