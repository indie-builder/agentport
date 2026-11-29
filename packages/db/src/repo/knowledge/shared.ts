import {
  ADMIN_PAGE_LIMIT_MAX,
  KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS,
  PAGE_LIMIT_DEFAULT,
} from '@agentport/shared';
import { and, asc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { DbHandle, Transaction } from '../../client.js';
import {
  type knowledgeBases,
  knowledgeChunks,
  knowledgeDocuments,
  type knowledgeDocumentVersions,
  type knowledgeFolders,
  type knowledgeJobs,
  type knowledgeModelProfiles,
  knowledgeSourceRanges,
  knowledgeSources,
  type knowledgeSyncItems,
  type knowledgeSyncRuns,
  type knowledgeTags,
  knowledgeWikiPages,
  knowledgeWikiSources,
  type knowledgeWikiVersions,
} from '../../schema.js';
import { firstOrNull } from '../crud.js';
import type { CursorPage } from '../pagination.js';

export type KnowledgeBaseRow = typeof knowledgeBases.$inferSelect;
export type KnowledgeFolderRow = typeof knowledgeFolders.$inferSelect;
export type KnowledgeTagRow = typeof knowledgeTags.$inferSelect;
export type KnowledgeDocumentRow = typeof knowledgeDocuments.$inferSelect;
export type KnowledgeVersionRow = typeof knowledgeDocumentVersions.$inferSelect;
export type KnowledgeChunkRow = typeof knowledgeChunks.$inferSelect;
export type KnowledgeJobRow = typeof knowledgeJobs.$inferSelect;
export type KnowledgeSourceRow = typeof knowledgeSources.$inferSelect;
export type KnowledgeSourceRangeRow = typeof knowledgeSourceRanges.$inferSelect;
export type KnowledgeSyncRunRow = typeof knowledgeSyncRuns.$inferSelect;
export type KnowledgeSyncItemRow = typeof knowledgeSyncItems.$inferSelect;
export type KnowledgeWikiPageRow = typeof knowledgeWikiPages.$inferSelect;
export type KnowledgeWikiVersionRow = typeof knowledgeWikiVersions.$inferSelect;
export type KnowledgeModelProfileRow = typeof knowledgeModelProfiles.$inferSelect;

export type SourceRangeSnapshot = Pick<
  KnowledgeSourceRangeRow,
  'id' | 'kind' | 'externalId' | 'ref' | 'paths' | 'enabled'
>;

export type SourceReadSnapshot = {
  sourceId: string;
  baseId: string;
  type: KnowledgeSourceRow['type'];
  config: Record<string, unknown>;
  secretsEncrypted: string | null;
  ranges: SourceRangeSnapshot[];
};

export type SourceDocumentPatch = Pick<
  KnowledgeDocumentRow,
  'title' | 'sourceUrl' | 'sourcePath' | 'mimeType' | 'sizeBytes' | 'metadata'
>;

export const INSERT_CHUNK = 500;

export function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export function clampDocumentTitle(title: string): string {
  return [...title].slice(0, KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS).join('');
}

export type Page<T> = CursorPage<T>;

export interface PageOptions {
  cursor?: string | null;
  limit?: number;
}

export function pageLimit(options: PageOptions): number {
  return Math.min(Math.max(options.limit ?? PAGE_LIMIT_DEFAULT, 1), ADMIN_PAGE_LIMIT_MAX);
}

export async function lockById<TTable extends PgTable & { id: PgColumn }>(
  tx: Transaction,
  table: TTable,
  id: string,
  strength: 'update' | 'share' | 'key share' = 'update',
): Promise<TTable['$inferSelect'] | null> {
  const pgTable: PgTable = table;
  return firstOrNull(
    (await tx
      .select()
      .from(pgTable)
      .where(eq(table.id, id))
      .for(strength)) as TTable['$inferSelect'][],
  );
}

export function readableDocumentSql(alias: string): SQL {
  const d = sql.raw(alias);
  return sql`${d}.status = 'ready'
    and ${d}.current_version_id is not null
    and ${d}.disabled_reason is null
    and (${d}.source_connection_id is null or ${sourceScopeSql({
      id: sql`${d}.id`,
      baseId: sql`${d}.base_id`,
      sourceConnectionId: sql`${d}.source_connection_id`,
      sourcePath: sql`${d}.source_path`,
    })})`;
}

export function rangeCoversPathSql(sourcePath: SQL, paths: SQL = sql`r.paths`): SQL {
  return sql`(
    jsonb_array_length(${paths}) = 0
    or (
      ${sourcePath} is not null
      and exists (
        select 1 from jsonb_array_elements_text(${paths}) p
        where ${sourcePath} = p or left(${sourcePath}, char_length(p) + 1) = p || '/'
      )
    )
  )`;
}

function sourceScopeSql(document: {
  id: SQL;
  baseId: SQL;
  sourceConnectionId: SQL;
  sourcePath: SQL;
}): SQL {
  return sql`exists (
    select 1 from knowledge_sources s
    where s.id = ${document.sourceConnectionId}
      and s.base_id = ${document.baseId}
      and s.status in ('active', 'paused')
      and exists (
        select 1 from knowledge_document_source_ranges dsr
        join knowledge_source_ranges r on r.id = dsr.range_id
        where dsr.document_id = ${document.id}
          and r.source_id = s.id and r.enabled
          and ${rangeCoversPathSql(document.sourcePath)}
      )
  )`;
}

export async function sourceScopeAllowsDocument(
  db: DbHandle,
  document: KnowledgeDocumentRow,
): Promise<boolean> {
  if (document.sourceConnectionId === null) return true;
  const result = await db.execute<{ ok: boolean }>(sql`
    select ${sourceScopeSql({
      id: sql`${document.id}`,
      baseId: sql`${document.baseId}`,
      sourceConnectionId: sql`${document.sourceConnectionId}`,
      sourcePath: sql`${document.sourcePath}::text`,
    })} as ok
  `);
  return result[0]?.ok === true;
}

export function listRangeSnapshotsTx(
  tx: Transaction,
  sourceId: string,
): Promise<SourceRangeSnapshot[]> {
  return tx
    .select({
      id: knowledgeSourceRanges.id,
      kind: knowledgeSourceRanges.kind,
      externalId: knowledgeSourceRanges.externalId,
      ref: knowledgeSourceRanges.ref,
      paths: knowledgeSourceRanges.paths,
      enabled: knowledgeSourceRanges.enabled,
    })
    .from(knowledgeSourceRanges)
    .where(eq(knowledgeSourceRanges.sourceId, sourceId))
    .orderBy(asc(knowledgeSourceRanges.id));
}

export async function sourceSnapshotMatchesTx(
  tx: Transaction,
  snapshot: SourceReadSnapshot,
): Promise<boolean> {
  const [source] = await tx
    .select({ id: knowledgeSources.id })
    .from(knowledgeSources)
    .where(
      and(
        eq(knowledgeSources.id, snapshot.sourceId),
        eq(knowledgeSources.status, 'active'),
        eq(knowledgeSources.baseId, snapshot.baseId),
        eq(knowledgeSources.type, snapshot.type),
        sql`${knowledgeSources.config} = ${JSON.stringify(snapshot.config)}::jsonb`,
        sql`${knowledgeSources.secretsEncrypted} is not distinct from ${snapshot.secretsEncrypted}`,
      ),
    )
    .for('share')
    .limit(1);
  if (!source) return false;
  const ranges = await listRangeSnapshotsTx(tx, snapshot.sourceId);
  return (
    ranges.length === snapshot.ranges.length &&
    ranges.every((range, index) => {
      const expected = snapshot.ranges[index];
      return (
        expected !== undefined &&
        range.id === expected.id &&
        range.kind === expected.kind &&
        range.externalId === expected.externalId &&
        range.ref === expected.ref &&
        range.enabled === expected.enabled &&
        JSON.stringify(range.paths) === JSON.stringify(expected.paths)
      );
    })
  );
}

export async function disableDocumentsBySourceTx(
  tx: Transaction,
  sourceId: string,
): Promise<KnowledgeDocumentRow[]> {
  return tx
    .update(knowledgeDocuments)
    .set({
      status: 'disabled',
      disabledReason: sql`coalesce(${knowledgeDocuments.disabledReason}, 'source')`,
      updatedAt: new Date(),
    })
    .where(eq(knowledgeDocuments.sourceConnectionId, sourceId))
    .returning();
}

export async function usableSourceChunks(
  tx: DbHandle,
  page: KnowledgeWikiPageRow,
  chunkIds: string[],
): Promise<{
  usable: Array<{ chunkId: string; documentId: string; versionId: string }>;
  unusable: number;
}> {
  const wanted = new Set(chunkIds);
  if (wanted.size === 0) return { usable: [], unusable: 0 };
  const rows = await tx
    .select({
      chunkId: knowledgeChunks.id,
      documentId: knowledgeChunks.documentId,
      versionId: knowledgeChunks.versionId,
    })
    .from(knowledgeChunks)
    .innerJoin(knowledgeDocuments, eq(knowledgeDocuments.id, knowledgeChunks.documentId))
    .where(
      and(
        eq(knowledgeChunks.baseId, page.baseId),
        inArray(knowledgeChunks.id, [...wanted]),
        eq(knowledgeChunks.enabled, true),
        sql`${knowledgeDocuments.contentKind} <> 'wiki'`,
        readableDocumentSql('knowledge_documents'),
        eq(knowledgeChunks.versionId, knowledgeDocuments.currentVersionId),
      ),
    );
  return { usable: rows, unusable: wanted.size - rows.length };
}

export async function lockWikiSourceScope(
  tx: Transaction,
  baseId: string,
  chunkIds: string[],
): Promise<void> {
  const wanted = [...new Set(chunkIds)];
  if (wanted.length === 0) return;
  const rows = await tx
    .select({
      documentId: knowledgeChunks.documentId,
      sourceConnectionId: knowledgeDocuments.sourceConnectionId,
    })
    .from(knowledgeChunks)
    .innerJoin(knowledgeDocuments, eq(knowledgeDocuments.id, knowledgeChunks.documentId))
    .where(and(eq(knowledgeChunks.baseId, baseId), inArray(knowledgeChunks.id, wanted)));
  const sourceIds = [
    ...new Set(rows.map((r) => r.sourceConnectionId).filter((id): id is string => id != null)),
  ].sort();
  if (sourceIds.length > 0) {
    await tx
      .select({ id: knowledgeSources.id })
      .from(knowledgeSources)
      .where(inArray(knowledgeSources.id, sourceIds))
      .orderBy(asc(knowledgeSources.id))
      .for('share');
  }
  const documentIds = [...new Set(rows.map((r) => r.documentId))].sort();
  if (documentIds.length > 0) {
    await tx
      .select({ id: knowledgeDocuments.id })
      .from(knowledgeDocuments)
      .where(inArray(knowledgeDocuments.id, documentIds))
      .orderBy(asc(knowledgeDocuments.id))
      .for('share');
  }
}

export async function markWikiStaleByDocumentsTx(
  tx: Transaction,
  documentIds: string[],
): Promise<number> {
  if (documentIds.length === 0) return 0;
  const linked = await tx
    .select({ pageId: knowledgeWikiSources.pageId })
    .from(knowledgeWikiSources)
    .where(inArray(knowledgeWikiSources.documentId, documentIds));
  const pageIds = [...new Set(linked.map((row) => row.pageId))].sort();
  if (pageIds.length === 0) return 0;
  const locked = await tx
    .select({ id: knowledgeWikiPages.id, status: knowledgeWikiPages.status })
    .from(knowledgeWikiPages)
    .where(inArray(knowledgeWikiPages.id, pageIds))
    .orderBy(asc(knowledgeWikiPages.id))
    .for('update');
  await tx
    .update(knowledgeWikiSources)
    .set({ stale: true })
    .where(inArray(knowledgeWikiSources.documentId, documentIds));
  const staleIds = locked
    .filter((page) => page.status === 'published' || page.status === 'stale')
    .map((page) => page.id);
  if (staleIds.length > 0) {
    await tx
      .update(knowledgeWikiPages)
      .set({ status: 'stale', updatedAt: new Date() })
      .where(inArray(knowledgeWikiPages.id, staleIds));
  }
  return pageIds.length;
}
