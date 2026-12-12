import { CONFIG_STALE_MESSAGE, fail } from '@agentport/core';
import * as SH from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, gte, inArray, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn, AnyPgTable, PgInsertValue } from 'drizzle-orm/pg-core';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import * as Srv from './servers.js';

const { agents: ag, agentFavorites: afav, agentHookFiles: ahf, agentOutputStyles: aos, agentPlugins: apl } = S;
const { agentRules: arul, agentRuns: ar, agentServers: asrv, agentSkills: ask, agentVersions: av } = S;
const { agentWorkflows: awf, apiTools: at, plugins: pl, runtimeEnvironments: rte, servers: sv, skills: sk } = S;

const agCrud = C.entityCrud(ag);
const rulesCrud = C.childCrud(arul, arul.agentId, [asc(arul.slug)]);
const hooksCrud = C.childCrud(ahf, ahf.agentId, [asc(ahf.path), asc(ahf.id)]);
const stylesCrud = C.childCrud(aos, aos.agentId, [asc(aos.slug)]);
const wfCrud = C.childCrud(awf, awf.agentId, [asc(awf.slug)]);

const OMIT_LIFE = ['publishedVersion', 'publishedAt', 'archivedAt', 'deletedAt', 'createdAt', 'updatedAt'] as const;
const FILE_OMIT = ['id', 'agentId', 'createdAt', 'updatedAt'] as const;
const DEFAULT_SLUG = 'assistant';

type JsonObj = Record<string, unknown>;
type Def = SH.AgentDefinition;
export type AgentRow = typeof ag.$inferSelect;
type MetaKeys = (typeof OMIT_LIFE)[number] | 'id' | 'isDefault' | 'hooksEnabled' | 'hooksConfig' | 'memoryPolicy';
export type AgentWrite = Omit<AgentRow, MetaKeys | 'parentId' | 'runtimeEnvironmentId'> & {
  parentId?: string | null;
  runtimeEnvironmentId?: string | null;
};
export type AgentPatch = Partial<Omit<AgentWrite, 'createdBy' | 'ownerBusinessId'>>;
type ChildFields<T extends AnyPgTable> = Omit<T['$inferSelect'], (typeof FILE_OMIT)[number]>;
type RuleFields = ChildFields<typeof arul>;
type StyleFields = ChildFields<typeof aos>;
type WorkflowFields = ChildFields<typeof awf>;
type HookFields = ChildFields<typeof ahf>;
type AgentFiles = { rules?: RuleFields[]; styles?: StyleFields[]; workflows?: WorkflowFields[]; hooks?: HookFields[] };
type Bindings = C.PatchOf<{ serverIds: string[]; skillIds: string[]; pluginBindings: SH.Agent['pluginBindings'] }>;
type RestArgs<F> = F extends (tx: Transaction, ...args: infer A) => unknown ? A : never;

const now = () => new Date();
const ts = (d: Date) => d.toISOString();
const iso = (d: Date | null) => d?.toISOString() ?? null;
const isoTs = (r: { createdAt: Date; updatedAt: Date }) => ({ createdAt: ts(r.createdAt), updatedAt: ts(r.updatedAt) });
const isoDates = <T extends { createdAt: Date; updatedAt: Date }>(rows: T[]) =>
  rows.map((r) => ({ ...r, ...isoTs(r) }));
const idsOf = (rows: Array<{ id: string }>) => rows.map((r) => r.id);
const assertNotReservedSlug = (slug: string) => {
  if (slug === DEFAULT_SLUG) fail('INVALID_INPUT', `slug '${DEFAULT_SLUG}' 保留给平台通用助手，请换一个`);
};
const omitKeys = <T extends object, K extends keyof T>(obj: T, keys: readonly K[]) => {
  const out = { ...obj };
  for (const k of keys) delete out[k];
  return out as Omit<T, K>;
};

// ── Lifecycle ──
export const activeAgentWhere = sql`${ag.archivedAt} is null and ${ag.deletedAt} is null`;
const lifeWhere: Record<SH.AgentLifecycleStatus, SQL> = {
  active: activeAgentWhere,
  archived: sql`${ag.archivedAt} is not null and ${ag.deletedAt} is null`,
  deleted: sql`${ag.deletedAt} is not null`,
};
export const isAgentInactive = (r: { archivedAt: Date | null; deletedAt: Date | null }) =>
  r.archivedAt !== null || r.deletedAt !== null;

// ── Rules, Hooks, Output Styles, Workflows ──
const delAgentKey = (t: AnyPgTable, fk: AnyPgColumn, col: AnyPgColumn) => (db: DbHandle, aid: string, v: string) =>
  C.deleteWhere(db, t, eq(fk, aid), eq(col, v));
export const listRules = rulesCrud.listByParent;
export const upsertRule = (db: DbHandle, agentId: string, i: RuleFields) =>
  C.upsertOne(db, arul, { id: newId('rule'), agentId, ...i }, [arul.agentId, arul.slug], { ...i, updatedAt: now() });
export const deleteRule = delAgentKey(arul, arul.agentId, arul.slug);
export const listHookFiles = hooksCrud.listByParent;
export const upsertHookFile = (db: DbHandle, agentId: string, i: HookFields) => {
  const vals = { id: newId('agentHookFile'), agentId, ...i };
  return C.upsertOne(db, ahf, vals, [ahf.agentId, ahf.path], { ...i, updatedAt: now() });
};
export const deleteHookFile = delAgentKey(ahf, ahf.agentId, ahf.path);
export const updateHooksSettings = (db: DbHandle, id: string, s: { enabled: boolean; config: JsonObj | null }) =>
  C.updateExists(db, ag, { hooksEnabled: s.enabled, hooksConfig: s.config, updatedAt: now() }, eq(ag.id, id));
export const listOutputStyles = stylesCrud.listByParent;
export const upsertOutputStyle = (db: DbHandle, agentId: string, i: Omit<StyleFields, 'isSelected'>) =>
  db.transaction(async (tx) => {
    await tx.select({ id: ag.id }).from(ag).where(eq(ag.id, agentId)).for('no key update');
    await tx.update(aos).set({ isSelected: false }).where(eq(aos.agentId, agentId));
    const row = { ...i, isSelected: true };
    const vals = { id: newId('outputStyle'), agentId, ...row };
    return C.upsertOne(tx, aos, vals, [aos.agentId, aos.slug], { ...row, updatedAt: now() });
  });
export const unselectOutputStyle = (db: DbHandle, aid: string, slug: string) =>
  C.updateExists(db, aos, { isSelected: false, updatedAt: now() }, eq(aos.agentId, aid), eq(aos.slug, slug));
export const deleteOutputStyle = delAgentKey(aos, aos.agentId, aos.slug);
export const listWorkflows = wfCrud.listByParent;
export async function listAgentIdsWithWorkflows(db: DbHandle, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await db.selectDistinct({ id: awf.agentId }).from(awf).where(inArray(awf.agentId, ids));
  return new Set(rows.map((r) => r.id));
}
export const createWorkflow = (db: DbHandle, agentId: string, i: WorkflowFields) =>
  wfCrud.insert(db, { id: newId('agentWorkflow'), agentId, ...i });
