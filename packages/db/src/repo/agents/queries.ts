import {
  type AccessFilter,
  type AgentLifecycleStatus,
  encodeCursor,
  type MemoryPolicy,
  resolveMemoryPolicy,
} from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, gte, inArray, or, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import {
  agentFavorites,
  agentMembers,
  agentRuns,
  agentServers,
  agentSkills,
  agents,
  servers,
  skills,
} from '../../schema.js';
import { activeAgentWhere, agentLifecycleWhere } from '../agent-lifecycle.js';
import { firstOrNull, getById, getOneWhere, mapGroupBy } from '../crud.js';
import { resourceTables } from '../governance/resources.js';
import { type CursorPage, type KeysetOrderKey, keysetPage } from '../pagination.js';
import { defined, eqIf, when, whereAll } from '../query-helpers.js';

export type AgentRow = typeof agents.$inferSelect;
export type BoundResourceKind = 'skill' | 'server' | 'plugin' | 'runtime_environment';

export interface AgentListOptions {
  q?: string | undefined;
  tag?: string | undefined;
  favorite?: boolean | undefined;
  sort?: 'name' | 'recent' | undefined;
  status?: AgentLifecycleStatus;
  enabled?: boolean;
  limit?: number;
}

type AgentListRow = AgentRow & {
  serverIds: string[] | null;
  isFavorite: boolean;
  lastUsedAt: Date | null;
};

type AgentPageOptions = AgentListOptions & {
  access: AccessFilter;
  configAccess?: AccessFilter;
  cursor?: string | undefined;
  cursorSort?: string | undefined;
  limit: number;
};

const organizationVisibleWhere = sql`(${agents.visibility} = 'organization' and ${agents.publishedVersion} is not null and ${agents.enabled} and ${activeAgentWhere})`;

function agentReadScopeWhere(access: AccessFilter): SQL | undefined {
  const scopes = new Set(access.scopes);
  if (scopes.has('platform')) return undefined;
  const visible: SQL[] = [];
  if (scopes.has('owned_agents')) visible.push(eq(agents.ownerBusinessId, access.businessId));
  if (scopes.has('authorized_agents')) {
    visible.push(
      sql`(${agents.ownerBusinessId} = ${access.businessId} or exists (select 1 from ${agentMembers} m where m.agent_id = ${agents.id} and m.business_id = ${access.businessId} and m.can_use) or ${organizationVisibleWhere})`,
    );
  }
  if (scopes.has('maintained_agents')) {
    visible.push(
      sql`(${agents.ownerBusinessId} = ${access.businessId} or exists (select 1 from ${agentMembers} m where m.agent_id = ${agents.id} and m.business_id = ${access.businessId} and m.can_maintain))`,
    );
  }
  return visible.length === 0 ? sql`false` : or(...visible);
}

function agentListScopeWhere(access: AccessFilter): SQL | undefined {
  const scope = agentReadScopeWhere(access);
  return scope === undefined ? undefined : or(eq(agents.isDefault, true), scope);
}

function agentListing(
  db: Database,
  access: AccessFilter,
  configAccess: AccessFilter | undefined,
  options: AgentListOptions,
) {
  const configScope = configAccess ? agentReadScopeWhere(configAccess) : sql`false`;
  const status = options.status ?? 'active';
  const lifecycleVisible =
    status === 'active' || access.scopes.includes('platform')
      ? undefined
      : access.scopes.includes('owned_agents')
        ? eq(agents.ownerBusinessId, access.businessId)
        : sql`false`;
  const favoriteWhere = sql`exists (select 1 from ${agentFavorites} where ${agentFavorites.agentId} = ${agents.id} and ${agentFavorites.businessId} = ${access.businessId})`;
  const lastUsedAt = sql<Date | null>`(select max(${agentRuns.createdAt}) from ${agentRuns} where ${agentRuns.agentId} = ${agents.id} and ${agentRuns.initiatedBy} = ${access.businessId})`;
  const needle = options.q?.trim();
  const sort = options.sort ?? 'createdAt';
  const order =
    sort === 'name'
      ? [asc(agents.name), asc(agents.id)]
      : sort === 'recent'
        ? [sql`${lastUsedAt} desc nulls last`, asc(agents.name), asc(agents.id)]
        : [desc(agents.createdAt), desc(agents.id)];
  const where = [
    agentListScopeWhere(access),
    agentLifecycleWhere(status),
    lifecycleVisible,
    eqIf(agents.enabled, options.enabled),
    when(needle, () =>
      or(
        sql`strpos(lower(${agents.name}), lower(${needle})) > 0`,
        sql`strpos(lower(${agents.role}), lower(${needle})) > 0`,
        sql`strpos(lower(${agents.description}), lower(${needle})) > 0`,
        sql`strpos(lower(${agents.slug}), lower(${needle})) > 0`,
        sql`exists (select 1 from jsonb_array_elements_text(${agents.tags}) as tag(value) where strpos(lower(tag.value), lower(${needle})) > 0)`,
      ),
    ),
    defined(options.tag, (tag) => sql`${agents.tags} @> ${JSON.stringify([tag])}::jsonb`),
    defined(options.favorite, (fav) => (fav ? favoriteWhere : sql`not ${favoriteWhere}`)),
  ];
  const fields = {
    ...getTableColumns(agents),
    serverIds: sql<
      string[] | null
    >`case when ${configScope ?? sql`true`} and not ${agents.isDefault} then
      coalesce(array_agg(${agentServers.serverId} order by ${agentServers.serverId})
        filter (where ${agentServers.serverId} is not null), '{}'::text[])
      else null end`,
    isFavorite: sql<boolean>`${favoriteWhere}`,
    lastUsedAt,
  };
  const load = (filter: SQL | undefined, limit?: number) => {
    const query = db
      .select(fields)
      .from(agents)
      .leftJoin(agentServers, eq(agentServers.agentId, agents.id))
      .where(filter)
      .groupBy(agents.id)
      .orderBy(...order);
    return limit === undefined ? query : query.limit(limit);
  };
  return { where, lastUsedAt, sort, load };
}

