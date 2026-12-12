import { CONFIG_STALE_MESSAGE, fail } from '@agentport/core';
import * as SH from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, gte, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import {
  activeAgentWhere,
  agCrud,
  type AgentPatch,
  type AgentRow,
  type AgentWrite,
  assertNotReservedSlug,
  DEFAULT_SLUG,
  getAgentServerIds,
  getAgentSkillIds,
  loadAgentFiles,
  now,
  OMIT_LIFE,
  omitKeys,
  seedAgent,
  syncBindings,
  toAgent,
} from './agents-files.js';
import {
  assertAgentsIdle,
  assertAgentWithParentIdle,
  assertSubAgentChangeIdle,
  claimSubAgents,
  getAgentVersion,
  loadLiveDefinition,
  lockSubAgentBindings,
  publishVer,
  recordDraftVersionTx,
  retryOnVersionConflict,
  snapshotAndPublish,
} from './agents-versions.js';
import * as C from './crud.js';
import * as Srv from './servers.js';

export {
  activeAgentWhere,
  createWorkflow,
  deleteHookFile,
  deleteOutputStyle,
  deleteRule,
  deleteWorkflow,
  getAgentsByIds,
  getAgentServerIds,
  getAgentSkillIds,
  getAgentSubAgentIds,
  getBoundServersByAgentIds,
  getBoundSkills,
  getBoundSkillsByAgentIds,
  getPublishedSkillIds,
  getResourceOwners,
  isAgentInactive,
  listAgentIdsWithWorkflows,
  listAgentSubAgentIds,
  listHookFiles,
  listOutputStyles,
  listRules,
  listSubAgents,
  listWorkflows,
  toAgent,
  unselectOutputStyle,
  updateHooksSettings,
  updateWorkflow,
  upsertHookFile,
  upsertOutputStyle,
  upsertRule,
} from './agents-files.js';
export type { AgentPatch, AgentRow, AgentWrite } from './agents-files.js';
export { importAgentPackage } from './agents-import.js';
export {
  assertDefinitionResources,
  getAgentVersion,
  hasActiveRunUsingAgents,
  latestAgentVersion,
  listAgentVersions,
  loadLiveDefinition,
  markLatestPublishedTx,
  publishCurrent,
  publishDefinition,
  recordDraftVersionTx,
  retryOnVersionConflict,
  setAgentEnabled,
} from './agents-versions.js';

const { agents: ag, agentFavorites: afav, agentRuns: ar, agentServers: asrv } = S;

type RestArgs<F> = F extends (tx: Transaction, ...args: infer A) => unknown ? A : never;

// ── Lifecycle & Access Scopes ──
const lifeWhere: Record<SH.AgentLifecycleStatus, SQL> = {
  active: activeAgentWhere,
  archived: sql`${ag.archivedAt} is not null and ${ag.deletedAt} is null`,
  deleted: sql`${ag.deletedAt} is not null`,
};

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

// ── Listing & Queries ──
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

// ── Agent CRUD & Default Agent ──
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