export async function updateWorkflow(db: DbHandle, aid: string, id: string, p: Partial<WorkflowFields>, exp?: Date) {
  const stale = exp ? C.notStale(awf.updatedAt, exp) : undefined;
  const set = { ...p, updatedAt: C.touchUpdatedAt(awf.updatedAt) };
  const row = await C.updateOne(db, awf, set, eq(awf.agentId, aid), eq(awf.id, id), stale);
  if (!row && exp && (await wfCrud.getByParent(db, aid, id))) fail('CONFLICT_STALE', '工作流已被修改，请刷新后重试');
  return row;
}
export const deleteWorkflow = wfCrud.delByParent;

// ── Unified Child Files & Bindings ──
async function loadAgentFiles(db: DbHandle, id: string) {
  const [rules, styles, workflows, hooks] = await Promise.all([
    rulesCrud.listByParent(db, id),
    stylesCrud.listByParent(db, id),
    wfCrud.listByParent(db, id),
    hooksCrud.listByParent(db, id),
  ]);
  return { rules, styles, workflows, hooks };
}
async function insertAgentFiles(tx: Transaction, agentId: string, f: AgentFiles) {
  const specs = [
    [arul, 'rule', f.rules],
    [aos, 'outputStyle', f.styles],
    [awf, 'agentWorkflow', f.workflows],
    [ahf, 'agentHookFile', f.hooks],
  ] as const;
  for (const [table, kind, rows] of specs) {
    if (!rows?.length) continue;
    const vals = rows.map((r) => ({ ...omitKeys(r as JsonObj, FILE_OMIT), id: newId(kind), agentId }));
    await tx.insert(table as AnyPgTable).values(vals);
  }
}
async function replaceAgentFiles(tx: Transaction, agentId: string, def: Def) {
  const prep = <T extends { createdAt: string; updatedAt: string }>(items: T[]) =>
    items.map((i) => ({ ...i, agentId, createdAt: new Date(i.createdAt), updatedAt: new Date(i.updatedAt) }));
  await rulesCrud.replace(tx, agentId, prep(def.rules));
  await stylesCrud.replace(tx, agentId, prep(def.outputStyles));
  await wfCrud.replace(tx, agentId, prep(def.workflows));
  await hooksCrud.replace(tx, agentId, prep(def.hooks.files));
}
async function syncBindings(tx: Transaction, agentId: string, b: Bindings, replace = false) {
  const put = async <T extends AnyPgTable>(t: T, fk: AnyPgColumn, col: string, ids?: string[]) => {
    if (!ids) return;
    const rows = ids.map((v) => ({ agentId, [col]: v })) as PgInsertValue<T>[];
    if (replace) await C.replaceChild(tx, t, fk, agentId, rows);
    else if (rows.length) await tx.insert(t).values(rows);
  };
  await put(asrv, asrv.agentId, 'serverId', b.serverIds);
  await put(ask, ask.agentId, 'skillId', b.skillIds);
  const plb = b.pluginBindings;
  if (!plb) return;
  if (plb.length && (await agCrud.get(tx, agentId))?.parentId != null) {
    fail('INVALID_INPUT', SH.SUB_AGENT_PLUGIN_BINDING_MESSAGE);
  }
  const rows = plb.map((p) => ({ agentId, ...p }));
  await C.replaceChild(tx, apl, apl.agentId, agentId, rows);
}
async function seedAgent(tx: Transaction, values: typeof ag.$inferInsert, bindings: Bindings, files?: AgentFiles) {
  const row = await agCrud.insert(tx, values);
  await syncBindings(tx, row.id, bindings);
  if (files) await insertAgentFiles(tx, row.id, files);
  return row;
}

// ── Versions ──
async function insertAgentVersion(tx: Transaction, agentId: string, def: Def, note: string | null = null) {
  const version = sql`(select coalesce(max(${av.version}), 0) + 1 from ${av} where ${av.agentId} = ${agentId})`;
  const vals = { id: newId('agentVersion'), agentId, version, snapshot: def.agent, definition: def, note };
  const rows = await tx.insert(av).values(vals).returning({ version: av.version });
  return C.mustFirst(rows, 'agent version insert').version;
}
export async function retryOnVersionConflict<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (e) {
      if (!C.isPgConstraint(e, ['23505'], 'agent_versions_agent_version_idx')) throw e;
      if (attempt >= 1) fail('CONFLICT', 'agent version conflict, retry later', { retryable: true });
    }
  }
}
export async function listAgentVersions(db: Database, agentId: string) {
  const cols = C.pickCols(av, 'id', 'version', 'note', 'createdAt');
  const rows = await db.select(cols).from(av).where(eq(av.agentId, agentId)).orderBy(desc(av.version));
  return rows.map((r) => ({ ...r, createdAt: ts(r.createdAt) }));
}
export async function latestAgentVersion(db: DbHandle, agentId: string) {
  const max = sql<number | null>`max(${av.version})`;
  const [r] = await db.select({ max }).from(av).where(eq(av.agentId, agentId));
  return r?.max ?? null;
}
export const getAgentVersion = (db: DbHandle, agentId: string, version: number) =>
  C.getOne(db, av, eq(av.agentId, agentId), eq(av.version, version));

const markPublished = (tx: Transaction, id: string, publishedVersion: number | null, enable = false) => {
  const t = now();
  return agCrud.update(tx, id, {
    publishedVersion,
    publishedAt: t,
    ...(enable ? { enabled: true, updatedAt: t } : {}),
  });
};
const publishVer = async (tx: Transaction, id: string, def: Def, note: string | null = null, en = false) =>
  markPublished(tx, id, await insertAgentVersion(tx, id, def, note), en);
type PubOpts = { note?: string | null; enable?: boolean; validate?: boolean; resources?: Def['resources'] };
async function snapshotAndPublish(tx: Transaction, id: string, opts: PubOpts = {}) {
  const def = await loadLiveDefinition(tx, id);
  if (!def) return null;
  if (opts.resources) def.resources = opts.resources;
  if (opts.validate) await assertDefinitionResources(tx, def);
  return publishVer(tx, id, def, opts.note ?? null, opts.enable);
}

