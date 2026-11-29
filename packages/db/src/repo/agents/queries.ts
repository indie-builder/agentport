import {
  type AccessFilter,
  type Agent,
  type AgentDefinition,
  type AgentLifecycleStatus,
  apiToolSchema,
  encodeCursor,
  pluginInputSchema,
  resolveMemoryPolicy,
} from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, gte, inArray, or, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import * as s from '../../schema.js';
import {
  getPluginFilesByPluginIds,
  getSkillFilesBySkillIds,
  toSkillDefinition,
} from '../capabilities.js';
import * as c from '../crud.js';
import { resourceTables } from '../governance/org.js';
import { type CursorPage, type KeysetOrderKey, keysetPage } from '../pagination.js';

export type AgentRow = typeof s.agents.$inferSelect;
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

export type AgentWrite = Omit<
  AgentRow,
  | 'id'
  | 'isDefault'
  | 'publishedVersion'
  | 'publishedAt'
  | 'archivedAt'
  | 'deletedAt'
  | 'memoryPolicy'
  | 'hooksEnabled'
  | 'hooksConfig'
  | 'createdAt'
  | 'updatedAt'
  | 'parentId'
  | 'runtimeEnvironmentId'
> & { parentId?: string | null; runtimeEnvironmentId?: string | null };

export type AgentPatch = Partial<Omit<AgentWrite, 'createdBy' | 'ownerBusinessId'>>;

const organizationVisibleWhere = sql`(${s.agents.visibility} = 'organization' and ${s.agents.publishedVersion} is not null and ${s.agents.enabled} and ${c.activeAgentWhere})`;

function agentReadScopeWhere(access: AccessFilter): SQL | undefined {
  const scopes = new Set(access.scopes);
  if (scopes.has('platform')) return undefined;
  const visible: SQL[] = [];
  if (scopes.has('owned_agents')) visible.push(eq(s.agents.ownerBusinessId, access.businessId));
  if (scopes.has('authorized_agents')) {
    visible.push(
      sql`(${s.agents.ownerBusinessId} = ${access.businessId} or exists (select 1 from ${s.agentMembers} m where m.agent_id = ${s.agents.id} and m.business_id = ${access.businessId} and m.can_use) or ${organizationVisibleWhere})`,
    );
  }
  if (scopes.has('maintained_agents')) {
    visible.push(
      sql`(${s.agents.ownerBusinessId} = ${access.businessId} or exists (select 1 from ${s.agentMembers} m where m.agent_id = ${s.agents.id} and m.business_id = ${access.businessId} and m.can_maintain))`,
    );
  }
  return visible.length === 0 ? sql`false` : or(...visible);
}

