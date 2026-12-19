import { fail, KNOWLEDGE_BASE_NOT_FOUND_MESSAGE } from '@agentport/core';
import { decodeCursor, encodeCursor } from '@agentport/shared';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';

import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import { assertKnowledgeDocumentQuota } from './governance.js';
import * as KB from './knowledge-bases.js';
import { insertDocChunks, type NewChunk } from './knowledge-chunks.js';
import { type AuditEntry, type DocRow, docs, readableDocSql, type VerRow } from './knowledge-versions.js';
import { containsPattern } from './like.js';

export {
  countEditedChunks,
  editDocumentChunks,
  getChunk,
  getParentContentsByOrdinal,
  insertChunks,
  listChunks,
  listChunkSummaries,
  listImageAssets,
  patchChunkEmbeddings,
  readVersionText,
  replaceChunks,
  updateChunkQuestions,
  updateImageChunkEvidence,
} from './knowledge-chunks.js';
export type { NewChunk } from './knowledge-chunks.js';
export { publishFaqImport, saveFaqImportDrafts } from './knowledge-faq-import.js';
export type { FaqImportDraftInput } from './knowledge-faq-import.js';
export {
  activateDocumentVersion,
  createVersion,
  getVersion,
  getVersionsByIds,
  hasUnpublishedDraft,
  listDocumentVersions,
  listVersions,
  setCurrentVersion,
} from './knowledge-versions.js';

const { knowledgeDocuments: kd, knowledgeDocumentVersions: kdv } = S;

type DocFilter = KB.PageOptions & { baseId: string; folderId?: string | null; status?: DocRow['status']; q?: string };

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

export async function getDocumentChunkCounts(db: DbHandle, versionIds: string[]): Promise<Map<string, number>> {
  const uniqueIds = [...new Set(versionIds)];
  const out = new Map<string, number>(uniqueIds.map((id) => [id, 0]));
  if (!uniqueIds.length) return out;
  const rows = await db
    .select({ versionId: S.knowledgeChunks.versionId, count: sql<number>`count(*)::int` })
    .from(S.knowledgeChunks)
    .where(and(inArray(S.knowledgeChunks.versionId, uniqueIds), eq(S.knowledgeChunks.indexRole, 'leaf')))
    .groupBy(S.knowledgeChunks.versionId);
  for (const r of rows) out.set(r.versionId, Number(r.count) || 0);
  return out;
}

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
  metadataKey?: string;
  metadataValue?: string;
  sourceConnectionId?: string;
  contentKind?: DocRow['contentKind'];
  sort?: 'updated' | 'created' | 'title';
  order?: 'asc' | 'desc';
};

