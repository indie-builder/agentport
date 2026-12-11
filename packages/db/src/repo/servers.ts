import { CONFIG_STALE_MESSAGE, fail, type SkillProvenance } from '@agentport/core';
import * as SH from '@agentport/shared';
import * as D from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { and, asc, count, desc, eq, getTableColumns, inArray, isNull, ne, sql } = D;
const { agentPlugins: ap, agentSkills: ask, apiTools: at, approvalRequests: apr, knowledgeBases: kb } = S;
const { pluginFiles: pf, plugins: pl, servers: sv, skillFiles: sf, skills: sk, toolApprovalPolicies: tap } = S;

const [svCrud, skCrud, plCrud] = [C.entityCrud(sv), C.entityCrud(sk), C.entityCrud(pl)];
const atCrud = C.childCrud(at, at.serverId, C.orderPair(at.createdAt, at.id, 'asc'));
const sfCrud = C.childCrud(sf, sf.skillId, [asc(sf.path), asc(sf.id)]);
const pfCrud = C.childCrud(pf, pf.pluginId, [asc(pf.path), asc(pf.id)]);

export type ServerRow = typeof sv.$inferSelect;
export type ApiToolRow = typeof at.$inferSelect;
export type SkillRow = typeof sk.$inferSelect;
export type PluginRow = typeof pl.$inferSelect;

type PageOpts = { access?: SH.ResourceAccessFilter | undefined; cursor?: string | undefined; limit: number };
type ServerWrite = Pick<ServerRow, 'name' | 'description' | 'config' | 'secretsEncrypted'> & {
  kind: 'stdio' | 'http' | 'generated';
};
type ApiToolWrite = Pick<
  ApiToolRow,
  'serverId' | 'name' | 'description' | 'method' | 'pathTemplate' | 'inputSchema' | 'paramsIn' | 'approvalMode'
> & { outputSchema?: Record<string, unknown> | null };
export type ApiToolPatch = C.PatchOf<
  Pick<
    ApiToolRow,
    'name' | 'description' | 'pathTemplate' | 'inputSchema' | 'outputSchema' | 'paramsIn' | 'enabled' | 'approvalMode'
  > & {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  }
>;
export type SkillWrite = Pick<SkillRow, 'slug' | 'name' | 'description' | 'body'> &
  C.PatchOf<Pick<SkillRow, 'license' | 'compatibility' | 'metadata'>> &
  Partial<Pick<SkillRow, 'sourceId' | 'ownerBusinessId' | 'status'>>;
type PluginWrite = Pick<PluginRow, 'slug' | 'runtimeName' | 'name'> &
  Partial<Pick<PluginRow, 'description' | 'version' | 'manifest' | 'sourceId' | 'ownerBusinessId'>>;
type PluginFileWrite = { path: string; content: string; executable?: boolean };

const scope = (a: SH.ResourceAccessFilter | undefined, t: { id: D.SQLWrapper; ownerBusinessId: D.SQLWrapper }) =>
  a && C.resourceScopeWhere(a, t.id, t.ownerBusinessId);

// ── Servers & API tools ───────────────────────────────────────────────────────

export const listServerPage = (db: Database, o: PageOpts) =>
  svCrud.page(db, {
    cursor: o.cursor,
    limit: o.limit,
    direction: 'asc',
    where: [scope(o.access, sv), ne(sv.kind, 'knowledge')],
  });

export const recordTestResult = async (
  db: Database,
  id: string,
  lastTestOk: boolean,
  lastToolCount: number | null,
  lastTestRuntimeEnvironment: SH.ResolvedRuntimeEnvironment | null,
) => {
  await db
    .update(sv)
    .set({ lastTestedAt: new Date(), lastTestOk, lastToolCount, lastTestRuntimeEnvironment })
    .where(eq(sv.id, id));
};

export const getServer = svCrud.get;
export const getServerAccessRow = async (db: DbHandle, id: string) =>
  C.first(await db.select({ id: sv.id, ownerBusinessId: sv.ownerBusinessId }).from(sv).where(eq(sv.id, id)).limit(1));