export function listAgents(
  db: Database,
  options: AgentPageOptions,
): Promise<CursorPage<AgentListRow> | null>;
export function listAgents(
  db: Database,
  access: AccessFilter,
  configAccess?: AccessFilter,
  options?: AgentListOptions,
): Promise<AgentListRow[]>;
export async function listAgents(
  db: Database,
  accessOrOptions: AccessFilter | AgentPageOptions,
  configAccess?: AccessFilter,
  options: AgentListOptions = {},
): Promise<AgentListRow[] | CursorPage<AgentListRow> | null> {
  if (!('access' in accessOrOptions)) {
    const { where, load } = agentListing(db, accessOrOptions, configAccess, options);
    return load(whereAll(...where), options.limit);
  }
  const { access, configAccess: pageConfigAccess, cursor, cursorSort, limit } = accessOrOptions;
  const { where, lastUsedAt, sort, load } = agentListing(
    db,
    access,
    pageConfigAccess,
    accessOrOptions,
  );
  if (cursor !== undefined && cursorSort !== sort) return null;
  const sortKeys: KeysetOrderKey[] =
    sort === 'name'
      ? [{ expr: agents.name, direction: 'asc' }]
      : sort === 'recent'
        ? [
            { expr: lastUsedAt, direction: 'desc', nullable: true, timestamp: true },
            { expr: agents.name, direction: 'asc' },
          ]
        : [{ expr: agents.createdAt, direction: 'desc' }];
  return keysetPage(db, {
    table: agents,
    cursor,
    limit,
    direction: sort === 'createdAt' ? 'desc' : 'asc',
    sortKeys,
    where,
    formatCursor: (row) => encodeCursor([sort, row.id]),
    load: ({ where: filter, limit: pageLimit }) => load(filter, pageLimit),
  });
}

export async function listAgentReference(
  db: Database,
  access: AccessFilter,
  configAccess: AccessFilter,
) {
  const rows = await listAgents(db, access, configAccess, { sort: 'name', limit: 501 });
  return { items: rows.slice(0, 500), truncated: rows.length > 500 };
}

export async function listServerBoundAgents(
  db: Database,
  serverId: string,
  access: AccessFilter,
): Promise<{ agents: Array<{ id: string; name: string }>; hiddenCount: number }> {
  const scope = access.scopes.length === 0 ? sql`false` : agentListScopeWhere(access);
  const rows = await db
    .select({
      id: agents.id,
      name: agents.name,
      visible: scope === undefined ? sql<boolean>`true` : sql<boolean>`coalesce((${scope}), false)`,
    })
    .from(agentServers)
    .innerJoin(agents, eq(agents.id, agentServers.agentId))
    .where(and(eq(agentServers.serverId, serverId), activeAgentWhere))
    .orderBy(asc(agents.name), asc(agents.id));
  const visible = rows.filter((row) => row.visible).map(({ id, name }) => ({ id, name }));
  return { agents: visible, hiddenCount: rows.length - visible.length };
}

export async function listAgentTags(db: Database, access: AccessFilter): Promise<string[]> {
  const tag = sql<string>`jsonb_array_elements_text(${agents.tags})`.as('tag');
  const rows = await db
    .selectDistinct({ tag })
    .from(agents)
    .where(and(agentListScopeWhere(access), activeAgentWhere))
    .orderBy(asc(tag));
  return rows.map((row) => row.tag);
}