export async function listDocuments(db: DbHandle, f: ListDocsFilter) {
  const sort = f.sort ?? 'created';
  const dir = f.order ?? (sort === 'title' ? 'asc' : 'desc');
  const anc = f.cursor == null ? null : decodeCursor(f.cursor, 3);
  const cursor = f.cursor == null ? undefined : anc && anc[0] === sort && anc[1] === dir ? anc[2] : null;
  if (cursor === null) return null;
  const tagSql = f.tag
    ? sql`exists (select 1 from knowledge_document_tags dt join knowledge_tags t on t.id = dt.tag_id where dt.document_id = ${kd.id} and t.name = ${f.tag})`
    : undefined;
  const metaSql =
    f.metadataKey && f.metadataValue !== undefined
      ? sql`${kd.customMetadata} @> ${JSON.stringify({ [f.metadataKey]: f.metadataValue })}::text::jsonb`
      : f.metadataKey
        ? sql`${kd.customMetadata} ? ${f.metadataKey}`
        : f.metadataValue !== undefined
          ? sql`exists (select 1 from jsonb_each_text(${kd.customMetadata}) kv where kv.value = ${f.metadataValue})`
          : undefined;
  const where = [
    ...docBaseWhere(f),
    C.optEq(kd.sourceConnectionId, f.sourceConnectionId),
    C.optEq(kd.contentKind, f.contentKind),
    tagSql,
    metaSql,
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
  return { ...page, nextCursor: page.nextCursor ? encodeCursor([sort, dir, page.nextCursor]) : null };
}

export const listFaqDocuments = (db: Database, f: DocFilter & { isRecommended?: boolean }) => {
  const recSql =
    f.isRecommended === undefined
      ? undefined
      : sql`(select v.faq ->> 'isRecommended' from knowledge_document_versions v where v.document_id = ${kd.id} and v.faq is not null order by v.version desc limit 1) = ${String(f.isRecommended)}`;
  return C.listValueKeyset(db, kd, {
    column: kd.updatedAt,
    ...KB.pageOpts(f),
    where: [...docBaseWhere(f), eq(kd.contentKind, 'faq'), recSql],
  });
};

type DocPatchKeys =
  | 'title'
  | 'folderId'
  | 'status'
  | 'disabledReason'
  | 'sourceConnectionId'
  | 'metadata'
  | 'customMetadata'
  | 'contentHash';
type DocPatch = C.PatchOf<Pick<DocRow, DocPatchKeys | 'lastSyncedAt' | 'currentVersionId'>>;

export const updateDocumentCustomMetadata = (
  db: DbHandle,
  documentId: string,
  customMetadata: Record<string, string>,
  audit?: AuditEntry,
) => KB.auditedRow(db, audit, (h) => docs.update(h, documentId, { customMetadata, updatedAt: new Date() }));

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

export const copyDocumentSnapshot = (db: DbHandle, i: CopyDocInput) =>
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

export const moveDocumentsToBase = (
  db: DbHandle,
  i: {
    sourceBaseId: string;
    targetBaseId: string;
    documentIds: string[];
    targetFolderId?: string | null;
    audit?: AuditEntry;
  },
) => {
  if (i.sourceBaseId === i.targetBaseId) fail('INVALID_INPUT', '目标知识库不能与源知识库相同');
  return db.transaction(async (tx) => {
    const [targetBase] = await tx
      .select({ id: S.knowledgeBases.id })
      .from(S.knowledgeBases)
      .where(eq(S.knowledgeBases.id, i.targetBaseId))
      .limit(1)
      .for('update');
    if (!targetBase) fail('NOT_FOUND', KNOWLEDGE_BASE_NOT_FOUND_MESSAGE);
    const rows = await tx
      .select({ id: kd.id })
      .from(kd)
      .where(and(eq(kd.baseId, i.sourceBaseId), inArray(kd.id, i.documentIds)))
      .orderBy(asc(kd.id))
      .for('update');
    const movedDocumentIds = rows.map((r) => r.id);
    if (!movedDocumentIds.length) return { movedDocumentIds };
    await assertKnowledgeDocumentQuota(tx, i.targetBaseId, movedDocumentIds.length);
    const now = new Date();
    const folderId = i.targetFolderId ?? null;
    await KB.markWikiStaleByDocumentsTx(tx, movedDocumentIds);
    await tx.delete(S.knowledgeDocumentTags).where(inArray(S.knowledgeDocumentTags.documentId, movedDocumentIds));
    await tx
      .delete(S.knowledgeDocumentSourceRanges)
      .where(inArray(S.knowledgeDocumentSourceRanges.documentId, movedDocumentIds));
    await tx
      .update(kd)
      .set({ baseId: i.targetBaseId, folderId, sourceConnectionId: null, updatedAt: now })
      .where(inArray(kd.id, movedDocumentIds));
    await tx
      .update(S.knowledgeChunks)
      .set({ baseId: i.targetBaseId, folderId, updatedAt: now })
      .where(inArray(S.knowledgeChunks.documentId, movedDocumentIds));
    await KB.auditInTx(tx, i.audit, i.targetBaseId, {
      sourceBaseId: i.sourceBaseId,
      targetBaseId: i.targetBaseId,
      count: movedDocumentIds.length,
    });
    return { movedDocumentIds };
  });
};
