import { fail } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import { knowledgeFaqImportMetadataSchema } from '@agentport/shared';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { FaqExistingEntry } from '../faq.js';
import { type DocumentRow, type KnowledgeDeps, notFound, type VersionRow } from './shared.js';

export async function loadFaqDocument(deps: KnowledgeDeps, documentId: string) {
  const document = await repo.knowledge.getDocument(deps.db, documentId);
  if (document?.contentKind !== 'faq' || document.sourceType !== 'manual') notFound('FAQ');
  return document;
}

export async function latestFaqDraftVersion(
  deps: KnowledgeDeps,
  documentId: string,
  currentVersionId: string | null,
) {
  const [row] = await deps.db
    .select()
    .from(schema.knowledgeDocumentVersions)
    .where(
      and(
        eq(schema.knowledgeDocumentVersions.documentId, documentId),
        currentVersionId === null
          ? undefined
          : sql`${schema.knowledgeDocumentVersions.id} <> ${currentVersionId}`,
        sql`${schema.knowledgeDocumentVersions.metadata} ->> 'publication' = 'draft'`,
      ),
    )
    .orderBy(desc(schema.knowledgeDocumentVersions.version))
    .limit(1);
  return row ?? null;
}

export function faqEnabledForVersion(document: DocumentRow, version: VersionRow): boolean {
  if (version.id !== document.currentVersionId && version.metadata?.publication === 'draft') {
    const imported = knowledgeFaqImportMetadataSchema.safeParse(version.metadata?.faqImport);
    if (imported.success) return imported.data.enabled;
  }
  return document.status !== 'disabled' && document.disabledReason === null;
}

export async function loadFaqVersionState(db: KnowledgeDeps['db'], documents: DocumentRow[]) {
  if (documents.length === 0) {
    return {
      versionById: new Map<string, VersionRow>(),
      draftByDocument: new Map<string, VersionRow>(),
    };
  }
  const versions = await db
    .select()
    .from(schema.knowledgeDocumentVersions)
    .where(
      and(
        inArray(
          schema.knowledgeDocumentVersions.documentId,
          documents.map((document) => document.id),
        ),
        isNotNull(schema.knowledgeDocumentVersions.faq),
      ),
    )
    .orderBy(desc(schema.knowledgeDocumentVersions.version));
  const versionById = new Map(versions.map((version) => [version.id, version]));
  const documentById = new Map(documents.map((document) => [document.id, document]));
  const draftByDocument = new Map<string, VersionRow>();
  for (const version of versions) {
    if (version.metadata.publication !== 'draft') continue;
    const document = documentById.get(version.documentId);
    if (!document || version.id === document.currentVersionId) continue;
    if (!draftByDocument.has(version.documentId)) draftByDocument.set(version.documentId, version);
  }
  return { versionById, draftByDocument };
}

export async function loadExistingFaqEntries(
  deps: KnowledgeDeps,
  baseId: string,
): Promise<FaqExistingEntry[]> {
  const documents = await deps.db
    .select()
    .from(schema.knowledgeDocuments)
    .where(
      and(
        eq(schema.knowledgeDocuments.baseId, baseId),
        eq(schema.knowledgeDocuments.contentKind, 'faq'),
      ),
    )
    .orderBy(schema.knowledgeDocuments.id);
  if (documents.length === 0) return [];
  const { versionById, draftByDocument } = await loadFaqVersionState(deps.db, documents);
  return documents.flatMap((document) => {
    const draft = draftByDocument.get(document.id) ?? null;
    const published = document.currentVersionId
      ? versionById.get(document.currentVersionId)
      : undefined;
    const current = draft ?? published;
    return current?.faq
      ? [
          {
            documentId: document.id,
            faq: current.faq,
            enabled: faqEnabledForVersion(document, current),
            latestDraftVersionId: draft?.id ?? null,
            publishedVersionId: document.currentVersionId,
            updatedAt: document.updatedAt.toISOString(),
          },
        ]
      : [];
  });
}

export async function publishFaqVersion(
  deps: KnowledgeDeps,
  document: DocumentRow,
  versionId: string,
  expectedVersionId: string | null,
) {
  if (document.currentVersionId !== expectedVersionId) {
    fail('CONFLICT_STALE', 'FAQ 版本已变化，请刷新后重试');
  }
  const version = await repo.knowledge.getVersion(deps.db, versionId);
  if (!version || version.documentId !== document.id || version.faq === null) {
    fail('NOT_FOUND', '版本不存在或不属于该 FAQ');
  }
  const [indexJob] = await deps.db
    .select({ status: schema.knowledgeJobs.status })
    .from(schema.knowledgeJobs)
    .where(
      and(
        eq(schema.knowledgeJobs.documentId, document.id),
        eq(schema.knowledgeJobs.type, 'ingest'),
        sql`${schema.knowledgeJobs.payload} ->> 'versionId' = ${versionId}`,
      ),
    )
    .orderBy(desc(schema.knowledgeJobs.createdAt), desc(schema.knowledgeJobs.id))
    .limit(1);
  if (indexJob?.status !== 'succeeded') {
    fail('CONFLICT', 'FAQ 草稿索引尚未完成，完成后再发布');
  }
  const [chunkCount] = await deps.db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.knowledgeChunks)
    .where(eq(schema.knowledgeChunks.versionId, versionId));
  if (!chunkCount || chunkCount.count === 0) {
    fail('CONFLICT', 'FAQ 草稿索引尚未就绪，完成后再发布');
  }
  const updated = await repo.knowledge.setCurrentVersion(
    deps.db,
    document.id,
    versionId,
    undefined,
    {
      expectedCurrentVersionId: expectedVersionId,
    },
  );
  if (!updated) fail('CONFLICT', 'FAQ 已停用、批次草稿或版本不可发布，请刷新后重试');
  return updated;
}

export async function setFaqEnabled(deps: KnowledgeDeps, document: DocumentRow, enabled: boolean) {
  const status = enabled ? (document.currentVersionId ? 'ready' : 'pending') : 'disabled';
  const updated = await repo.knowledge.updateDocument(deps.db, document.id, {
    status,
    disabledReason: enabled ? null : 'manual',
  });
  if (!updated) fail('NOT_FOUND', 'FAQ 不存在，可能已被删除');
  return updated;
}
