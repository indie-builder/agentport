import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import {
  knowledgeDocuments,
  knowledgeDocumentTags,
  knowledgeDocumentVersions,
} from '../../schema.js';
import { writeAuditInTx } from '../audit.js';
import { firstOrNull } from '../crud.js';
import { definedPatch, eqIf, whereAll } from '../query-helpers.js';
import { insertChunks, type NewChunk } from './chunks.js';
import {
  disableDocumentsBySourceTx,
  type KnowledgeDocumentRow,
  type KnowledgeVersionRow,
  markWikiStaleByDocumentsTx,
} from './shared.js';
import { upsertTags } from './tags.js';

export interface DocumentSummaryPatch {
  summaryStatus: KnowledgeDocumentRow['summaryStatus'];
  summaryVersionId: string | null;
  summary?: string | null | undefined;
  summaryGeneratedAt?: Date | null | undefined;
  summaryError?: string | null | undefined;
}

export async function setDocumentSummary(
  db: DbHandle,
  id: string,
  patch: DocumentSummaryPatch,
  expectedVersionId?: string,
): Promise<KnowledgeDocumentRow | null> {
  return firstOrNull(
    await db
      .update(knowledgeDocuments)
      .set({ ...definedPatch({ ...patch }), updatedAt: new Date() })
      .where(
        whereAll(
          eq(knowledgeDocuments.id, id),
          eqIf(knowledgeDocuments.currentVersionId, expectedVersionId),
        ),
      )
      .returning(),
  );
}

export function beginDocumentSummary(
  db: DbHandle,
  documentId: string,
  versionId: string,
  status: 'pending' | 'generating',
  expectedVersionId?: string,
): Promise<KnowledgeDocumentRow | null> {
  return setDocumentSummary(
    db,
    documentId,
    {
      summaryStatus: status,
      summaryVersionId: versionId,
      summary: null,
      summaryGeneratedAt: null,
      summaryError: null,
    },
    expectedVersionId,
  );
}

export async function failDocumentSummary(
  db: DbHandle,
  documentId: string,
  message: string,
  expectedVersionId?: string,
): Promise<void> {
  await db
    .update(knowledgeDocuments)
    .set({
      summaryStatus: 'failed',
      summaryVersionId: sql`coalesce(${knowledgeDocuments.summaryVersionId}, ${knowledgeDocuments.currentVersionId})`,
      summary: null,
      summaryGeneratedAt: null,
      summaryError: message,
      updatedAt: new Date(),
    })
    .where(
      whereAll(
        eq(knowledgeDocuments.id, documentId),
        inArray(knowledgeDocuments.summaryStatus, ['pending', 'generating']),
        eqIf(knowledgeDocuments.summaryVersionId, expectedVersionId),
      ),
    );
}

export async function settleProcessingDocument(db: Database, documentId: string): Promise<void> {
  const baseWhere = [
    eq(knowledgeDocuments.id, documentId),
    eq(knowledgeDocuments.status, 'processing'),
    isNull(knowledgeDocuments.disabledReason),
  ];
  await db
    .update(knowledgeDocuments)
    .set({ status: 'failed', updatedAt: new Date() })
    .where(and(...baseWhere, isNull(knowledgeDocuments.currentVersionId)));
  await db
    .update(knowledgeDocuments)
    .set({ status: 'ready', updatedAt: new Date() })
    .where(and(...baseWhere, isNotNull(knowledgeDocuments.currentVersionId)));
}

export async function disableDocumentsBySource(
  db: Database,
  sourceId: string,
): Promise<KnowledgeDocumentRow[]> {
  return db.transaction(async (tx) => {
    const rows = await disableDocumentsBySourceTx(tx, sourceId);
    await markWikiStaleByDocumentsTx(
      tx,
      rows.map((row) => row.id),
    );
    return rows;
  });
}

export interface CopyDocumentSnapshotInput {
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
}

export async function copyDocumentSnapshot(
  db: Database,
  input: CopyDocumentSnapshotInput,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(knowledgeDocuments).values({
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
    await tx.insert(knowledgeDocumentVersions).values({
      id: input.newVersionId,
      documentId: input.newDocumentId,
      version: 1,
      blobSha256: input.sourceVersion.blobSha256,
      markdownSha256: input.markdownSha256,
      originalFilename: input.sourceVersion.originalFilename,
      mimeType: input.sourceVersion.mimeType,
      sizeBytes: input.sourceVersion.sizeBytes,
      sourceRevision: null,
      parseStatus: input.sourceVersion.parseStatus,
      pageMap: input.sourceVersion.pageMap,
      images: input.sourceVersion.images,
      embeddingProfileId: input.sourceVersion.embeddingProfileId,
      origin: 'manual',
      parentVersionId: null,
      metadata: input.sourceVersion.metadata,
      faq: input.sourceVersion.faq,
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
        .insert(knowledgeDocumentTags)
        .values(rows.map((tag) => ({ documentId: input.newDocumentId, tagId: tag.id })));
    }
    await writeAuditInTx(tx, {
      actor: input.audit.actor,
      action: 'knowledge.document.copied',
      target: input.newDocumentId,
      input: { baseId: input.baseId, sourceDocumentId: input.sourceDocumentId },
      status: 'ok',
      ...definedPatch({ requestId: input.audit.requestId }),
    });
  });
}
