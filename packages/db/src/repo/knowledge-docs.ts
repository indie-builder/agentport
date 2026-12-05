import {
  AppError,
  DOCUMENT_VERSION_STALE_MESSAGE,
  KNOWLEDGE_BASE_NOT_FOUND_MESSAGE,
  KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE,
} from '@agentport/core';
import {
  decodeCursor,
  encodeCursor,
  type KnowledgeFaq,
  type KnowledgeFaqImportMetadata,
  type KnowledgeFaqImportMode,
  type KnowledgeFaqImportState,
  type KnowledgeLocator,
  knowledgeBaseSettingsSchema,
  knowledgeFaqImportMetadataSchema,
  knowledgeJobPayloadSchema,
} from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import { assertKnowledgeDocumentQuota } from './governance.js';
import {
  clampDocumentTitle,
  disableDocumentsBySourceTx,
  INSERT_CHUNK,
  type KnowledgeBaseRow,
  type KnowledgeChunkRow,
  type KnowledgeDocumentRow,
  type KnowledgeVersionRow,
  type KnowledgeWikiPageRow,
  type KnowledgeWikiVersionRow,
  lockWikiSourceScope,
  markWikiStaleByDocument,
  markWikiStaleByDocumentsTx,
  type Page,
  type PageOptions,
  pageLimit,
  readableDocumentSql,
  type SourceReadSnapshot,
  sourceScopeAllowsDocument,
  sourceSnapshotMatchesTx,
  upsertTags,
  usableSourceChunks,
} from './knowledge-bases.js';
import { createJob } from './knowledge-sync.js';
import { containsPattern } from './like.js';
import { writeAuditInTx } from './ops.js';
import { upsertManagedServer } from './servers.js';

const {
  knowledgeBases: kb,
  knowledgeChunks: kc,
  knowledgeDocuments: kd,
  knowledgeDocumentTags: kdt,
  knowledgeDocumentVersions: kdv,
  knowledgeFolders: kf,
  knowledgeJobs: kj,
  knowledgeSources: ks,
  knowledgeTags: kt,
  knowledgeWikiPages: kwp,
  knowledgeWikiSources: kws,
  knowledgeWikiVersions: kwv,
} = S;

// ── Documents ──

export const createDocument = (
  db: DbHandle,
  i: Omit<
    typeof kd.$inferInsert,
    | 'id'
    | 'status'
    | 'currentVersionId'
    | 'contentHash'
    | 'lastSyncedAt'
    | 'createdAt'
    | 'updatedAt'
  >,
) =>
  C.insertOne(db, kd, { id: newId('knowledgeDocument'), ...i, title: clampDocumentTitle(i.title) });

export const getDocument = (db: Database, id: string) => C.getById(db, kd, id);
export const findSourceDocument = (
  db: Database,
  baseId: string,
  sourceType: KnowledgeDocumentRow['sourceType'],
  sourceId: string,
) =>
  C.getOne(db, kd, eq(kd.baseId, baseId), eq(kd.sourceType, sourceType), eq(kd.sourceId, sourceId));
export const getDocumentsByIds = (db: Database, ids: string[]) => C.byIdMap(db, kd, ids);
export const isDocumentReadable = (db: Database, id: string) =>
  C.existsWhere(db, kd, eq(kd.id, id), readableDocumentSql('knowledge_documents'));

export async function sourceScopeAllowsDocumentById(db: Database, id: string) {
  const [r] = await db.execute<{ ok: boolean }>(sql`
    select ${readableDocumentSql('probe')} as ok from (
      select d.id, 'ready'::text as status, d.current_version_id, null::text as disabled_reason,
             d.source_connection_id, d.base_id, d.source_path from knowledge_documents d where d.id = ${id}
    ) probe
  `);
  return r?.ok === true;
}

const folderFilter = (folderId: string | null | undefined) =>
  folderId === undefined
    ? undefined
    : folderId === null
      ? isNull(kd.folderId)
      : eq(kd.folderId, folderId);

export async function listDocuments(
  db: Database,
  f: PageOptions & {
    baseId: string;
    folderId?: string | null;
    tag?: string;
    status?: KnowledgeDocumentRow['status'];
    sourceConnectionId?: string;
    contentKind?: KnowledgeDocumentRow['contentKind'];
    q?: string;
    sort?: 'updated' | 'created' | 'title';
    order?: 'asc' | 'desc';
  },
): Promise<Page<KnowledgeDocumentRow> | null> {
  const sort = f.sort ?? 'created';
  const dir = f.order ?? (sort === 'title' ? 'asc' : 'desc');
  const col = sort === 'updated' ? kd.updatedAt : sort === 'title' ? kd.title : kd.createdAt;
  const ord = dir === 'asc' ? asc : desc;
  const defOrd = sort === 'created' && dir === 'desc';
  const anc = f.cursor == null ? null : decodeCursor(f.cursor, 3);
  const cursorId =
    f.cursor == null
      ? undefined
      : anc === null
        ? defOrd
          ? f.cursor
          : null
        : anc[0] === sort && anc[1] === dir
          ? anc[2]
          : null;
  if (cursorId === null) return null;
  const page = await C.keysetPage(db, {
    table: kd,
    cursor: cursorId,
    limit: pageLimit(f),
    column: col,
    direction: dir,
    ...(sort === 'updated' || sort === 'title'
      ? {
          valueCursor: (r: { cursorValue: string }) => r.cursorValue,
          cursorKind: sort === 'updated' ? ('timestamp' as const) : ('text' as const),
        }
      : {}),
    where: [
      eq(kd.baseId, f.baseId),
      folderFilter(f.folderId),
      C.optEq(kd.status, f.status),
      C.optEq(kd.sourceConnectionId, f.sourceConnectionId),
      C.optEq(kd.contentKind, f.contentKind),
      f.q ? sql`${kd.title} ilike ${containsPattern(f.q)}` : undefined,
      f.tag
        ? sql`exists (select 1 from ${kdt} dt join ${kt} t on t.id = dt.tag_id where dt.document_id = ${kd.id} and t.name = ${f.tag})`
        : undefined,
    ],
    load: ({ where, limit }: C.LoadArgs) =>
      db
        .select({
          ...getTableColumns(kd),
          cursorValue: sort === 'title' ? kd.title : C.cursorValueSql(kd.updatedAt),
        })
        .from(kd)
        .where(where)
        .orderBy(ord(col), ord(kd.id))
        .limit(limit),
  });
  if (!page) return null;
  return {
    items: page.items.map(({ cursorValue: _, ...r }) => r),
    nextCursor:
      page.nextCursor === null
        ? null
        : defOrd
          ? page.nextCursor
          : encodeCursor([sort, dir, page.nextCursor]),
  };
}

export async function listFaqDocuments(
  db: Database,
  f: PageOptions & {
    baseId: string;
    folderId?: string | null;
    status?: KnowledgeDocumentRow['status'];
    q?: string;
    isRecommended?: boolean;
  },
): Promise<Page<KnowledgeDocumentRow> | null> {
  const page = await C.keysetPage(db, {
    table: kd,
    cursor: f.cursor,
    limit: pageLimit(f),
    column: kd.updatedAt,
    direction: 'desc',
    valueCursor: (r: { cursorValue: string }) => r.cursorValue,
    cursorKind: 'timestamp',
    where: [
      eq(kd.baseId, f.baseId),
      eq(kd.contentKind, 'faq'),
      folderFilter(f.folderId),
      C.optEq(kd.status, f.status),
      f.q ? sql`${kd.title} ilike ${containsPattern(f.q)}` : undefined,
      f.isRecommended === undefined
        ? undefined
        : sql`coalesce((select v.faq ->> 'isRecommended' from knowledge_document_versions v where v.document_id = ${kd.id} and v.faq is not null order by v.version desc limit 1), 'true') = ${String(f.isRecommended)}`,
    ],
    load: ({ where, limit }: C.LoadArgs) =>
      db
        .select({ ...getTableColumns(kd), cursorValue: C.cursorValueSql(kd.updatedAt) })
        .from(kd)
        .where(where)
        .orderBy(desc(kd.updatedAt), desc(kd.id))
        .limit(limit),
  });
  return page
    ? { items: page.items.map(({ cursorValue: _, ...r }) => r), nextCursor: page.nextCursor }
    : null;
}

