import { fail, type SkillProvenance } from '@agentport/core';
import { findSkillResourcePathConflict, type ResourceAccessFilter } from '@agentport/shared';
import { and, asc, count, eq, getTableColumns, inArray } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { Database } from '../client.js';
import { newId } from '../id.js';
import { agentSkills, skillFiles, skills } from '../schema.js';
import { resourceScopeWhere } from './access.js';
import {
  deleteById,
  firstOrNull,
  getById,
  getOneWhere,
  insertOne,
  updateWithStaleCheck,
} from './crud.js';
import { touchUpdatedAt } from './freshness.js';
import { type CursorPage, keysetPage } from './pagination.js';
import { defined, definedPatch, eqIf } from './query-helpers.js';

export type SkillRow = typeof skills.$inferSelect;
export type SkillWithAgentCount = SkillRow & { agentCount: number };

export function toSkillDefinition(
  row: Pick<
    SkillRow,
    'slug' | 'name' | 'description' | 'body' | 'license' | 'compatibility' | 'metadata'
  >,
): Pick<SkillRow, 'slug' | 'name' | 'description' | 'body'> & SkillProvenance {
  return {
    slug: row.slug,
    name: row.name,
    description: row.description,
    body: row.body,
    ...definedPatch({
      license: row.license ?? undefined,
      compatibility: row.compatibility ?? undefined,
      metadata: Object.keys(row.metadata).length === 0 ? undefined : row.metadata,
    }),
  };
}

export interface SkillWrite {
  slug: string;
  name: string;
  description: string;
  body: string;
  license?: string | null | undefined;
  compatibility?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
  sourceId?: string | null;
  ownerBusinessId?: string | null;
  status?: SkillRow['status'];
}

export function listSkills(
  db: Database,
  options: {
    access?: ResourceAccessFilter | undefined;
    status?: SkillRow['status'] | undefined;
    limit: number;
    cursor?: string | undefined;
  },
): Promise<CursorPage<SkillWithAgentCount> | null> {
  return keysetPage(db, {
    table: skills,
    column: skills.name,
    direction: 'asc',
    limit: options.limit,
    cursor: options.cursor,
    cursorKind: 'text',
    stripCursorValue: true,
    where: [
      defined(options.access, (access) =>
        resourceScopeWhere(access, skills.id, skills.ownerBusinessId),
      ),
      eqIf(skills.status, options.status),
    ],
    load: ({ where, limit }) =>
      db
        .select({
          ...getTableColumns(skills),
          cursorValue: skills.name,
          agentCount: count(agentSkills.agentId),
        })
        .from(skills)
        .leftJoin(agentSkills, eq(agentSkills.skillId, skills.id))
        .where(where)
        .groupBy(skills.id)
        .orderBy(asc(skills.name), asc(skills.id))
        .limit(limit),
  });
}

export function getSkill(db: Database, id: string): Promise<SkillRow | null> {
  return getById(db, skills, id);
}

export function getSkillBySourceId(db: Database, sourceId: string): Promise<SkillRow | null> {
  return getOneWhere(db, skills, eq(skills.sourceId, sourceId));
}

export async function createSkill(db: Database, input: SkillWrite): Promise<SkillRow> {
  return insertOne(
    await db
      .insert(skills)
      .values({ id: newId('skill'), ...input, sourceId: input.sourceId ?? null })
      .returning(),
    'skill',
  );
}

export async function createSkillWithFiles(
  db: Database,
  input: SkillWrite,
  files: Array<{ path: string; content: string }>,
): Promise<SkillRow> {
  const conflict = findSkillResourcePathConflict(files.map((file) => file.path));
  if (conflict) {
    fail('INVALID_INPUT', `资源路径「${conflict.path}」与「${conflict.conflictingPath}」冲突`, {
      path: conflict.path,
    });
  }
  return db.transaction(async (tx) => {
    const row = insertOne(
      await tx
        .insert(skills)
        .values({ id: newId('skill'), ...input, sourceId: input.sourceId ?? null })
        .returning(),
      'skill',
    );
    if (files.length > 0) {
      await tx.insert(skillFiles).values(
        files.map((file) => ({
          id: newId('skillFile'),
          skillId: row.id,
          path: file.path,
          content: file.content,
        })),
      );
    }
    return row;
  });
}

export function updateSkill(
  db: Database,
  id: string,
  patch: Partial<SkillWrite>,
  expectedUpdatedAt?: Date,
): Promise<SkillRow | null> {
  return updateWithStaleCheck(db, skills, {
    where: eq(skills.id, id),
    set: patch,
    expectedUpdatedAt,
    staleMessage: '技能已被修改，请刷新后重试',
  });
}

async function transitionSkillStatus(
  db: Database,
  id: string,
  fromStatuses: readonly SkillRow['status'][],
  set: PgUpdateSetSource<typeof skills>,
): Promise<SkillRow | null> {
  return firstOrNull(
    await db
      .update(skills)
      .set({ ...set, updatedAt: touchUpdatedAt(skills.updatedAt) })
      .where(and(eq(skills.id, id), inArray(skills.status, [...fromStatuses])))
      .returning(),
  );
}

export function submitSkillForReview(db: Database, id: string): Promise<SkillRow | null> {
  return transitionSkillStatus(db, id, ['draft', 'rejected'], {
    status: 'pending',
    submittedAt: new Date(),
    reviewedAt: null,
    reviewedBy: null,
    reviewNote: null,
  });
}

export function approveSkill(db: Database, id: string, reviewer: string): Promise<SkillRow | null> {
  return transitionSkillStatus(db, id, ['pending'], {
    status: 'published',
    reviewedAt: new Date(),
    reviewedBy: reviewer,
    reviewNote: null,
  });
}

export function rejectSkill(
  db: Database,
  id: string,
  reviewer: string,
  note: string,
): Promise<SkillRow | null> {
  return transitionSkillStatus(db, id, ['pending'], {
    status: 'rejected',
    reviewedAt: new Date(),
    reviewedBy: reviewer,
    reviewNote: note,
  });
}

export function deleteSkill(db: Database, id: string): Promise<boolean> {
  return deleteById(db, skills, id);
}
