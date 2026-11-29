import {
  DOCUMENT_VERSION_STALE_MESSAGE,
  fail,
  KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE,
} from '@agentport/core';
import { asc, eq } from 'drizzle-orm';
import type { Database } from '../../client.js';
import { knowledgeChunks, knowledgeDocuments, knowledgeDocumentVersions } from '../../schema.js';
import { firstOrThrow, getById } from '../crud.js';
import { insertChunks, type NewChunk } from './chunks.js';
import { type KnowledgeChunkRow, type KnowledgeDocumentRow, lockById } from './shared.js';
import { type CreateVersionInput, createVersion } from './versions.js';
import { markWikiStaleByDocument } from './wiki.js';

export type DocumentChunkMutation =
  | {
      type: 'add';
      chunk: Omit<
        NewChunk,
        | 'ordinal'
        | 'parentOrdinal'
        | 'indexRole'
        | 'locator'
        | 'pageFrom'
        | 'pageTo'
        | 'editedByUser'
      >;
    }
  | {
      type: 'update';
      chunkId: string;
      patch: {
        content?: string;
        heading?: string | null;
        searchText?: string;
        embedding?: number[] | null;
        enabled?: boolean;
      };
    }
  | { type: 'delete'; chunkId: string };

export interface EditDocumentChunksInput {
  documentId: string;
  expectedVersionId: string;
  mutation: DocumentChunkMutation;
  preparedVersion: Omit<CreateVersionInput, 'documentId' | 'origin' | 'parentVersionId'> & {
    id: string;
  };
}

type ChunkSeed = Omit<NewChunk, 'ordinal' | 'parentOrdinal'> & {
  sourceOrdinal: number;
  originalParentOrdinal: number | null;
};

function seedFromChunk(chunk: KnowledgeChunkRow): ChunkSeed {
  const {
    id: _i,
    baseId: _b,
    documentId: _d,
    versionId: _v,
    folderId: _f,
    createdAt: _c,
    updatedAt: _u,
    ordinal: sourceOrdinal,
    parentOrdinal: originalParentOrdinal,
    ...fields
  } = chunk;
  return { sourceOrdinal, originalParentOrdinal, ...fields };
}

function manualVersionMetadata(
  metadata: Record<string, unknown> | undefined,
  parentMetadata: Record<string, unknown> | undefined,
  chunkId: string,
  change: 'added' | 'edited' | 'enabled' | 'deleted',
): Record<string, unknown> {
  const audio = parentMetadata?.audio ?? metadata?.audio;
  const base: Record<string, unknown> =
    audio !== null && typeof audio === 'object' && !Array.isArray(audio)
      ? { ...metadata, audio: { ...(audio as Record<string, unknown>), segments: [] } }
      : { ...metadata };
  const existing = base.manualChanges;
  const changes =
    existing !== null && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  changes[chunkId] = change;
  return { ...base, manualChanges: changes };
}