export function getAgent(db: DbHandle, id: string): Promise<AgentRow | null> {
  return getById(db, agents, id);
}

export async function sumAgentSpendSince(
  db: DbHandle,
  agentId: string,
  since: Date,
): Promise<number> {
  const row = firstOrNull(
    await db
      .select({ total: sql<number>`coalesce(sum(${agentRuns.costUsd}), 0)::float` })
      .from(agentRuns)
      .where(and(eq(agentRuns.agentId, agentId), gte(agentRuns.startedAt, since))),
  );
  return Number(row?.total ?? 0);
}

export async function findAgentSlug(db: DbHandle, agentId: string): Promise<string | null> {
  const row = firstOrNull(
    await db.select({ slug: agents.slug }).from(agents).where(eq(agents.id, agentId)).limit(1),
  );
  return row?.slug ?? null;
}

export function getDefaultAgent(db: DbHandle): Promise<AgentRow | null> {
  return getOneWhere(db, agents, eq(agents.isDefault, true));
}

export async function getAgentMemoryPolicy(
  db: DbHandle,
  agentId: string,
): Promise<MemoryPolicy | null> {
  const row = firstOrNull(
    await db
      .select({ memoryPolicy: agents.memoryPolicy })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1),
  );
  return row ? resolveMemoryPolicy(row.memoryPolicy) : null;
}

export async function getAgentServerIds(db: DbHandle, agentId: string): Promise<string[]> {
  const rows = await db
    .select({ serverId: agentServers.serverId })
    .from(agentServers)
    .where(eq(agentServers.agentId, agentId))
    .orderBy(asc(agentServers.serverId));
  return rows.map((row) => row.serverId);
}

export async function getPublishedSkillIds(db: DbHandle, skillIds: string[]): Promise<Set<string>> {
  if (skillIds.length === 0) return new Set();
  const rows = await db
    .select({ id: skills.id })
    .from(skills)
    .where(and(inArray(skills.id, skillIds), eq(skills.status, 'published')));
  return new Set(rows.map((row) => row.id));
}

export async function getAgentSkillIds(db: DbHandle, agentId: string): Promise<string[]> {
  const rows = await db
    .select({ skillId: agentSkills.skillId })
    .from(agentSkills)
    .where(eq(agentSkills.agentId, agentId))
    .orderBy(asc(agentSkills.skillId));
  return rows.map((row) => row.skillId);
}

export async function getAgentsByIds(db: DbHandle, ids: string[]): Promise<AgentRow[]> {
  if (ids.length === 0) return [];
  return db.select().from(agents).where(inArray(agents.id, ids));
}

export async function getResourceOwners(
  db: DbHandle,
  kind: BoundResourceKind,
  ids: string[],
): Promise<Array<{ id: string; ownerBusinessId: string | null }>> {
  if (ids.length === 0) return [];
  const table = resourceTables[kind];
  return db
    .select({ id: table.id, ownerBusinessId: table.ownerBusinessId })
    .from(table)
    .where(inArray(table.id, ids));
}

function collectByAgentId<T extends { agentId: string }, V>(
  rows: readonly T[],
  pick: (row: T) => V,
): Map<string, V[]> {
  const out = new Map<string, V[]>();
  for (const [agentId, items] of mapGroupBy(rows, (row) => row.agentId)) {
    out.set(agentId, items.map(pick));
  }
  return out;
}

export async function getBoundServersByAgentIds(
  db: DbHandle,
  agentIds: string[],
): Promise<Map<string, Array<typeof servers.$inferSelect>>> {
  if (agentIds.length === 0) return new Map();
  const rows = await db
    .select({ agentId: agentServers.agentId, server: servers })
    .from(agentServers)
    .innerJoin(servers, eq(agentServers.serverId, servers.id))
    .where(inArray(agentServers.agentId, agentIds))
    .orderBy(asc(agentServers.agentId), asc(agentServers.serverId));
  return collectByAgentId(rows, (row) => row.server);
}

export async function getBoundSkills(
  db: Database,
  agentId: string,
): Promise<Array<typeof skills.$inferSelect>> {
  return (await getBoundSkillsByAgentIds(db, [agentId])).get(agentId) ?? [];
}

export async function getBoundSkillsByAgentIds(
  db: Database,
  agentIds: string[],
): Promise<Map<string, Array<typeof skills.$inferSelect>>> {
  if (agentIds.length === 0) return new Map();
  const rows = await db
    .select({ agentId: agentSkills.agentId, skill: skills })
    .from(agentSkills)
    .innerJoin(skills, eq(agentSkills.skillId, skills.id))
    .where(and(inArray(agentSkills.agentId, agentIds), eq(skills.status, 'published')))
    .orderBy(asc(agentSkills.agentId), asc(skills.slug));
  return collectByAgentId(rows, (row) => row.skill);
}
