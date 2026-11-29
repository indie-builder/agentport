import type { KnowledgeFaq } from '@agentport/shared';
import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import { knowledgeDocuments, knowledgeDocumentVersions } from '../../schema.js';
import { firstOrNull, getById, indexBy, insertOne } from '../crud.js';
import { keysetQueryPage } from '../pagination.js';
import { when, whereAll } from '../query-helpers.js';
import { type KnowledgeVersionRow, type Page, type PageOptions, pageLimit } from './shared.js';

export interface CreateVersionInput {
  id?: string;
  documentId: string;
  blobSha256: string;
  markdownSha256: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  sourceRevision: string | null;
  origin?: KnowledgeVersionRow['origin'];
  parentVersionId?: string | null;
  metadata?: Record<string, unknown>;
  faq?: KnowledgeFaq | null;
  parseStatus: KnowledgeVersionRow['parseStatus'];
  pageMap: KnowledgeVersionRow['pageMap'];
  images: KnowledgeVersionRow['images'];
  embeddingProfileId: string;
}

export async function latestUnpublishedDraft(
  db: DbHandle,
  document: { id: string; currentVersionId: string | null },
): Promise<{ id: string; version: number } | undefined> {
  return (
    firstOrNull(
      await db
        .select({ id: knowledgeDocumentVersions.id, version: knowledgeDocumentVersions.version })
        .from(knowledgeDocumentVersions)
        .where(
          whereAll(
            eq(knowledgeDocumentVersions.documentId, document.id),
            sql`${knowledgeDocumentVersions.metadata} ->> 'publication' = 'draft'`,
            when(
              document.currentVersionId,
              () => sql`${knowledgeDocumentVersions.id} <> ${document.currentVersionId}`,
            ),
          ),
        )
        .orderBy(desc(knowledgeDocumentVersions.version))
        .limit(1),
    ) ?? undefined
  );
}

export async function hasUnpublishedDraft(
  db: DbHandle,
  document: {
    id: string;
    sourceType: string;
    contentKind: string;
    currentVersionId: string | null;
  },
): Promise<boolean> {
  return (await latestUnpublishedDraft(db, document)) !== undefined;
}

async function setDraftPublicationTx(
  tx: Transaction,
  publication: 'published' | 'superseded',
  where: SQL,
): Promise<void> {
  await tx
    .update(knowledgeDocumentVersions)
    .set({
      metadata: sql`${knowledgeDocumentVersions.metadata} || ${JSON.stringify({ publication })}::jsonb`,
    })
    .where(and(sql`${knowledgeDocumentVersions.metadata} ->> 'publication' = 'draft'`, where));
}

export function supersedeDraftVersionsTx(
  tx: Transaction,
  documentId: string,
  keepVersionId: string,
) {
  return setDraftPublicationTx(
    tx,
    'superseded',
    and(
      eq(knowledgeDocumentVersions.documentId, documentId),
      sql`${knowledgeDocumentVersions.id} <> ${keepVersionId}`,
    ) as SQL,
  );
}

export async function markVersionsPublishedTx(
  tx: Transaction,
  versionIds: string[],
): Promise<void> {
  if (versionIds.length > 0) {
    await setDraftPublicationTx(tx, 'published', inArray(knowledgeDocumentVersions.id, versionIds));
  }
}

export async function createVersion(
  db: DbHandle,
  input: CreateVersionInput,
): Promise<KnowledgeVersionRow> {
  const { id, ...rest } = input;
  return insertOne(
    await db
      .insert(knowledgeDocumentVersions)
      .values({
        id: id ?? newId('knowledgeVersion'),
        version: sql`(select coalesce(max(${knowledgeDocumentVersions.version}), 0) + 1 from ${knowledgeDocumentVersions} where ${knowledgeDocumentVersions.documentId} = ${input.documentId})`,
        ...rest,
      })
      .returning(),
    'knowledge version',
  );
}

export function getVersion(db: Database, id: string): Promise<KnowledgeVersionRow | null> {
  return getById(db, knowledgeDocumentVersions, id);
}

export async function getVersionsByIds(
  db: Database,
  ids: string[],
): Promise<Map<string, KnowledgeVersionRow>> {
  if (ids.length === 0) return new Map();
  return indexBy(
    await db
      .select()
      .from(knowledgeDocumentVersions)
      .where(inArray(knowledgeDocumentVersions.id, ids)),
    (row) => row.id,
  );
}

export function listVersions(
  db: Database,
  documentId: string,
  options: PageOptions = {},
): Promise<Page<KnowledgeVersionRow> | null> {
  return keysetQueryPage(db, {
    table: knowledgeDocumentVersions,
    cursor: options.cursor,
    limit: pageLimit(options),
    where: [eq(knowledgeDocumentVersions.documentId, documentId)],
  });
}

export async function listDocumentVersions(
  db: Database,
  documentId: string,
  options: PageOptions = {},
): Promise<Page<KnowledgeVersionRow & { isCurrent: boolean }> | null> {
  const [document, page] = await Promise.all([
    getById(db, knowledgeDocuments, documentId),
    listVersions(db, documentId, options),
  ]);
  if (page === null) return null;
  const currentVersionId = document?.currentVersionId ?? null;
  return {
    items: page.items.map((row) => ({ ...row, isCurrent: row.id === currentVersionId })),
    nextCursor: page.nextCursor,
  };
}