function checkUniqueSnap<T, K extends keyof T>(items: T[], key: K, snapOf: (x: T) => unknown, msgOf: (x: T) => string) {
  const seen = new Map<unknown, unknown>();
  for (const item of items) {
    const [k, snap] = [item[key], snapOf(item)];
    if (seen.has(k) && !Bun.deepEquals(seen.get(k), snap, true)) fail('INVALID_INPUT', msgOf(item));
    seen.set(k, snap);
  }
}
export async function assertDefinitionResources(db: DbHandle | Transaction, def: Def): Promise<void> {
  if (def.agent.parentId !== null || def.resources.subAgents.length === 0) return;
  const children = await Promise.all(
    def.resources.subAgents.map(async ({ id, name, publishedVersion }) => {
      if (publishedVersion === null)
        fail('INVALID_INPUT', `子智能体「${name}」尚未发布，无法固定版本；请先发布子智能体`);
      const ver = await getAgentVersion(db, id, publishedVersion);
      if (!ver) fail('INVALID_INPUT', `子智能体「${name}」的发布版本不存在；请重新发布子智能体`);
      return ver.definition;
    }),
  );
  const res = [def, ...children.filter((c) => c !== null)].map((i) => i.resources);
  const servers = res.flatMap((i) => i.servers);
  const skills = res.flatMap((i) => i.skills);
  const srvSnap = (x: (typeof servers)[number]) => ({
    ...C.pickCols(x, 'name', 'kind', 'config', 'secretsEncrypted'),
    tools: [...(x.tools ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
  });
  const skSnap = (s: (typeof skills)[number]) => ({
    ...C.pickCols(s, 'name', 'description', 'body', 'license', 'compatibility', 'metadata'),
    files: s.files.map(({ path, content }) => ({ path, content })).sort((a, b) => a.path.localeCompare(b.path)),
  });
  const msg = (b: string) => `父子专家共享的${b}；请重新发布相关专家后再发布`;
  const clashMsg = (s: (typeof servers)[number]) =>
    `父子专家共享的 MCP Server 名称「${s.name}」对应不同资源；请重新命名或重新发布相关专家后再发布`;
  checkUniqueSnap(servers, 'name', (s) => s.id, clashMsg);
  checkUniqueSnap(servers, 'id', srvSnap, (s) => msg(` MCP Server「${s.name}」快照内容不一致`));
  checkUniqueSnap(skills, 'slug', skSnap, (s) => msg(`技能「${s.slug}」内容不一致`));
}

// ── Agents Core ──
export function toAgent(
  r: AgentRow,
  serverIds: string[],
  skillIds: string[],
  subAgentIds: string[] = [],
  pluginBindings: SH.Agent['pluginBindings'] = [],
): SH.Agent & { archivedAt: string | null; deletedAt: string | null } {
  return {
    ...omitKeys(r, ['systemPromptMd', 'hooksEnabled', 'hooksConfig', 'memoryPolicy', 'effort']),
    systemPrompt: r.systemPromptMd,
    serverIds,
    skillIds,
    pluginBindings,
    subAgentIds,
    maxBudgetUsd: Number(r.maxBudgetUsd),
    monthlyBudgetUsd: r.monthlyBudgetUsd === null ? null : Number(r.monthlyBudgetUsd),
    budgetAlertRatio: Number(r.budgetAlertRatio),
    ...(r.effort === null ? {} : { effort: r.effort }),
    publishedAt: iso(r.publishedAt),
    archivedAt: iso(r.archivedAt),
    deletedAt: iso(r.deletedAt),
    ...isoTs(r),
  };
}

const orgVisible = sql`(${ag.visibility} = 'organization' and ${ag.publishedVersion} is not null and ${ag.enabled} and ${activeAgentWhere})`;
function readScope({ businessId, scopes }: SH.AccessFilter): SQL | undefined {
  const sc = new Set(scopes);
  if (sc.has('platform')) return undefined;
  const mem = (col: string) =>
    sql`exists (select 1 from ${S.agentMembers} m where m.agent_id = ${ag.id} and m.business_id = ${businessId} and m.${sql.raw(col)})`;
  const v: SQL[] = [];
  if (sc.has('owned_agents') || sc.has('authorized_agents') || sc.has('maintained_agents')) {
    v.push(eq(ag.ownerBusinessId, businessId));
  }
  if (sc.has('authorized_agents')) v.push(mem('can_use'), orgVisible);
  if (sc.has('maintained_agents')) v.push(mem('can_maintain'));
  return v.length === 0 ? sql`false` : or(...v);
}
const listScope = (a: SH.AccessFilter) => {
  const s = readScope(a);
  return s === undefined ? undefined : or(eq(ag.isDefault, true), s);
};

type AgentListOptions = C.PatchOf<{ q: string; tag: string; favorite: boolean; sort: 'name' | 'recent' }> &
  Partial<{ status: SH.AgentLifecycleStatus; enabled: boolean; limit: number }>;
const { systemPromptMd: _s, hooksConfig: _h, memoryPolicy: _m, allowedTools: _a, ...AGENT_COLS } = getTableColumns(ag);
type AgentListRow = Omit<AgentRow, 'systemPromptMd' | 'hooksConfig' | 'memoryPolicy' | 'allowedTools'> & {
  serverIds: string[] | null;
  isFavorite: boolean;
  lastUsedAt: Date | null;
};
type AgentPageOptions = AgentListOptions & { access: SH.AccessFilter; limit: number } & C.PatchOf<{
    configAccess: SH.AccessFilter;
    cursor: string;
    cursorSort: string;
    allowedAgentIds: readonly string[] | null;
  }>;

export function listAgents(db: Database, options: AgentPageOptions): Promise<C.CursorPage<AgentListRow> | null>;
export function listAgents(
  db: Database,
  access: SH.AccessFilter,
  configAccess?: SH.AccessFilter,
  options?: AgentListOptions,
): Promise<AgentListRow[]>;
export async function listAgents(
  db: Database,
  a: SH.AccessFilter | AgentPageOptions,
  cfg?: SH.AccessFilter,
  opts: AgentListOptions = {},
): Promise<AgentListRow[] | C.CursorPage<AgentListRow> | null> {
  const paged = 'access' in a;
  const [acc, cfgAcc, o] = paged ? [a.access, a.configAccess, a] : [a, cfg, opts];
  const [sort, status] = [o.sort ?? 'createdAt', o.status ?? 'active'];
  if (paged && a.cursor !== undefined && a.cursorSort !== sort) return null;
  const lifeVis =
    status === 'active' || acc.scopes.includes('platform')
      ? undefined
      : acc.scopes.includes('owned_agents')
        ? eq(ag.ownerBusinessId, acc.businessId)
        : sql`false`;
  const fav = sql`exists (select 1 from ${afav} where ${afav.agentId} = ${ag.id} and ${afav.businessId} = ${acc.businessId})`;
  const luWhere = and(eq(ar.initiatedBy, acc.businessId), eq(ar.agentId, ag.id));
  const lu0 = db.select({ lastUsedAt: ar.createdAt }).from(ar).where(luWhere);
  const lu = lu0.orderBy(desc(ar.createdAt)).limit(1).as('lu');
  const q = o.q?.trim();
  const matchQ = q
    ? or(
        ...[ag.name, ag.role, ag.description, ag.slug].map((c) => sql`strpos(lower(${c}), lower(${q})) > 0`),
        sql`exists (select 1 from jsonb_array_elements_text(${ag.tags}) as tag(value) where strpos(lower(tag.value), lower(${q})) > 0)`,
      )
    : undefined;
  const tagW = o.tag === undefined ? undefined : sql`${ag.tags} @> ${JSON.stringify([o.tag])}::text::jsonb`;
  const favW = o.favorite === undefined ? undefined : o.favorite ? fav : sql`not ${fav}`;
  const ids = paged ? a.allowedAgentIds : undefined;
  const extra = and(matchQ, tagW, favW, ids == null ? undefined : ids.length ? inArray(ag.id, [...ids]) : sql`false`);
  const scope = and(listScope(acc), lifeWhere[status], lifeVis, C.optEq(ag.enabled, o.enabled), extra);
  let bound: SQL | undefined;
  if (paged && a.cursor !== undefined) {
    const time = C.cursorValueSql<string | null>(sort === 'recent' ? lu.lastUsedAt : ag.createdAt);
    const q0 = db.select({ id: ag.id, name: ag.name, time }).from(ag);
    const [anc] = await q0
      .leftJoinLateral(lu, sql`true`)
      .where(and(scope, eq(ag.id, a.cursor)))
      .limit(1);
    if (!anc) return null;
    const after = sql`(${ag.name}, ${ag.id}) > (${anc.name}, ${anc.id})`;
    const tsB = sql`(${ag.createdAt}, ${ag.id}) < (${anc.time}::timestamptz, ${anc.id})`;
    const recB =
      anc.time === null
        ? sql`${lu.lastUsedAt} is null and ${after}`
        : sql`(${lu.lastUsedAt} is null or ${lu.lastUsedAt} < ${anc.time}::timestamptz or (${lu.lastUsedAt} = ${anc.time}::timestamptz and ${after}))`;
    bound = sort === 'name' ? after : sort === 'createdAt' ? tsB : recB;
  }
  const [cfgScope, lat] = [cfgAcc ? readScope(cfgAcc) : sql`false`, sql`true`];
  const ord =
    sort === 'name'
      ? C.orderPair(ag.name, ag.id, 'asc')
      : sort === 'recent'
        ? [sql`${lu.lastUsedAt} desc nulls last`, ...C.orderPair(ag.name, ag.id, 'asc')]
        : C.orderPair(ag.createdAt, ag.id, 'desc');
  const srv =
    sql`case when ${cfgScope ?? lat} and not ${ag.isDefault} then coalesce((select array_agg(s.server_id order by s.server_id) from ${asrv} s where s.agent_id = ${ag.id}), '{}'::text[]) else null end` as SQL<
      string[] | null
    >;
  const cols = { ...AGENT_COLS, serverIds: srv, isFavorite: sql<boolean>`${fav}`, lastUsedAt: lu.lastUsedAt };
  const q1 = db.select(cols).from(ag).leftJoinLateral(lu, lat);
  const base = q1.where(and(scope, bound)).orderBy(...ord);
  const lim = paged ? a.limit + 1 : o.limit;
  const rows = await (lim === undefined ? base : base.limit(lim));
  return paged ? C.paginate(rows, a.limit, (last) => SH.encodeCursor([sort, last.id])) : rows;
}

export async function listAgentReference(db: Database, a: SH.AccessFilter, cfg: SH.AccessFilter) {
  const rows = await listAgents(db, a, cfg, { sort: 'name', limit: 501 });
  return { items: rows.slice(0, 500), truncated: rows.length > 500 };
}
export async function listServerBoundAgents(db: Database, serverId: string, access: SH.AccessFilter) {
  const scope = access.scopes.length ? listScope(access) : sql`false`;
  const visible = scope ? sql<boolean>`coalesce((${scope}), false)` : sql<boolean>`true`;
  const cond = and(eq(asrv.serverId, serverId), activeAgentWhere);
  const q = db.select({ id: ag.id, name: ag.name, visible }).from(asrv).innerJoin(ag, eq(ag.id, asrv.agentId));
  const rows = await q.where(cond).orderBy(...C.orderPair(ag.name, ag.id, 'asc'));
  const agents = rows.filter((r) => r.visible).map(({ id, name }) => ({ id, name }));
  return { agents, hiddenCount: rows.length - agents.length };
}
export async function listAgentTags(db: Database, access: SH.AccessFilter): Promise<string[]> {
  const tag = sql<string>`jsonb_array_elements_text(${ag.tags})`.as('tag');
  const cond = and(listScope(access), activeAgentWhere);
  return (await db.selectDistinct({ tag }).from(ag).where(cond).orderBy(asc(tag))).map((r) => r.tag);
}
export async function setAgentFavorite(db: DbHandle, businessId: string, agentId: string, favorite: boolean) {
  if (favorite) await db.insert(afav).values({ businessId, agentId }).onConflictDoNothing();
  else await C.deleteWhere(db, afav, eq(afav.businessId, businessId), eq(afav.agentId, agentId));
  return favorite;
}

const stamp = (k: 'archivedAt' | 'deletedAt') => {
  const updatedAt = now();
  return { [k]: updatedAt, updatedAt };
};
export const archiveAgent = (db: DbHandle, id: string) =>
  agCrud.update(db, id, stamp('archivedAt'), isNull(ag.deletedAt));
export const restoreAgent = (db: DbHandle, id: string) =>
  agCrud.update(db, id, { archivedAt: null, deletedAt: null, updatedAt: now() });
export const softDeleteAgent = (db: DbHandle, id: string) => C.updateExists(db, ag, stamp('deletedAt'), eq(ag.id, id));
export const getAgent = agCrud.get;
export async function sumAgentSpendSince(db: DbHandle, agentId: string, since: Date) {
  const t = sql<number>`coalesce(sum(${ar.costUsd}), 0)::float`;
  const [r] = await db
    .select({ t })
    .from(ar)
    .where(and(eq(ar.agentId, agentId), gte(ar.startedAt, since)));
  return Number(r?.t ?? 0);
}
export const findAgentSlug = (db: DbHandle, id: string) => C.val(db, ag, ag.slug, eq(ag.id, id));
export const getDefaultAgent = (db: DbHandle) => C.getOne(db, ag, eq(ag.isDefault, true));

export async function ensureDefaultAgent(tx: Transaction, ownerBusinessId: string) {
  const existing = await getDefaultAgent(tx);
  if (existing) return existing;
  if (await C.existsWhere(tx, ag, eq(ag.slug, DEFAULT_SLUG))) {
    fail('CONFLICT', `slug '${DEFAULT_SLUG}' 已被普通专家占用，无法创建通用助手`);
  }
  const row = await agCrud.insert(tx, {
    id: newId('agent'),
    slug: DEFAULT_SLUG,
    name: '通用助手',
    model: SH.agentInputSchema.shape.model.parse(undefined),
    createdBy: ownerBusinessId,
    ownerBusinessId,
    isDefault: true,
    memoryPolicy: { ...SH.DEFAULT_MEMORY_POLICY, enabled: false },
  });
  const def = await loadLiveDefinition(tx, row.id);
  if (!def) throw new Error('default agent definition not found');
  if (!def.resources.runtimeEnvironment) return row;
  const pub = await publishVer(tx, row.id, def);
  if (!pub) throw new Error('default agent publish returned no row');
  return pub;
}
export async function publishDefaultAgentIfNeeded(db: Database): Promise<void> {
  await db.transaction(async (tx) => {
    await C.lockBootstrap(tx);
    const agent = await getDefaultAgent(tx);
    if (!agent) return;
    const live = await loadLiveDefinition(tx, agent.id);
    if (!live?.resources.runtimeEnvironment) return;
    const pub = agent.publishedVersion === null ? null : await getAgentVersion(tx, agent.id, agent.publishedVersion);
    if (pub?.definition?.resources.runtimeEnvironment == null)
      await publishVer(tx, agent.id, live, 'default environment ready');
  });
}

export async function getAgentMemoryPolicy(db: DbHandle, id: string): Promise<SH.MemoryPolicy | null> {
  const row = await C.val(db, ag, ag.memoryPolicy, eq(ag.id, id));
  return row ? SH.resolveMemoryPolicy(row) : null;
}
export const updateAgentMemoryPolicy = (db: DbHandle, id: string, memoryPolicy: SH.MemoryPolicy) =>
  C.updateExists(db, ag, { memoryPolicy }, eq(ag.id, id));

async function lockSubAgentBindings(tx: Transaction, selfId: string | null, subAgentIds: string[]): Promise<void> {
  await C.lockAgentBindings(tx);
  if (new Set(subAgentIds).size !== subAgentIds.length) fail('INVALID_INPUT', SH.SUB_AGENT_DUPLICATE_MESSAGE);
  if (selfId !== null && subAgentIds.includes(selfId)) fail('INVALID_INPUT', SH.SUB_AGENT_SELF_MESSAGE);
  if (!subAgentIds.length) return;
  if (selfId !== null && (await agCrud.get(tx, selfId))?.parentId != null) {
    fail('INVALID_INPUT', 'a sub-agent cannot have its own sub-agents');
  }
  const cols = C.pickCols(ag, 'id', 'name', 'parentId');
  const rows = await tx.select(cols).from(ag).where(inArray(ag.id, subAgentIds));
  if (rows.length !== subAgentIds.length) fail('INVALID_INPUT', SH.SUB_AGENT_MISSING_MESSAGE);
  const nameOf = (id: string | null | undefined) => rows.find((c) => c.id === id)?.name ?? id;
  const taken = rows.find((r) => r.parentId !== null && r.parentId !== selfId);
  if (taken) fail('INVALID_INPUT', `「${taken.name}」已经是其他智能体的子智能体；只支持一层委派`);
  const [nested, bound, wfIds] = await Promise.all([
    C.val(tx, ag, ag.parentId, inArray(ag.parentId, subAgentIds)),
    C.val(tx, apl, apl.agentId, inArray(apl.agentId, subAgentIds)),
    listAgentIdsWithWorkflows(tx, subAgentIds),
  ]);
  if (nested) fail('INVALID_INPUT', `「${nameOf(nested)}」自己还有子智能体；只支持一层委派，请先解除它的子智能体`);
  if (bound) fail('INVALID_INPUT', `「${nameOf(bound)}」绑定了插件；插件只在会话级加载，请先解除它的插件绑定`);
  if (wfIds.size) {
    const wfName = nameOf(subAgentIds.find((x) => wfIds.has(x)));
    fail('INVALID_INPUT', `「${wfName}」已有工作流；工作流是 project 级能力，请先删除它的工作流再设为子智能体`);
  }
}

export async function hasActiveRunUsingAgents(db: DbHandle, agentIds: string[]): Promise<boolean> {
  if (!agentIds.length) return false;
  const liveIds = await C.pluck(db, ag, ag.id, { where: [inArray(ag.id, agentIds), eq(ag.enabled, true)] });
  const subMatch = liveIds.map(
    (id) =>
      sql`coalesce(${ar.definitionSnapshot}, ${av.definition})->'resources'->'subAgents' @> jsonb_build_array(jsonb_build_object('id', ${id}::text))`,
  );
  const joinOn = and(eq(av.agentId, ar.agentId), eq(av.version, ar.agentVersion));
  const cond = and(
    inArray(ar.status, [...SH.ACTIVE_RUN_STATUSES]),
    ne(ar.trigger, 'review'),
    or(inArray(ar.agentId, agentIds), ...subMatch),
  );
  const [active] = await db.select({ id: ar.id }).from(ar).leftJoin(av, joinOn).where(cond).limit(1);
  return active !== undefined;
}
async function assertAgentsIdle(db: DbHandle, agentIds: string[]) {
  if (await hasActiveRunUsingAgents(db, agentIds)) {
    fail('CONFLICT', '智能体或其委派关系中仍有运行未结束，请等待完成或取消后再修改');
  }
}
const assertAgentWithParentIdle = (db: DbHandle, a: { id: string; parentId: string | null }) =>
  assertAgentsIdle(db, a.parentId === null ? [a.id] : [a.id, a.parentId]);
async function assertSubAgentChangeIdle(tx: Transaction, id: string, nextIds: string[]) {
  const prev = await getAgentSubAgentIds(tx, id);
  const [x, y] = [[...new Set(prev)].sort(), [...new Set(nextIds)].sort()];
  if (x.length !== y.length || x.some((v, i) => v !== y[i])) await assertAgentsIdle(tx, [id, ...prev, ...nextIds]);
}
async function claimSubAgents(tx: Transaction, pid: string, ids: string[], msg: string, release = false, free = false) {
  const notSelf = ne(ag.id, pid);
  if (release)
    await tx
      .update(ag)
      .set({ parentId: null })
      .where(and(eq(ag.parentId, pid), notSelf));
  if (!ids.length) return;
  const where = and(inArray(ag.id, ids), ...(free ? [isNull(ag.parentId), notSelf] : []));
  const claimed = await tx.update(ag).set({ parentId: pid }).where(where).returning({ id: ag.id });
  if (claimed.length !== ids.length) fail('INVALID_INPUT', msg);
}

export async function createAgent(
  db: DbHandle,
  input: AgentWrite,
  serverIds: string[],
  skillIds: string[],
  subAgentIds: string[] = [],
  pluginBindings: SH.Agent['pluginBindings'] = [],
): Promise<AgentRow> {
  assertNotReservedSlug(input.slug);
  const id = newId('agent');
  const row = await retryOnVersionConflict(() =>
    db.transaction(async (tx) => {
      if (pluginBindings.length) await C.lockAgentBindings(tx);
      if (subAgentIds.length) {
        await lockSubAgentBindings(tx, id, subAgentIds);
        await assertAgentsIdle(tx, subAgentIds);
      }
      await agCrud.insert(tx, { id, ...input });
      await claimSubAgents(tx, id, subAgentIds, SH.SUB_AGENT_MISSING_MESSAGE);
      await syncBindings(tx, id, { serverIds, skillIds, pluginBindings });
      return snapshotAndPublish(tx, id, { validate: true });
    }),
  );
  if (!row) throw new Error('agent insert returned no row');
  return row;
}

export async function duplicateAgent(
  db: Database,
  sourceId: string,
  input: SH.AgentDuplicateInput,
  ownerBusinessId: string,
): Promise<SH.Agent | null> {
  assertNotReservedSlug(input.slug);
  try {
    const run = async (tx: Transaction) => {
      await C.lockAgentBindings(tx);
      const source = await agCrud.share(tx, sourceId);
      if (!source) return null;
      const [serverIds, skillIds, pluginMap, files] = await Promise.all([
        getAgentServerIds(tx, sourceId),
        getAgentSkillIds(tx, sourceId),
        Srv.listAgentPluginBindingInputs(tx, [sourceId]),
        loadAgentFiles(tx, sourceId),
      ]);
      const pluginBindings = pluginMap.get(sourceId) ?? [];
      const id = newId('agent');
      const base = omitKeys(source, [...OMIT_LIFE, 'isDefault']);
      const vals = { ...base, id, ...input, createdBy: ownerBusinessId, ownerBusinessId, parentId: null };
      await seedAgent(tx, vals, { serverIds, skillIds, pluginBindings }, files);
      const pub = await snapshotAndPublish(tx, id);
      if (!pub) throw new Error('duplicated agent not found');
      return toAgent(pub, serverIds, skillIds, [], pluginBindings);
    };
    return await retryOnVersionConflict(() => db.transaction(run, { isolationLevel: 'repeatable read' }));
  } catch (err) {
    if (C.isPgCode(err, '40001')) fail('CONFLICT', 'agent duplication conflict, retry later', { retryable: true });
    throw err;
  }
}

export const updateAgent = (db: Database, ...args: RestArgs<typeof updateAgentTx>) =>
  retryOnVersionConflict(() => db.transaction((tx) => updateAgentTx(tx, ...args)));
export async function updateAgentTx(
  tx: Transaction,
  id: string,
  patch: AgentPatch,
  serverIds?: string[],
  skillIds?: string[],
  note: string | null = null,
  subAgentIds?: string[],
  expectedUpdatedAt?: Date,
  pluginBindings?: SH.Agent['pluginBindings'],
): Promise<AgentRow | null> {
  const changesSet = subAgentIds !== undefined || patch.enabled !== undefined;
  if (changesSet || (pluginBindings?.length ?? 0) > 0) await C.lockAgentBindings(tx);
  if (subAgentIds !== undefined) await lockSubAgentBindings(tx, id, subAgentIds);
  if (changesSet) {
    const cur = await agCrud.get(tx, id);
    if (cur) {
      if (subAgentIds !== undefined) await assertSubAgentChangeIdle(tx, id, subAgentIds);
      if (patch.enabled !== undefined && patch.enabled !== cur.enabled) await assertAgentWithParentIdle(tx, cur);
    }
  }
  const row = await C.updateFresh(tx, ag, id, patch, expectedUpdatedAt, CONFIG_STALE_MESSAGE);
  if (!row) return null;
  if (subAgentIds !== undefined) await claimSubAgents(tx, id, subAgentIds, SH.SUB_AGENT_MISSING_MESSAGE, true);
  await syncBindings(tx, id, { serverIds, skillIds, pluginBindings }, true);
  return (await recordDraftVersionTx(tx, id, note)) !== null ? row : null;
}

async function groupKv<V>(ids: string[], load: () => Promise<Array<{ k: string | null; v: V }>>) {
  const out = new Map<string, V[]>();
  if (!ids.length) return out;
  for (const { k, v } of await load()) {
    if (k === null) continue;
    const list = out.get(k);
    if (list) list.push(v);
    else out.set(k, [v]);
  }
  return out;
}
const pluckBy =
  <Col extends AnyPgColumn>(t: AnyPgTable, col: Col, fk: AnyPgColumn) =>
  (db: DbHandle, id: string) =>
    C.pluck(db, t, col, { where: [eq(fk, id)], orderBy: [asc(col)] });

export const getAgentServerIds = pluckBy(asrv, asrv.serverId, asrv.agentId);
export const getPublishedSkillIds = async (db: DbHandle, ids: string[]) =>
  new Set(ids.length ? await C.pluck(db, sk, sk.id, { where: [inArray(sk.id, ids), eq(sk.status, 'published')] }) : []);
export const getAgentSkillIds = pluckBy(ask, ask.skillId, ask.agentId);
export const listSubAgents = (db: DbHandle, id: string) =>
  agCrud.list(db, { where: [eq(ag.parentId, id)], orderBy: [asc(ag.id)] });
export const getAgentSubAgentIds = pluckBy(ag, ag.id, ag.parentId);
export const listAgentSubAgentIds = (db: Database, ids: string[]) =>
  groupKv(ids, () =>
    db.select({ k: ag.parentId, v: ag.id }).from(ag).where(inArray(ag.parentId, ids)).orderBy(asc(ag.id)),
  );
export const getAgentsByIds = (db: DbHandle, ids: string[]) =>
  ids.length ? agCrud.list(db, { where: [inArray(ag.id, ids)] }) : Promise.resolve([]);
export const getResourceOwners = (
  db: DbHandle,
  kind: 'skill' | 'server' | 'plugin' | 'runtime_environment',
  ids: string[],
) => {
  if (!ids.length) return Promise.resolve([]);
  const t = C.resourceTables[kind];
  return db.select({ id: t.id, ownerBusinessId: t.ownerBusinessId }).from(t).where(inArray(t.id, ids));
};
export const getBoundServersByAgentIds = (db: DbHandle, ids: string[]) =>
  groupKv(ids, () => {
    const q = db.select({ k: asrv.agentId, v: sv }).from(asrv).innerJoin(sv, eq(asrv.serverId, sv.id));
    return q.where(inArray(asrv.agentId, ids)).orderBy(asc(asrv.agentId), asc(asrv.serverId));
  });
export const getBoundSkills = async (db: DbHandle, agentId: string) =>
  (await getBoundSkillsByAgentIds(db, [agentId])).get(agentId) ?? [];
export const getBoundSkillsByAgentIds = (db: DbHandle, ids: string[]) =>
  groupKv(ids, () => {
    const q = db.select({ k: ask.agentId, v: sk }).from(ask).innerJoin(sk, eq(ask.skillId, sk.id));
    return q.where(and(inArray(ask.agentId, ids), eq(sk.status, 'published'))).orderBy(asc(ask.agentId), asc(sk.slug));
  });

export async function loadLiveDefinition(db: DbHandle, agentId: string): Promise<Def | null> {
  const row = await agCrud.get(db, agentId);
  if (!row) return null;
  const envWhere = row.runtimeEnvironmentId === null ? eq(rte.isDefault, true) : eq(rte.id, row.runtimeEnvironmentId);
  const plCols = { ...getTableColumns(pl), allowHooks: apl.allowHooks, allowMcp: apl.allowMcp };
  const plQ = db.select(plCols).from(apl).innerJoin(pl, eq(apl.pluginId, pl.id));
  const [srvMap, rawSkills, plRows, subRows, files, [runtimeEnvironment = null]] = await Promise.all([
    getBoundServersByAgentIds(db, [agentId]),
    getBoundSkills(db, agentId),
    plQ.where(eq(apl.agentId, agentId)).orderBy(asc(pl.id)),
    listSubAgents(db, agentId),
    loadAgentFiles(db, agentId),
    db.select({ id: rte.id, name: rte.name, versionId: rte.onlineVersionId }).from(rte).where(envWhere),
  ]);
  const srvRows = srvMap.get(agentId) ?? [];
  const skRows = rawSkills.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const genIds = idsOf(srvRows.filter((i) => i.kind === 'generated'));
  const [skFiles, plFiles, tools] = await Promise.all([
    Srv.getSkillFilesBySkillIds(db, idsOf(skRows)),
    Srv.getPluginFilesByPluginIds(db, idsOf(plRows)),
    genIds.length
      ? C.listRows(db, at, { where: [inArray(at.serverId, genIds)], orderBy: C.orderPair(at.createdAt, at.id, 'asc') })
      : [],
  ]);
  const parsedTools = tools.map((i) => SH.apiToolSchema.parse({ ...i, createdAt: ts(i.createdAt) }));
  const toolsBySrv = Object.groupBy(parsedTools, (i) => i.serverId);
  const plBindings = plRows.map(({ id: pluginId, allowHooks, allowMcp }) => ({ pluginId, allowHooks, allowMcp }));
  const servers = srvRows.map((i) => ({
    ...C.pickCols(i, 'id', 'name', 'kind', 'config', 'secretsEncrypted'),
    updatedAt: ts(i.updatedAt),
    ...(i.kind === 'generated' ? { tools: toolsBySrv[i.id] ?? [] } : {}),
  }));
  const skills = skRows.map((i) => ({
    ...Srv.toSkillDefinition(i),
    ...C.pickCols(i, 'id', 'sourceId', 'status', 'reviewedBy', 'reviewNote'),
    submittedAt: iso(i.submittedAt),
    reviewedAt: iso(i.reviewedAt),
    ...isoTs(i),
    files: (skFiles.get(i.id) ?? []).map(({ path, content }) => ({ path, content })),
  }));
  const plugins = plRows.map((i) => ({
    ...C.pickCols(i, 'id', 'slug', 'runtimeName', 'name', 'description', 'version', 'sourceId'),
    capabilities: SH.pluginInputSchema.shape.capabilities.parse(i.manifest),
    ...isoTs(i),
    files: (plFiles.get(i.id) ?? []).map(({ path, content, executable }) => ({ path, content, executable })),
  }));
  const sub = subRows.map((r) => ({ ...C.pickCols(r, 'id', 'name', 'publishedVersion'), updatedAt: ts(r.updatedAt) }));
  return {
    agent: { ...toAgent(row, idsOf(srvRows), idsOf(skRows), idsOf(subRows), plBindings), hasDraft: false },
    rules: isoDates(files.rules),
    outputStyles: isoDates(files.styles),
    workflows: isoDates(files.workflows),
    hooks: { enabled: row.hooksEnabled, config: row.hooksConfig, files: isoDates(files.hooks) },
    memoryPolicy: SH.resolveMemoryPolicy(row.memoryPolicy),
    resources: { servers, skills, plugins, subAgents: sub, runtimeEnvironment },
  };
}

// ── Definitions & Publishing ──
export async function recordDraftVersionTx(tx: Transaction, agentId: string, note: string | null = null) {
  const def = await loadLiveDefinition(tx, agentId);
  return def ? insertAgentVersion(tx, agentId, def, note) : null;
}
async function lockAgentForToggle(tx: Transaction, id: string, nextEnabled: boolean) {
  await C.lockAgentBindings(tx);
  const agent = await agCrud.lock(tx, id);
  if (agent && agent.enabled !== nextEnabled) await assertAgentWithParentIdle(tx, agent);
  return agent;
}
export const publishCurrent = (db: DbHandle, agentId: string, note: string | null = null) =>
  retryOnVersionConflict(() =>
    db.transaction(async (tx) =>
      (await lockAgentForToggle(tx, agentId, true))
        ? snapshotAndPublish(tx, agentId, { note: note ?? '发布', enable: true, validate: true })
        : null,
    ),
  );
async function applyDefinition(tx: Transaction, cur: AgentRow, def: Def) {
  const { agent } = def;
  if (cur.parentId === null) {
    await lockSubAgentBindings(tx, cur.id, agent.subAgentIds);
    await assertSubAgentChangeIdle(tx, cur.id, agent.subAgentIds);
    await claimSubAgents(tx, cur.id, agent.subAgentIds, '选中的子智能体已被删除或已绑定，请刷新后重新选择', true, true);
  } else {
    await assertAgentWithParentIdle(tx, cur);
    if (agent.pluginBindings.length || def.workflows.length) fail('INVALID_INPUT', '子智能体不能绑定插件或工作流');
  }
  await agCrud.update(tx, cur.id, {
    ...C.pickCols(agent, 'name', 'role', 'description', 'model', 'allowedTools', 'disallowedTools'),
    ...C.pickCols(agent, 'permissionMode', 'uiFormat', 'maxTurns', 'timeoutMs', 'runtimeEnvironmentId'),
    systemPromptMd: agent.systemPrompt,
    effort: agent.effort ?? null,
    visibility: agent.visibility ?? 'private',
    tags: agent.tags ?? [],
    maxBudgetUsd: String(agent.maxBudgetUsd),
    monthlyBudgetUsd: agent.monthlyBudgetUsd === null ? null : String(agent.monthlyBudgetUsd),
    budgetAlertRatio: String(agent.budgetAlertRatio),
    memoryPolicy: def.memoryPolicy,
    hooksEnabled: def.hooks.enabled,
    hooksConfig: def.hooks.config,
  });
  await syncBindings(tx, cur.id, C.pickCols(agent, 'serverIds', 'skillIds', 'pluginBindings'), true);
  await replaceAgentFiles(tx, cur.id, def);
}
export const publishDefinition = (db: DbHandle, id: string, def: Def, note: string) =>
  retryOnVersionConflict(() =>
    db.transaction(async (tx) => {
      const agent = await lockAgentForToggle(tx, id, true);
      if (!agent) return null;
      await applyDefinition(tx, agent, def);
      return snapshotAndPublish(tx, id, { note, enable: true, validate: true, resources: def.resources });
    }),
  );
export async function markLatestPublishedTx(tx: Transaction, id: string) {
  return (await agCrud.lock(tx, id)) ? markPublished(tx, id, await latestAgentVersion(tx, id), true) : null;
}
export const setAgentEnabled = (db: DbHandle, id: string, enabled: boolean) =>
  db.transaction(async (tx) =>
    (await lockAgentForToggle(tx, id, enabled)) ? agCrud.update(tx, id, { enabled, updatedAt: now() }) : null,
  );

// ── Package Import ──
const importServerCfg = (i: SH.ServerInput): JsonObj => {
  if (i.kind === 'stdio') return { command: i.command, args: i.args };
  if (i.kind === 'http') return { url: i.url };
  const mcpToken = crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });
  return { baseUrl: i.baseUrl, mcpToken };
};
async function uniqueSlug(tx: Transaction, base: string) {
  if (!(await C.existsWhere(tx, ag, eq(ag.slug, base)))) return base;
  const cand = (n: number) => `${base.slice(0, Math.min(60, 64 - `-${n}`.length))}-${n}`;
  let n = 2;
  while (await C.existsWhere(tx, ag, eq(ag.slug, cand(n)))) n += 1;
  return cand(n);
}

