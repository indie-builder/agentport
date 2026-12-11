import { AppError, CONFIG_STALE_MESSAGE, fail, type SkillProvenance } from '@agentport/core';
import {
  type Agent,
  type ApiToolInput,
  findSkillResourcePathConflict,
  type ResolvedRuntimeEnvironment,
  type ResourceAccessFilter,
} from '@agentport/shared';
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNull,
  ne,
  type SQL,
  sql,
  type SQLWrapper,
} from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import { keysetPage, resourceScopeWhere } from './crud.js';

const {
  agentPlugins: ap,
  agentSkills: ask,
  apiTools: at,
  approvalRequests: apr,
  knowledgeBases: kb,
  pluginFiles: pf,
  plugins: pl,
  servers: sv,
  skillFiles: sf,
  skills: sk,
  toolApprovalPolicies: tap,
} = S;

export type ServerRow = typeof sv.$inferSelect;
export type ApiToolRow = typeof at.$inferSelect;
export type SkillRow = typeof sk.$inferSelect;
export type SkillWithAgentCount = SkillRow & { agentCount: number };
export type PluginRow = typeof pl.$inferSelect;
export type PluginWithAgentCount = PluginRow & { agentCount: number };

type ServerWrite = {
  name: string;
  kind: 'stdio' | 'http' | 'generated';
  description: string;
  config: Record<string, unknown>;
  secretsEncrypted: string | null;
};

export type ApiToolWrite = {
  serverId: string;
  name: string;
  description: string;
  method: string;
  pathTemplate: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | null;
  paramsIn: 'query' | 'body';
  approvalMode: 'allow' | 'ask' | 'deny';
};

export type ApiToolPatch = C.PatchOf<
  Pick<
    ApiToolRow,
    'name' | 'description' | 'pathTemplate' | 'inputSchema' | 'outputSchema' | 'paramsIn' | 'enabled' | 'approvalMode'
  > & {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  }
>;

export type SkillWrite = {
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
};

type PluginWrite = Pick<PluginRow, 'slug' | 'runtimeName' | 'name'> &
  Partial<Pick<PluginRow, 'description' | 'version' | 'manifest' | 'sourceId' | 'ownerBusinessId'>>;
type PluginFileWrite = { path: string; content: string; executable?: boolean };

// ── Servers & API tools ───────────────────────────────────────────────────────

export const listServerPage = (
  db: Database,
  o: { access?: ResourceAccessFilter | undefined; cursor?: string | undefined; limit: number },
) =>
  C.listKeyset(db, sv, {
    cursor: o.cursor,
    limit: o.limit,
    direction: 'asc',
    where: [o.access && resourceScopeWhere(o.access, sv.id, sv.ownerBusinessId), ne(sv.kind, 'knowledge')],
  });

export const recordTestResult = async (
  db: Database,
  id: string,
  ok: boolean,
  toolCount: number | null,
  runtimeEnvironment: ResolvedRuntimeEnvironment | null,
) => {
  await db
    .update(sv)
    .set({
      lastTestedAt: new Date(),
      lastTestOk: ok,
      lastToolCount: toolCount,
      lastTestRuntimeEnvironment: runtimeEnvironment,
    })
    .where(eq(sv.id, id));
};

export const getServer = (db: DbHandle, id: string) => C.getById(db, sv, id);

export const getServerAccessRow = async (db: DbHandle, id: string) =>
  C.first(await db.select({ id: sv.id, ownerBusinessId: sv.ownerBusinessId }).from(sv).where(eq(sv.id, id)).limit(1));

export const lockServer = (tx: Transaction, id: string) => C.forUpd(tx, sv, eq(sv.id, id));

export const createServer = (db: DbHandle, input: ServerWrite, ownerBusinessId: string | null) =>
  C.insertOne(db, sv, { id: newId('server'), ...input, ownerBusinessId });

export function createServers(db: DbHandle, inputs: ServerWrite[], ownerBusinessId: string | null) {
  if (inputs.length === 0) return Promise.resolve<ServerRow[]>([]);
  return db.transaction(async (tx) => {
    const taken = await tx
      .select({ name: sv.name })
      .from(sv)
      .where(
        inArray(
          sv.name,
          inputs.map((i) => i.name),
        ),
      );
    if (taken.length > 0) fail('CONFLICT', '已有同名连接器，未导入任何配置');
    return tx
      .insert(sv)
      .values(inputs.map((i) => ({ id: newId('server'), ...i, ownerBusinessId })))
      .returning();
  });
}

