import { decodeCursor, encodeCursor } from '@agentport/shared';
import { and, eq, getTableColumns, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { newId } from '../../id.js';
import { knowledgeDocuments, knowledgeDocumentTags, knowledgeTags } from '../../schema.js';
import {
  deleteById,
  existsWhere,
  firstOrNull,
  getById,
  getOneWhere,
  indexBy,
  insertOne,
} from '../crud.js';
import { ilikeContains } from '../like.js';
import { cursorValueSql, keysetQueryPage } from '../pagination.js';
import { definedPatch, eqIf, when } from '../query-helpers.js';
import {
  clampDocumentTitle,
  type KnowledgeDocumentRow,
  type Page,
  type PageOptions,
  pageLimit,
  readableDocumentSql,
} from './shared.js';

export interface CreateDocumentInput {
  baseId: string;
  folderId: string | null;
  title: string;
  sourceType: KnowledgeDocumentRow['sourceType'];
  sourceId: string | null;
  sourceUrl: string | null;
  sourcePath: string | null;
  mimeType: string;
  sizeBytes: number;
  contentKind?: KnowledgeDocumentRow['contentKind'];
  disabledReason?: KnowledgeDocumentRow['disabledReason'];
  sourceConnectionId?: string | null;
  metadata?: Record<string, unknown>;
}

export async function createDocument(
  db: DbHandle,
  input: CreateDocumentInput,
): Promise<KnowledgeDocumentRow> {
  return insertOne(
    await db
      .insert(knowledgeDocuments)
      .values({ id: newId('knowledgeDocument'), ...input, title: clampDocumentTitle(input.title) })
      .returning(),
    'knowledge document',
  );
}

export function getDocument(db: Database, id: string): Promise<KnowledgeDocumentRow | null> {
  return getById(db, knowledgeDocuments, id);
}

export function findSourceDocument(
  db: Database,
  baseId: string,
  sourceType: KnowledgeDocumentRow['sourceType'],
  sourceId: string,
): Promise<KnowledgeDocumentRow | null> {
  return getOneWhere(
    db,
    knowledgeDocuments,
    and(
      eq(knowledgeDocuments.baseId, baseId),
      eq(knowledgeDocuments.sourceType, sourceType),
      eq(knowledgeDocuments.sourceId, sourceId),
    ),
  );
}

export async function getDocumentsByIds(
  db: Database,
  ids: string[],
): Promise<Map<string, KnowledgeDocumentRow>> {
  if (ids.length === 0) return new Map();
  return indexBy(
    await db.select().from(knowledgeDocuments).where(inArray(knowledgeDocuments.id, ids)),
    (row) => row.id,
  );
}

export function isDocumentReadable(db: Database, id: string): Promise<boolean> {
  return existsWhere(
    db,
    knowledgeDocuments,
    and(eq(knowledgeDocuments.id, id), readableDocumentSql('knowledge_documents')),
  );
}

export async function sourceScopeAllowsDocumentById(
  db: Database,
  documentId: string,
): Promise<boolean> {
  const result = await db.execute<{ ok: boolean }>(sql`
    select ${readableDocumentSql('probe')} as ok
    from (
      select d.id, 'ready'::text as status, d.current_version_id, null::text as disabled_reason,
             d.source_connection_id, d.base_id, d.source_path
      from knowledge_documents d where d.id = ${documentId}
    ) probe
  `);
  return result[0]?.ok === true;
}

export interface ListDocumentsFilter extends PageOptions {
  baseId: string;
  folderId?: string | null;
  tag?: string;
  status?: KnowledgeDocumentRow['status'];
  sourceConnectionId?: string;
  contentKind?: KnowledgeDocumentRow['contentKind'];
  q?: string;
  sort?: 'updated' | 'created' | 'title';
  order?: 'asc' | 'desc';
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
    eq(knowledgeDocuments.baseId, filter.baseId),
    folderId === undefined
      ? undefined
      : folderId === null
        ? isNull(knowledgeDocuments.folderId)
        : eq(knowledgeDocuments.folderId, folderId),
    eqIf(knowledgeDocuments.status, filter.status),
    q ? ilikeContains(knowledgeDocuments.title, q) : undefined,
    ...extra,
  ];
}

function resolveDocumentCursor(
  raw: string | null | undefined,
  sort: string,
  direction: string,
  defaultOrder: boolean,
): string | null | undefined {
  if (raw == null) return undefined;
  const anchor = decodeCursor(raw, 3);
  if (anchor === null) return defaultOrder ? raw : null;
  return anchor[0] === sort && anchor[1] === direction ? anchor[2] : null;
}

