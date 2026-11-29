import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { newId } from '../../id.js';
import { knowledgeDocumentTags, knowledgeTags } from '../../schema.js';
import {
  deleteById,
  firstOrNull,
  firstOrThrow,
  getById,
  getOneWhere,
  indexBy,
  replaceChildren,
} from '../crud.js';
import { INSERT_CHUNK, type KnowledgeTagRow } from './shared.js';

export function findTagByName(
  db: Database,
  baseId: string,
  name: string,
): Promise<KnowledgeTagRow | null> {
  return getOneWhere(
    db,
    knowledgeTags,
    and(eq(knowledgeTags.baseId, baseId), eq(knowledgeTags.name, name)),
  );
}

export async function upsertTag(
  db: Database,
  baseId: string,
  name: string,
): Promise<KnowledgeTagRow> {
  return firstOrThrow(await upsertTags(db, baseId, [name]), 'knowledge tag upsert');
}

export async function upsertTags(
  db: DbHandle,
  baseId: string,
  names: string[],
): Promise<KnowledgeTagRow[]> {
  if (names.length === 0) return [];
  const unique = [...new Set(names)];
  const rows: KnowledgeTagRow[] = [];
  for (let i = 0; i < unique.length; i += INSERT_CHUNK) {
    rows.push(
      ...(await db
        .insert(knowledgeTags)
        .values(
          unique
            .slice(i, i + INSERT_CHUNK)
            .map((name) => ({ id: newId('knowledgeTag'), baseId, name })),
        )
        .onConflictDoNothing()
        .returning()),
    );
  }
  const returned = new Set(rows.map((row) => row.name));
  const missing = unique.filter((name) => !returned.has(name));
  if (missing.length > 0) {
    rows.push(
      ...(await db
        .select()
        .from(knowledgeTags)
        .where(and(eq(knowledgeTags.baseId, baseId), inArray(knowledgeTags.name, missing)))),
    );
  }
  const byName = indexBy(rows, (row) => row.name);
  return unique.map((name) => {
    const row = byName.get(name);
    if (!row) throw new Error('knowledge tag upsert lost its row');
    return row;
  });
}

export function getTag(db: Database, id: string): Promise<KnowledgeTagRow | null> {
  return getById(db, knowledgeTags, id);
}

export function listTags(db: Database, baseId: string): Promise<KnowledgeTagRow[]> {
  return db
    .select()
    .from(knowledgeTags)
    .where(eq(knowledgeTags.baseId, baseId))
    .orderBy(asc(knowledgeTags.name));
}

export async function updateTag(
  db: Database,
  id: string,
  name: string,
): Promise<KnowledgeTagRow | null> {
  return firstOrNull(
    await db.update(knowledgeTags).set({ name }).where(eq(knowledgeTags.id, id)).returning(),
  );
}

export function deleteTag(db: Database, id: string): Promise<boolean> {
  return deleteById(db, knowledgeTags, id);
}

export async function setDocumentTags(
  db: Database,
  documentId: string,
  tagIds: string[],
): Promise<void> {
  const unique = [...new Set(tagIds)];
  await db.transaction((tx) =>
    replaceChildren(
      tx,
      knowledgeDocumentTags,
      knowledgeDocumentTags.documentId,
      documentId,
      unique.map((tagId) => ({ documentId, tagId, origin: 'manual' as const })),
    ),
  );
}

export async function reconcileDocumentTags(
  db: Database,
  documentId: string,
  baseId: string,
  names: string[],
): Promise<void> {
  const targetIds = new Set((await upsertTags(db, baseId, names)).map((row) => row.id));
  await db.transaction(async (tx) => {
    const current = await tx
      .select({ tagId: knowledgeDocumentTags.tagId })
      .from(knowledgeDocumentTags)
      .where(eq(knowledgeDocumentTags.documentId, documentId));
    const currentIds = new Set(current.map((row) => row.tagId));
    const removed = [...currentIds].filter((tagId) => !targetIds.has(tagId));
    if (removed.length > 0) {
      await tx
        .delete(knowledgeDocumentTags)
        .where(
          and(
            eq(knowledgeDocumentTags.documentId, documentId),
            inArray(knowledgeDocumentTags.tagId, removed),
          ),
        );
    }
    const added = [...targetIds].filter((tagId) => !currentIds.has(tagId));
    if (added.length > 0) {
      await tx
        .insert(knowledgeDocumentTags)
        .values(added.map((tagId) => ({ documentId, tagId, origin: 'manual' as const })))
        .onConflictDoNothing();
    }
  });
}

export async function replaceAutoTags(
  db: Database,
  documentId: string,
  tagIds: string[],
): Promise<void> {
  const unique = [...new Set(tagIds)];
  await db.transaction(async (tx) => {
    await tx
      .delete(knowledgeDocumentTags)
      .where(
        and(
          eq(knowledgeDocumentTags.documentId, documentId),
          eq(knowledgeDocumentTags.origin, 'auto'),
        ),
      );
    if (unique.length > 0) {
      await tx
        .insert(knowledgeDocumentTags)
        .values(unique.map((tagId) => ({ documentId, tagId, origin: 'auto' as const })))
        .onConflictDoNothing();
    }
  });
}

export function getDocumentTagRows(
  db: Database,
  documentId: string,
): Promise<{ tagId: string; name: string; origin: 'manual' | 'auto' }[]> {
  return db
    .select({
      tagId: knowledgeDocumentTags.tagId,
      name: knowledgeTags.name,
      origin: knowledgeDocumentTags.origin,
    })
    .from(knowledgeDocumentTags)
    .innerJoin(knowledgeTags, eq(knowledgeTags.id, knowledgeDocumentTags.tagId))
    .where(eq(knowledgeDocumentTags.documentId, documentId))
    .orderBy(asc(knowledgeTags.name));
}

export async function getDocumentTagNames(
  db: Database,
  documentIds: string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>(documentIds.map((id) => [id, []]));
  if (documentIds.length === 0) return result;
  const rows = await db
    .select({ documentId: knowledgeDocumentTags.documentId, name: knowledgeTags.name })
    .from(knowledgeDocumentTags)
    .innerJoin(knowledgeTags, eq(knowledgeTags.id, knowledgeDocumentTags.tagId))
    .where(inArray(knowledgeDocumentTags.documentId, documentIds))
    .orderBy(asc(knowledgeTags.name));
  for (const row of rows) result.get(row.documentId)?.push(row.name);
  return result;
}
