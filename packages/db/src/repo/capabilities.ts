import { fail, type SkillProvenance } from '@agentport/core';
import {
  type Agent,
  findSkillResourcePathConflict,
  type ResourceAccessFilter,
} from '@agentport/shared';
import { and, asc, count, eq, getTableColumns, inArray } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import { agentPlugins, agentSkills, pluginFiles, plugins, skillFiles, skills } from '../schema.js';
import { resourceScopeWhere } from './access.js';
import {
  defined,
  definedPatch,
  deleteById,
  deleteWhere,
  eqIf,
  firstOrNull,
  getById,
  getOneWhere,
  insertNew,
  insertOne,
  mapGroupBy,
  replaceChildren,
  touchUpdatedAt,
  updateById,
  updateOne,
  updateWithStaleCheck,
} from './crud.js';
import { keysetPage } from './pagination.js';

type SkillRow = typeof skills.$inferSelect;
type PluginRow = typeof plugins.$inferSelect;

interface SkillWrite {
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

interface PluginFileWrite {
  path: string;
  content: string;
  executable?: boolean;
}

type PluginWrite = Pick<PluginRow, 'slug' | 'runtimeName' | 'name'> &
  Partial<Pick<PluginRow, 'description' | 'version' | 'manifest' | 'sourceId' | 'ownerBusinessId'>>;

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

const transitionSkillStatus = (
  db: Database,
  id: string,
  fromStatuses: readonly SkillRow['status'][],
  set: PgUpdateSetSource<typeof skills>,
) =>
  updateOne(db, skills, and(eq(skills.id, id), inArray(skills.status, [...fromStatuses])), {
    ...set,
    updatedAt: touchUpdatedAt(skills.updatedAt),
  });

export const skillsRepo = {
  toSkillDefinition,
  listSkills: (
    db: Database,
    options: {
      access?: ResourceAccessFilter | undefined;
      status?: SkillRow['status'] | undefined;
      limit: number;
      cursor?: string | undefined;
    },
  ) =>
    keysetPage(db, {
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
    }),
  getSkill: (db: Database, id: string) => getById(db, skills, id),
  getSkillBySourceId: (db: Database, sourceId: string) =>
    getOneWhere(db, skills, eq(skills.sourceId, sourceId)),
  createSkill: (db: Database, input: SkillWrite) =>
    insertNew(db, skills, 'skill', { ...input, sourceId: input.sourceId ?? null }),
  createSkillWithFiles(
    db: Database,
    input: SkillWrite,
    files: Array<{ path: string; content: string }>,
  ) {
    const conflict = findSkillResourcePathConflict(files.map((f) => f.path));
    if (conflict)
      fail('INVALID_INPUT', `资源路径「${conflict.path}」与「${conflict.conflictingPath}」冲突`, {
        path: conflict.path,
      });
    return db.transaction(async (tx) => {
      const row = await insertNew(tx, skills, 'skill', {
        ...input,
        sourceId: input.sourceId ?? null,
      });
      if (files.length > 0) {
        await tx.insert(skillFiles).values(
          files.map((f) => ({
            id: newId('skillFile'),
            skillId: row.id,
            path: f.path,
            content: f.content,
          })),
        );
      }
      return row;
    });
  },
  updateSkill: (db: Database, id: string, patch: Partial<SkillWrite>, expectedUpdatedAt?: Date) =>
    updateWithStaleCheck(db, skills, {
      where: eq(skills.id, id),
      set: patch,
      expectedUpdatedAt,
      staleMessage: '技能已被修改，请刷新后重试',
    }),
  submitSkillForReview: (db: Database, id: string) =>
    transitionSkillStatus(db, id, ['draft', 'rejected'], {
      status: 'pending',
      submittedAt: new Date(),
      reviewedAt: null,
      reviewedBy: null,
      reviewNote: null,
    }),
  approveSkill: (db: Database, id: string, reviewer: string) =>
    transitionSkillStatus(db, id, ['pending'], {
      status: 'published',
      reviewedAt: new Date(),
      reviewedBy: reviewer,
      reviewNote: null,
    }),
  rejectSkill: (db: Database, id: string, reviewer: string, note: string) =>
    transitionSkillStatus(db, id, ['pending'], {
      status: 'rejected',
      reviewedAt: new Date(),
      reviewedBy: reviewer,
      reviewNote: note,
    }),
  deleteSkill: (db: Database, id: string) => deleteById(db, skills, id),
};

export async function getSkillFilesBySkillIds(db: DbHandle, skillIds: string[]) {
  if (skillIds.length === 0) return new Map<string, (typeof skillFiles.$inferSelect)[]>();
  return mapGroupBy(
    await db
      .select()
      .from(skillFiles)
      .where(inArray(skillFiles.skillId, skillIds))
      .orderBy(asc(skillFiles.path), asc(skillFiles.id)),
    (r) => r.skillId,
  );
}

export const skillFilesRepo = {
  listSkillFiles: (db: Database, skillId: string) =>
    db
      .select()
      .from(skillFiles)
      .where(eq(skillFiles.skillId, skillId))
      .orderBy(asc(skillFiles.path), asc(skillFiles.id)),
  getSkillFilesBySkillIds,
  async upsertSkillFile(db: Database, skillId: string, path: string, content: string) {
    const existing = await db
      .select({ path: skillFiles.path })
      .from(skillFiles)
      .where(eq(skillFiles.skillId, skillId));
    const conflict = findSkillResourcePathConflict([
      ...existing.filter((f) => f.path !== path).map((f) => f.path),
      path,
    ]);
    if (conflict)
      fail('INVALID_INPUT', `资源路径「${conflict.path}」与「${conflict.conflictingPath}」冲突`, {
        path: conflict.path,
      });
    return insertOne(
      await db
        .insert(skillFiles)
        .values({ id: newId('skillFile'), skillId, path, content })
        .onConflictDoUpdate({ target: [skillFiles.skillId, skillFiles.path], set: { content } })
        .returning(),
      'skill file upsert',
    );
  },
  deleteSkillFile: (db: Database, skillId: string, path: string) =>
    deleteWhere(db, skillFiles, and(eq(skillFiles.skillId, skillId), eq(skillFiles.path, path))),
};

const toPluginFileRows = (pluginId: string, files: PluginFileWrite[]) =>
  files.map((f) => ({
    id: newId('pluginFile'),
    pluginId,
    path: f.path,
    content: f.content,
    executable: f.executable ?? false,
  }));

export async function getPluginFilesByPluginIds(db: DbHandle, pluginIds: string[]) {
  if (pluginIds.length === 0) return new Map<string, (typeof pluginFiles.$inferSelect)[]>();
  return mapGroupBy(
    await db
      .select()
      .from(pluginFiles)
      .where(inArray(pluginFiles.pluginId, pluginIds))
      .orderBy(asc(pluginFiles.path), asc(pluginFiles.id)),
    (r) => r.pluginId,
  );
}

export async function listAgentPluginBindingInputs(db: DbHandle, agentIds: string[]) {
  const out = new Map<string, Agent['pluginBindings']>();
  if (agentIds.length === 0) return out;
  const rows = await db
    .select({
      agentId: agentPlugins.agentId,
      pluginId: agentPlugins.pluginId,
      allowHooks: agentPlugins.allowHooks,
      allowMcp: agentPlugins.allowMcp,
    })
    .from(agentPlugins)
    .where(inArray(agentPlugins.agentId, agentIds))
    .orderBy(asc(agentPlugins.agentId), asc(agentPlugins.pluginId));
  for (const [agentId, items] of mapGroupBy(rows, (row) => row.agentId)) {
    out.set(
      agentId,
      items.map(({ pluginId, allowHooks, allowMcp }) => ({ pluginId, allowHooks, allowMcp })),
    );
  }
  return out;
}

export const pluginsRepo = {
  listPlugins: (
    db: Database,
    options: {
      access?: ResourceAccessFilter | undefined;
      limit: number;
      cursor?: string | undefined;
    },
  ) =>
    keysetPage(db, {
      table: plugins,
      column: plugins.createdAt,
      direction: 'asc',
      limit: options.limit,
      cursor: options.cursor,
      where: [
        defined(options.access, (access) =>
          resourceScopeWhere(access, plugins.id, plugins.ownerBusinessId),
        ),
      ],
      load: ({ where, limit }) =>
        db
          .select({ ...getTableColumns(plugins), agentCount: count(agentPlugins.agentId) })
          .from(plugins)
          .leftJoin(agentPlugins, eq(agentPlugins.pluginId, plugins.id))
          .where(where)
          .groupBy(plugins.id)
          .orderBy(asc(plugins.createdAt), asc(plugins.id))
          .limit(limit),
    }),
  getPlugin: (db: Database, id: string) => getById(db, plugins, id),
  async getPluginWithAgentCount(db: Database, id: string) {
    return firstOrNull(
      await db
        .select({ ...getTableColumns(plugins), agentCount: count(agentPlugins.agentId) })
        .from(plugins)
        .leftJoin(agentPlugins, eq(agentPlugins.pluginId, plugins.id))
        .where(eq(plugins.id, id))
        .groupBy(plugins.id)
        .limit(1),
    );
  },
  getPluginBySourceId: (db: Database, sourceId: string) =>
    getOneWhere(db, plugins, eq(plugins.sourceId, sourceId)),
  async getImportedPluginSourceIds(db: DbHandle, sourceIds: string[]) {
    if (sourceIds.length === 0) return new Set<string>();
    const rows = await db
      .select({ sourceId: plugins.sourceId })
      .from(plugins)
      .where(inArray(plugins.sourceId, sourceIds));
    return new Set(rows.map((r) => r.sourceId).filter((id): id is string => id !== null));
  },
  createPluginWithFiles: (db: Database, input: PluginWrite, files: PluginFileWrite[]) =>
    db.transaction(async (tx) => {
      const row = await insertNew(tx, plugins, 'plugin', input);
      if (files.length > 0) await tx.insert(pluginFiles).values(toPluginFileRows(row.id, files));
      return row;
    }),
  replacePluginWithFiles: (
    db: Database,
    id: string,
    patch: Partial<PluginWrite>,
    files: PluginFileWrite[],
  ) =>
    db.transaction(async (tx) => {
      const row = await updateById(tx, plugins, id, {
        ...patch,
        updatedAt: touchUpdatedAt(plugins.updatedAt),
      });
      if (!row) return null;
      await replaceChildren(tx, pluginFiles, pluginFiles.pluginId, id, toPluginFileRows(id, files));
      return row;
    }),
  updatePluginMeta: (
    db: Database,
    id: string,
    patch: Partial<PluginWrite>,
    expectedUpdatedAt?: Date,
  ) =>
    updateWithStaleCheck(db, plugins, {
      where: eq(plugins.id, id),
      set: patch,
      expectedUpdatedAt,
      staleMessage: '插件已被修改，请刷新后重试',
    }),
  deletePlugin: (db: Database, id: string) => deleteById(db, plugins, id),
  listPluginFiles: (db: Database, pluginId: string) =>
    db
      .select()
      .from(pluginFiles)
      .where(eq(pluginFiles.pluginId, pluginId))
      .orderBy(asc(pluginFiles.path), asc(pluginFiles.id)),
  getPluginFilesByPluginIds,
  listAgentPluginBindings: (db: Database, agentId: string) =>
    db
      .select({
        plugin: getTableColumns(plugins),
        allowHooks: agentPlugins.allowHooks,
        allowMcp: agentPlugins.allowMcp,
      })
      .from(agentPlugins)
      .innerJoin(plugins, eq(plugins.id, agentPlugins.pluginId))
      .where(eq(agentPlugins.agentId, agentId))
      .orderBy(asc(plugins.createdAt), asc(plugins.id)),
  listAgentPluginBindingInputs,
};