export const updateServer = (db: DbHandle, id: string, patch: Partial<ServerWrite>, expectedUpdatedAt?: Date) =>
  C.updateFresh(db, sv, id, patch, expectedUpdatedAt, CONFIG_STALE_MESSAGE);

export const deleteServer = (db: Database, id: string) =>
  db.transaction(async (tx) => {
    await tx.delete(apr).where(and(eq(apr.serverId, id), isNull(apr.runId)));
    return C.deleteById(tx, sv, id);
  });

const MANAGED_META = {
  knowledge: { prefix: 'kb-', key: 'knowledgeBaseId', label: '知识库标识' },
  data_domain: { prefix: 'dd-', key: 'dataDomainId', label: '数据域标识' },
} as const;
type ManagedKind = keyof typeof MANAGED_META;

const managedWhere = (kind: ManagedKind, resourceId: string, serverId?: string) =>
  serverId !== undefined
    ? and(eq(sv.id, serverId), eq(sv.kind, kind))
    : and(eq(sv.kind, kind), sql`${sv.config}->>${MANAGED_META[kind].key} = ${resourceId}`);

async function assertManagedNameFree(tx: Transaction, name: string, label: string, excludeId?: string) {
  const [clash] = await tx.select({ id: sv.id }).from(sv).where(eq(sv.name, name)).limit(1);
  if (clash && clash.id !== excludeId) throw new AppError('CONFLICT', `连接器名称 ${name} 已被占用，请更换${label}`);
}

export async function upsertManagedServer(
  tx: Transaction,
  i: {
    kind: ManagedKind;
    resourceId: string;
    slug: string;
    ownerBusinessId: string | null;
    serverId?: string | undefined;
  },
) {
  const m = MANAGED_META[i.kind];
  const name = `${m.prefix}${i.slug}`;
  const config = { [m.key]: i.resourceId };
  const existing = await C.forUpd(tx, sv, managedWhere(i.kind, i.resourceId, i.serverId));
  if (existing) {
    if (existing.name !== name) await assertManagedNameFree(tx, name, m.label, existing.id);
    if (
      existing.name === name &&
      existing.config[m.key] === i.resourceId &&
      existing.ownerBusinessId === i.ownerBusinessId
    )
      return existing;
    return (
      (await C.updateById(tx, sv, existing.id, {
        name,
        config,
        ownerBusinessId: i.ownerBusinessId,
        updatedAt: C.touchUpdatedAt(sv.updatedAt),
      })) ?? existing
    );
  }
  await assertManagedNameFree(tx, name, m.label);
  return C.insertOne(tx, sv, {
    id: i.serverId ?? newId('server'),
    name,
    kind: i.kind,
    config,
    secretsEncrypted: null,
    ownerBusinessId: i.ownerBusinessId,
  });
}

export const deleteManagedServer = (
  tx: Transaction,
  target: { kind: ManagedKind; resourceId: string; serverId?: string | undefined },
) => C.deleteWhere(tx, sv, managedWhere(target.kind, target.resourceId, target.serverId));

export const countApiTools = (db: Database, serverId: string) => C.countWhere(db, at, eq(at.serverId, serverId));

export const listApiTools = (db: Database, serverId: string) =>
  C.listRows(db, at, {
    where: [eq(at.serverId, serverId)],
    orderBy: [asc(at.createdAt), asc(at.id)],
  });

export const listEnabledGeneratedToolNames = (db: Database, serverIds: string[]) =>
  db
    .select({ serverId: at.serverId, toolName: at.name })
    .from(at)
    .innerJoin(sv, eq(sv.id, at.serverId))
    .where(and(inArray(at.serverId, serverIds), eq(sv.kind, 'generated'), eq(at.enabled, true)));

export const getApiToolByName = (db: DbHandle, serverId: string, toolName: string) =>
  C.getOne(db, at, eq(at.serverId, serverId), eq(at.name, toolName));

export const getApiTool = (db: DbHandle, id: string) => C.getById(db, at, id);

export const createApiTool = (db: DbHandle, input: ApiToolWrite) =>
  C.insertOne(db, at, { id: newId('tool'), ...input });

