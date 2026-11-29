import { and, asc, eq, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { newId } from '../../id.js';
import { knowledgeModelProfiles } from '../../schema.js';
import { deleteById, firstOrNull, getById, getOneWhere, insertOne } from '../crud.js';
import { definedPatch } from '../query-helpers.js';
import type { KnowledgeModelProfileRow } from './shared.js';

export interface CreateModelProfileInput {
  kind: KnowledgeModelProfileRow['kind'];
  name: string;
  endpointUrl: string;
  model: string;
  dimensions: number | null;
  embeddingProtocol?: KnowledgeModelProfileRow['embeddingProtocol'];
  imageInputEnabled?: boolean;
  secretsEncrypted: string | null;
  enabled: boolean;
}

export async function createModelProfile(
  db: DbHandle,
  input: CreateModelProfileInput,
): Promise<KnowledgeModelProfileRow> {
  return insertOne(
    await db
      .insert(knowledgeModelProfiles)
      .values({ id: newId('knowledgeModelProfile'), ...input })
      .returning(),
    'knowledge model profile',
  );
}

export type ModelProfileListRow = Omit<KnowledgeModelProfileRow, 'secretsEncrypted'> & {
  hasSecret: boolean;
};

export async function listModelProfiles(db: Database): Promise<ModelProfileListRow[]> {
  return db
    .select({
      id: knowledgeModelProfiles.id,
      kind: knowledgeModelProfiles.kind,
      name: knowledgeModelProfiles.name,
      endpointUrl: knowledgeModelProfiles.endpointUrl,
      model: knowledgeModelProfiles.model,
      dimensions: knowledgeModelProfiles.dimensions,
      embeddingProtocol: knowledgeModelProfiles.embeddingProtocol,
      imageInputEnabled: knowledgeModelProfiles.imageInputEnabled,
      enabled: knowledgeModelProfiles.enabled,
      createdAt: knowledgeModelProfiles.createdAt,
      updatedAt: knowledgeModelProfiles.updatedAt,
      hasSecret: sql<boolean>`${knowledgeModelProfiles.secretsEncrypted} is not null`,
    })
    .from(knowledgeModelProfiles)
    .orderBy(asc(knowledgeModelProfiles.kind), asc(knowledgeModelProfiles.name));
}

export function getModelProfileWithSecret(
  db: Database,
  id: string,
): Promise<KnowledgeModelProfileRow | null> {
  return getById(db, knowledgeModelProfiles, id);
}

export function findModelProfileByName(
  db: DbHandle,
  kind: KnowledgeModelProfileRow['kind'],
  name: string,
): Promise<KnowledgeModelProfileRow | null> {
  return getOneWhere(
    db,
    knowledgeModelProfiles,
    and(eq(knowledgeModelProfiles.kind, kind), eq(knowledgeModelProfiles.name, name)),
  );
}

export function deleteModelProfile(db: DbHandle, id: string): Promise<boolean> {
  return deleteById(db, knowledgeModelProfiles, id);
}

export interface ModelProfilePatch {
  name?: string | undefined;
  endpointUrl?: string | undefined;
  model?: string | undefined;
  dimensions?: number | null | undefined;
  embeddingProtocol?: KnowledgeModelProfileRow['embeddingProtocol'] | undefined;
  imageInputEnabled?: boolean | undefined;
  secretsEncrypted?: string | null | undefined;
  enabled?: boolean | undefined;
}

export async function updateModelProfile(
  db: Database,
  id: string,
  patch: ModelProfilePatch,
): Promise<KnowledgeModelProfileRow | null> {
  return firstOrNull(
    await db
      .update(knowledgeModelProfiles)
      .set({ ...definedPatch({ ...patch }), updatedAt: new Date() })
      .where(eq(knowledgeModelProfiles.id, id))
      .returning(),
  );
}
