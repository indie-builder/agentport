import {
  DOCUMENT_VERSION_STALE_MESSAGE,
  fail,
  KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE,
} from '@agentport/core';
import type { KnowledgeLocator } from '@agentport/shared';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { newId } from '../../id.js';
import * as s from '../../schema.js';
import * as c from '../crud.js';
import { keysetQueryPage } from '../pagination.js';
import {
  INSERT_CHUNK,
  type KnowledgeChunkRow,
  type KnowledgeTagRow,
  type PageOptions,
  pageLimit,
} from './bases.js';
import { type CreateVersionInput, createVersion } from './versions.js';
import { markWikiStaleByDocument } from './wiki.js';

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

const kc = s.knowledgeChunks;
const chunkSummaryColumns = {
  id: kc.id,
  documentId: kc.documentId,
  versionId: kc.versionId,
  ordinal: kc.ordinal,
  parentOrdinal: kc.parentOrdinal,
  indexRole: kc.indexRole,
  kind: kc.kind,
  heading: kc.heading,
  content: kc.content,
  enabled: kc.enabled,
  editedByUser: kc.editedByUser,
  pageFrom: kc.pageFrom,
  pageTo: kc.pageTo,
  locator: kc.locator,
  tokenCount: kc.tokenCount,
  metadata: kc.metadata,
};

export async function insertChunks(
  db: DbHandle,
  input: {
    baseId: string;
    documentId: string;
    versionId: string;
    folderId: string | null;
    chunks: NewChunk[];
  },
) {
  if (input.chunks.length === 0) return [];
  const { chunks, ...scope } = input;
  const rows = chunks.map((chunk) => ({ id: newId('knowledgeChunk'), ...scope, ...chunk }));
  const inserted: KnowledgeChunkRow[] = [];
  for (let i = 0; i < rows.length; i += INSERT_CHUNK)
    inserted.push(
      ...(await db
        .insert(kc)
        .values(rows.slice(i, i + INSERT_CHUNK))
        .returning()),
    );
  return inserted;
}

export const replaceChunks = (
  db: Database,
  input: Parameters<typeof insertChunks>[1] & { jobId: string; isAborted: () => boolean },
) =>
  db.transaction(async (tx) => {
    const document = await c.lockById(tx, s.knowledgeDocuments, input.documentId);
    const version = await c.lockById(tx, s.knowledgeDocumentVersions, input.versionId);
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
    )
      fail('CONFLICT', '只能替换本任务绑定的未发布草稿分块');
    const job = await c.lockById(tx, s.knowledgeJobs, input.jobId, 'share');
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
    )
      fail('CONFLICT', '草稿索引任务已失效或取消');
    await tx.delete(kc).where(eq(kc.versionId, input.versionId));
    const inserted = await insertChunks(tx, input);
    if (input.isAborted()) fail('CONFLICT', '草稿索引任务已取消');
    return inserted;
  });

export async function readVersionText(db: Database, versionId: string, maxChars: number) {
  const rows = await db
    .select({ content: kc.content })
    .from(kc)
    .where(and(eq(kc.versionId, versionId), eq(kc.enabled, true)))
    .orderBy(asc(kc.ordinal), asc(kc.id));
  const text = rows
    .map((r) => r.content.trim())
    .filter(Boolean)
    .join('\n\n');
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

export const listChunks = (db: Database, versionId: string, options: PageOptions = {}) =>
  keysetQueryPage(db, {
    table: kc,
    cursor: options.cursor,
    limit: pageLimit(options),
    column: kc.ordinal,
    direction: 'asc',
    where: [eq(kc.versionId, versionId)],
  });

export const listChunkSummaries = (db: Database, versionId: string, options: PageOptions = {}) =>
  keysetQueryPage(db, {
    table: kc,
    columns: chunkSummaryColumns,
    cursor: options.cursor,
    limit: pageLimit(options),
    column: kc.ordinal,
    direction: 'asc',
    where: [eq(kc.versionId, versionId)],
  });

export async function countEditedChunks(db: DbHandle, versionId: string) {
  const edited = await c.countWhere(
    db,
    kc,
    and(eq(kc.versionId, versionId), eq(kc.editedByUser, true)),
  );
  if (edited > 0) return edited;
  const version = await c.getById(db, s.knowledgeDocumentVersions, versionId);
  const changes = version?.metadata.manualChanges;
  return changes !== null && typeof changes === 'object' && Object.keys(changes).length > 0 ? 1 : 0;
}

export const getChunk = (db: Database, id: string) => c.getById(db, kc, id);

export const patchChunk = (
  db: Database,
  id: string,
  patch: Partial<
    Pick<
      KnowledgeChunkRow,
      'content' | 'heading' | 'searchText' | 'embedding' | 'enabled' | 'editedByUser'
    >
  >,
) => c.updateById(db, kc, id, c.touchPatch({ ...patch }));

type DocumentChunkMutation =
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
      patch: Partial<
        Pick<KnowledgeChunkRow, 'content' | 'heading' | 'searchText' | 'embedding' | 'enabled'>
      >;
    }
  | { type: 'delete'; chunkId: string };