export const updateDocument = (
  db: DbHandle,
  id: string,
  patch: C.PatchOf<
    Pick<
      KnowledgeDocumentRow,
      | 'title'
      | 'folderId'
      | 'status'
      | 'disabledReason'
      | 'sourceConnectionId'
      | 'metadata'
      | 'contentHash'
      | 'lastSyncedAt'
      | 'currentVersionId'
    >
  >,
) =>
  C.updateById(
    db,
    kd,
    id,
    C.patchFields(
      {
        ...patch,
        ...(patch.title === undefined ? {} : { title: clampDocumentTitle(patch.title) }),
      },
      { updatedAt: new Date() },
    ),
  );

export const setDocumentSummary = (
  db: DbHandle,
  id: string,
  patch: {
    summaryStatus: KnowledgeDocumentRow['summaryStatus'];
    summaryVersionId: string | null;
    summary?: string | null | undefined;
    summaryGeneratedAt?: Date | null | undefined;
    summaryError?: string | null | undefined;
  },
  expectedVersionId?: string,
) =>
  C.updateById(
    db,
    kd,
    id,
    C.patchFields(patch, { updatedAt: new Date() }),
    C.optEq(kd.currentVersionId, expectedVersionId),
  );

export const beginDocumentSummary = (
  db: DbHandle,
  docId: string,
  versionId: string,
  status: 'pending' | 'generating',
  expectedVersionId?: string,
) =>
  setDocumentSummary(
    db,
    docId,
    {
      summaryStatus: status,
      summaryVersionId: versionId,
      summary: null,
      summaryGeneratedAt: null,
      summaryError: null,
    },
    expectedVersionId,
  );

export async function failDocumentSummary(
  db: DbHandle,
  docId: string,
  message: string,
  expectedVersionId?: string,
) {
  await db
    .update(kd)
    .set({
      summaryStatus: 'failed',
      summaryVersionId: sql`coalesce(${kd.summaryVersionId}, ${kd.currentVersionId})`,
      summary: null,
      summaryGeneratedAt: null,
      summaryError: message,
      updatedAt: new Date(),
    })
    .where(
      C.whereAnd(
        eq(kd.id, docId),
        inArray(kd.summaryStatus, ['pending', 'generating']),
        C.optEq(kd.summaryVersionId, expectedVersionId),
      ),
    );
}

export async function settleProcessingDocument(db: Database, docId: string) {
  const base = [eq(kd.id, docId), eq(kd.status, 'processing'), isNull(kd.disabledReason)];
  await db
    .update(kd)
    .set({ status: 'failed', updatedAt: new Date() })
    .where(and(...base, isNull(kd.currentVersionId)));
  await db
    .update(kd)
    .set({ status: 'ready', updatedAt: new Date() })
    .where(and(...base, isNotNull(kd.currentVersionId)));
}

export const deleteDocument = (db: Database, id: string) => C.deleteById(db, kd, id);
export const getReadableDocument = (db: Database, baseId: string, docId: string) =>
  C.getOne(
    db,
    kd,
    eq(kd.id, docId),
    eq(kd.baseId, baseId),
    sql`${kd.contentKind} <> 'wiki'`,
    readableDocumentSql('knowledge_documents'),
  );

export const disableDocumentsBySource = (db: Database, sourceId: string) =>
  db.transaction(async (tx) => {
    const rows = await disableDocumentsBySourceTx(tx, sourceId);
    await markWikiStaleByDocumentsTx(
      tx,
      rows.map((r) => r.id),
    );
    return rows;
  });

export async function copyDocumentSnapshot(
  db: Database,
  i: {
    newDocumentId: string;
    newVersionId: string;
    sourceDocumentId: string;
    baseId: string;
    folderId: string | null;
    title: string;
    mimeType: string;
    sizeBytes: number;
    status: KnowledgeDocumentRow['status'];
    contentKind: KnowledgeDocumentRow['contentKind'];
    disabledReason: KnowledgeDocumentRow['disabledReason'];
    markdownSha256: string;
    sourceVersion: Pick<
      KnowledgeVersionRow,
      | 'blobSha256'
      | 'originalFilename'
      | 'mimeType'
      | 'sizeBytes'
      | 'parseStatus'
      | 'pageMap'
      | 'images'
      | 'embeddingProfileId'
      | 'metadata'
      | 'faq'
    >;
    chunks: NewChunk[];
    tags: string[];
    audit: { actor: string; requestId?: string | undefined };
  },
) {
  await db.transaction(async (tx) => {
    await tx.insert(kd).values({
      id: i.newDocumentId,
      baseId: i.baseId,
      folderId: i.folderId,
      title: i.title,
      sourceType: 'manual',
      sourceId: null,
      sourceUrl: null,
      sourcePath: null,
      mimeType: i.mimeType,
      sizeBytes: i.sizeBytes,
      status: i.status,
      contentKind: i.contentKind,
      disabledReason: i.disabledReason,
      sourceConnectionId: null,
      currentVersionId: i.newVersionId,
      contentHash: i.sourceVersion.blobSha256,
      metadata: { originalFilename: i.sourceVersion.originalFilename },
      lastSyncedAt: null,
    });
    await tx.insert(kdv).values({
      ...i.sourceVersion,
      id: i.newVersionId,
      documentId: i.newDocumentId,
      version: 1,
      markdownSha256: i.markdownSha256,
      sourceRevision: null,
      origin: 'manual',
      parentVersionId: null,
    });
    await insertChunks(tx, {
      baseId: i.baseId,
      documentId: i.newDocumentId,
      versionId: i.newVersionId,
      folderId: i.folderId,
      chunks: i.chunks,
    });
    if (i.tags.length) {
      const rows = await upsertTags(tx, i.baseId, i.tags);
      await tx.insert(kdt).values(rows.map((t) => ({ documentId: i.newDocumentId, tagId: t.id })));
    }
    await writeAuditInTx(tx, {
      actor: i.audit.actor,
      action: 'knowledge.document.copied',
      target: i.newDocumentId,
      input: { baseId: i.baseId, sourceDocumentId: i.sourceDocumentId },
      status: 'ok',
      ...(i.audit.requestId === undefined ? {} : { requestId: i.audit.requestId }),
    });
  });
}

// ── Versions ──

type CreateVersionInput = Omit<typeof kdv.$inferInsert, 'id' | 'version' | 'createdAt'> & {
  id?: string;
  faq?: KnowledgeFaq | null;
};
type PublishGuard = {
  jobId: string;
  baseId: string;
  embeddingProfileId: string;
  imageProcessingJson: string;
  expectedCurrentVersionId: string | null;
  asrProfileId?: string | null | undefined;
  sourceSnapshot?: SourceReadSnapshot | undefined;
  isAborted?: (() => boolean) | undefined;
};

async function draftIndexJobAllowsVersionTx(
  tx: Transaction,
  doc: Pick<KnowledgeDocumentRow, 'id' | 'baseId'>,
  ver: Pick<
    KnowledgeVersionRow,
    'blobSha256' | 'originalFilename' | 'mimeType' | 'parentVersionId' | 'metadata'
  >,
) {
  const jobId = ver.metadata.indexingJobId;
  if (typeof jobId !== 'string' || !jobId) return false;
  const [job] = await tx
    .select(C.pickCols(kj, 'type', 'baseId', 'documentId', 'status', 'payload'))
    .from(kj)
    .where(eq(kj.id, jobId))
    .limit(1);
  if (
    job?.type !== 'ingest' ||
    job.baseId !== doc.baseId ||
    job.documentId !== doc.id ||
    job.status !== 'succeeded'
  ) {
    return false;
  }
  const p = knowledgeJobPayloadSchema.safeParse(job.payload);
  return (
    p.success &&
    p.data.type === 'ingest' &&
    p.data.documentId === doc.id &&
    p.data.publish === 'draft' &&
    p.data.input !== undefined &&
    p.data.input.blobSha256 === ver.blobSha256 &&
    p.data.input.filename === ver.originalFilename &&
    p.data.input.mimeType === ver.mimeType &&
    p.data.input.expectedCurrentVersionId === (ver.parentVersionId ?? null)
  );
}