export const createApiTools = (db: Database, serverId: string, inputs: ApiToolInput[]) =>
  inputs.length === 0
    ? Promise.resolve<ApiToolRow[]>([])
    : db.transaction((tx) =>
        tx
          .insert(at)
          .values(inputs.map((i) => ({ id: newId('tool'), serverId, ...i })))
          .returning(),
      );

export const updateApiTool = (db: Database, serverId: string, toolId: string, patch: ApiToolPatch) =>
  C.updateById(db, at, toolId, C.patchFields(patch), eq(at.serverId, serverId));

export function deleteApiTool(db: DbHandle, serverId: string, toolId: string) {
  return db.transaction(async (tx) => {
    const tool = await C.forUpd(tx, at, eq(at.id, toolId), eq(at.serverId, serverId));
    if (!tool) return null;
    const policies = await tx.select().from(tap).where(eq(tap.toolId, toolId)).orderBy(asc(tap.id));
    const removed = await C.deleteById(tx, at, toolId, eq(at.serverId, serverId));
    return removed ? { tool, policies } : null;
  });
}

// ── Skills & Skill files ──────────────────────────────────────────────────────

export const toSkillDefinition = (
  r: Pick<SkillRow, 'slug' | 'name' | 'description' | 'body' | 'license' | 'compatibility' | 'metadata'>,
): Pick<SkillRow, 'slug' | 'name' | 'description' | 'body'> & SkillProvenance => ({
  slug: r.slug,
  name: r.name,
  description: r.description,
  body: r.body,
  ...(r.license === null ? {} : { license: r.license }),
  ...(r.compatibility === null ? {} : { compatibility: r.compatibility }),
  ...(Object.keys(r.metadata).length === 0 ? {} : { metadata: r.metadata }),
});

export function listSkills(
  db: Database,
  o: {
    access?: ResourceAccessFilter | undefined;
    status?: SkillRow['status'] | undefined;
    limit: number;
    cursor?: string | undefined;
  },
) {
  return keysetPage<SkillWithAgentCount>(db, {
    table: sk,
    column: sk.name,
    direction: 'asc',
    limit: o.limit,
    cursor: o.cursor,
    valueCursor: (r) => r.name,
    cursorKind: 'text',
    where: [o.access && resourceScopeWhere(o.access, sk.id, sk.ownerBusinessId), C.optEq(sk.status, o.status)],
    load: ({ where, limit }) =>
      db
        .select({ ...getTableColumns(sk), agentCount: count(ask.agentId) })
        .from(sk)
        .leftJoin(ask, eq(ask.skillId, sk.id))
        .where(where)
        .groupBy(sk.id)
        .orderBy(asc(sk.name), asc(sk.id))
        .limit(limit),
  });
}

export const getSkill = (db: Database, id: string) => C.getById(db, sk, id);
export const getSkillBySourceId = (db: Database, sourceId: string) => C.getOne(db, sk, eq(sk.sourceId, sourceId));
export const createSkill = (db: Database, input: SkillWrite) =>
  C.insertOne(db, sk, { id: newId('skill'), ...input, sourceId: input.sourceId ?? null });

function assertNoSkillPathConflict(paths: string[]) {
  const c = findSkillResourcePathConflict(paths);
  if (c) fail('INVALID_INPUT', `资源路径「${c.path}」与「${c.conflictingPath}」冲突`, { path: c.path });
}

export function createSkillWithFiles(db: Database, input: SkillWrite, files: { path: string; content: string }[]) {
  assertNoSkillPathConflict(files.map((f) => f.path));
  return db.transaction(async (tx) => {
    const row = await C.insertOne(tx, sk, {
      id: newId('skill'),
      ...input,
      sourceId: input.sourceId ?? null,
    });
    if (files.length > 0)
      await tx.insert(sf).values(
        files.map((f) => ({
          id: newId('skillFile'),
          skillId: row.id,
          path: f.path,
          content: f.content,
        })),
      );
    return row;
  });
}

export const updateSkill = (db: Database, id: string, patch: Partial<SkillWrite>, expectedUpdatedAt?: Date) =>
  C.updateFresh(db, sk, id, patch, expectedUpdatedAt, '技能已被修改，请刷新后重试');