export const lockServer = svCrud.lock;
export const createServer = (db: DbHandle, input: ServerWrite, ownerBusinessId: string | null) =>
  svCrud.insert(db, { id: newId('server'), ...input, ownerBusinessId });
export const updateServer = (db: DbHandle, id: string, patch: Partial<ServerWrite>, expectedUpdatedAt?: Date) =>
  C.updateFresh(db, sv, id, patch, expectedUpdatedAt, CONFIG_STALE_MESSAGE);

export const createServers = (db: DbHandle, inputs: ServerWrite[], ownerBusinessId: string | null) => {
  if (inputs.length === 0) return Promise.resolve<ServerRow[]>([]);
  const names = inputs.map((i) => i.name);
  return db.transaction(async (tx) => {
    if (await C.existsWhere(tx, sv, inArray(sv.name, names))) fail('CONFLICT', '已有同名连接器，未导入任何配置');
    const rows = inputs.map((i) => ({ id: newId('server'), ...i, ownerBusinessId }));
    return tx.insert(sv).values(rows).returning();
  });
};

export const deleteServer = (db: Database, id: string) =>
  db.transaction(async (tx) => {
    await tx.delete(apr).where(and(eq(apr.serverId, id), isNull(apr.runId)));
    return svCrud.del(tx, id);
  });

const MANAGED_META = {
  knowledge: { prefix: 'kb-', key: 'knowledgeBaseId', label: '知识库标识' },
  data_domain: { prefix: 'dd-', key: 'dataDomainId', label: '数据域标识' },
} as const;
type ManagedKind = keyof typeof MANAGED_META;
type ManagedTarget = { kind: ManagedKind; resourceId: string; serverId?: string | undefined };

const managedWhere = (t: ManagedTarget) =>
  t.serverId !== undefined
    ? and(eq(sv.id, t.serverId), eq(sv.kind, t.kind))
    : and(eq(sv.kind, t.kind), sql`${sv.config}->>${MANAGED_META[t.kind].key} = ${t.resourceId}`);

export async function upsertManagedServer(
  tx: Transaction,
  i: ManagedTarget & { slug: string; ownerBusinessId: string | null },
) {
  const m = MANAGED_META[i.kind];
  const [name, config] = [`${m.prefix}${i.slug}`, { [m.key]: i.resourceId }];
  const existing = await C.forUpd(tx, sv, managedWhere(i));
  if (existing?.name !== name) {
    const clashId = await C.val(tx, sv, sv.id, eq(sv.name, name));
    if (clashId !== null && clashId !== existing?.id) fail('CONFLICT', `连接器名称 ${name} 已被占用，请更换${m.label}`);
  }
  if (!existing) {
    const row = {
      id: i.serverId ?? newId('server'),
      name,
      kind: i.kind,
      config,
      secretsEncrypted: null,
      ownerBusinessId: i.ownerBusinessId,
    };
    return svCrud.insert(tx, row);
  }
  if (
    existing.name === name &&
    existing.config[m.key] === i.resourceId &&
    existing.ownerBusinessId === i.ownerBusinessId
  )
    return existing;
  const set = { name, config, ownerBusinessId: i.ownerBusinessId, updatedAt: C.touchUpdatedAt(sv.updatedAt) };
  return (await svCrud.update(tx, existing.id, set)) ?? existing;
}

export const deleteManagedServer = (tx: Transaction, t: ManagedTarget) => C.deleteWhere(tx, sv, managedWhere(t));
export const countApiTools = atCrud.countByParent;
export const listApiTools = atCrud.listByParent;
export const getApiTool = atCrud.get;
export const getApiToolByName = (db: DbHandle, serverId: string, toolName: string) =>
  C.getOne(db, at, eq(at.serverId, serverId), eq(at.name, toolName));
