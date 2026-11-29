import { fail } from '@agentport/core';
import type { KnowledgeLocator } from '@agentport/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { newId } from '../../id.js';
import {
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeDocumentVersions,
  knowledgeJobs,
} from '../../schema.js';
import { firstOrNull, getById } from '../crud.js';
import { keysetQueryPage } from '../pagination.js';
import { definedPatch } from '../query-helpers.js';
import {
  INSERT_CHUNK,
  type KnowledgeChunkRow,
  lockById,
  type Page,
  type PageOptions,
  pageLimit,
} from './shared.js';

export interface NewChunk {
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
}

export async function insertChunks(
  db: DbHandle,
  input: {
    baseId: string;
    documentId: string;
    versionId: string;
    folderId: string | null;
    chunks: NewChunk[];
  },
): Promise<KnowledgeChunkRow[]> {
  if (input.chunks.length === 0) return [];
  const { chunks, ...scope } = input;
  const rows = chunks.map((chunk) => ({ id: newId('knowledgeChunk'), ...scope, ...chunk }));
  const inserted: KnowledgeChunkRow[] = [];
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    inserted.push(
      ...(await db
        .insert(knowledgeChunks)
        .values(rows.slice(i, i + INSERT_CHUNK))
        .returning()),
    );
  }
  return inserted;
}

export async function replaceChunks(
  db: Database,
  input: Parameters<typeof insertChunks>[1] & { jobId: string; isAborted: () => boolean },
): Promise<KnowledgeChunkRow[]> {
  return db.transaction(async (tx) => {
    const document = await lockById(tx, knowledgeDocuments, input.documentId);
    const version = await lockById(tx, knowledgeDocumentVersions, input.versionId);
    const boundJobId =
      version?.metadata.faqImport === undefined
        ? version?.metadata.indexingJobId
        : version.metadata.faqImportJobId;
    if (
      document?.baseId !== input.baseId ||
      document.currentVersionId === input.versionId ||
      version?.documentId !== input.documentId ||
      version.metadata.publication !== 'draft' ||
      boundJobId !== input.jobId
    ) {
      fail('CONFLICT', '只能替换本任务绑定的未发布草稿分块');
    }
    const job = await lockById(tx, knowledgeJobs, input.jobId, 'share');
    if (
      job?.type !== 'ingest' ||
      job.baseId !== input.baseId ||
      job.documentId !== input.documentId ||
      job.status !== 'running' ||
      job.payload.type !== 'ingest' ||
      job.payload.publish !== 'draft' ||
      job.payload.documentId !== input.documentId ||
      job.payload.versionId !== input.versionId ||
      input.isAborted()
    ) {
      fail('CONFLICT', '草稿索引任务已失效或取消');
    }
    await tx.delete(knowledgeChunks).where(eq(knowledgeChunks.versionId, input.versionId));
    const inserted = await insertChunks(tx, input);
    if (input.isAborted()) fail('CONFLICT', '草稿索引任务已取消');
    return inserted;
  });
}

export async function readVersionText(
  db: Database,
  versionId: string,
  maxChars: number,
): Promise<string> {
  const rows = await db
    .select({ content: knowledgeChunks.content })
    .from(knowledgeChunks)
    .where(and(eq(knowledgeChunks.versionId, versionId), eq(knowledgeChunks.enabled, true)))
    .orderBy(asc(knowledgeChunks.ordinal), asc(knowledgeChunks.id));
  const text = rows
    .map((r) => r.content.trim())
    .filter(Boolean)
    .join('\n\n');
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

const chunkSummaryColumns = {
  id: knowledgeChunks.id,
  documentId: knowledgeChunks.documentId,
  versionId: knowledgeChunks.versionId,
  ordinal: knowledgeChunks.ordinal,
  parentOrdinal: knowledgeChunks.parentOrdinal,
  indexRole: knowledgeChunks.indexRole,
  kind: knowledgeChunks.kind,
  heading: knowledgeChunks.heading,
  content: knowledgeChunks.content,
  enabled: knowledgeChunks.enabled,
  editedByUser: knowledgeChunks.editedByUser,
  pageFrom: knowledgeChunks.pageFrom,
  pageTo: knowledgeChunks.pageTo,
  locator: knowledgeChunks.locator,
  tokenCount: knowledgeChunks.tokenCount,
  metadata: knowledgeChunks.metadata,
};

export type KnowledgeChunkSummary = Pick<KnowledgeChunkRow, keyof typeof chunkSummaryColumns>;

export function listChunks(
  db: Database,
  versionId: string,
  options: PageOptions = {},
): Promise<Page<KnowledgeChunkRow> | null> {
  return keysetQueryPage(db, {
    table: knowledgeChunks,
    cursor: options.cursor,
    limit: pageLimit(options),
    column: knowledgeChunks.ordinal,
    direction: 'asc',
    where: [eq(knowledgeChunks.versionId, versionId)],
  });
}

export function listChunkSummaries(
  db: Database,
  versionId: string,
  options: PageOptions = {},
): Promise<Page<KnowledgeChunkSummary> | null> {
  return keysetQueryPage(db, {
    table: knowledgeChunks,
    columns: chunkSummaryColumns,
    cursor: options.cursor,
    limit: pageLimit(options),
    column: knowledgeChunks.ordinal,
    direction: 'asc',
    where: [eq(knowledgeChunks.versionId, versionId)],
  });
}

export async function countEditedChunks(db: DbHandle, versionId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(knowledgeChunks)
    .where(and(eq(knowledgeChunks.versionId, versionId), eq(knowledgeChunks.editedByUser, true)));
  if ((row?.count ?? 0) > 0) return row?.count ?? 0;
  const version = await getById(db, knowledgeDocumentVersions, versionId);
  const changes = version?.metadata.manualChanges;
  return changes !== null && typeof changes === 'object' && Object.keys(changes).length > 0 ? 1 : 0;
}

export function getChunk(db: Database, id: string): Promise<KnowledgeChunkRow | null> {
  return getById(db, knowledgeChunks, id);
}

export interface ChunkPatch {
  content?: string | undefined;
  heading?: string | null | undefined;
  searchText?: string | undefined;
  embedding?: number[] | null | undefined;
  enabled?: boolean | undefined;
  editedByUser?: boolean | undefined;
}

export async function patchChunk(
  db: Database,
  id: string,
  patch: ChunkPatch,
): Promise<KnowledgeChunkRow | null> {
  return firstOrNull(
    await db
      .update(knowledgeChunks)
      .set({ ...definedPatch({ ...patch }), updatedAt: new Date() })
      .where(eq(knowledgeChunks.id, id))
      .returning(),
  );
}
