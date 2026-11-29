import type { Agent, ResourceAccessFilter } from '@agentport/shared';
import { asc, count, eq, getTableColumns, inArray } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import { agentPlugins, pluginFiles, plugins } from '../schema.js';
import { resourceScopeWhere } from './access.js';
import {
  deleteById,
  firstOrNull,
  getById,
  getOneWhere,
  insertOne,
  mapGroupBy,
  replaceChildren,
  updateWithStaleCheck,
} from './crud.js';
import { touchUpdatedAt } from './freshness.js';
import { type CursorPage, keysetPage } from './pagination.js';
import { defined } from './query-helpers.js';

export type PluginRow = typeof plugins.$inferSelect;
export type PluginWithAgentCount = PluginRow & { agentCount: number };
export type PluginFileRow = typeof pluginFiles.$inferSelect;

export interface PluginFileWrite {
  path: string;
  content: string;
  executable?: boolean;
}

export type PluginWrite = Pick<PluginRow, 'slug' | 'runtimeName' | 'name'> &
  Partial<Pick<PluginRow, 'description' | 'version' | 'manifest' | 'sourceId' | 'ownerBusinessId'>>;

export interface AgentPluginBinding {
  plugin: PluginRow;
  allowHooks: boolean;
  allowMcp: boolean;
}

function toPluginFileRows(pluginId: string, files: PluginFileWrite[]) {
  return files.map((file) => ({
    id: newId('pluginFile'),
    pluginId,
    path: file.path,
    content: file.content,
    executable: file.executable ?? false,
  }));
}

export function listPlugins(
  db: Database,
  options: {
    access?: ResourceAccessFilter | undefined;
    limit: number;
    cursor?: string | undefined;
  },
): Promise<CursorPage<PluginWithAgentCount> | null> {
  return keysetPage(db, {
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
  });
}

export function getPlugin(db: Database, id: string): Promise<PluginRow | null> {
  return getById(db, plugins, id);
}

export async function getPluginWithAgentCount(
  db: Database,
  id: string,
): Promise<PluginWithAgentCount | null> {
  return firstOrNull(
    await db
      .select({ ...getTableColumns(plugins), agentCount: count(agentPlugins.agentId) })
      .from(plugins)
      .leftJoin(agentPlugins, eq(agentPlugins.pluginId, plugins.id))
      .where(eq(plugins.id, id))
      .groupBy(plugins.id)
      .limit(1),
  );
}

export function getPluginBySourceId(db: Database, sourceId: string): Promise<PluginRow | null> {
  return getOneWhere(db, plugins, eq(plugins.sourceId, sourceId));
}

export async function getImportedPluginSourceIds(
  db: Database,
  sourceIds: string[],
): Promise<Set<string>> {
  if (sourceIds.length === 0) return new Set();
  const rows = await db
    .select({ sourceId: plugins.sourceId })
    .from(plugins)
    .where(inArray(plugins.sourceId, sourceIds));
  return new Set(rows.map((row) => row.sourceId).filter((id): id is string => id !== null));
}

export async function createPluginWithFiles(
  db: Database,
  input: PluginWrite,
  files: PluginFileWrite[],
): Promise<PluginRow> {
  return db.transaction(async (tx) => {
    const row = insertOne(
      await tx
        .insert(plugins)
        .values({ id: newId('plugin'), ...input })
        .returning(),
      'plugin',
    );
    if (files.length > 0) await tx.insert(pluginFiles).values(toPluginFileRows(row.id, files));
    return row;
  });
}

export async function replacePluginWithFiles(
  db: Database,
  id: string,
  patch: Partial<PluginWrite>,
  files: PluginFileWrite[],
): Promise<PluginRow | null> {
  return db.transaction(async (tx) => {
    const row = firstOrNull(
      await tx
        .update(plugins)
        .set({ ...patch, updatedAt: touchUpdatedAt(plugins.updatedAt) })
        .where(eq(plugins.id, id))
        .returning(),
    );
    if (!row) return null;
    await replaceChildren(tx, pluginFiles, pluginFiles.pluginId, id, toPluginFileRows(id, files));
    return row;
  });
}

export function updatePluginMeta(
  db: Database,
  id: string,
  patch: Partial<PluginWrite>,
  expectedUpdatedAt?: Date,
): Promise<PluginRow | null> {
  return updateWithStaleCheck(db, plugins, {
    where: eq(plugins.id, id),
    set: patch,
    expectedUpdatedAt,
    staleMessage: '插件已被修改，请刷新后重试',
  });
}

export function deletePlugin(db: Database, id: string): Promise<boolean> {
  return deleteById(db, plugins, id);
}

export async function listPluginFiles(db: Database, pluginId: string): Promise<PluginFileRow[]> {
  return db
    .select()
    .from(pluginFiles)
    .where(eq(pluginFiles.pluginId, pluginId))
    .orderBy(asc(pluginFiles.path), asc(pluginFiles.id));
}

export async function getPluginFilesByPluginIds(
  db: DbHandle,
  pluginIds: string[],
): Promise<Map<string, PluginFileRow[]>> {
  if (pluginIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(pluginFiles)
    .where(inArray(pluginFiles.pluginId, pluginIds))
    .orderBy(asc(pluginFiles.path), asc(pluginFiles.id));
  return mapGroupBy(rows, (row) => row.pluginId);
}

export async function listAgentPluginBindings(
  db: Database,
  agentId: string,
): Promise<AgentPluginBinding[]> {
  return db
    .select({
      plugin: getTableColumns(plugins),
      allowHooks: agentPlugins.allowHooks,
      allowMcp: agentPlugins.allowMcp,
    })
    .from(agentPlugins)
    .innerJoin(plugins, eq(plugins.id, agentPlugins.pluginId))
    .where(eq(agentPlugins.agentId, agentId))
    .orderBy(asc(plugins.createdAt), asc(plugins.id));
}

export async function listAgentPluginBindingInputs(
  db: DbHandle,
  agentIds: string[],
): Promise<Map<string, Agent['pluginBindings']>> {
  if (agentIds.length === 0) return new Map();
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
  const out = new Map<string, Agent['pluginBindings']>();
  for (const [agentId, items] of mapGroupBy(rows, (row) => row.agentId)) {
    out.set(
      agentId,
      items.map(({ pluginId, allowHooks, allowMcp }) => ({ pluginId, allowHooks, allowMcp })),
    );
  }
  return out;
}