const agentListScopeWhere = (access: AccessFilter) => {
  const scope = agentReadScopeWhere(access);
  return scope === undefined ? undefined : or(eq(s.agents.isDefault, true), scope);
};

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
        ? eq(s.agents.ownerBusinessId, access.businessId)
        : sql`false`;
  const favoriteWhere = sql`exists (select 1 from ${s.agentFavorites} where ${s.agentFavorites.agentId} = ${s.agents.id} and ${s.agentFavorites.businessId} = ${access.businessId})`;
  const lastUsedAt = sql<Date | null>`(select max(${s.agentRuns.createdAt}) from ${s.agentRuns} where ${s.agentRuns.agentId} = ${s.agents.id} and ${s.agentRuns.initiatedBy} = ${access.businessId})`;
  const needle = options.q?.trim();
  const sort = options.sort ?? 'createdAt';
  const order =
    sort === 'name'
      ? [asc(s.agents.name), asc(s.agents.id)]
      : sort === 'recent'
        ? [sql`${lastUsedAt} desc nulls last`, asc(s.agents.name), asc(s.agents.id)]
        : [desc(s.agents.createdAt), desc(s.agents.id)];
  const where = [
    agentListScopeWhere(access),
    c.agentLifecycleWhere(status),
    lifecycleVisible,
    c.eqIf(s.agents.enabled, options.enabled),
    c.when(needle, () =>
      or(
        sql`strpos(lower(${s.agents.name}), lower(${needle})) > 0`,
        sql`strpos(lower(${s.agents.role}), lower(${needle})) > 0`,
        sql`strpos(lower(${s.agents.description}), lower(${needle})) > 0`,
        sql`strpos(lower(${s.agents.slug}), lower(${needle})) > 0`,
        sql`exists (select 1 from jsonb_array_elements_text(${s.agents.tags}) as tag(value) where strpos(lower(tag.value), lower(${needle})) > 0)`,
      ),
    ),
    c.defined(options.tag, (tag) => sql`${s.agents.tags} @> ${JSON.stringify([tag])}::jsonb`),
    c.defined(options.favorite, (fav) => (fav ? favoriteWhere : sql`not ${favoriteWhere}`)),
  ];
  const fields = {
    ...getTableColumns(s.agents),
    serverIds: sql<
      string[] | null
    >`case when ${configScope ?? sql`true`} and not ${s.agents.isDefault} then
      coalesce(array_agg(${s.agentServers.serverId} order by ${s.agentServers.serverId})
        filter (where ${s.agentServers.serverId} is not null), '{}'::text[])
      else null end`,
    isFavorite: sql<boolean>`${favoriteWhere}`,
    lastUsedAt,
  };
  const load = (filter: SQL | undefined, limit?: number) => {
    const query = db
      .select(fields)
      .from(s.agents)
      .leftJoin(s.agentServers, eq(s.agentServers.agentId, s.agents.id))
      .where(filter)
      .groupBy(s.agents.id)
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
    return load(c.whereAll(...where), options.limit);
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
      ? [{ expr: s.agents.name, direction: 'asc' }]
      : sort === 'recent'
        ? [
            { expr: lastUsedAt, direction: 'desc', nullable: true, timestamp: true },
            { expr: s.agents.name, direction: 'asc' },
          ]
        : [{ expr: s.agents.createdAt, direction: 'desc' }];
  return keysetPage(db, {
    table: s.agents,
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

export async function listServerBoundAgents(db: Database, serverId: string, access: AccessFilter) {
  const scope = access.scopes.length === 0 ? sql`false` : agentListScopeWhere(access);
  const rows = await db
    .select({
      id: s.agents.id,
      name: s.agents.name,
      visible: scope === undefined ? sql<boolean>`true` : sql<boolean>`coalesce((${scope}), false)`,
    })
    .from(s.agentServers)
    .innerJoin(s.agents, eq(s.agents.id, s.agentServers.agentId))
    .where(and(eq(s.agentServers.serverId, serverId), c.activeAgentWhere))
    .orderBy(asc(s.agents.name), asc(s.agents.id));
  const visible = rows.filter((row) => row.visible).map(({ id, name }) => ({ id, name }));
  return { agents: visible, hiddenCount: rows.length - visible.length };
}

export async function listAgentTags(db: Database, access: AccessFilter) {
  const tag = sql<string>`jsonb_array_elements_text(${s.agents.tags})`.as('tag');
  return (
    await db
      .selectDistinct({ tag })
      .from(s.agents)
      .where(and(agentListScopeWhere(access), c.activeAgentWhere))
      .orderBy(asc(tag))
  ).map((r) => r.tag);
}

export const getAgent = (db: DbHandle, id: string) => c.getById(db, s.agents, id);

export async function sumAgentSpendSince(db: DbHandle, agentId: string, since: Date) {
  const total = await c.pickVal(
    db,
    s.agentRuns,
    sql<number>`coalesce(sum(${s.agentRuns.costUsd}), 0)::float` as never,
    and(eq(s.agentRuns.agentId, agentId), gte(s.agentRuns.startedAt, since)),
  );
  return Number(total ?? 0);
}

export const findAgentSlug = (db: DbHandle, agentId: string) =>
  c.pickVal(db, s.agents, s.agents.slug, eq(s.agents.id, agentId));
export const getDefaultAgent = (db: DbHandle) =>
  c.getOneWhere(db, s.agents, eq(s.agents.isDefault, true));

export async function getAgentMemoryPolicy(db: DbHandle, agentId: string) {
  const policy = await c.pickVal(db, s.agents, s.agents.memoryPolicy, eq(s.agents.id, agentId));
  return policy ? resolveMemoryPolicy(policy) : null;
}

export async function getAgentServerIds(db: DbHandle, agentId: string) {
  return (
    await db
      .select({ serverId: s.agentServers.serverId })
      .from(s.agentServers)
      .where(eq(s.agentServers.agentId, agentId))
      .orderBy(asc(s.agentServers.serverId))
  ).map((r) => r.serverId);
}

export async function getPublishedSkillIds(db: DbHandle, skillIds: string[]) {
  if (skillIds.length === 0) return new Set<string>();
  return new Set(
    (
      await db
        .select({ id: s.skills.id })
        .from(s.skills)
        .where(and(inArray(s.skills.id, skillIds), eq(s.skills.status, 'published')))
    ).map((r) => r.id),
  );
}

export async function getAgentSkillIds(db: DbHandle, agentId: string) {
  return (
    await db
      .select({ skillId: s.agentSkills.skillId })
      .from(s.agentSkills)
      .where(eq(s.agentSkills.agentId, agentId))
      .orderBy(asc(s.agentSkills.skillId))
  ).map((r) => r.skillId);
}

export const getAgentsByIds = (db: DbHandle, ids: string[]) =>
  ids.length === 0 ? Promise.resolve([]) : c.listWhere(db, s.agents, inArray(s.agents.id, ids));

export const getResourceOwners = (db: DbHandle, kind: BoundResourceKind, ids: string[]) => {
  if (ids.length === 0) return Promise.resolve([]);
  const table = resourceTables[kind];
  return db
    .select({ id: table.id, ownerBusinessId: table.ownerBusinessId })
    .from(table)
    .where(inArray(table.id, ids));
};

function collectByAgentId<T extends { agentId: string }, V>(
  rows: readonly T[],
  pick: (row: T) => V,
) {
  const out = new Map<string, V[]>();
  for (const [agentId, items] of c.mapGroupBy(rows, (row) => row.agentId))
    out.set(agentId, items.map(pick));
  return out;
}

export async function getBoundServersByAgentIds(db: DbHandle, agentIds: string[]) {
  if (agentIds.length === 0) return new Map<string, Array<typeof s.servers.$inferSelect>>();
  const rows = await db
    .select({ agentId: s.agentServers.agentId, server: s.servers })
    .from(s.agentServers)
    .innerJoin(s.servers, eq(s.agentServers.serverId, s.servers.id))
    .where(inArray(s.agentServers.agentId, agentIds))
    .orderBy(asc(s.agentServers.agentId), asc(s.agentServers.serverId));
  return collectByAgentId(rows, (r) => r.server);
}

export const getBoundSkills = async (db: Database, agentId: string) =>
  (await getBoundSkillsByAgentIds(db, [agentId])).get(agentId) ?? [];

export async function getBoundSkillsByAgentIds(db: Database, agentIds: string[]) {
  if (agentIds.length === 0) return new Map<string, Array<typeof s.skills.$inferSelect>>();
  const rows = await db
    .select({ agentId: s.agentSkills.agentId, skill: s.skills })
    .from(s.agentSkills)
    .innerJoin(s.skills, eq(s.agentSkills.skillId, s.skills.id))
    .where(and(inArray(s.agentSkills.agentId, agentIds), eq(s.skills.status, 'published')))
    .orderBy(asc(s.agentSkills.agentId), asc(s.skills.slug));
  return collectByAgentId(rows, (r) => r.skill);
}

const isoTimestamps = <T extends { createdAt: Date; updatedAt: Date }>(item: T) => ({
  ...item,
  createdAt: item.createdAt.toISOString(),
  updatedAt: item.updatedAt.toISOString(),
});

export function toAgent(
  row: AgentRow,
  serverIds: string[],
  skillIds: string[],
  subAgentIds: string[] = [],
  pluginBindings: Agent['pluginBindings'] = [],
): Agent & { archivedAt: string | null; deletedAt: string | null } {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    role: row.role,
    description: row.description,
    createdBy: row.createdBy,
    ownerBusinessId: row.ownerBusinessId,
    model: row.model,
    systemPrompt: row.systemPromptMd,
    serverIds,
    skillIds,
    pluginBindings,
    subAgentIds,
    parentId: row.parentId,
    runtimeEnvironmentId: row.runtimeEnvironmentId,
    allowedTools: row.allowedTools,
    disallowedTools: row.disallowedTools,
    permissionMode: row.permissionMode,
    uiFormat: row.uiFormat,
    maxTurns: row.maxTurns,
    maxBudgetUsd: Number(row.maxBudgetUsd),
    monthlyBudgetUsd: row.monthlyBudgetUsd === null ? null : Number(row.monthlyBudgetUsd),
    budgetAlertRatio: Number(row.budgetAlertRatio),
    timeoutMs: row.timeoutMs,
    ...c.definedPatch({ effort: row.effort ?? undefined }),
    enabled: row.enabled,
    visibility: row.visibility,
    tags: row.tags,
    isDefault: row.isDefault,
    publishedVersion: row.publishedVersion,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function loadLiveDefinition(
  db: DbHandle,
  agentId: string,
): Promise<AgentDefinition | null> {
  const row = await getAgent(db, agentId);
  if (!row) return null;
  const [
    serverRows,
    skillRows,
    pluginRows,
    subAgentRows,
    ruleRows,
    styleRows,
    workflowRows,
    hookFiles,
    environments,
  ] = await Promise.all([
    db
      .select({
        id: s.servers.id,
        name: s.servers.name,
        kind: s.servers.kind,
        config: s.servers.config,
        secretsEncrypted: s.servers.secretsEncrypted,
        updatedAt: s.servers.updatedAt,
      })
      .from(s.agentServers)
      .innerJoin(s.servers, eq(s.agentServers.serverId, s.servers.id))
      .where(eq(s.agentServers.agentId, agentId))
      .orderBy(asc(s.servers.id)),
    db
      .select(getTableColumns(s.skills))
      .from(s.agentSkills)
      .innerJoin(s.skills, eq(s.agentSkills.skillId, s.skills.id))
      .where(and(eq(s.agentSkills.agentId, agentId), eq(s.skills.status, 'published')))
      .orderBy(asc(s.skills.id)),
    db
      .select({
        ...getTableColumns(s.plugins),
        allowHooks: s.agentPlugins.allowHooks,
        allowMcp: s.agentPlugins.allowMcp,
      })
      .from(s.agentPlugins)
      .innerJoin(s.plugins, eq(s.agentPlugins.pluginId, s.plugins.id))
      .where(eq(s.agentPlugins.agentId, agentId))
      .orderBy(asc(s.plugins.id)),
    db
      .select({
        id: s.agents.id,
        name: s.agents.name,
        updatedAt: s.agents.updatedAt,
        publishedVersion: s.agents.publishedVersion,
      })
      .from(s.agents)
      .where(eq(s.agents.parentId, agentId))
      .orderBy(asc(s.agents.id)),
    c.listWhere(db, s.agentRules, eq(s.agentRules.agentId, agentId), asc(s.agentRules.slug)),
    c.listWhere(
      db,
      s.agentOutputStyles,
      eq(s.agentOutputStyles.agentId, agentId),
      asc(s.agentOutputStyles.slug),
    ),
    c.listWhere(
      db,
      s.agentWorkflows,
      eq(s.agentWorkflows.agentId, agentId),
      asc(s.agentWorkflows.slug),
    ),
    c.listWhere(
      db,
      s.agentHookFiles,
      eq(s.agentHookFiles.agentId, agentId),
      asc(s.agentHookFiles.path),
    ),
    db
      .select({
        id: s.runtimeEnvironments.id,
        name: s.runtimeEnvironments.name,
        versionId: s.runtimeEnvironments.onlineVersionId,
      })
      .from(s.runtimeEnvironments)
      .where(
        row.runtimeEnvironmentId === null
          ? eq(s.runtimeEnvironments.isDefault, true)
          : eq(s.runtimeEnvironments.id, row.runtimeEnvironmentId),
      ),
  ]);
  const generatedServerIds = serverRows
    .filter((item) => item.kind === 'generated')
    .map((item) => item.id);
  const [skillFileMap, pluginFileMap, toolRows] = await Promise.all([
    getSkillFilesBySkillIds(
      db,
      skillRows.map((item) => item.id),
    ),
    getPluginFilesByPluginIds(
      db,
      pluginRows.map((item) => item.id),
    ),
    generatedServerIds.length === 0
      ? []
      : c.listWhere(
          db,
          s.apiTools,
          inArray(s.apiTools.serverId, generatedServerIds),
          asc(s.apiTools.createdAt),
          asc(s.apiTools.id),
        ),
  ]);
  const toolsByServer = Object.groupBy(
    toolRows.map((item) =>
      apiToolSchema.parse({ ...item, createdAt: item.createdAt.toISOString() }),
    ),
    (item) => item.serverId,
  );
  return {
    agent: {
      ...toAgent(
        row,
        serverRows.map((i) => i.id),
        skillRows.map((i) => i.id),
        subAgentRows.map((i) => i.id),
        pluginRows.map((i) => ({ pluginId: i.id, allowHooks: i.allowHooks, allowMcp: i.allowMcp })),
      ),
      hasDraft: false,
    },
    rules: ruleRows.map(isoTimestamps),
    outputStyles: styleRows.map(isoTimestamps),
    workflows: workflowRows.map(isoTimestamps),
    hooks: {
      enabled: row.hooksEnabled,
      config: row.hooksConfig,
      files: hookFiles.map(isoTimestamps),
    },
    memoryPolicy: resolveMemoryPolicy(row.memoryPolicy),
    resources: {
      servers: serverRows.map((item) => ({
        ...item,
        updatedAt: item.updatedAt.toISOString(),
        ...(item.kind === 'generated' ? { tools: toolsByServer[item.id] ?? [] } : {}),
      })),
      skills: skillRows.map((item) => ({
        ...toSkillDefinition(item),
        id: item.id,
        sourceId: item.sourceId,
        status: item.status,
        submittedAt: item.submittedAt?.toISOString() ?? null,
        reviewedAt: item.reviewedAt?.toISOString() ?? null,
        reviewedBy: item.reviewedBy,
        reviewNote: item.reviewNote,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
        files: (skillFileMap.get(item.id) ?? []).map(({ path, content }) => ({ path, content })),
      })),
      plugins: pluginRows.map((item) => ({
        id: item.id,
        slug: item.slug,
        runtimeName: item.runtimeName,
        name: item.name,
        description: item.description,
        version: item.version,
        capabilities: pluginInputSchema.shape.capabilities.parse(item.manifest),
        sourceId: item.sourceId,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
        files: (pluginFileMap.get(item.id) ?? []).map(({ path, content, executable }) => ({
          path,
          content,
          executable,
        })),
      })),
      subAgents: subAgentRows.map((item) => ({ ...item, updatedAt: item.updatedAt.toISOString() })),
      runtimeEnvironment: environments[0] ?? null,
    },
  };
}
