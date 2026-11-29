import { decodeCursor, encodeCursor } from '@agentport/shared';
import { and, eq, getTableColumns, inArray, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import * as s from '../../schema.js';
import { writeAuditInTx } from '../audit.js';
import * as c from '../crud.js';
import { ilikeContains } from '../like.js';
import { cursorValueSql, keysetQueryPage } from '../pagination.js';
import {
  clampDocumentTitle,
  disableDocumentsBySourceTx,
  type KnowledgeDocumentRow,
  type KnowledgeVersionRow,
  markWikiStaleByDocumentsTx,
  type PageOptions,
  pageLimit,
  readableDocumentSql,
} from './bases.js';
import { insertChunks, type NewChunk, upsertTags } from './chunks.js';

type DocInsert = typeof s.knowledgeDocuments.$inferInsert;

export const createDocument = (
  db: DbHandle,
  input: Pick<
    DocInsert,
    | 'baseId'
    | 'folderId'
    | 'title'
    | 'sourceType'
    | 'sourceId'
    | 'sourceUrl'
    | 'sourcePath'
    | 'mimeType'
    | 'sizeBytes'
    | 'contentKind'
    | 'disabledReason'
    | 'sourceConnectionId'
    | 'metadata'
  >,
) =>
  c.insertNew(db, s.knowledgeDocuments, 'knowledgeDocument', {
    ...input,
    title: clampDocumentTitle(input.title),
  });

export const getDocument = (db: Database, id: string) => c.getById(db, s.knowledgeDocuments, id);

export const findSourceDocument = (
  db: Database,
  baseId: string,
  sourceType: KnowledgeDocumentRow['sourceType'],
  sourceId: string,
) =>
  c.getOneWhere(
    db,
    s.knowledgeDocuments,
    and(
      eq(s.knowledgeDocuments.baseId, baseId),
      eq(s.knowledgeDocuments.sourceType, sourceType),
      eq(s.knowledgeDocuments.sourceId, sourceId),
    ),
  );

export async function getDocumentsByIds(db: Database, ids: string[]) {
  return ids.length === 0
    ? new Map<string, KnowledgeDocumentRow>()
    : c.indexBy(
        await c.listWhere(db, s.knowledgeDocuments, inArray(s.knowledgeDocuments.id, ids)),
        (row) => row.id,
      );
}

export const isDocumentReadable = (db: Database, id: string) =>
  c.existsWhere(
    db,
    s.knowledgeDocuments,
    and(eq(s.knowledgeDocuments.id, id), readableDocumentSql('knowledge_documents')),
  );

export async function sourceScopeAllowsDocumentById(db: Database, documentId: string) {
  const result = await db.execute<{ ok: boolean }>(sql`
    select ${readableDocumentSql('probe')} as ok from (
      select d.id, 'ready'::text as status, d.current_version_id, null::text as disabled_reason, d.source_connection_id, d.base_id, d.source_path
      from knowledge_documents d where d.id = ${documentId}
    ) probe
  `);
  return result[0]?.ok === true;
}

function docScopeFilters(
  filter: {
    baseId: string;
    folderId?: string | null;
    status?: KnowledgeDocumentRow['status'];
    q?: string;
  },
  ...extra: (SQL | undefined)[]
): (SQL | undefined)[] {
  const { folderId, q } = filter;
  return [
    eq(s.knowledgeDocuments.baseId, filter.baseId),
    folderId === undefined
      ? undefined
      : folderId === null
        ? isNull(s.knowledgeDocuments.folderId)
        : eq(s.knowledgeDocuments.folderId, folderId),
    c.eqIf(s.knowledgeDocuments.status, filter.status),
    q ? ilikeContains(s.knowledgeDocuments.title, q) : undefined,
    ...extra,
  ];
}

function resolveDocumentCursor(
  raw: string | null | undefined,
  sort: string,
  direction: string,
  defaultOrder: boolean,
) {
  if (raw == null) return undefined;
  const anchor = decodeCursor(raw, 3);
  if (anchor === null) return defaultOrder ? raw : null;
  return anchor[0] === sort && anchor[1] === direction ? anchor[2] : null;
}

export async function listDocuments(
  db: Database,
  filter: PageOptions & {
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
) {
  const sort = filter.sort ?? 'created';
  const direction = filter.order ?? (sort === 'title' ? 'asc' : 'desc');
  const defaultOrder = sort === 'created' && direction === 'desc';
  const cursorId = resolveDocumentCursor(filter.cursor, sort, direction, defaultOrder);
  if (cursorId === null) return null;
  const where = docScopeFilters(
    filter,
    c.eqIf(s.knowledgeDocuments.sourceConnectionId, filter.sourceConnectionId),
    c.eqIf(s.knowledgeDocuments.contentKind, filter.contentKind),
    c.when(
      filter.tag,
      () =>
        sql`exists (select 1 from ${s.knowledgeDocumentTags} dt join ${s.knowledgeTags} t on t.id = dt.tag_id where dt.document_id = ${s.knowledgeDocuments.id} and t.name = ${filter.tag})`,
    ),
  );
  const limit = pageLimit(filter);
  const page =
    sort === 'created'
      ? await keysetQueryPage(db, {
          table: s.knowledgeDocuments,
          cursor: cursorId,
          limit,
          column: s.knowledgeDocuments.createdAt,
          direction,
          where,
        })
      : await keysetQueryPage(db, {
          table: s.knowledgeDocuments,
          columns: {
            ...getTableColumns(s.knowledgeDocuments),
            cursorValue:
              sort === 'title'
                ? s.knowledgeDocuments.title
                : cursorValueSql(s.knowledgeDocuments.updatedAt),
          },
          stripCursorValue: true,
          cursor: cursorId,
          limit,
          column: sort === 'title' ? s.knowledgeDocuments.title : s.knowledgeDocuments.updatedAt,
          direction,
          cursorKind: sort === 'title' ? 'text' : 'timestamp',
          where,
        });
  if (page === null) return null;
  return {
    items: page.items,
    nextCursor:
      page.nextCursor === null || defaultOrder
        ? page.nextCursor
        : encodeCursor([sort, direction, page.nextCursor]),
  };
}

export const listFaqDocuments = (
  db: Database,
  filter: PageOptions & {
    baseId: string;
    folderId?: string | null;
    status?: KnowledgeDocumentRow['status'];
    q?: string;
    isRecommended?: boolean;
  },
) =>
  keysetQueryPage(db, {
    table: s.knowledgeDocuments,
    columns: {
      ...getTableColumns(s.knowledgeDocuments),
      cursorValue: cursorValueSql(s.knowledgeDocuments.updatedAt),
    },
    stripCursorValue: true,
    cursor: filter.cursor,
    limit: pageLimit(filter),
    column: s.knowledgeDocuments.updatedAt,
    direction: 'desc',
    cursorKind: 'timestamp',
    where: docScopeFilters(
      filter,
      eq(s.knowledgeDocuments.contentKind, 'faq'),
      c.when(
        filter.isRecommended !== undefined,
        () =>
          sql`coalesce((select v.faq ->> 'isRecommended' from knowledge_document_versions v where v.document_id = ${s.knowledgeDocuments.id} and v.faq is not null order by v.version desc limit 1), 'true') = ${String(filter.isRecommended)}`,
      ),
    ),
  });

export const updateDocument = (
  db: DbHandle,
  id: string,
  patch: Partial<
    Pick<
      DocInsert,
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
  c.updateById(db, s.knowledgeDocuments, id, {
    ...c.definedPatch({ ...patch }),
    ...(patch.title === undefined ? {} : { title: clampDocumentTitle(patch.title) }),
    updatedAt: new Date(),
  });

export const deleteDocument = (db: Database, id: string) =>
  c.deleteById(db, s.knowledgeDocuments, id);

export const getReadableDocument = (db: Database, baseId: string, documentId: string) =>
  c.getOneWhere(
    db,
    s.knowledgeDocuments,
    and(
      eq(s.knowledgeDocuments.id, documentId),
      eq(s.knowledgeDocuments.baseId, baseId),
      sql`${s.knowledgeDocuments.contentKind} <> 'wiki'`,
      readableDocumentSql('knowledge_documents'),
    ),
  );

export const setDocumentSummary = (
  db: DbHandle,
  id: string,
  patch: Pick<KnowledgeDocumentRow, 'summaryStatus' | 'summaryVersionId'> &
    Partial<Pick<KnowledgeDocumentRow, 'summary' | 'summaryGeneratedAt' | 'summaryError'>>,
  expectedVersionId?: string,
) =>
  c.updateOne(
    db,
    s.knowledgeDocuments,
    c.whereAll(
      eq(s.knowledgeDocuments.id, id),
      c.eqIf(s.knowledgeDocuments.currentVersionId, expectedVersionId),
    ),
    { ...c.definedPatch({ ...patch }), updatedAt: new Date() },
  );

export const beginDocumentSummary = (
  db: DbHandle,
  documentId: string,
  versionId: string,
  status: 'pending' | 'generating',
  expectedVersionId?: string,
) =>
  c.updateOne(
    db,
    s.knowledgeDocuments,
    c.whereAll(
      eq(s.knowledgeDocuments.id, documentId),
      c.eqIf(s.knowledgeDocuments.currentVersionId, expectedVersionId),
    ),
    {
      summaryStatus: status,
      summaryVersionId: versionId,
      summary: null,
      summaryGeneratedAt: null,
      summaryError: null,
      updatedAt: new Date(),
    },
  );

export async function failDocumentSummary(
  db: DbHandle,
  documentId: string,
  message: string,
  expectedVersionId?: string,
) {
  await db
    .update(s.knowledgeDocuments)
    .set({
      summaryStatus: 'failed',
      summaryVersionId: sql`coalesce(${s.knowledgeDocuments.summaryVersionId}, ${s.knowledgeDocuments.currentVersionId})`,
      summary: null,
      summaryGeneratedAt: null,
      summaryError: message,
      updatedAt: new Date(),
    })
    .where(
      c.whereAll(
        eq(s.knowledgeDocuments.id, documentId),
        inArray(s.knowledgeDocuments.summaryStatus, ['pending', 'generating']),
        c.eqIf(s.knowledgeDocuments.summaryVersionId, expectedVersionId),
      ),
    );
}

export async function settleProcessingDocument(db: Database, documentId: string) {
  const baseWhere = [
    eq(s.knowledgeDocuments.id, documentId),
    eq(s.knowledgeDocuments.status, 'processing'),
    isNull(s.knowledgeDocuments.disabledReason),
  ];
  await db
    .update(s.knowledgeDocuments)
    .set({ status: 'failed', updatedAt: new Date() })
    .where(and(...baseWhere, isNull(s.knowledgeDocuments.currentVersionId)));
  await db
    .update(s.knowledgeDocuments)
    .set({ status: 'ready', updatedAt: new Date() })
    .where(and(...baseWhere, isNotNull(s.knowledgeDocuments.currentVersionId)));
}

export const disableDocumentsBySource = (db: Database, sourceId: string) =>
  db.transaction(async (tx) => {
    const rows = await disableDocumentsBySourceTx(tx, sourceId);
    await markWikiStaleByDocumentsTx(
      tx,
      rows.map((row) => row.id),
    );
    return rows;
  });

export const copyDocumentSnapshot = (
  db: Database,
  input: {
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
) =>
  db.transaction(async (tx) => {
    await tx.insert(s.knowledgeDocuments).values({
      id: input.newDocumentId,
      baseId: input.baseId,
      folderId: input.folderId,
      title: input.title,
      sourceType: 'manual',
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      status: input.status,
      contentKind: input.contentKind,
      disabledReason: input.disabledReason,
      currentVersionId: input.newVersionId,
      contentHash: input.sourceVersion.blobSha256,
      metadata: { originalFilename: input.sourceVersion.originalFilename },
    });
    await tx.insert(s.knowledgeDocumentVersions).values({
      ...input.sourceVersion,
      id: input.newVersionId,
      documentId: input.newDocumentId,
      version: 1,
      markdownSha256: input.markdownSha256,
      sourceRevision: null,
      origin: 'manual',
      parentVersionId: null,
    });
    await insertChunks(tx, {
      baseId: input.baseId,
      documentId: input.newDocumentId,
      versionId: input.newVersionId,
      folderId: input.folderId,
      chunks: input.chunks,
    });
    if (input.tags.length > 0) {
      const rows = await upsertTags(tx, input.baseId, input.tags);
      await tx
        .insert(s.knowledgeDocumentTags)
        .values(rows.map((tag) => ({ documentId: input.newDocumentId, tagId: tag.id })));
    }
    await writeAuditInTx(tx, {
      actor: input.audit.actor,
      action: 'knowledge.document.copied',
      target: input.newDocumentId,
      input: { baseId: input.baseId, sourceDocumentId: input.sourceDocumentId },
      status: 'ok',
      ...c.definedPatch({ requestId: input.audit.requestId }),
    });
  });