const latestUnpublishedDraft = async (
  db: DbHandle,
  doc: { id: string; currentVersionId: string | null },
) =>
  (
    await db
      .select(C.pickCols(kdv, 'id', 'version'))
      .from(kdv)
      .where(
        C.whereAnd(
          eq(kdv.documentId, doc.id),
          sql`${kdv.metadata} ->> 'publication' = 'draft'`,
          doc.currentVersionId === null ? undefined : sql`${kdv.id} <> ${doc.currentVersionId}`,
        ),
      )
      .orderBy(desc(kdv.version))
      .limit(1)
  )[0];

export const hasUnpublishedDraft = async (
  db: DbHandle,
  doc: { id: string; sourceType: string; contentKind: string; currentVersionId: string | null },
) => (await latestUnpublishedDraft(db, doc)) !== undefined;

async function supersedeDraftsTx(tx: Transaction, docId: string, keepId: string) {
  await tx
    .update(kdv)
    .set({ metadata: sql`${kdv.metadata} || '{"publication":"superseded"}'::jsonb` })
    .where(
      and(
        eq(kdv.documentId, docId),
        sql`${kdv.metadata} ->> 'publication' = 'draft'`,
        sql`${kdv.id} <> ${keepId}`,
      ),
    );
}

export const createVersion = (db: DbHandle, { id, ...rest }: CreateVersionInput) =>
  C.insertOne(db, kdv, {
    id: id ?? newId('knowledgeVersion'),
    version: sql`(select coalesce(max(${kdv.version}), 0) + 1 from ${kdv} where ${kdv.documentId} = ${rest.documentId})`,
    ...rest,
  });

export const getVersion = (db: Database, id: string) => C.getById(db, kdv, id);
export const getVersionsByIds = (db: Database, ids: string[]) => C.byIdMap(db, kdv, ids);

type ActRes =
  | { ok: true; document: KnowledgeDocumentRow | null }
  | { ok: false; code: 'NOT_FOUND' | 'CONFLICT_STALE' | 'CONFLICT'; message: string };
const rej = (code: 'NOT_FOUND' | 'CONFLICT_STALE' | 'CONFLICT', message: string): ActRes => ({
  ok: false,
  code,
  message,
});

async function verifyWikiIndexTx(
  tx: Transaction,
  docId: string,
  verId: string,
  preview: { baseId: string; metadata: Record<string, unknown> },
): Promise<ActRes | null> {
  const [wt] = await tx
    .select(C.pickCols(kdv, 'documentId', 'metadata'))
    .from(kdv)
    .where(eq(kdv.id, verId))
    .limit(1);
  if (wt?.documentId !== docId) return rej('NOT_FOUND', '版本文档不属于该文档');
  if (wt.metadata?.publication === 'superseded') return rej('CONFLICT', '该版本已被新草稿取代');
  const { wikiPageId, wikiVersionId } = wt.metadata;
  if (typeof wikiPageId !== 'string' || typeof wikiVersionId !== 'string') {
    return rej('CONFLICT', 'Wiki 索引版本缺少关联页面信息');
  }
  if (preview.metadata.wikiPageId !== wikiPageId)
    return rej('CONFLICT', 'Wiki 索引版本与文档所属页面不一致');
  const wv = await C.getOne(tx, kwv, eq(kwv.id, wikiVersionId), eq(kwv.pageId, wikiPageId));
  if (!wv) return rej('NOT_FOUND', 'Wiki 版本不存在');
  await lockWikiSourceScope(tx, preview.baseId, wv.sourceChunkIds);
  const page = await C.forUpd(tx, kwp, eq(kwp.id, wikiPageId));
  if (
    !page ||
    page.baseId !== preview.baseId ||
    page.status !== 'published' ||
    page.currentVersionId !== wikiVersionId
  ) {
    return rej('CONFLICT', 'Wiki 页面当前已发布版本已变化');
  }
  return (await usableSourceChunks(tx, page, wv.sourceChunkIds)).unusable > 0
    ? rej('CONFLICT', 'Wiki 引用来源已失效')
    : null;
}