export const createApiTool = (db: DbHandle, input: ApiToolWrite) => atCrud.insert(db, { id: newId('tool'), ...input });
export const updateApiTool = (db: Database, serverId: string, toolId: string, patch: ApiToolPatch) =>
  atCrud.update(db, toolId, C.patchFields(patch), eq(at.serverId, serverId));

export const listEnabledGeneratedToolNames = (db: Database, serverIds: string[]) =>
  db
    .select({ serverId: at.serverId, toolName: at.name })
    .from(at)
    .innerJoin(sv, eq(sv.id, at.serverId))
    .where(and(inArray(at.serverId, serverIds), eq(sv.kind, 'generated'), eq(at.enabled, true)));

export const createApiTools = (db: Database, serverId: string, inputs: SH.ApiToolInput[]) => {
  if (inputs.length === 0) return Promise.resolve<ApiToolRow[]>([]);
  const rows = inputs.map((i) => ({ id: newId('tool'), serverId, ...i }));
  return db.transaction((tx) => tx.insert(at).values(rows).returning());
};

export const deleteApiTool = (db: DbHandle, serverId: string, toolId: string) =>
  db.transaction(async (tx) => {
    const tool = await atCrud.lock(tx, toolId, eq(at.serverId, serverId));
    if (!tool) return null;
    const policies = await C.listRows(tx, tap, { where: [eq(tap.toolId, toolId)], orderBy: [asc(tap.id)] });
    return (await atCrud.delByParent(tx, serverId, toolId)) ? { tool, policies } : null;
  });

// ── Skills & Skill files ──────────────────────────────────────────────────────

const selectWithCount = <T extends C.KeysetTable>(
  db: Database,
  table: T,
  join: D.Table,
  joinFk: D.AnyColumn,
  joinAgent: D.AnyColumn,
  where?: D.SQL,
) =>
  db
    .select({ ...getTableColumns(table), agentCount: count(joinAgent) })
    .from(table as D.Table)
    .leftJoin(join, eq(joinFk, table.id))
    .where(where)
    .groupBy(table.id);

const withFiles = <R>(
  db: Database,
  writeParent: (tx: Transaction) => Promise<R>,
  writeFiles: (tx: Transaction, row: NonNullable<R>) => Promise<unknown> | void,
) =>
  db.transaction(async (tx) => {
    const row = await writeParent(tx);
    if (row) await writeFiles(tx, row);
    return row;
  });

export const toSkillDefinition = (
  r: Pick<SkillRow, 'slug' | 'name' | 'description' | 'body' | 'license' | 'compatibility' | 'metadata'>,
): Pick<SkillRow, 'slug' | 'name' | 'description' | 'body'> & SkillProvenance => ({
  ...C.pickCols(r, 'slug', 'name', 'description', 'body'),
  ...(r.license === null ? {} : { license: r.license }),
  ...(r.compatibility === null ? {} : { compatibility: r.compatibility }),
  ...(Object.keys(r.metadata).length === 0 ? {} : { metadata: r.metadata }),
});

export const listSkills = (db: Database, o: PageOpts & { status?: SkillRow['status'] | undefined }) =>
  C.keysetPage<SkillRow & { agentCount: number }>(db, {
    table: sk,
    column: sk.name,
    direction: 'asc',
    limit: o.limit,
    cursor: o.cursor,
    valueCursor: (r) => r.name,
    cursorKind: 'text',
    where: [scope(o.access, sk), C.optEq(sk.status, o.status)],
    load: ({ where, limit }) =>
      selectWithCount(db, sk, ask, ask.skillId, ask.agentId, where)
        .orderBy(...C.orderPair(sk.name, sk.id, 'asc'))
        .limit(limit),
  });

export const getSkill = skCrud.get;
export const getSkillBySourceId = (db: Database, sourceId: string) => C.getOne(db, sk, eq(sk.sourceId, sourceId));
export const createSkill = (db: DbHandle, input: SkillWrite) =>
  skCrud.insert(db, { id: newId('skill'), ...input, sourceId: input.sourceId ?? null });