type ImportSpec = {
  slug: string;
  values: Omit<AgentWrite, 'slug' | 'createdBy' | 'ownerBusinessId' | 'parentId'>;
  serverNames: string[];
  skillSlugs: string[];
};
type ImportSrv = {
  input: SH.ServerInput;
  tools: Array<SH.ApiToolInput & { enabled: boolean }> | undefined;
  secretKeys: string[];
  knowledge: boolean;
  dataDomain: boolean;
};
type ImportInput = Required<Omit<AgentFiles, 'hooks'>> & {
  businessId: string;
  agent: ImportSpec;
  servers: ImportSrv[];
  skills: Array<Srv.SkillWrite & { files: Array<{ path: string; content: string }> }>;
  hooks: { config: JsonObj | null; files: HookFields[] };
  children: Array<ImportSpec & { rules: RuleFields[]; outputStyles: StyleFields[] }>;
};
type AuthFn = (r: { kind: 'server' | 'skill'; resourceId: string; ownerBusinessId: string | null }) => Promise<void>;

async function importPackageTx(tx: Transaction, input: ImportInput, warnings: string[], auth?: AuthFn) {
  const biz = input.businessId;
  const w = (msg: string) => warnings.push(msg);
  const lbOf = (isKb: boolean) => (isKb ? '知识库' : '数据域');
  const [createdServers, reusedServers, createdSkills]: [string[], string[], string[]] = [[], [], []];
  const byKey = async <T extends AnyPgTable, K extends keyof T['$inferSelect']>(
    t: T,
    col: AnyPgColumn,
    keys: string[],
    k: K,
  ) => {
    const rows = keys.length ? await C.listRows(tx, t, { where: [inArray(col, keys)] }) : [];
    return new Map(rows.map((r) => [String(r[k]), r]));
  };

  const srvNames = input.servers.map((e) => e.input.name);
  const srvByName = await byKey(sv, sv.name, srvNames, 'name');
  for (const { input: sIn, tools, secretKeys, knowledge, dataDomain } of input.servers) {
    const n = sIn.name;
    const ex = srvByName.get(n);
    if (ex) {
      await auth?.({ kind: 'server', resourceId: ex.id, ownerBusinessId: ex.ownerBusinessId });
      reusedServers.push(n);
      if ((ex.kind === 'knowledge' || ex.kind === 'data_domain') && sIn.kind === 'http') {
        const lb = lbOf(ex.kind === 'knowledge');
        w(`「${n}」是${lb}连接，已复用对应的${lb}；凭据由运行时注入，不需要重新填写`);
        continue;
      }
      const badKind = `已存在同名 Server「${n}」，但类型不同（${ex.kind} / ${sIn.kind}），无法复用；请先在包内改名`;
      if (ex.kind !== sIn.kind) fail('INVALID_INPUT', badKind);
      const { mcpToken: _, ...cfg } = importServerCfg(sIn);
      const cfgDiff = Object.entries(cfg).some(([k, v]) => JSON.stringify(ex.config[k]) !== JSON.stringify(v));
      if (cfgDiff) w(`已存在同名 Server「${n}」，其配置与导入包不同，已保留原配置`);
      if (tools?.length) w(`已存在同名 Server「${n}」，其 ${tools.length} 个工具保留原配置，未按导入包覆盖`);
      continue;
    }
    const base = C.pickCols(sIn, 'name', 'kind', 'description');
    const row = await C.insertOne(tx, sv, {
      id: newId('server'),
      ...base,
      config: importServerCfg(sIn),
      secretsEncrypted: null,
      ownerBusinessId: biz,
    });
    if (secretKeys.length) {
      const lb = lbOf(knowledge);
      const msg =
        knowledge || dataDomain
          ? `「${n}」是${lb}连接：请在本实例的专家配置里绑定对应${lb}，导出的地址与凭据不会生效`
          : `「${n}」的密钥需要重新填写：${secretKeys.join(', ')}`;
      w(msg);
    }
    srvByName.set(row.name, row);
    createdServers.push(row.name);
    if (tools?.length) await tx.insert(at).values(tools.map((t) => ({ id: newId('tool'), serverId: row.id, ...t })));
  }

  const skSlugs = input.skills.map((s) => s.slug);
  const skBySlug = await byKey(sk, sk.slug, skSlugs, 'slug');
  const skFiles = await C.groupByCol(tx, S.skillFiles, S.skillFiles.skillId, idsOf([...skBySlug.values()]), 'skillId');
  for (const skIn of input.skills) {
    const ex = skBySlug.get(skIn.slug);
    if (ex) {
      await auth?.({ kind: 'skill', resourceId: ex.id, ownerBusinessId: ex.ownerBusinessId });
      const diff = (cond: boolean, label: string, kept = '原配置') =>
        cond && w(`已存在同名技能「${skIn.slug}」，其${label}与导入包不同，已保留${kept}`);
      diff(ex.name !== skIn.name || ex.description !== skIn.description || ex.body !== skIn.body, '内容');
      const metaDiff =
        (ex.license ?? null) !== (skIn.license ?? null) ||
        (ex.compatibility ?? null) !== (skIn.compatibility ?? null) ||
        !Bun.deepEquals(ex.metadata ?? {}, skIn.metadata ?? {});
      diff(metaDiff, '来源信息');
      const cur = new Map((skFiles.get(ex.id) ?? []).map((f) => [f.path, f.content]));
      const fDiff = cur.size !== skIn.files.length || skIn.files.some((f) => cur.get(f.path) !== f.content);
      diff(fDiff, '资源文件', '原文件');
      continue;
    }
    const { files, ...vals } = skIn;
    const row = await C.insertOne(tx, sk, { id: newId('skill'), ...vals, ownerBusinessId: biz });
    const sfRows = files.map((f) => ({ id: newId('skillFile'), skillId: row.id, ...f }));
    if (sfRows.length) await tx.insert(S.skillFiles).values(sfRows);
    skBySlug.set(row.slug, row);
    createdSkills.push(row.slug);
  }

  const resolve = (names: string[], map: Map<string, { id: string }>) =>
    names.map((n) => map.get(n)?.id).filter((id) => id !== undefined);
  const createOne = async (src: ImportSpec, tag: string, files: AgentFiles, ext: Partial<typeof ag.$inferInsert>) => {
    const slug = await uniqueSlug(tx, src.slug);
    if (slug !== src.slug) w(`${tag}slug "${src.slug}" 已存在，导入为 "${slug}"`);
    const [serverIds, skillIds] = [resolve(src.serverNames, srvByName), resolve(src.skillSlugs, skBySlug)];
    const vals = { id: newId('agent'), slug, createdBy: biz, ownerBusinessId: biz, ...src.values, ...ext };
    return { row: await seedAgent(tx, vals, { serverIds, skillIds }, files), serverIds, skillIds };
  };
  const rootFiles = { ...C.pickCols(input, 'rules', 'styles', 'workflows'), hooks: input.hooks.files };
  const root = await createOne(input.agent, '', rootFiles, { hooksEnabled: false, hooksConfig: input.hooks.config });
  const kids: AgentRow[] = [];
  for (const ch of input.children) {
    const f = { rules: ch.rules, styles: ch.outputStyles };
    kids.push((await createOne(ch, '子智能体 ', f, { parentId: root.row.id })).row);
  }
  const mustPub = async (id: string, validate = false) => {
    const pub = await snapshotAndPublish(tx, id, { validate });
    if (!pub) throw new Error('imported agent disappeared before versioning');
    return pub;
  };
  for (const c of kids) await mustPub(c.id);
  const rootRow = await mustPub(root.row.id, true);
  return {
    agent: toAgent(rootRow, root.serverIds, root.skillIds, idsOf(kids)),
    createdServers,
    reusedServers,
    createdSkills,
    createdSubAgents: kids.map((c) => c.slug),
  };
}

export async function importAgentPackage(db: Database, input: ImportInput, authorizeResource?: AuthFn) {
  const warnings: string[] = [];
  const created = await C.rethrowUnique(
    () => db.transaction((tx) => importPackageTx(tx, input, warnings, authorizeResource)),
    () => fail('CONFLICT', '导入期间同名 Server、技能或智能体被其他请求占用，请重试'),
  );
  return { ...created, warnings };
}
