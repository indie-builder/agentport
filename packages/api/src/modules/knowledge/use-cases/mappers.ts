import type { repo, schema } from '@agentport/db';
import { serializeDates } from '../../../http/route-helpers.js';
import type { BaseRow, DocumentRow, VersionRow } from './shared.js';

type ChunkRow = NonNullable<
  Awaited<ReturnType<typeof repo.knowledge.listChunkSummaries>>
>['items'][number];

export function toBase(row: BaseRow) {
  return serializeDates({
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    serverId: row.serverId,
    status: row.status,
    embeddingProfileId: row.embeddingProfileId,
    rerankProfileId: row.rerankProfileId,
    asrProfileId: row.asrProfileId,
    settings: row.settings,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function toChunk(row: ChunkRow) {
  return {
    id: row.id,
    documentId: row.documentId,
    versionId: row.versionId,
    ordinal: row.ordinal,
    parentOrdinal: row.parentOrdinal,
    indexRole: row.indexRole,
    kind: row.kind,
    heading: row.heading,
    content: row.content,
    enabled: row.enabled,
    editedByUser: row.editedByUser,
    pageFrom: row.pageFrom,
    pageTo: row.pageTo,
    locator: row.locator,
    metadata: row.metadata,
  };
}

export function toDocumentVersion(row: VersionRow, currentVersionId: string | null) {
  return serializeDates({
    id: row.id,
    documentId: row.documentId,
    version: row.version,
    origin: row.origin,
    parentVersionId: row.parentVersionId,
    metadata: row.metadata,
    faq: row.faq,
    sourceRevision: row.sourceRevision,
    parseStatus: row.parseStatus,
    originalFilename: row.originalFilename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    isCurrent: row.id === currentVersionId,
    createdAt: row.createdAt,
  });
}

export function toFaqDocument(row: DocumentRow, tags: string[]) {
  return serializeDates({
    id: row.id,
    baseId: row.baseId,
    folderId: row.folderId,
    title: row.title,
    contentKind: row.contentKind,
    status: row.status,
    disabledReason: row.disabledReason,
    currentVersionId: row.currentVersionId,
    tags,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function toFaqVersion(row: VersionRow, isCurrent: boolean) {
  return serializeDates({
    id: row.id,
    documentId: row.documentId,
    version: row.version,
    origin: row.origin,
    parentVersionId: row.parentVersionId,
    metadata: row.metadata,
    faq: row.faq,
    isCurrent,
    createdAt: row.createdAt,
  });
}

export function toWikiPage(row: typeof schema.knowledgeWikiPages.$inferSelect) {
  return serializeDates({
    id: row.id,
    baseId: row.baseId,
    slug: row.slug,
    title: row.title,
    parentId: row.parentId,
    position: row.position,
    status: row.status,
    currentVersionId: row.currentVersionId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function toWikiVersion(row: typeof schema.knowledgeWikiVersions.$inferSelect) {
  return serializeDates({
    id: row.id,
    pageId: row.pageId,
    version: row.version,
    markdown: row.markdown,
    sourceChunkIds: row.sourceChunkIds,
    model: row.model,
    generatedBy: row.generatedBy,
    createdAt: row.createdAt,
  });
}
