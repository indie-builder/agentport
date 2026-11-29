import { eq } from 'drizzle-orm';
import type { Database, Transaction } from '../../client.js';
import {
  knowledgeBases,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeDocumentTags,
  knowledgeDocumentVersions,
  knowledgeFolders,
  knowledgeTags,
  knowledgeWikiPages,
  knowledgeWikiSources,
  knowledgeWikiVersions,
} from '../../schema.js';
import { assertKnowledgeDocumentQuota } from '../governance/budgets.js';
import { upsertManagedServer } from '../servers.js';
import {
  INSERT_CHUNK,
  type KnowledgeBaseRow,
  type KnowledgeChunkRow,
  type KnowledgeDocumentRow,
  type KnowledgeVersionRow,
  type KnowledgeWikiPageRow,
  type KnowledgeWikiVersionRow,
} from './shared.js';

export interface ImportKnowledgePackageInput {
  baseId: string;
  serverId: string;
  ownerBusinessId: string | null;
  base: {
    slug: string;
    name: string;
    description: string;
    status: KnowledgeBaseRow['status'];
    settings: KnowledgeBaseRow['settings'];
    embeddingProfileId: string;
    rerankProfileId: string | null;
    asrProfileId: string | null;
  };
  folders: Array<{ id: string; parentId: string | null; name: string; path: string }>;
  tags: Array<{ id: string; name: string }>;
  documents: Array<{
    id: string;
    folderId: string | null;
    title: string;
    sourceType: KnowledgeDocumentRow['sourceType'];
    sourceId: string | null;
    sourceUrl: string | null;
    sourcePath: string | null;
    mimeType: string;
    sizeBytes: number;
    status: KnowledgeDocumentRow['status'];
    contentKind: KnowledgeDocumentRow['contentKind'];
    disabledReason: KnowledgeDocumentRow['disabledReason'];
    currentVersionId: string | null;
    contentHash: string | null;
    metadata: Record<string, unknown>;
    lastSyncedAt: Date | null;
    tagIds: string[];
    versions: Array<{
      id: string;
      version: number;
      origin: KnowledgeVersionRow['origin'];
      parentVersionId: string | null;
      metadata: Record<string, unknown>;
      faq: KnowledgeVersionRow['faq'];
      blobSha256: string;
      markdownSha256: string;
      originalFilename: string;
      mimeType: string;
      sizeBytes: number;
      sourceRevision: string | null;
      parseStatus: KnowledgeVersionRow['parseStatus'];
      pageMap: KnowledgeVersionRow['pageMap'];
      images: KnowledgeVersionRow['images'];
      chunks: Array<{
        id: string;
        ordinal: number;
        parentOrdinal: number | null;
        indexRole: KnowledgeChunkRow['indexRole'];
        kind: KnowledgeChunkRow['kind'];
        heading: string | null;
        content: string;
        searchText: string;
        enabled: boolean;
        editedByUser: boolean;
        pageFrom: number | null;
        pageTo: number | null;
        locator: KnowledgeChunkRow['locator'];
        tokenCount: number;
        metadata: Record<string, unknown>;
      }>;
    }>;
  }>;
  wikiPages: Array<{
    id: string;
    slug: string;
    title: string;
    parentId: string | null;
    position: number;
    status: KnowledgeWikiPageRow['status'];
    currentVersionId: string | null;
    versions: Array<{
      id: string;
      version: number;
      markdown: string;
      sourceChunkIds: string[];
      model: string;
      generatedBy: KnowledgeWikiVersionRow['generatedBy'];
    }>;
    sources: Array<{
      documentId: string | null;
      versionId: string | null;
      chunkId: string | null;
      stale: boolean;
    }>;
  }>;
}

async function importDocumentTx(
  tx: Transaction,
  baseId: string,
  embeddingProfileId: string,
  document: ImportKnowledgePackageInput['documents'][number],
): Promise<void> {
  const { versions, tagIds, currentVersionId, ...docFields } = document;
  await tx.insert(knowledgeDocuments).values({
    ...docFields,
    baseId,
    sourceConnectionId: null,
    currentVersionId: null,
  });
  for (const version of versions) {
    const { chunks, parentVersionId: _parent, ...versionFields } = version;
    await tx.insert(knowledgeDocumentVersions).values({
      ...versionFields,
      documentId: document.id,
      parentVersionId: null,
      embeddingProfileId,
    });
    for (let offset = 0; offset < chunks.length; offset += INSERT_CHUNK) {
      await tx.insert(knowledgeChunks).values(
        chunks.slice(offset, offset + INSERT_CHUNK).map((chunk) => ({
          ...chunk,
          baseId,
          documentId: document.id,
          versionId: version.id,
          folderId: document.folderId,
          embedding: null,
        })),
      );
    }
  }
  for (const version of versions) {
    if (version.parentVersionId === null) continue;
    await tx
      .update(knowledgeDocumentVersions)
      .set({ parentVersionId: version.parentVersionId })
      .where(eq(knowledgeDocumentVersions.id, version.id));
  }
  if (currentVersionId !== null) {
    await tx
      .update(knowledgeDocuments)
      .set({ currentVersionId })
      .where(eq(knowledgeDocuments.id, document.id));
  }
  if (tagIds.length > 0) {
    await tx
      .insert(knowledgeDocumentTags)
      .values(tagIds.map((tagId) => ({ documentId: document.id, tagId })));
  }
}

export async function importKnowledgePackage(
  db: Database,
  input: ImportKnowledgePackageInput,
): Promise<void> {
  await db.transaction(async (tx) => {
    await upsertManagedServer(tx, {
      kind: 'knowledge',
      resourceId: input.baseId,
      slug: input.base.slug,
      ownerBusinessId: input.ownerBusinessId,
      serverId: input.serverId,
    });
    await tx.insert(knowledgeBases).values({
      id: input.baseId,
      serverId: input.serverId,
      ownerBusinessId: input.ownerBusinessId,
      ...input.base,
    });
    await assertKnowledgeDocumentQuota(tx, input.baseId, input.documents.length);

    for (const folder of [...input.folders].sort((a, b) => a.path.length - b.path.length)) {
      await tx.insert(knowledgeFolders).values({ baseId: input.baseId, ...folder });
    }
    if (input.tags.length > 0) {
      await tx
        .insert(knowledgeTags)
        .values(input.tags.map((tag) => ({ baseId: input.baseId, ...tag })));
    }
    for (const document of input.documents) {
      await importDocumentTx(tx, input.baseId, input.base.embeddingProfileId, document);
    }
    for (const page of input.wikiPages) {
      const { versions, sources, currentVersionId, parentId: _parentId, ...pageFields } = page;
      await tx.insert(knowledgeWikiPages).values({
        ...pageFields,
        baseId: input.baseId,
        parentId: null,
        currentVersionId: null,
      });
      for (const version of versions) {
        await tx.insert(knowledgeWikiVersions).values({ pageId: page.id, ...version });
      }
      if (currentVersionId !== null) {
        await tx
          .update(knowledgeWikiPages)
          .set({ currentVersionId })
          .where(eq(knowledgeWikiPages.id, page.id));
      }
      if (sources.length > 0) {
        await tx
          .insert(knowledgeWikiSources)
          .values(sources.map((source) => ({ pageId: page.id, ...source })));
      }
    }
    for (const page of input.wikiPages) {
      if (page.parentId === null) continue;
      await tx
        .update(knowledgeWikiPages)
        .set({ parentId: page.parentId })
        .where(eq(knowledgeWikiPages.id, page.id));
    }
  });
}