function seedFromChunk(chunk: KnowledgeChunkRow) {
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
) {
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
    const seeds = [
      ...chunks.map(seedFromChunk),
      {
        ...mutation.chunk,
        sourceOrdinal: Number.MAX_SAFE_INTEGER,
        originalParentOrdinal: null,
        indexRole: 'leaf' as const,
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
  const target = chunks.find((entry) => entry.id === mutation.chunkId);
  if (!target) fail('NOT_FOUND', '分块不存在或不属于当前版本');
  if (mutation.type === 'delete') {
    return {
      seeds: chunks.filter((entry) => entry.id !== mutation.chunkId).map(seedFromChunk),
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
  input: {
    documentId: string;
    expectedVersionId: string;
    mutation: DocumentChunkMutation;
    preparedVersion: Omit<CreateVersionInput, 'documentId' | 'origin' | 'parentVersionId'> & {
      id: string;
    };
  },
) {
  const result = await db.transaction(async (tx) => {
    const document = await c.lockById(tx, s.knowledgeDocuments, input.documentId);
    if (!document) fail('NOT_FOUND', KNOWLEDGE_DOCUMENT_NOT_FOUND_MESSAGE);
    if (!document.currentVersionId || document.currentVersionId !== input.expectedVersionId)
      fail('CONFLICT_STALE', DOCUMENT_VERSION_STALE_MESSAGE);
    const parentVersion = await c.getById(tx, s.knowledgeDocumentVersions, input.expectedVersionId);
    const chunks = await c.listWhere(
      tx,
      kc,
      eq(kc.versionId, input.expectedVersionId),
      asc(kc.ordinal),
      asc(kc.id),
    );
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
    const updated = await c.updateById(tx, s.knowledgeDocuments, document.id, {
      currentVersionId: version.id,
      updatedAt: new Date(),
    });
    if (!updated) throw new Error('knowledge document update returned no row');
    return {
      document: updated,
      chunk: editedOrdinal === null ? null : (inserted[editedOrdinal] ?? null),
    };
  });
  await markWikiStaleByDocument(db, input.documentId);
  return result;
}

export const findTagByName = (db: Database, baseId: string, name: string) =>
  c.getOneWhere(
    db,
    s.knowledgeTags,
    and(eq(s.knowledgeTags.baseId, baseId), eq(s.knowledgeTags.name, name)),
  );

export const upsertTag = async (db: Database, baseId: string, name: string) =>
  c.firstOrThrow(await upsertTags(db, baseId, [name]), 'knowledge tag upsert');

export async function upsertTags(db: DbHandle, baseId: string, names: string[]) {
  if (names.length === 0) return [];
  const unique = [...new Set(names)];
  const rows: KnowledgeTagRow[] = [];
  for (let i = 0; i < unique.length; i += INSERT_CHUNK) {
    rows.push(
      ...(await db
        .insert(s.knowledgeTags)
        .values(
          unique
            .slice(i, i + INSERT_CHUNK)
            .map((name) => ({ id: newId('knowledgeTag'), baseId, name })),
        )
        .onConflictDoNothing()
        .returning()),
    );
  }
  const returned = new Set(rows.map((r) => r.name));
  const missing = unique.filter((name) => !returned.has(name));
  if (missing.length > 0)
    rows.push(
      ...(await c.listWhere(
        db,
        s.knowledgeTags,
        and(eq(s.knowledgeTags.baseId, baseId), inArray(s.knowledgeTags.name, missing)),
      )),
    );
  const byName = c.indexBy(rows, (r) => r.name);
  return unique.map((name) => {
    const row = byName.get(name);
    if (!row) throw new Error('knowledge tag upsert lost its row');
    return row;
  });
}

export const getTag = (db: Database, id: string) => c.getById(db, s.knowledgeTags, id);
export const listTags = (db: Database, baseId: string) =>
  c.listWhere(db, s.knowledgeTags, eq(s.knowledgeTags.baseId, baseId), asc(s.knowledgeTags.name));
export const updateTag = (db: Database, id: string, name: string) =>
  c.updateOne(db, s.knowledgeTags, eq(s.knowledgeTags.id, id), { name });
export const deleteTag = (db: Database, id: string) => c.deleteById(db, s.knowledgeTags, id);

export async function setDocumentTags(db: Database, documentId: string, tagIds: string[]) {
  await db.transaction((tx) =>
    c.replaceChildren(
      tx,
      s.knowledgeDocumentTags,
      s.knowledgeDocumentTags.documentId,
      documentId,
      [...new Set(tagIds)].map((tagId) => ({ documentId, tagId, origin: 'manual' as const })),
    ),
  );
}

export async function reconcileDocumentTags(
  db: Database,
  documentId: string,
  baseId: string,
  names: string[],
) {
  const targetIds = new Set((await upsertTags(db, baseId, names)).map((row) => row.id));
  await db.transaction(async (tx) => {
    const current = await tx
      .select({ tagId: s.knowledgeDocumentTags.tagId })
      .from(s.knowledgeDocumentTags)
      .where(eq(s.knowledgeDocumentTags.documentId, documentId));
    const currentIds = new Set(current.map((r) => r.tagId));
    const removed = [...currentIds].filter((tagId) => !targetIds.has(tagId));
    if (removed.length > 0)
      await tx
        .delete(s.knowledgeDocumentTags)
        .where(
          and(
            eq(s.knowledgeDocumentTags.documentId, documentId),
            inArray(s.knowledgeDocumentTags.tagId, removed),
          ),
        );
    const added = [...targetIds].filter((tagId) => !currentIds.has(tagId));
    if (added.length > 0)
      await tx
        .insert(s.knowledgeDocumentTags)
        .values(added.map((tagId) => ({ documentId, tagId, origin: 'manual' as const })))
        .onConflictDoNothing();
  });
}

export async function replaceAutoTags(db: Database, documentId: string, tagIds: string[]) {
  const unique = [...new Set(tagIds)];
  await db.transaction(async (tx) => {
    await tx
      .delete(s.knowledgeDocumentTags)
      .where(
        and(
          eq(s.knowledgeDocumentTags.documentId, documentId),
          eq(s.knowledgeDocumentTags.origin, 'auto'),
        ),
      );
    if (unique.length > 0)
      await tx
        .insert(s.knowledgeDocumentTags)
        .values(unique.map((tagId) => ({ documentId, tagId, origin: 'auto' as const })))
        .onConflictDoNothing();
  });
}

export const getDocumentTagRows = (db: Database, documentId: string) =>
  db
    .select({
      tagId: s.knowledgeDocumentTags.tagId,
      name: s.knowledgeTags.name,
      origin: s.knowledgeDocumentTags.origin,
    })
    .from(s.knowledgeDocumentTags)
    .innerJoin(s.knowledgeTags, eq(s.knowledgeTags.id, s.knowledgeDocumentTags.tagId))
    .where(eq(s.knowledgeDocumentTags.documentId, documentId))
    .orderBy(asc(s.knowledgeTags.name));

export async function getDocumentTagNames(db: Database, documentIds: string[]) {
  const result = new Map<string, string[]>(documentIds.map((id) => [id, []]));
  if (documentIds.length === 0) return result;
  const rows = await db
    .select({ documentId: s.knowledgeDocumentTags.documentId, name: s.knowledgeTags.name })
    .from(s.knowledgeDocumentTags)
    .innerJoin(s.knowledgeTags, eq(s.knowledgeTags.id, s.knowledgeDocumentTags.tagId))
    .where(inArray(s.knowledgeDocumentTags.documentId, documentIds))
    .orderBy(asc(s.knowledgeTags.name));
  for (const row of rows) result.get(row.documentId)?.push(row.name);
  return result;
}