export const submitSkillForReview = (db: Database, id: string) =>
  C.updateById(
    db,
    sk,
    id,
    {
      status: 'pending',
      submittedAt: new Date(),
      reviewedAt: null,
      reviewedBy: null,
      reviewNote: null,
      updatedAt: C.touchUpdatedAt(sk.updatedAt),
    },
    inArray(sk.status, ['draft', 'rejected']),
  );

export const approveSkill = (db: Database, id: string, reviewer: string) =>
  C.updateById(
    db,
    sk,
    id,
    {
      status: 'published',
      reviewedAt: new Date(),
      reviewedBy: reviewer,
      reviewNote: null,
      updatedAt: C.touchUpdatedAt(sk.updatedAt),
    },
    eq(sk.status, 'pending'),
  );

export const rejectSkill = (db: Database, id: string, reviewer: string, note: string) =>
  C.updateById(
    db,
    sk,
    id,
    {
      status: 'rejected',
      reviewedAt: new Date(),
      reviewedBy: reviewer,
      reviewNote: note,
      updatedAt: C.touchUpdatedAt(sk.updatedAt),
    },
    eq(sk.status, 'pending'),
  );

export const deleteSkill = (db: Database, id: string) => C.deleteById(db, sk, id);

export const listSkillFiles = (db: Database, skillId: string) =>
  C.listRows(db, sf, { where: [eq(sf.skillId, skillId)], orderBy: [asc(sf.path), asc(sf.id)] });

export const getSkillFilesBySkillIds = (db: DbHandle, skillIds: string[]) =>
  C.groupByCol(db, sf, sf.skillId, skillIds, 'skillId', [asc(sf.path), asc(sf.id)]);

export async function upsertSkillFile(db: Database, skillId: string, path: string, content: string) {
  const existing = await db.select({ path: sf.path }).from(sf).where(eq(sf.skillId, skillId));
  assertNoSkillPathConflict([...existing.filter((f) => f.path !== path).map((f) => f.path), path]);
  return C.upsertOne(db, sf, { id: newId('skillFile'), skillId, path, content }, [sf.skillId, sf.path], { content });
}

export const deleteSkillFile = (db: Database, skillId: string, path: string) =>
  C.deleteWhere(db, sf, eq(sf.skillId, skillId), eq(sf.path, path));

// ── Plugins ───────────────────────────────────────────────────────────────────

const pluginCols = getTableColumns(pl);

export const listPlugins = (
  db: Database,
  o: { access?: ResourceAccessFilter | undefined; limit: number; cursor?: string | undefined },
) =>
  keysetPage(db, {
    table: pl,
    column: pl.createdAt,
    direction: 'asc',
    limit: o.limit,
    cursor: o.cursor,
    where: [o.access && resourceScopeWhere(o.access, pl.id, pl.ownerBusinessId)],
    load: ({ where, limit }) =>
      db
        .select({ ...pluginCols, agentCount: count(ap.agentId) })
        .from(pl)
        .leftJoin(ap, eq(ap.pluginId, pl.id))
        .where(where)
        .groupBy(pl.id)
        .orderBy(asc(pl.createdAt), asc(pl.id))
        .limit(limit),
  });

export const getPlugin = (db: Database, id: string) => C.getById(db, pl, id);

export const getPluginWithAgentCount = async (db: Database, id: string) =>
  C.first(
    await db
      .select({ ...pluginCols, agentCount: count(ap.agentId) })
      .from(pl)
      .leftJoin(ap, eq(ap.pluginId, pl.id))
      .where(eq(pl.id, id))
      .groupBy(pl.id)
      .limit(1),
  );

export const getPluginBySourceId = (db: Database, sourceId: string) => C.getOne(db, pl, eq(pl.sourceId, sourceId));

export async function getImportedPluginSourceIds(db: Database, sourceIds: string[]) {
  if (sourceIds.length === 0) return new Set<string>();
  const rows = await db.select({ sourceId: pl.sourceId }).from(pl).where(inArray(pl.sourceId, sourceIds));
  return new Set(rows.map((r) => r.sourceId).filter((id): id is string => id !== null));
}

const mapPluginFiles = (pluginId: string, files: PluginFileWrite[]) =>
  files.map((f) => ({
    id: newId('pluginFile'),
    pluginId,
    path: f.path,
    content: f.content,
    executable: f.executable ?? false,
  }));