export async function listDocuments(
  db: Database,
  filter: ListDocumentsFilter,
): Promise<Page<KnowledgeDocumentRow> | null> {
  const sort = filter.sort ?? 'created';
  const direction = filter.order ?? (sort === 'title' ? 'asc' : 'desc');
  const defaultOrder = sort === 'created' && direction === 'desc';
  const cursorId = resolveDocumentCursor(filter.cursor, sort, direction, defaultOrder);
  if (cursorId === null) return null;

  const where = docScopeFilters(
    filter,
    eqIf(knowledgeDocuments.sourceConnectionId, filter.sourceConnectionId),
    eqIf(knowledgeDocuments.contentKind, filter.contentKind),
    when(
      filter.tag,
      () => sql`exists (
        select 1 from ${knowledgeDocumentTags} dt
        join ${knowledgeTags} t on t.id = dt.tag_id
        where dt.document_id = ${knowledgeDocuments.id} and t.name = ${filter.tag}
      )`,
    ),
  );
  const limit = pageLimit(filter);
  const page =
    sort === 'created'
      ? await keysetQueryPage(db, {
          table: knowledgeDocuments,
          cursor: cursorId,
          limit,
          column: knowledgeDocuments.createdAt,
          direction,
          where,
        })
      : await keysetQueryPage(db, {
          table: knowledgeDocuments,
          columns: {
            ...getTableColumns(knowledgeDocuments),
            cursorValue:
              sort === 'title'
                ? knowledgeDocuments.title
                : cursorValueSql(knowledgeDocuments.updatedAt),
          },
          stripCursorValue: true,
          cursor: cursorId,
          limit,
          column: sort === 'title' ? knowledgeDocuments.title : knowledgeDocuments.updatedAt,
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

export interface ListFaqDocumentsFilter extends PageOptions {
  baseId: string;
  folderId?: string | null;
  status?: KnowledgeDocumentRow['status'];
  q?: string;
  isRecommended?: boolean;
}

export function listFaqDocuments(
  db: Database,
  filter: ListFaqDocumentsFilter,
): Promise<Page<KnowledgeDocumentRow> | null> {
  return keysetQueryPage(db, {
    table: knowledgeDocuments,
    columns: {
      ...getTableColumns(knowledgeDocuments),
      cursorValue: cursorValueSql(knowledgeDocuments.updatedAt),
    },
    stripCursorValue: true,
    cursor: filter.cursor,
    limit: pageLimit(filter),
    column: knowledgeDocuments.updatedAt,
    direction: 'desc',
    cursorKind: 'timestamp',
    where: docScopeFilters(
      filter,
      eq(knowledgeDocuments.contentKind, 'faq'),
      when(
        filter.isRecommended !== undefined,
        () => sql`coalesce((
          select v.faq ->> 'isRecommended' from knowledge_document_versions v
          where v.document_id = ${knowledgeDocuments.id} and v.faq is not null
          order by v.version desc limit 1
        ), 'true') = ${String(filter.isRecommended)}`,
      ),
    ),
  });
}

export interface DocumentPatch {
  title?: string | undefined;
  folderId?: string | null | undefined;
  status?: KnowledgeDocumentRow['status'] | undefined;
  disabledReason?: KnowledgeDocumentRow['disabledReason'] | undefined;
  sourceConnectionId?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
  contentHash?: string | null | undefined;
  lastSyncedAt?: Date | null | undefined;
  currentVersionId?: string | null | undefined;
}

export async function updateDocument(
  db: DbHandle,
  id: string,
  patch: DocumentPatch,
): Promise<KnowledgeDocumentRow | null> {
  return firstOrNull(
    await db
      .update(knowledgeDocuments)
      .set({
        ...definedPatch({ ...patch }),
        ...(patch.title === undefined ? {} : { title: clampDocumentTitle(patch.title) }),
        updatedAt: new Date(),
      })
      .where(eq(knowledgeDocuments.id, id))
      .returning(),
  );
}

export function deleteDocument(db: Database, id: string): Promise<boolean> {
  return deleteById(db, knowledgeDocuments, id);
}

export function getReadableDocument(
  db: Database,
  baseId: string,
  documentId: string,
): Promise<KnowledgeDocumentRow | null> {
  return getOneWhere(
    db,
    knowledgeDocuments,
    and(
      eq(knowledgeDocuments.id, documentId),
      eq(knowledgeDocuments.baseId, baseId),
      sql`${knowledgeDocuments.contentKind} <> 'wiki'`,
      readableDocumentSql('knowledge_documents'),
    ),
  );
}