export const updateSkill = (db: Database, id: string, patch: Partial<SkillWrite>, expectedUpdatedAt?: Date) =>
  C.updateFresh(db, sk, id, patch, expectedUpdatedAt, '技能已被修改，请刷新后重试');
export const deleteSkill = skCrud.del;
export const listSkillFiles = sfCrud.listByParent;
export const getSkillFilesBySkillIds = (db: DbHandle, skillIds: string[]) => sfCrud.group(db, skillIds, 'skillId');
export const deleteSkillFile = (db: Database, skillId: string, path: string) =>
  C.deleteWhere(db, sf, eq(sf.skillId, skillId), eq(sf.path, path));

function assertNoSkillPathConflict(paths: string[]) {
  const c = SH.findSkillResourcePathConflict(paths);
  if (c) fail('INVALID_INPUT', `资源路径「${c.path}」与「${c.conflictingPath}」冲突`, { path: c.path });
}

export function createSkillWithFiles(db: Database, input: SkillWrite, files: { path: string; content: string }[]) {
  assertNoSkillPathConflict(files.map((f) => f.path));
  return withFiles(
    db,
    (tx) => createSkill(tx, input),
    (tx, r) =>
      files.length > 0
        ? tx.insert(sf).values(files.map((f) => ({ id: newId('skillFile'), skillId: r.id, ...f })))
        : undefined,
  );
}

const transitionSkill = (db: Database, id: string, patch: Partial<typeof sk.$inferInsert>, where: D.SQL) =>
  skCrud.update(db, id, { ...patch, updatedAt: C.touchUpdatedAt(sk.updatedAt) }, where);
const reviewSkill = (
  db: Database,
  id: string,
  status: 'published' | 'rejected',
  reviewedBy: string,
  reviewNote: string | null,
) => transitionSkill(db, id, { status, reviewedAt: new Date(), reviewedBy, reviewNote }, eq(sk.status, 'pending'));

export const submitSkillForReview = (db: Database, id: string) =>
  transitionSkill(
    db,
    id,
    { status: 'pending', submittedAt: new Date(), reviewedAt: null, reviewedBy: null, reviewNote: null },
    inArray(sk.status, ['draft', 'rejected']),
  );
export const approveSkill = (db: Database, id: string, reviewer: string) =>
  reviewSkill(db, id, 'published', reviewer, null);
export const rejectSkill = (db: Database, id: string, reviewer: string, note: string) =>
  reviewSkill(db, id, 'rejected', reviewer, note);

export async function upsertSkillFile(db: Database, skillId: string, path: string, content: string) {
  const existing = await C.pluck(db, sf, sf.path, { where: [eq(sf.skillId, skillId)] });
  assertNoSkillPathConflict([...existing.filter((p) => p !== path), path]);
  return C.upsertOne(db, sf, { id: newId('skillFile'), skillId, path, content }, [sf.skillId, sf.path], { content });
}

// ── Plugins ───────────────────────────────────────────────────────────────────

export const listPlugins = (db: Database, o: PageOpts) =>
  C.keysetPage(db, {
    table: pl,
    column: pl.createdAt,
    direction: 'asc',
    limit: o.limit,
    cursor: o.cursor,
    where: [scope(o.access, pl)],
    load: ({ where, limit }) =>
      selectWithCount(db, pl, ap, ap.pluginId, ap.agentId, where)
        .orderBy(...C.orderPair(pl.createdAt, pl.id, 'asc'))
        .limit(limit),
  });

export const getPlugin = plCrud.get;
export const getPluginWithAgentCount = async (db: Database, id: string) =>
  C.first(await selectWithCount(db, pl, ap, ap.pluginId, ap.agentId, eq(pl.id, id)).limit(1));
export const getPluginBySourceId = (db: Database, sourceId: string) => C.getOne(db, pl, eq(pl.sourceId, sourceId));
export const updatePluginMeta = (db: Database, id: string, patch: Partial<PluginWrite>, expectedUpdatedAt?: Date) =>
  C.updateFresh(db, pl, id, patch, expectedUpdatedAt, '插件已被修改，请刷新后重试');
