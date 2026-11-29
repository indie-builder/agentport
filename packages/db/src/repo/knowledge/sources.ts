import { fail, KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE } from '@agentport/core';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import {
  knowledgeDocumentSourceRanges,
  knowledgeDocuments,
  knowledgeSourceRanges,
  knowledgeSources,
} from '../../schema.js';
import {
  firstOrNull,
  firstOrThrow,
  getById,
  indexBy,
  insertOne,
  mapGroupBy,
  replaceChildren,
} from '../crud.js';
import { keysetQueryPage } from '../pagination.js';
import { definedPatch } from '../query-helpers.js';
import {
  clampDocumentTitle,
  disableDocumentsBySourceTx,
  type KnowledgeDocumentRow,
  type KnowledgeSourceRangeRow,
  type KnowledgeSourceRow,
  listRangeSnapshotsTx,
  lockById,
  markWikiStaleByDocumentsTx,
  type Page,
  type PageOptions,
  pageLimit,
  rangeCoversPathSql,
  type SourceDocumentPatch,
  type SourceReadSnapshot,
  sourceSnapshotMatchesTx,
} from './shared.js';

export async function getSourceReadSnapshot(
  db: Database,
  sourceId: string,
): Promise<{ source: KnowledgeSourceRow; snapshot: SourceReadSnapshot } | null> {
  return db.transaction(async (tx) => {
    const source = await lockById(tx, knowledgeSources, sourceId, 'share');
    if (!source) return null;
    const { id, baseId, type, config, secretsEncrypted } = source;
    return {
      source,
      snapshot: {
        sourceId: id,
        baseId,
        type,
        config,
        secretsEncrypted,
        ranges: await listRangeSnapshotsTx(tx, sourceId),
      },
    };
  });
}

function rangeCoversSourcePath(
  range: Pick<KnowledgeSourceRangeRow, 'paths'>,
  sourcePath: string | null,
): boolean {
  if (range.paths.length === 0) return true;
  return (
    sourcePath !== null &&
    range.paths.some((p) => sourcePath === p || sourcePath.startsWith(`${p}/`))
  );
}

export interface CreateSourceInput {
  baseId: string;
  type: KnowledgeSourceRow['type'];
  name: string;
  config: Record<string, unknown>;
  secretsEncrypted: string | null;
  syncCron: string | null;
  ranges: RangeInput[];
}

export async function createSource(
  db: Database,
  input: CreateSourceInput,
): Promise<{ source: KnowledgeSourceRow; ranges: KnowledgeSourceRangeRow[] }> {
  const { ranges, ...fields } = input;
  return db.transaction(async (tx) => {
    const source = insertOne(
      await tx
        .insert(knowledgeSources)
        .values({ id: newId('knowledgeSource'), ...fields })
        .returning(),
      'knowledge source',
    );
    return { source, ranges: await replaceRangesTx(tx, source.id, ranges) };
  });
}

export function getSource(db: Database, id: string): Promise<KnowledgeSourceRow | null> {
  return getById(db, knowledgeSources, id);
}

export function listSources(
  db: Database,
  baseId: string,
  options: PageOptions = {},
): Promise<Page<KnowledgeSourceRow> | null> {
  return keysetQueryPage(db, {
    table: knowledgeSources,
    cursor: options.cursor,
    limit: pageLimit(options),
    where: [eq(knowledgeSources.baseId, baseId)],
  });
}

export interface SourcePatch {
  name?: string | undefined;
  config?: Record<string, unknown> | undefined;
  secretsEncrypted?: string | null | undefined;
  status?: KnowledgeSourceRow['status'] | undefined;
  syncCron?: string | null | undefined;
  cursor?: Record<string, unknown> | undefined;
  lastSyncAt?: Date | null | undefined;
  lastSyncStatus?: string | null | undefined;
  lastError?: string | null | undefined;
}

export async function updateSource(
  db: Database,
  id: string,
  patch: SourcePatch,
): Promise<KnowledgeSourceRow | null> {
  return firstOrNull(
    await db
      .update(knowledgeSources)
      .set({ ...definedPatch({ ...patch }), updatedAt: new Date() })
      .where(eq(knowledgeSources.id, id))
      .returning(),
  );
}