async function activateVersionTx(
  tx: Transaction,
  o: {
    documentId: string;
    versionId: string;
    expectedCurrentVersionId?: string | null;
    forbidUnpublishedDraft?: boolean;
    guard?: PublishGuard;
    verifyWikiIndex: boolean;
    allowDisabledDocument: boolean;
    markWikiStale: boolean;
  },
): Promise<ActRes> {
  const { documentId: docId, versionId: verId, guard } = o;
  const [preview] = await tx
    .select(C.pickCols(kd, 'sourceConnectionId', 'contentKind', 'baseId', 'metadata'))
    .from(kd)
    .where(eq(kd.id, docId))
    .limit(1);
  if (!preview) return rej('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
  if (o.verifyWikiIndex && preview.contentKind === 'wiki') {
    const fail = await verifyWikiIndexTx(tx, docId, verId, preview);
    if (fail) return fail;
  }
  if (preview.sourceConnectionId) {
    await tx
      .select({ id: ks.id })
      .from(ks)
      .where(eq(ks.id, preview.sourceConnectionId))
      .for('share');
  }
  if (guard?.sourceSnapshot) {
    if (preview.sourceConnectionId !== guard.sourceSnapshot.sourceId)
      return rej('CONFLICT', '文档来源连接与读取快照不一致');
    if (!(await sourceSnapshotMatchesTx(tx, guard.sourceSnapshot)))
      return rej('CONFLICT', '来源读取快照已失效');
  } else if (guard && preview.sourceConnectionId) return rej('CONFLICT', '缺少来源读取快照');
  const doc = await C.forUpd(tx, kd, eq(kd.id, docId));
  if (!doc) return rej('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
  if (!o.allowDisabledDocument && (doc.status === 'disabled' || doc.disabledReason !== null))
    return rej('CONFLICT', '文档已停用');
  if (guard) {
    if (
      guard.sourceSnapshot &&
      (doc.baseId !== guard.sourceSnapshot.baseId ||
        doc.sourceConnectionId !== guard.sourceSnapshot.sourceId)
    ) {
      return rej('CONFLICT', '文档来源信息与读取快照不一致');
    }
    if (guard.isAborted?.()) return rej('CONFLICT', '发布任务已取消');
    if (doc.currentVersionId !== guard.expectedCurrentVersionId)
      return rej('CONFLICT_STALE', DOCUMENT_VERSION_STALE_MESSAGE);
  }
  if (
    o.expectedCurrentVersionId !== undefined &&
    doc.currentVersionId !== o.expectedCurrentVersionId
  ) {
    return rej('CONFLICT_STALE', DOCUMENT_VERSION_STALE_MESSAGE);
  }
  if (o.forbidUnpublishedDraft && (await hasUnpublishedDraft(tx, doc)))
    return rej('CONFLICT', '存在未发布的草稿');
  const [ver] = await tx
    .select(
      C.pickCols(
        kdv,
        'documentId',
        'version',
        'embeddingProfileId',
        'metadata',
        'blobSha256',
        'originalFilename',
        'mimeType',
        'parentVersionId',
      ),
    )
    .from(kdv)
    .where(eq(kdv.id, verId))
    .limit(1);
  if (ver?.documentId !== docId) return rej('NOT_FOUND', '版本文档不属于该文档');
  if (ver.metadata.publication === 'superseded') return rej('CONFLICT', '该版本已被新草稿取代');
  if (ver.metadata.publication === 'draft') {
    const ld = await latestUnpublishedDraft(tx, doc);
    if (ld && ver.version < ld.version)
      return rej('CONFLICT_STALE', '存在更新的草稿，请先发布或放弃后再切换');
  }
  if (ver.metadata.faqImport !== undefined && ver.metadata.publication !== 'published') {
    return rej('CONFLICT', '该 FAQ 草稿尚未正式批发布，不能逐条上线');
  }
  if (
    ver.metadata.publication === 'draft' &&
    ver.metadata.faqImport === undefined &&
    !(await draftIndexJobAllowsVersionTx(tx, doc, ver))
  ) {
    return rej('CONFLICT', '草稿缺少本版本已成功的索引任务，不能发布');
  }
  const [base] = await tx
    .select(C.pickCols(kb, 'status', 'embeddingProfileId', 'asrProfileId', 'settings'))
    .from(kb)
    .where(eq(kb.id, doc.baseId))
    .limit(1);
  if (!base || base.embeddingProfileId !== ver.embeddingProfileId) {
    return rej('CONFLICT', '版本来自不同的 embedding 模型空间，请重建后再回退');
  }
  if (!(await sourceScopeAllowsDocument(tx, doc)))
    return rej('CONFLICT', '来源权限已失效，不能切换到该版本');
  if (guard) {
    if (guard.asrProfileId !== undefined && (base.asrProfileId ?? null) !== guard.asrProfileId)
      return rej('CONFLICT', 'ASR 配置已变化');
    if (doc.baseId !== guard.baseId) return rej('CONFLICT', '文档所属知识库不匹配');
    if ((await C.val(tx, kj, kj.status, eq(kj.id, guard.jobId))) !== 'running')
      return rej('CONFLICT', '索引任务未处于运行状态');
    if (base.status !== 'active' || base.embeddingProfileId !== guard.embeddingProfileId) {
      return rej('CONFLICT', '知识库状态或 embedding 配置已变化');
    }
    if (
      JSON.stringify(knowledgeBaseSettingsSchema.parse(base.settings).imageProcessing) !==
      guard.imageProcessingJson
    ) {
      return rej('CONFLICT', '知识库图片处理配置已变化');
    }
    if (guard.isAborted?.()) return rej('CONFLICT', '发布任务已取消');
  }
  await tx
    .update(kdv)
    .set({ metadata: sql`${kdv.metadata} || '{"publication":"published"}'::jsonb` })
    .where(and(eq(kdv.id, verId), sql`${kdv.metadata} ->> 'publication' = 'draft'`));
  if (ver.metadata.publication === 'draft') await supersedeDraftsTx(tx, docId, verId);
  const row = await C.updateById(tx, kd, docId, {
    currentVersionId: verId,
    contentHash: ver.blobSha256,
    ...(o.allowDisabledDocument && doc.status === 'disabled' ? {} : { status: 'ready' as const }),
    updatedAt: new Date(),
  });
  if (row && o.markWikiStale && doc.currentVersionId !== verId)
    await markWikiStaleByDocumentsTx(tx, [docId]);
  return { ok: true, document: row };
}

export async function setCurrentVersion(
  db: DbHandle,
  documentId: string,
  versionId: string,
  guard?: PublishGuard,
  options?: { expectedCurrentVersionId: string | null; forbidUnpublishedDraft?: boolean },
) {
  const res = await db.transaction((tx) =>
    activateVersionTx(tx, {
      documentId,
      versionId,
      ...(options !== undefined
        ? { expectedCurrentVersionId: options.expectedCurrentVersionId }
        : {}),
      ...(options?.forbidUnpublishedDraft !== undefined
        ? { forbidUnpublishedDraft: options.forbidUnpublishedDraft }
        : {}),
      ...(guard !== undefined ? { guard } : {}),
      verifyWikiIndex: true,
      allowDisabledDocument: false,
      markWikiStale: false,
    }),
  );
  return res.ok ? res.document : null;
}

export async function activateDocumentVersion(
  db: Database,
  i: { documentId: string; versionId: string; expectedVersionId: string | null },
) {
  const res = await db.transaction((tx) =>
    activateVersionTx(tx, {
      documentId: i.documentId,
      versionId: i.versionId,
      expectedCurrentVersionId: i.expectedVersionId,
      verifyWikiIndex: false,
      allowDisabledDocument: true,
      markWikiStale: true,
    }),
  );
  if (!res.ok) throw new AppError(res.code, res.message);
  if (!res.document) throw new Error('knowledge document update returned no row');
  return res.document;
}

export const listVersions = (db: Database, docId: string, o: PageOptions = {}) =>
  C.listKeyset(db, kdv, {
    where: [eq(kdv.documentId, docId)],
    cursor: o.cursor,
    limit: pageLimit(o),
  });

export async function listDocumentVersions(db: Database, docId: string, o: PageOptions = {}) {
  const [curId, page] = await Promise.all([
    C.val(db, kd, kd.currentVersionId, eq(kd.id, docId)),
    listVersions(db, docId, o),
  ]);
  return page
    ? {
        items: page.items.map((r) => ({ ...r, isCurrent: r.id === curId })),
        nextCursor: page.nextCursor,
      }
    : null;
}

// ── Chunks & Image Assets ──

export type NewChunk = {
  ordinal: number;
  parentOrdinal?: number | null | undefined;
  indexRole?: KnowledgeChunkRow['indexRole'] | undefined;
  kind: KnowledgeChunkRow['kind'];
  heading: string | null;
  content: string;
  searchText: string;
  embedding: number[] | null;
  pageFrom: number | null;
  pageTo: number | null;
  locator?: KnowledgeLocator | null | undefined;
  enabled?: boolean | undefined;
  editedByUser?: boolean | undefined;
  tokenCount: number;
  metadata?: Record<string, unknown> | undefined;
};

export async function insertChunks(
  db: DbHandle,
  i: {
    baseId: string;
    documentId: string;
    versionId: string;
    folderId: string | null;
    chunks: NewChunk[];
  },
) {
  if (!i.chunks.length) return [];
  const rows = i.chunks.map((c) => ({
    id: newId('knowledgeChunk'),
    baseId: i.baseId,
    documentId: i.documentId,
    versionId: i.versionId,
    folderId: i.folderId,
    ...c,
  }));
  const out: KnowledgeChunkRow[] = [];
  for (let off = 0; off < rows.length; off += INSERT_CHUNK) {
    out.push(
      ...(await db
        .insert(kc)
        .values(rows.slice(off, off + INSERT_CHUNK))
        .returning()),
    );
  }
  return out;
}

export const replaceChunks = (
  db: Database,
  i: Parameters<typeof insertChunks>[1] & { jobId: string; isAborted: () => boolean },
) =>
  db.transaction(async (tx) => {
    const doc = await C.forUpd(tx, kd, eq(kd.id, i.documentId), eq(kd.baseId, i.baseId));
    const ver = await C.forUpd(tx, kdv, eq(kdv.id, i.versionId), eq(kdv.documentId, i.documentId));
    if (
      !doc ||
      doc.currentVersionId === i.versionId ||
      ver?.metadata.publication !== 'draft' ||
      (ver.metadata.faqImport === undefined
        ? ver.metadata.indexingJobId
        : ver.metadata.faqImportJobId) !== i.jobId
    ) {
      throw new AppError('CONFLICT', '只能替换本任务绑定的未发布草稿分块');
    }
    const job = await C.forShare(
      tx,
      kj,
      eq(kj.id, i.jobId),
      eq(kj.type, 'ingest'),
      eq(kj.baseId, i.baseId),
      eq(kj.documentId, i.documentId),
      eq(kj.status, 'running'),
    );
    if (
      job?.payload.type !== 'ingest' ||
      job.payload.publish !== 'draft' ||
      job.payload.documentId !== i.documentId ||
      job.payload.versionId !== i.versionId ||
      i.isAborted()
    ) {
      throw new AppError('CONFLICT', '草稿索引任务已失效或取消');
    }
    await tx.delete(kc).where(eq(kc.versionId, i.versionId));
    const inserted = await insertChunks(tx, i);
    if (i.isAborted()) throw new AppError('CONFLICT', '草稿索引任务已取消');
    return inserted;
  });

export async function readVersionText(db: Database, versionId: string, maxChars: number) {
  const parts = await C.pluck(db, kc, kc.content, {
    where: [eq(kc.versionId, versionId), eq(kc.enabled, true)],
    orderBy: [asc(kc.ordinal), asc(kc.id)],
  });
  const text = parts
    .map((c) => c.trim())
    .filter(Boolean)
    .join('\n\n');
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

export const listChunks = (db: Database, verId: string, o: PageOptions = {}) =>
  C.listKeyset(db, kc, {
    where: [eq(kc.versionId, verId)],
    column: kc.ordinal,
    direction: 'asc',
    cursor: o.cursor,
    limit: pageLimit(o),
  });

export const listChunkSummaries = (db: Database, verId: string, o: PageOptions = {}) =>
  C.keysetPage(db, {
    table: kc,
    cursor: o.cursor,
    limit: pageLimit(o),
    column: kc.ordinal,
    direction: 'asc',
    where: [eq(kc.versionId, verId)],
    load: ({ where, limit }) =>
      db
        .select(
          C.pickCols(
            kc,
            'id',
            'documentId',
            'versionId',
            'ordinal',
            'parentOrdinal',
            'indexRole',
            'kind',
            'heading',
            'content',
            'enabled',
            'editedByUser',
            'pageFrom',
            'pageTo',
            'locator',
            'tokenCount',
            'metadata',
          ),
        )
        .from(kc)
        .where(where)
        .orderBy(asc(kc.ordinal), asc(kc.id))
        .limit(limit),
  });

function decodeImageCursor(raw: string): { u: string; d: string; n: string } | null {
  const p = C.decodeJsonCursor(raw);
  if (!p) return null;
  const { u, d, n } = p;
  if (
    typeof u !== 'string' ||
    !C.isCanonicalTimestamp(u) ||
    typeof d !== 'string' ||
    !d ||
    d.includes('\u0000') ||
    typeof n !== 'string' ||
    !n ||
    n.includes('\u0000')
  ) {
    return null;
  }
  return { u, d, n };
}

export async function listImageAssets(
  db: Database,
  baseId: string,
  f: PageOptions & { q?: string } = {},
) {
  const limit = pageLimit(f);
  const cursor = f.cursor == null ? null : decodeImageCursor(f.cursor);
  if (f.cursor != null && cursor === null) return null;
  const qFilter = f.q
    ? sql`and (x.name ilike ${containsPattern(f.q)} or x.caption ilike ${containsPattern(f.q)} or x.ocr_text ilike ${containsPattern(f.q)})`
    : sql``;
  const imgChunk = (role: string) =>
    sql`(select string_agg(c.content, E'\\n' order by c.ordinal) from knowledge_chunks c where c.version_id = v.id and c.kind = 'image' and c.enabled and c.metadata->'image'->>'name' = img->>'name' and c.metadata->>'imageRole' = ${role})`;
  const images = sql`(
    select d.id as document_id, d.title as document_title, v.id as version_id,
      img->>'name' as name, img->>'mimeType' as mime_type, img->>'page' as page,
      ${imgChunk('caption')} as caption, ${imgChunk('ocr')} as ocr_text,
      d.updated_at as updated_at, ${C.cursorValueSql(sql`d.updated_at`)} as updated_at_cursor
    from knowledge_documents d
    join knowledge_document_versions v on v.id = d.current_version_id and v.document_id = d.id
    cross join lateral jsonb_array_elements(v.images) as img
    where d.base_id = ${baseId} and d.content_kind = 'document' and ${readableDocumentSql('d')}
  ) x`;
  let bound = sql`true`;
  if (cursor) {
    const [anc] = (await db.execute(sql`
      select x.updated_at_cursor from ${images} where x.document_id = ${cursor.d} and x.name = ${cursor.n} ${qFilter} limit 1
    `)) as { updated_at_cursor: string }[];
    if (!anc) return null;
    bound = sql`(x.updated_at, x.document_id, x.name) < (${anc.updated_at_cursor}::timestamptz, ${cursor.d}, ${cursor.n})`;
  }
  const rows = (await db.execute(sql`
    select * from ${images} where ${bound} ${qFilter}
    order by x.updated_at desc, x.document_id desc, x.name desc limit ${limit + 1}
  `)) as Array<{
    document_id: string;
    document_title: string;
    version_id: string;
    name: string;
    mime_type: string;
    page: string | null;
    caption: string | null;
    ocr_text: string | null;
    updated_at: Date | string;
    updated_at_cursor: string;
  }>;
  const page = rows.slice(0, limit);
  const last = rows.length > limit ? page.at(-1) : undefined;
  return {
    items: page.map((r) => ({
      documentId: r.document_id,
      documentTitle: r.document_title,
      versionId: r.version_id,
      name: r.name,
      mimeType: r.mime_type,
      page:
        r.page !== null && /^-?[0-9]+$/u.test(r.page) && Number.isSafeInteger(Number(r.page))
          ? Number(r.page)
          : null,
      caption: r.caption,
      ocrText: r.ocr_text,
      createdAt: r.updated_at instanceof Date ? r.updated_at : new Date(r.updated_at),
    })),
    nextCursor: last
      ? C.encodeJsonCursor({ u: last.updated_at_cursor, d: last.document_id, n: last.name })
      : null,
  };
}

export async function countEditedChunks(db: DbHandle, verId: string) {
  const edited = await C.countWhere(db, kc, eq(kc.versionId, verId), eq(kc.editedByUser, true));
  if (edited > 0) return edited;
  const meta = await C.val(db, kdv, kdv.metadata, eq(kdv.id, verId));
  const ch = meta?.manualChanges;
  return ch !== null && typeof ch === 'object' && Object.keys(ch).length > 0 ? 1 : 0;
}

export const getChunk = (db: Database, id: string) => C.getById(db, kc, id);
export const patchChunk = (
  db: Database,
  id: string,
  patch: C.PatchOf<
    Pick<
      KnowledgeChunkRow,
      'content' | 'heading' | 'searchText' | 'embedding' | 'enabled' | 'editedByUser'
    >
  >,
) => C.updateById(db, kc, id, C.patchFields(patch, { updatedAt: new Date() }));

export type EditDocumentChunksInput = {
  documentId: string;
  expectedVersionId: string;
  mutation:
    | {
        type: 'add';
        chunk: Omit<
          NewChunk,
          | 'ordinal'
          | 'parentOrdinal'
          | 'indexRole'
          | 'locator'
          | 'pageFrom'
          | 'pageTo'
          | 'editedByUser'
        >;
      }
    | {
        type: 'update';
        chunkId: string;
        patch: {
          content?: string;
          heading?: string | null;
          searchText?: string;
          embedding?: number[] | null;
          enabled?: boolean;
        };
      }
    | { type: 'delete'; chunkId: string };
  preparedVersion: Omit<CreateVersionInput, 'documentId' | 'origin' | 'parentVersionId'> & {
    id: string;
  };
};

export async function editDocumentChunks(db: Database, i: EditDocumentChunksInput) {
  const res = await db.transaction(async (tx) => {
    const doc = await C.forUpd(tx, kd, eq(kd.id, i.documentId));
    if (!doc) throw new AppError('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
    if (!doc.currentVersionId || doc.currentVersionId !== i.expectedVersionId) {
      throw new AppError('CONFLICT_STALE', DOCUMENT_VERSION_STALE_MESSAGE);
    }
    const parentMeta = await C.val(tx, kdv, kdv.metadata, eq(kdv.id, i.expectedVersionId));
    const chunks = await C.listRows(tx, kc, {
      where: [eq(kc.versionId, i.expectedVersionId)],
      orderBy: [asc(kc.ordinal), asc(kc.id)],
    });
    const targetId = i.mutation.type === 'add' ? null : i.mutation.chunkId;
    const target = targetId === null ? null : (chunks.find((c) => c.id === targetId) ?? null);
    if (targetId !== null && !target) throw new AppError('NOT_FOUND', '分块不存在或不属于当前版本');

    const seeds: Array<
      Omit<NewChunk, 'ordinal' | 'parentOrdinal'> & {
        sourceOrdinal: number;
        originalParentOrdinal: number | null;
      }
    > = chunks
      .filter((c) => i.mutation.type !== 'delete' || c.id !== targetId)
      .map((c) => ({
        sourceOrdinal: c.ordinal,
        originalParentOrdinal: c.parentOrdinal,
        ...C.pickCols(
          c,
          'indexRole',
          'kind',
          'heading',
          'content',
          'searchText',
          'embedding',
          'pageFrom',
          'pageTo',
          'locator',
          'enabled',
          'editedByUser',
          'tokenCount',
          'metadata',
        ),
      }));
    let editedOrd: number | null = null;
    if (i.mutation.type === 'update' && target) {
      const p = i.mutation.patch;
      const cChg = p.content !== undefined && p.content !== target.content;
      const hChg = p.heading !== undefined && p.heading !== target.heading;
      const seed = seeds.find((e) => e.sourceOrdinal === target.ordinal);
      if (seed) {
        if (p.heading !== undefined) seed.heading = p.heading;
        if (cChg) {
          const content = p.content ?? target.content;
          seed.content = content;
          seed.searchText = p.searchText ?? content;
          seed.embedding = p.embedding ?? null;
          seed.tokenCount = Math.ceil(content.length / 2);
        }
        if (cChg || hChg) {
          seed.pageFrom = null;
          seed.pageTo = null;
          seed.locator = null;
          seed.editedByUser = true;
          const { image: _, imageRole: __, ...meta } = target.metadata;
          seed.metadata = { ...meta, originalChunkId: target.id };
        }
        if (p.enabled !== undefined) seed.enabled = p.enabled;
        editedOrd = seeds.indexOf(seed);
      }
    } else if (i.mutation.type === 'add') {
      seeds.push({
        sourceOrdinal: Number.MAX_SAFE_INTEGER,
        originalParentOrdinal: null,
        indexRole: 'leaf',
        ...i.mutation.chunk,
        pageFrom: null,
        pageTo: null,
        locator: null,
        editedByUser: true,
        metadata: i.mutation.chunk.metadata ?? {},
        enabled: i.mutation.chunk.enabled ?? true,
      });
      editedOrd = seeds.length - 1;
    }

    const ordMap = new Map(seeds.map((s, idx) => [s.sourceOrdinal, idx] as const));
    const newChunks: NewChunk[] = seeds.map(
      ({ sourceOrdinal: _, originalParentOrdinal, ...s }, idx) => ({
        ...s,
        ordinal: idx,
        parentOrdinal:
          originalParentOrdinal === null ? null : (ordMap.get(originalParentOrdinal) ?? null),
        enabled: s.enabled ?? true,
      }),
    );
    const change =
      i.mutation.type === 'delete'
        ? 'deleted'
        : i.mutation.type === 'add'
          ? 'added'
          : i.mutation.patch.content !== undefined || i.mutation.patch.heading !== undefined
            ? 'edited'
            : 'enabled';
    const audio = parentMeta?.audio ?? i.preparedVersion.metadata?.audio;
    const baseMeta =
      audio !== null && typeof audio === 'object' && !Array.isArray(audio)
        ? {
            ...i.preparedVersion.metadata,
            audio: { ...(audio as Record<string, unknown>), segments: [] },
          }
        : i.preparedVersion.metadata;
    const prevCh = baseMeta?.manualChanges;
    const changes =
      prevCh !== null && typeof prevCh === 'object' && !Array.isArray(prevCh)
        ? { ...(prevCh as Record<string, unknown>) }
        : {};
    changes[i.mutation.type === 'add' ? 'added' : i.mutation.chunkId] = change;
    const ver = await createVersion(tx, {
      ...i.preparedVersion,
      documentId: i.documentId,
      origin: 'manual',
      parentVersionId: i.expectedVersionId,
      metadata: { ...baseMeta, manualChanges: changes },
    });
    const inserted = await insertChunks(tx, {
      baseId: doc.baseId,
      documentId: doc.id,
      versionId: ver.id,
      folderId: doc.folderId,
      chunks: newChunks,
    });
    const updated = await C.updateById(tx, kd, doc.id, {
      currentVersionId: ver.id,
      updatedAt: new Date(),
    });
    if (!updated) throw new Error('knowledge document update returned no row');
    return { document: updated, chunk: editedOrd === null ? null : (inserted[editedOrd] ?? null) };
  });
  await markWikiStaleByDocument(db, i.documentId);
  return res;
}

// ── FAQ Import ──

const FAQ_MAX = 500;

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
  i: {
    baseId: string;
    importBatchId: string;
    mode: KnowledgeFaqImportMode;
    expectedState: KnowledgeFaqImportState[];
    drafts: FaqImportDraftInput[];
  },
) =>
  db.transaction(async (tx) => {
    const base = await C.getById(tx, kb, i.baseId);
    if (!base) throw new AppError('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
    if (!i.drafts.length) throw new AppError('INVALID_INPUT', '导入批次没有可写入的 FAQ');
    if (i.drafts.length > FAQ_MAX)
      throw new AppError('PAYLOAD_TOO_LARGE', `FAQ 导入最多 ${FAQ_MAX} 条`);
    if (new Set(i.drafts.map((d) => d.documentId)).size !== i.drafts.length) {
      throw new AppError('INVALID_INPUT', '导入批次存在重复 FAQ 文档');
    }
    const existDocs = await tx
      .select()
      .from(kd)
      .where(and(eq(kd.baseId, i.baseId), eq(kd.contentKind, 'faq')))
      .orderBy(asc(kd.id))
      .for('update');
    const existById = new Map(existDocs.map((d) => [d.id, d]));
    const snap: KnowledgeFaqImportState[] = (
      await tx.execute<{
        documentId: string;
        currentVersionId: string | null;
        latestDraftVersionId: string | null;
        updatedAt: Date | string;
      }>(sql`
        select d.id as "documentId", d.current_version_id as "currentVersionId",
          (select v.id from knowledge_document_versions v where v.document_id = d.id and v.metadata ->> 'publication' = 'draft' order by v.version desc limit 1) as "latestDraftVersionId",
          d.updated_at as "updatedAt"
        from knowledge_documents d where d.base_id = ${i.baseId} and d.content_kind = 'faq' order by d.id
      `)
    ).map((r) => ({
      documentId: r.documentId,
      currentVersionId: r.currentVersionId,
      latestDraftVersionId: r.latestDraftVersionId,
      updatedAt: new Date(r.updatedAt).toISOString(),
    }));
    const snapById = new Map(snap.map((s) => [s.documentId, s]));
    const addIds = new Set(i.drafts.filter((d) => d.operation === 'add').map((d) => d.documentId));
    for (const s of i.expectedState) {
      if (addIds.has(s.documentId)) continue;
      const cur = snapById.get(s.documentId);
      if (
        !cur ||
        cur.currentVersionId !== s.currentVersionId ||
        cur.latestDraftVersionId !== s.latestDraftVersionId ||
        new Date(cur.updatedAt).getTime() !== new Date(s.updatedAt).getTime()
      ) {
        throw new AppError('CONFLICT_STALE', 'FAQ 已变化，请重新读取后再导入');
      }
    }
    let replaceTargets: KnowledgeFaqImportState[] | undefined;
    if (i.mode === 'replace') {
      if (snap.length > FAQ_MAX)
        throw new AppError('CONFLICT', `旧 FAQ 超过 ${FAQ_MAX} 条，无法整批替换`);
      const expIds = new Set(
        i.expectedState.map((s) => s.documentId).filter((id) => !addIds.has(id)),
      );
      if (expIds.size !== snap.length || snap.some((s) => !expIds.has(s.documentId))) {
        throw new AppError('CONFLICT_STALE', '旧 FAQ 集合已变化，请重新读取后再导入');
      }
      replaceTargets = snap;
    }
    const items: Array<{ documentId: string; expectedVersionId: string | null; jobId: string }> =
      [];
    for (const d of i.drafts) {
      const ex = existById.get(d.documentId);
      let parentVersionId: string | null = null;
      if (d.operation === 'add') {
        if (ex) throw new AppError('CONFLICT_STALE', 'FAQ 已存在，请刷新后重试');
        await tx.insert(kd).values({
          id: d.documentId,
          baseId: i.baseId,
          folderId: d.folderId ?? null,
          title: clampDocumentTitle(d.title ?? d.faq.question),
          sourceType: 'manual',
          sourceId: null,
          sourceUrl: null,
          sourcePath: null,
          mimeType: d.version.mimeType,
          sizeBytes: d.version.sizeBytes,
          contentKind: 'faq',
          disabledReason: null,
          sourceConnectionId: null,
          metadata: { originalFilename: d.version.originalFilename },
        });
      } else {
        if (!ex) throw new AppError('CONFLICT_STALE', 'FAQ 不存在或已删除');
        parentVersionId = snapById.get(d.documentId)?.latestDraftVersionId ?? ex.currentVersionId;
      }
      const job = await createJob(tx, {
        type: 'ingest',
        baseId: i.baseId,
        documentId: d.documentId,
        sourceId: null,
        payload: {
          type: 'ingest',
          documentId: d.documentId,
          publish: 'draft',
          versionId: d.version.id,
        },
      });
      const expectedVersionId = ex?.currentVersionId ?? null;
      const faqImport: KnowledgeFaqImportMetadata = {
        batchId: i.importBatchId,
        mode: i.mode,
        enabled: d.enabled,
        expectedVersionId,
        ...(replaceTargets ? { replaceTargets } : {}),
      };
      await createVersion(tx, {
        ...d.version,
        id: d.version.id,
        documentId: d.documentId,
        origin: 'faq',
        parentVersionId,
        metadata: { publication: 'draft', faqImport, faqImportJobId: job.id },
        faq: d.faq,
        embeddingProfileId: base.embeddingProfileId,
      });
      items.push({ documentId: d.documentId, expectedVersionId, jobId: job.id });
    }
    return { items };
  });

export const publishFaqImport = (
  db: Database,
  i: {
    baseId: string;
    importBatchId: string;
    items: Array<{ documentId: string; versionId: string; expectedVersionId: string | null }>;
  },
) =>
  db.transaction(async (tx) => {
    if (!i.items.length) throw new AppError('INVALID_INPUT', '没有可发布的 FAQ');
    const itemIds = new Set(i.items.map((x) => x.documentId));
    if (itemIds.size !== i.items.length)
      throw new AppError('INVALID_INPUT', '批发布存在重复 FAQ 文档');
    const base = await C.getById(tx, kb, i.baseId);
    if (!base) throw new AppError('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
    if (base.status !== 'active') throw new AppError('CONFLICT', '知识库已停用，不能发布 FAQ 批次');
    const docs = await tx
      .select()
      .from(kd)
      .where(and(eq(kd.baseId, i.baseId), eq(kd.contentKind, 'faq')))
      .orderBy(asc(kd.id))
      .for('update');
    const docById = new Map(docs.map((d) => [d.id, d]));
    const verById = await C.byIdMap(
      tx,
      kdv,
      i.items.map((x) => x.versionId),
    );
    const covIds = new Set(
      (
        await tx.execute<{ documentId: string }>(sql`
          select distinct v.document_id as "documentId"
          from knowledge_document_versions v join knowledge_documents d on d.id = v.document_id
          where d.base_id = ${i.baseId} and d.content_kind = 'faq'
            and v.metadata -> 'faqImport' ->> 'batchId' = ${i.importBatchId}
            and v.id is distinct from d.current_version_id
        `)
      ).map((r) => r.documentId),
    );
    if (covIds.size !== itemIds.size || [...itemIds].some((id) => !covIds.has(id))) {
      throw new AppError('CONFLICT_STALE', '导入批次不完整或已发布，请刷新后重试');
    }
    let mode: KnowledgeFaqImportMode | null = null;
    let replaceTargets: KnowledgeFaqImportState[] | undefined;
    const metaByDoc = new Map<string, KnowledgeFaqImportMetadata>();
    for (const item of i.items) {
      const doc = docById.get(item.documentId);
      const ver = verById.get(item.versionId);
      if (!doc || !ver || ver.documentId !== item.documentId)
        throw new AppError('NOT_FOUND', 'FAQ 草稿版本不存在或不属于该文档');
      if (ver.embeddingProfileId !== base.embeddingProfileId) {
        throw new AppError('CONFLICT', 'FAQ 草稿与知识库 embedding 模型不一致，请重新导入');
      }
      const parsed = knowledgeFaqImportMetadataSchema.safeParse(
        (ver.metadata as Record<string, unknown>).faqImport,
      );
      if (!parsed.success || parsed.data.batchId !== i.importBatchId)
        throw new AppError('CONFLICT', 'FAQ 版本不属于该导入批次');
      const meta = parsed.data;
      if (meta.expectedVersionId !== item.expectedVersionId)
        throw new AppError('CONFLICT_STALE', 'FAQ 保存时的线上版本已变化，请刷新后重试');
      if (mode === null) mode = meta.mode;
      if (mode !== meta.mode) throw new AppError('CONFLICT', '同一批次不能混用 append 与 replace');
      if (replaceTargets === undefined && meta.replaceTargets !== undefined)
        replaceTargets = meta.replaceTargets;
      const [job] = await tx
        .select({ status: kj.status })
        .from(kj)
        .where(
          and(
            eq(kj.baseId, i.baseId),
            eq(kj.documentId, item.documentId),
            eq(kj.type, 'ingest'),
            sql`${kj.payload} ->> 'versionId' = ${ver.id}`,
          ),
        )
        .orderBy(desc(kj.createdAt), desc(kj.id))
        .limit(1);
      if (job?.status !== 'succeeded') throw new AppError('CONFLICT', 'FAQ 草稿索引尚未完成');
      if ((await C.countWhere(tx, kc, eq(kc.versionId, ver.id))) === 0)
        throw new AppError('CONFLICT', 'FAQ 草稿索引尚未就绪');
      if (doc.currentVersionId !== item.expectedVersionId)
        throw new AppError('CONFLICT_STALE', 'FAQ 线上版本已变化，请刷新后重试');
      const [latestBatch] = await tx
        .select({ id: kdv.id })
        .from(kdv)
        .where(
          and(
            eq(kdv.documentId, item.documentId),
            sql`${kdv.metadata} -> 'faqImport' ->> 'batchId' = ${i.importBatchId}`,
          ),
        )
        .orderBy(desc(kdv.version))
        .limit(1);
      if (latestBatch?.id !== ver.id)
        throw new AppError('CONFLICT_STALE', 'FAQ 批次存在更新的草稿，请刷新后重试');
      if ((await latestUnpublishedDraft(tx, doc))?.id !== ver.id) {
        throw new AppError('CONFLICT_STALE', 'FAQ 草稿已被更新的草稿取代，请刷新后重试');
      }
      metaByDoc.set(item.documentId, meta);
    }
    if (mode === 'replace') {
      if (!replaceTargets) throw new AppError('CONFLICT', '替换批次缺少旧 FAQ 快照');
      if (replaceTargets.length > FAQ_MAX)
        throw new AppError('CONFLICT', `旧 FAQ 超过 ${FAQ_MAX} 条，无法整批替换`);
      const targetIds = new Set(replaceTargets.map((s) => s.documentId));
      const addedIds = new Set([...itemIds].filter((id) => !targetIds.has(id)));
      const curOldIds = docs.filter((d) => !addedIds.has(d.id)).map((d) => d.id);
      if (
        curOldIds.length !== replaceTargets.length ||
        curOldIds.some((id) => !targetIds.has(id))
      ) {
        throw new AppError('CONFLICT_STALE', '旧 FAQ 集合已变化，请刷新后重试');
      }
      for (const t of replaceTargets) {
        const doc = docById.get(t.documentId);
        if (!doc) throw new AppError('CONFLICT_STALE', '旧 FAQ 已删除，请刷新后重试');
        if (doc.currentVersionId !== t.currentVersionId)
          throw new AppError('CONFLICT_STALE', '旧 FAQ 线上版本已变化，请刷新后重试');
        if (new Date(doc.updatedAt).getTime() !== new Date(t.updatedAt).getTime())
          throw new AppError('CONFLICT_STALE', '旧 FAQ 已变化，请刷新后重试');
        const [latest] = await tx
          .select({ id: kdv.id })
          .from(kdv)
          .where(
            and(
              eq(kdv.documentId, t.documentId),
              sql`${kdv.metadata} ->> 'publication' = 'draft'`,
              sql`coalesce(${kdv.metadata} -> 'faqImport' ->> 'batchId', '') <> ${i.importBatchId}`,
            ),
          )
          .orderBy(desc(kdv.version))
          .limit(1);
        if ((latest?.id ?? null) !== t.latestDraftVersionId)
          throw new AppError('CONFLICT_STALE', '旧 FAQ 草稿已变化，请刷新后重试');
      }
    }
    await tx
      .update(kdv)
      .set({ metadata: sql`${kdv.metadata} || '{"publication":"published"}'::jsonb` })
      .where(
        and(
          inArray(
            kdv.id,
            i.items.map((x) => x.versionId),
          ),
          sql`${kdv.metadata} ->> 'publication' = 'draft'`,
        ),
      );
    for (const item of i.items) await supersedeDraftsTx(tx, item.documentId, item.versionId);
    const published: KnowledgeDocumentRow[] = [];
    for (const item of i.items) {
      const meta = metaByDoc.get(item.documentId);
      const ver = verById.get(item.versionId);
      if (!meta) throw new AppError('CONFLICT', 'FAQ 导入元数据缺失');
      if (!ver) throw new AppError('NOT_FOUND', 'FAQ 草稿版本不存在');
      const cur = docById.get(item.documentId);
      const enabled =
        cur?.status === 'disabled' && cur.disabledReason === 'manual' ? false : meta.enabled;
      const row = await C.updateById(tx, kd, item.documentId, {
        currentVersionId: item.versionId,
        contentHash: ver.blobSha256,
        status: enabled ? 'ready' : 'disabled',
        disabledReason: enabled ? null : 'manual',
        updatedAt: new Date(),
      });
      if (!row) throw new AppError('NOT_FOUND', 'FAQ 不存在，可能已被删除');
      published.push(row);
    }
    if (mode === 'replace' && replaceTargets) {
      const delIds = replaceTargets.map((t) => t.documentId).filter((id) => !itemIds.has(id));
      if (delIds.length) await tx.delete(kd).where(inArray(kd.id, delIds));
    }
    return published;
  });

// ── Package Import ──

type ImpDoc = Omit<
  KnowledgeDocumentRow,
  | 'baseId'
  | 'sourceConnectionId'
  | 'createdAt'
  | 'updatedAt'
  | 'summary'
  | 'summaryStatus'
  | 'summaryVersionId'
  | 'summaryGeneratedAt'
  | 'summaryError'
> & {
  tagIds: string[];
  versions: Array<
    Omit<KnowledgeVersionRow, 'documentId' | 'embeddingProfileId' | 'createdAt'> & {
      chunks: Array<
        Omit<
          KnowledgeChunkRow,
          | 'baseId'
          | 'documentId'
          | 'versionId'
          | 'folderId'
          | 'embedding'
          | 'searchVector'
          | 'createdAt'
          | 'updatedAt'
        >
      >;
    }
  >;
};

type ImpWiki = Omit<KnowledgeWikiPageRow, 'baseId' | 'createdAt' | 'updatedAt'> & {
  versions: Array<Omit<KnowledgeWikiVersionRow, 'pageId' | 'createdAt'>>;
  sources: Array<{
    documentId: string | null;
    versionId: string | null;
    chunkId: string | null;
    stale: boolean;
  }>;
};

export async function importKnowledgePackage(
  db: Database,
  i: {
    baseId: string;
    serverId: string;
    ownerBusinessId: string | null;
    base: Omit<KnowledgeBaseRow, 'id' | 'serverId' | 'ownerBusinessId' | 'createdAt' | 'updatedAt'>;
    folders: Array<{ id: string; parentId: string | null; name: string; path: string }>;
    tags: Array<{ id: string; name: string }>;
    documents: ImpDoc[];
    wikiPages: ImpWiki[];
  },
) {
  await db.transaction(async (tx) => {
    await upsertManagedServer(tx, {
      kind: 'knowledge',
      resourceId: i.baseId,
      slug: i.base.slug,
      ownerBusinessId: i.ownerBusinessId,
      serverId: i.serverId,
    });
    await tx.insert(kb).values({
      ...i.base,
      id: i.baseId,
      serverId: i.serverId,
      ownerBusinessId: i.ownerBusinessId,
    });
    await assertKnowledgeDocumentQuota(tx, i.baseId, i.documents.length);
    for (const f of [...i.folders].sort((a, b) => a.path.length - b.path.length)) {
      await tx.insert(kf).values({ ...f, baseId: i.baseId });
    }
    if (i.tags.length) await tx.insert(kt).values(i.tags.map((t) => ({ ...t, baseId: i.baseId })));
    for (const doc of i.documents) {
      const { tagIds, versions, currentVersionId, ...cols } = doc;
      await tx
        .insert(kd)
        .values({ ...cols, baseId: i.baseId, sourceConnectionId: null, currentVersionId: null });
      for (const ver of versions) {
        const { chunks, parentVersionId: _, ...vCols } = ver;
        await tx.insert(kdv).values({
          ...vCols,
          documentId: doc.id,
          parentVersionId: null,
          embeddingProfileId: i.base.embeddingProfileId,
        });
        await C.insertBatched(
          tx,
          kc,
          chunks.map((c) => ({
            ...c,
            baseId: i.baseId,
            documentId: doc.id,
            versionId: ver.id,
            folderId: doc.folderId,
            embedding: null,
          })),
          INSERT_CHUNK,
        );
      }
      for (const ver of versions) {
        if (ver.parentVersionId !== null) {
          await tx
            .update(kdv)
            .set({ parentVersionId: ver.parentVersionId })
            .where(eq(kdv.id, ver.id));
        }
      }
      if (currentVersionId !== null)
        await tx.update(kd).set({ currentVersionId }).where(eq(kd.id, doc.id));
      if (tagIds.length)
        await tx.insert(kdt).values(tagIds.map((tagId) => ({ documentId: doc.id, tagId })));
    }
    for (const page of i.wikiPages) {
      const { versions, sources, parentId: _, currentVersionId, ...pCols } = page;
      await tx
        .insert(kwp)
        .values({ ...pCols, baseId: i.baseId, parentId: null, currentVersionId: null });
      for (const v of versions) await tx.insert(kwv).values({ ...v, pageId: page.id });
      if (currentVersionId !== null)
        await tx.update(kwp).set({ currentVersionId }).where(eq(kwp.id, page.id));
      if (sources.length)
        await tx.insert(kws).values(sources.map((s) => ({ ...s, pageId: page.id })));
    }
    for (const page of i.wikiPages) {
      if (page.parentId !== null)
        await tx.update(kwp).set({ parentId: page.parentId }).where(eq(kwp.id, page.id));
    }
  });
}