export const deletePlugin = plCrud.del;
export const listPluginFiles = pfCrud.listByParent;
export const getPluginFilesByPluginIds = (db: DbHandle, pluginIds: string[]) => pfCrud.group(db, pluginIds, 'pluginId');

export async function getImportedPluginSourceIds(db: Database, sourceIds: string[]) {
  if (sourceIds.length === 0) return new Set<string>();
  const ids = await C.pluck(db, pl, pl.sourceId, { where: [inArray(pl.sourceId, sourceIds)] });
  return new Set(ids.filter((id): id is string => id !== null));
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
  withFiles(
    db,
    (tx) => plCrud.insert(tx, { id: newId('plugin'), ...input }),
    (tx, r) => (files.length > 0 ? tx.insert(pf).values(mapPluginFiles(r.id, files)) : undefined),
  );

export const replacePluginWithFiles = (
  db: Database,
  id: string,
  patch: Partial<PluginWrite>,
  files: PluginFileWrite[],
) =>
  withFiles(
    db,
    (tx) => plCrud.update(tx, id, { ...patch, updatedAt: C.touchUpdatedAt(pl.updatedAt) }),
    (tx) => pfCrud.replace(tx, id, mapPluginFiles(id, files)),
  );

export const listAgentPluginBindings = (db: Database, agentId: string) =>
  db
    .select({ plugin: getTableColumns(pl), allowHooks: ap.allowHooks, allowMcp: ap.allowMcp })
    .from(ap)
    .innerJoin(pl, eq(pl.id, ap.pluginId))
    .where(eq(ap.agentId, agentId))
    .orderBy(...C.orderPair(pl.createdAt, pl.id, 'asc'));

const toBinding = ({ pluginId, allowHooks, allowMcp }: typeof ap.$inferSelect) => ({ pluginId, allowHooks, allowMcp });

export async function listAgentPluginBindingInputs(db: DbHandle, agentIds: string[]) {
  if (agentIds.length === 0) return new Map<string, SH.Agent['pluginBindings']>();
  const rows = await C.listRows(db, ap, {
    where: [inArray(ap.agentId, agentIds)],
    orderBy: [asc(ap.agentId), asc(ap.pluginId)],
  });
  return new Map([...Map.groupBy(rows, (r) => r.agentId)].map(([id, list]) => [id, list.map(toBinding)]));
}

export const plugins = { createPluginWithFiles };

// ── Cross-resource search ─────────────────────────────────────────────────────

function searchTable(
  db: Database,
  access: SH.ResourceAccessFilter,
  q: string,
  limit: number,
  table: typeof kb | typeof sv | typeof sk | typeof pl,
  cols: D.SQLWrapper[],
  extra?: D.SQL,
) {
  const match = sql.join(
    cols.map((c) => sql`strpos(lower(${c}), lower(${q})) > 0`),
    sql` or `,
  );
  return db
    .select(C.pickCols(table, 'id', 'name', 'description', 'updatedAt'))
    .from(table)
    .where(and(scope(access, table), extra, sql`(${match})`))
    .orderBy(desc(table.updatedAt), asc(table.id))
    .limit(limit);
}

export const searchKnowledgeBases = (db: Database, a: SH.ResourceAccessFilter, q: string, l: number) =>
  searchTable(db, a, q, l, kb, [kb.name, kb.description]);
export const searchServers = (db: Database, a: SH.ResourceAccessFilter, q: string, l: number) =>
  searchTable(db, a, q, l, sv, [sv.name, sv.description]);
export const searchSkills = (db: Database, a: SH.ResourceAccessFilter, q: string, l: number) =>
  searchTable(db, a, q, l, sk, [sk.name, sk.slug, sk.description], eq(sk.status, 'published'));
export const searchPlugins = (db: Database, a: SH.ResourceAccessFilter, q: string, l: number) =>
  searchTable(db, a, q, l, pl, [pl.name, pl.slug, pl.description]);