export async function deleteSource(
  db: Database,
  id: string,
  documents: 'keep' | 'delete',
): Promise<{ documents: 'keep' | 'delete'; affected: number } | null> {
  return db.transaction(async (tx) => {
    const source = await lockById(tx, knowledgeSources, id);
    if (!source) return null;
    const rows = await tx
      .select({ id: knowledgeDocuments.id })
      .from(knowledgeDocuments)
      .where(eq(knowledgeDocuments.sourceConnectionId, id))
      .orderBy(asc(knowledgeDocuments.id))
      .for('update');
    const affectedRows = documents === 'keep' ? await disableDocumentsBySourceTx(tx, id) : rows;
    const documentIds = affectedRows.map((row) => row.id);
    await markWikiStaleByDocumentsTx(tx, documentIds);
    if (documents === 'delete' && documentIds.length > 0) {
      await tx.delete(knowledgeDocuments).where(inArray(knowledgeDocuments.id, documentIds));
    }
    await tx.delete(knowledgeSources).where(eq(knowledgeSources.id, id));
    return { documents, affected: affectedRows.length };
  });
}

export interface RangeInput {
  kind: KnowledgeSourceRangeRow['kind'];
  externalId: string;
  ref: string | null;
  paths: string[];
  enabled: boolean;
}

function rangeKey(range: { kind: string; externalId: string; ref: string | null }): string {
  return `${range.kind}\u0000${range.externalId}\u0000${range.ref ?? ''}`;
}

async function replaceRangesTx(
  tx: Transaction,
  sourceId: string,
  ranges: RangeInput[],
): Promise<KnowledgeSourceRangeRow[]> {
  const existing = await tx
    .select()
    .from(knowledgeSourceRanges)
    .where(eq(knowledgeSourceRanges.sourceId, sourceId))
    .for('update');
  const byKey = indexBy(existing, rangeKey);
  const seen = new Set<string>();
  const keepIds = new Set<string>();
  const rows: KnowledgeSourceRangeRow[] = [];
  for (const range of ranges) {
    const key = rangeKey(range);
    if (seen.has(key)) fail('CONFLICT', '存在重复的来源范围');
    seen.add(key);
    const current = byKey.get(key);
    const row = current
      ? firstOrThrow(
          await tx
            .update(knowledgeSourceRanges)
            .set({ paths: range.paths, enabled: range.enabled })
            .where(eq(knowledgeSourceRanges.id, current.id))
            .returning(),
          'knowledge source range update',
        )
      : insertOne(
          await tx
            .insert(knowledgeSourceRanges)
            .values({ id: newId('knowledgeSourceRange'), sourceId, ...range })
            .returning(),
          'knowledge source range',
        );
    rows.push(row);
    keepIds.add(row.id);
  }
  const removed = existing.filter((row) => !keepIds.has(row.id)).map((row) => row.id);
  if (removed.length > 0) {
    await tx.delete(knowledgeSourceRanges).where(inArray(knowledgeSourceRanges.id, removed));
  }
  await tx.execute(sql`
    delete from knowledge_document_source_ranges dsr
    using knowledge_source_ranges r, knowledge_documents d
    where dsr.range_id = r.id and dsr.document_id = d.id and r.source_id = ${sourceId}
      and (d.source_connection_id is distinct from ${sourceId} or not (r.enabled and ${rangeCoversPathSql(sql`d.source_path`)}))
  `);
  return rows;
}

export function listRanges(db: DbHandle, sourceId: string): Promise<KnowledgeSourceRangeRow[]> {
  return db
    .select()
    .from(knowledgeSourceRanges)
    .where(eq(knowledgeSourceRanges.sourceId, sourceId))
    .orderBy(asc(knowledgeSourceRanges.id));
}