function applyChunkMutation(chunks: KnowledgeChunkRow[], mutation: DocumentChunkMutation) {
  if (mutation.type === 'add') {
    const seeds: ChunkSeed[] = [
      ...chunks.map(seedFromChunk),
      {
        ...mutation.chunk,
        sourceOrdinal: Number.MAX_SAFE_INTEGER,
        originalParentOrdinal: null,
        indexRole: 'leaf',
        pageFrom: null,
        pageTo: null,
        locator: null,
        editedByUser: true,
        metadata: mutation.chunk.metadata ?? {},
        enabled: mutation.chunk.enabled ?? true,
      },
    ];
    return { seeds, editedOrdinal: seeds.length - 1, change: 'added' as const };
  }
  const target = chunks.find((c) => c.id === mutation.chunkId);
  if (!target) fail('NOT_FOUND', '分块不存在或不属于当前版本');
  if (mutation.type === 'delete') {
    return {
      seeds: chunks.filter((c) => c.id !== mutation.chunkId).map(seedFromChunk),
      editedOrdinal: null,
      change: 'deleted' as const,
    };
  }
  const seeds = chunks.map(seedFromChunk);
  const { patch } = mutation;
  const contentChanged = patch.content !== undefined && patch.content !== target.content;
  const headingChanged = patch.heading !== undefined && patch.heading !== target.heading;
  const seed = seeds.find((entry) => entry.sourceOrdinal === target.ordinal);
  if (seed) {
    const content = patch.content ?? target.content;
    const { image: _img, imageRole: _role, ...restMeta } = target.metadata;
    Object.assign(seed, {
      ...(patch.heading !== undefined ? { heading: patch.heading } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(contentChanged
        ? {
            content,
            searchText: patch.searchText ?? content,
            embedding: patch.embedding ?? null,
            tokenCount: Math.ceil(content.length / 2),
          }
        : {}),
      ...(contentChanged || headingChanged
        ? {
            pageFrom: null,
            pageTo: null,
            locator: null,
            editedByUser: true,
            metadata: { ...restMeta, originalChunkId: target.id },
          }
        : {}),
    });
  }
  return {
    seeds,
    editedOrdinal: seed ? seeds.indexOf(seed) : null,
    change:
      patch.content !== undefined || patch.heading !== undefined
        ? ('edited' as const)
        : ('enabled' as const),
  };
}

export async function editDocumentChunks(
  db: Database,
  input: EditDocumentChunksInput,
): Promise<{ document: KnowledgeDocumentRow; chunk: KnowledgeChunkRow | null }> {
  const result = await db.transaction(async (tx) => {
    const document = await lockById(tx, knowledgeDocuments, input.documentId);
    if (!document) fail('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
    if (!document.currentVersionId || document.currentVersionId !== input.expectedVersionId) {
      fail('CONFLICT_STALE', DOCUMENT_VERSION_STALE_MESSAGE);
    }
    const parentVersion = await getById(tx, knowledgeDocumentVersions, input.expectedVersionId);
    const chunks = await tx
      .select()
      .from(knowledgeChunks)
      .where(eq(knowledgeChunks.versionId, input.expectedVersionId))
      .orderBy(asc(knowledgeChunks.ordinal), asc(knowledgeChunks.id));

    const { seeds, editedOrdinal, change } = applyChunkMutation(chunks, input.mutation);
    const ordinalMap = new Map(seeds.map((seed, index) => [seed.sourceOrdinal, index] as const));
    const newChunks: NewChunk[] = seeds.map(
      ({ sourceOrdinal: _s, originalParentOrdinal, ...fields }, index) => ({
        ...fields,
        ordinal: index,
        parentOrdinal:
          originalParentOrdinal === null ? null : (ordinalMap.get(originalParentOrdinal) ?? null),
        enabled: fields.enabled ?? true,
      }),
    );

    const version = await createVersion(tx, {
      ...input.preparedVersion,
      documentId: input.documentId,
      origin: 'manual',
      parentVersionId: input.expectedVersionId,
      metadata: manualVersionMetadata(
        input.preparedVersion.metadata,
        parentVersion?.metadata,
        input.mutation.type === 'add' ? 'added' : input.mutation.chunkId,
        change,
      ),
    });
    const inserted = await insertChunks(tx, {
      baseId: document.baseId,
      documentId: document.id,
      versionId: version.id,
      folderId: document.folderId,
      chunks: newChunks,
    });
    const updated = firstOrThrow(
      await tx
        .update(knowledgeDocuments)
        .set({ currentVersionId: version.id, updatedAt: new Date() })
        .where(eq(knowledgeDocuments.id, document.id))
        .returning(),
      'knowledge document update',
    );
    return {
      document: updated,
      chunk: editedOrdinal === null ? null : (inserted[editedOrdinal] ?? null),
    };
  });
  await markWikiStaleByDocument(db, input.documentId);
  return result;
}