export const createPluginWithFiles = (db: Database, input: PluginWrite, files: PluginFileWrite[]) =>
  db.transaction(async (tx) => {
    const row = await C.insertOne(tx, pl, { id: newId('plugin'), ...input });
    if (files.length > 0) await tx.insert(pf).values(mapPluginFiles(row.id, files));
    return row;
  });

export const replacePluginWithFiles = (
  db: Database,
  id: string,
  patch: Partial<PluginWrite>,
  files: PluginFileWrite[],
) =>
  db.transaction(async (tx) => {
    const row = await C.updateById(tx, pl, id, {
      ...patch,
      updatedAt: C.touchUpdatedAt(pl.updatedAt),
    });
    if (!row) return null;
    await tx.delete(pf).where(eq(pf.pluginId, id));
    if (files.length > 0) await tx.insert(pf).values(mapPluginFiles(id, files));
    return row;
  });

export const updatePluginMeta = (db: Database, id: string, patch: Partial<PluginWrite>, expectedUpdatedAt?: Date) =>
  C.updateFresh(db, pl, id, patch, expectedUpdatedAt, '插件已被修改，请刷新后重试');

export const deletePlugin = (db: Database, id: string) => C.deleteById(db, pl, id);

export const listPluginFiles = (db: Database, pluginId: string) =>
  C.listRows(db, pf, { where: [eq(pf.pluginId, pluginId)], orderBy: [asc(pf.path), asc(pf.id)] });

export const getPluginFilesByPluginIds = (db: DbHandle, pluginIds: string[]) =>
  C.groupByCol(db, pf, pf.pluginId, pluginIds, 'pluginId', [asc(pf.path), asc(pf.id)]);

export const listAgentPluginBindings = (db: Database, agentId: string) =>
  db
    .select({ plugin: pluginCols, allowHooks: ap.allowHooks, allowMcp: ap.allowMcp })
    .from(ap)
    .innerJoin(pl, eq(pl.id, ap.pluginId))
    .where(eq(ap.agentId, agentId))
    .orderBy(asc(pl.createdAt), asc(pl.id));

export async function listAgentPluginBindingInputs(db: DbHandle, agentIds: string[]) {
  const out = new Map<string, Agent['pluginBindings']>();
  if (agentIds.length === 0) return out;
  const rows = await db
    .select({
      agentId: ap.agentId,
      pluginId: ap.pluginId,
      allowHooks: ap.allowHooks,
      allowMcp: ap.allowMcp,
    })
    .from(ap)
    .where(inArray(ap.agentId, agentIds))
    .orderBy(asc(ap.agentId), asc(ap.pluginId));
  for (const r of rows) {
    const list = out.get(r.agentId) ?? [];
    list.push({ pluginId: r.pluginId, allowHooks: r.allowHooks, allowMcp: r.allowMcp });
    out.set(r.agentId, list);
  }
  return out;
}

export const plugins = { createPluginWithFiles };

// ── Cross-resource search ─────────────────────────────────────────────────────

function searchTable(
  db: Database,
  access: ResourceAccessFilter,
  q: string,
  limit: number,
  table: typeof kb | typeof sv | typeof sk | typeof pl,
  cols: SQLWrapper[],
  extra?: SQL,
) {
  const cond = sql`(${sql.join(
    cols.map((c) => sql`strpos(lower(${c}), lower(${q})) > 0`),
    sql` or `,
  )})`;
  return db
    .select({
      id: table.id,
      name: table.name,
      description: table.description,
      updatedAt: table.updatedAt,
    })
    .from(table)
    .where(and(resourceScopeWhere(access, table.id, table.ownerBusinessId), extra, cond))
    .orderBy(desc(table.updatedAt), asc(table.id))
    .limit(limit);
}

export const searchKnowledgeBases = (db: Database, a: ResourceAccessFilter, q: string, l: number) =>
  searchTable(db, a, q, l, kb, [kb.name, kb.description]);
export const searchServers = (db: Database, a: ResourceAccessFilter, q: string, l: number) =>
  searchTable(db, a, q, l, sv, [sv.name, sv.description]);
export const searchSkills = (db: Database, a: ResourceAccessFilter, q: string, l: number) =>
  searchTable(db, a, q, l, sk, [sk.name, sk.slug, sk.description], eq(sk.status, 'published'));
export const searchPlugins = (db: Database, a: ResourceAccessFilter, q: string, l: number) =>
  searchTable(db, a, q, l, pl, [pl.name, pl.slug, pl.description]);