export async function listRangesBySourceIds(
  db: Database,
  sourceIds: string[],
): Promise<Map<string, KnowledgeSourceRangeRow[]>> {
  if (sourceIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(knowledgeSourceRanges)
    .where(inArray(knowledgeSourceRanges.sourceId, sourceIds))
    .orderBy(asc(knowledgeSourceRanges.sourceId), asc(knowledgeSourceRanges.id));
  return mapGroupBy(rows, (row) => row.sourceId);
}

export interface SourceScopePatch {
  name?: string | undefined;
  config?: Record<string, unknown> | undefined;
  secretsEncrypted?: string | null | undefined;
  status?: KnowledgeSourceRow['status'] | undefined;
  syncCron?: string | null | undefined;
  ranges?: RangeInput[] | undefined;
}

export interface SourceScopeResult {
  source: KnowledgeSourceRow;
  ranges: KnowledgeSourceRangeRow[];
  disabledDocumentIds: string[];
}

export async function replaceSourceScope(
  db: Database,
  sourceId: string,
  patch: SourceScopePatch,
): Promise<SourceScopeResult> {
  return db.transaction(async (tx) => {
    const current = await lockById(tx, knowledgeSources, sourceId);
    if (!current) fail('NOT_FOUND', KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE);

    const { ranges: nextRanges, ...sourcePatch } = patch;
    const source = firstOrThrow(
      await tx
        .update(knowledgeSources)
        .set({ ...definedPatch({ ...sourcePatch }), updatedAt: new Date() })
        .where(eq(knowledgeSources.id, sourceId))
        .returning(),
      'knowledge source update',
    );
    const ranges =
      nextRanges === undefined
        ? await listRanges(tx, sourceId)
        : await replaceRangesTx(tx, sourceId, nextRanges);

    const documents = await tx
      .select()
      .from(knowledgeDocuments)
      .where(eq(knowledgeDocuments.sourceConnectionId, sourceId))
      .orderBy(asc(knowledgeDocuments.id))
      .for('update');
    const covered = await tx.execute<{ id: string }>(sql`
      select distinct dsr.document_id as id
      from knowledge_document_source_ranges dsr
      join knowledge_source_ranges r on r.id = dsr.range_id
      join knowledge_documents d on d.id = dsr.document_id
      where r.source_id = ${sourceId} and d.source_connection_id = ${sourceId}
        and r.enabled and ${rangeCoversPathSql(sql`d.source_path`)}
    `);
    const coveredIds = new Set(covered.map((row) => row.id));
    const statusAllowsRead = source.status === 'active' || source.status === 'paused';
    const reason: Exclude<KnowledgeDocumentRow['disabledReason'], null> =
      source.status === 'disabled' ? 'source' : source.status === 'auth_error' ? 'remote' : 'range';
    const disabledDocumentIds: string[] = [];
    for (const document of documents) {
      if (statusAllowsRead && coveredIds.has(document.id)) continue;
      await tx
        .update(knowledgeDocuments)
        .set({
          status: 'disabled',
          disabledReason: document.disabledReason === 'manual' ? 'manual' : reason,
          updatedAt: new Date(),
        })
        .where(eq(knowledgeDocuments.id, document.id));
      disabledDocumentIds.push(document.id);
    }
    await markWikiStaleByDocumentsTx(tx, disabledDocumentIds);
    return { source, ranges, disabledDocumentIds };
  });
}

export async function setDocumentSourceRanges(
  db: Database,
  documentId: string,
  rangeIds: string[],
  snapshot: SourceReadSnapshot,
  patch: SourceDocumentPatch,
): Promise<KnowledgeDocumentRow | null> {
  const unique = [...new Set(rangeIds)];
  return db.transaction(async (tx) => {
    if (!(await sourceSnapshotMatchesTx(tx, snapshot))) return null;
    const document = await lockById(tx, knowledgeDocuments, documentId);
    if (
      !document ||
      document.baseId !== snapshot.baseId ||
      document.sourceConnectionId !== snapshot.sourceId
    ) {
      return null;
    }
    const selected = unique.map((rangeId) => {
      const range = snapshot.ranges.find((entry) => entry.id === rangeId);
      if (!range?.enabled) fail('INVALID_INPUT', '范围不属于该来源的当前快照');
      return range;
    });
    if (!selected.some((range) => rangeCoversSourcePath(range, patch.sourcePath))) {
      fail('INVALID_INPUT', '来源范围未覆盖条目路径');
    }
    const manualDisabled = document.disabledReason === 'manual';
    const row = firstOrNull(
      await tx
        .update(knowledgeDocuments)
        .set({
          ...patch,
          title: clampDocumentTitle(patch.title),
          lastSyncedAt: new Date(),
          ...(manualDisabled
            ? {}
            : {
                status: document.currentVersionId ? ('ready' as const) : ('processing' as const),
                disabledReason: null,
              }),
          updatedAt: new Date(),
        })
        .where(eq(knowledgeDocuments.id, documentId))
        .returning(),
    );
    await replaceChildren(
      tx,
      knowledgeDocumentSourceRanges,
      knowledgeDocumentSourceRanges.documentId,
      documentId,
      unique.map((rangeId) => ({ documentId, rangeId })),
    );
    return row;
  });
}
