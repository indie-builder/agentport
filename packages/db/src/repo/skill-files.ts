import { fail } from '@agentport/core';
import { findSkillResourcePathConflict } from '@agentport/shared';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import { skillFiles } from '../schema.js';
import { deleteWhere, insertOne, mapGroupBy } from './crud.js';

export type SkillFileRow = typeof skillFiles.$inferSelect;

export async function listSkillFiles(db: Database, skillId: string): Promise<SkillFileRow[]> {
  return db
    .select()
    .from(skillFiles)
    .where(eq(skillFiles.skillId, skillId))
    .orderBy(asc(skillFiles.path), asc(skillFiles.id));
}

export async function getSkillFilesBySkillIds(
  db: DbHandle,
  skillIds: string[],
): Promise<Map<string, SkillFileRow[]>> {
  if (skillIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(skillFiles)
    .where(inArray(skillFiles.skillId, skillIds))
    .orderBy(asc(skillFiles.path), asc(skillFiles.id));
  return mapGroupBy(rows, (row) => row.skillId);
}

export async function upsertSkillFile(
  db: Database,
  skillId: string,
  path: string,
  content: string,
): Promise<SkillFileRow> {
  const existing = await db
    .select({ path: skillFiles.path })
    .from(skillFiles)
    .where(eq(skillFiles.skillId, skillId));
  const conflict = findSkillResourcePathConflict([
    ...existing.filter((file) => file.path !== path).map((file) => file.path),
    path,
  ]);
  if (conflict) {
    fail('INVALID_INPUT', `资源路径「${conflict.path}」与「${conflict.conflictingPath}」冲突`, {
      path: conflict.path,
    });
  }
  return insertOne(
    await db
      .insert(skillFiles)
      .values({ id: newId('skillFile'), skillId, path, content })
      .onConflictDoUpdate({
        target: [skillFiles.skillId, skillFiles.path],
        set: { content },
      })
      .returning(),
    'skill file upsert',
  );
}

export function deleteSkillFile(db: Database, skillId: string, path: string): Promise<boolean> {
  return deleteWhere(
    db,
    skillFiles,
    and(eq(skillFiles.skillId, skillId), eq(skillFiles.path, path)),
  );
}
