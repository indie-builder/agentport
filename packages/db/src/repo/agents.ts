import { AppError, CONFIG_STALE_MESSAGE, fail } from '@agentport/core';
import {
  ACTIVE_RUN_STATUSES,
  type AccessFilter,
  type Agent,
  type AgentDefinition,
  type AgentDuplicateInput,
  type AgentLifecycleStatus,
  type ApiToolInput,
  agentInputSchema,
  apiToolSchema,
  DEFAULT_MEMORY_POLICY,
  encodeCursor,
  type MemoryPolicy,
  pluginInputSchema,
  resolveMemoryPolicy,
  type ServerInput,
  SUB_AGENT_DUPLICATE_MESSAGE,
  SUB_AGENT_MISSING_MESSAGE,
  SUB_AGENT_PLUGIN_BINDING_MESSAGE,
  SUB_AGENT_SELF_MESSAGE,
} from '@agentport/shared';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import {
  getPluginFilesByPluginIds,
  getSkillFilesBySkillIds,
  listAgentPluginBindingInputs,
  toSkillDefinition,
} from './servers.js';

const {
  agents: ag,
  agentFavorites: afav,
  agentHookFiles: ahf,
  agentMembers: amem,
  agentOutputStyles: aos,
  agentPlugins: apl,
  agentRules: arul,
  agentRuns: ar,
  agentServers: asrv,
  agentSkills: ask,
  agentVersions: av,
  agentWorkflows: awf,
  apiTools: at,
  plugins: pl,
  runtimeEnvironments: rte,
  servers: sv,
  skillFiles: sf,
  skills: sk,
} = S;

export type AgentRow = typeof ag.$inferSelect;
export type AgentWrite = Omit<
  AgentRow,
  | 'id'
  | 'isDefault'
  | 'publishedVersion'
  | 'publishedAt'
  | 'archivedAt'
  | 'deletedAt'
  | 'hooksEnabled'
  | 'hooksConfig'
  | 'memoryPolicy'
  | 'parentId'
  | 'runtimeEnvironmentId'
  | 'createdAt'
  | 'updatedAt'
> & { parentId?: string | null; runtimeEnvironmentId?: string | null };
export type AgentPatch = Partial<Omit<AgentWrite, 'createdBy' | 'ownerBusinessId'>>;

const DEFAULT_SLUG = 'assistant';
const DEFAULT_NAME = '通用助手';
const assertNotReservedSlug = (slug: string) => {
  if (slug === DEFAULT_SLUG) {
    throw new AppError('INVALID_INPUT', `slug '${DEFAULT_SLUG}' 保留给平台通用助手，请换一个`);
  }
};

// ── Lifecycle ──

export const activeAgentWhere = sql`${ag.archivedAt} is null and ${ag.deletedAt} is null`;
export const agentLifecycleWhere = (s: AgentLifecycleStatus): SQL =>
  s === 'deleted'
    ? sql`${ag.deletedAt} is not null`
    : s === 'archived'
      ? sql`${ag.archivedAt} is not null and ${ag.deletedAt} is null`
      : activeAgentWhere;
export const isAgentInactive = (r: { archivedAt: Date | null; deletedAt: Date | null }) =>
  r.archivedAt !== null || r.deletedAt !== null;

// ── Rules, Hooks, Output Styles, Workflows ──

export const listRules = (db: DbHandle, agentId: string) =>
  C.listRows(db, arul, { where: [eq(arul.agentId, agentId)], orderBy: [asc(arul.slug)] });
export const upsertRule = (
  db: DbHandle,
  agentId: string,
  i: { slug: string; content: string; globs: string },
) =>
  C.upsertOne(db, arul, { id: newId('rule'), agentId, ...i }, [arul.agentId, arul.slug], {
    content: i.content,
    globs: i.globs,
    updatedAt: new Date(),
  });
export const deleteRule = (db: DbHandle, agentId: string, slug: string) =>
  C.deleteWhere(db, arul, eq(arul.agentId, agentId), eq(arul.slug, slug));

export const listHookFiles = (db: DbHandle, agentId: string) =>
  C.listRows(db, ahf, { where: [eq(ahf.agentId, agentId)], orderBy: [asc(ahf.path), asc(ahf.id)] });
export const upsertHookFile = (
  db: DbHandle,
  agentId: string,
  i: { path: string; content: string; executable: boolean },
) =>
  C.upsertOne(db, ahf, { id: newId('agentHookFile'), agentId, ...i }, [ahf.agentId, ahf.path], {
    content: i.content,
    executable: i.executable,
    updatedAt: new Date(),
  });
export const deleteHookFile = (db: DbHandle, agentId: string, path: string) =>
  C.deleteWhere(db, ahf, eq(ahf.agentId, agentId), eq(ahf.path, path));
export const updateHooksSettings = (
  db: DbHandle,
  agentId: string,
  s: { enabled: boolean; config: Record<string, unknown> | null },
) =>
  C.updateExists(
    db,
    ag,
    { hooksEnabled: s.enabled, hooksConfig: s.config, updatedAt: new Date() },
    eq(ag.id, agentId),
  );

export const listOutputStyles = (db: Database, agentId: string) =>
  C.listRows(db, aos, { where: [eq(aos.agentId, agentId)], orderBy: [asc(aos.slug)] });
export const upsertOutputStyle = (
  db: DbHandle,
  agentId: string,
  i: { slug: string; description: string; keepCodingInstructions: boolean; body: string },
) =>
  db.transaction(async (tx) => {
    await tx.select({ id: ag.id }).from(ag).where(eq(ag.id, agentId)).for('no key update');
    await tx.update(aos).set({ isSelected: false }).where(eq(aos.agentId, agentId));
    return C.upsertOne(
      tx,
      aos,
      { id: newId('outputStyle'), agentId, ...i, isSelected: true },
      [aos.agentId, aos.slug],
      { ...i, isSelected: true, updatedAt: new Date() },
    );
  });
export const unselectOutputStyle = (db: DbHandle, agentId: string, slug: string) =>
  C.updateExists(
    db,
    aos,
    { isSelected: false, updatedAt: new Date() },
    eq(aos.agentId, agentId),
    eq(aos.slug, slug),
  );
export const deleteOutputStyle = (db: DbHandle, agentId: string, slug: string) =>
  C.deleteWhere(db, aos, eq(aos.agentId, agentId), eq(aos.slug, slug));

export const listWorkflows = (db: Database, agentId: string) =>
  C.listRows(db, awf, { where: [eq(awf.agentId, agentId)], orderBy: [asc(awf.slug)] });
export const listAgentIdsWithWorkflows = async (db: DbHandle, agentIds: string[]) =>
  agentIds.length === 0
    ? new Set<string>()
    : new Set(
        (
          await db
            .selectDistinct({ id: awf.agentId })
            .from(awf)
            .where(inArray(awf.agentId, agentIds))
        ).map((r) => r.id),
      );
export const getWorkflow = (db: DbHandle, agentId: string, id: string) =>
  C.getOne(db, awf, eq(awf.agentId, agentId), eq(awf.id, id));
export const createWorkflow = (
  db: DbHandle,
  agentId: string,
  i: { slug: string; name: string; description: string; content: string },
) => C.insertOne(db, awf, { id: newId('agentWorkflow'), agentId, ...i });
export async function updateWorkflow(
  db: DbHandle,
  agentId: string,
  id: string,
  patch: Partial<{ slug: string; name: string; description: string; content: string }>,
  expectedUpdatedAt?: Date,
) {
  const row = await C.updateOne(
    db,
    awf,
    { ...patch, updatedAt: C.touchUpdatedAt(awf.updatedAt) },
    eq(awf.agentId, agentId),
    eq(awf.id, id),
    expectedUpdatedAt ? C.notStale(awf.updatedAt, expectedUpdatedAt) : undefined,
  );
  if (!row && expectedUpdatedAt && (await getWorkflow(db, agentId, id))) {
    throw new AppError('CONFLICT_STALE', '工作流已被修改，请刷新后重试');
  }
  return row;
}
export const deleteWorkflow = (db: DbHandle, agentId: string, id: string) =>
  C.deleteWhere(db, awf, eq(awf.agentId, agentId), eq(awf.id, id));

// ── Versions ──

export async function insertAgentVersion(
  tx: Transaction,
  agentId: string,
  snapshot: Agent,
  definition: AgentDefinition | null = null,
  note: string | null = null,
): Promise<number> {
  return C.mustFirst(
    await tx
      .insert(av)
      .values({
        id: newId('agentVersion'),
        agentId,
        version: sql`(select coalesce(max(${av.version}), 0) + 1 from ${av} where ${av.agentId} = ${agentId})`,
        snapshot,
        definition,
        note,
      })
      .returning({ version: av.version }),
    'agent version insert',
  ).version;
}

const isVerConflict = (e: unknown) =>
  C.isPgConstraint(e, ['23505'], 'agent_versions_agent_version_idx');

export async function retryOnVersionConflict<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (!isVerConflict(e)) throw e;
    try {
      return await run();
    } catch (e2) {
      if (!isVerConflict(e2)) throw e2;
      throw new AppError('CONFLICT', 'agent version conflict, retry later', { retryable: true });
    }
  }
}

export const listAgentVersions = async (db: Database, agentId: string) =>
  (
    await db
      .select(C.pickCols(av, 'id', 'version', 'note', 'createdAt'))
      .from(av)
      .where(eq(av.agentId, agentId))
      .orderBy(desc(av.version))
  ).map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));

export const latestAgentVersion = async (db: DbHandle, agentId: string) =>
  (
    await db
      .select({ max: sql<number | null>`max(${av.version})` })
      .from(av)
      .where(eq(av.agentId, agentId))
  )[0]?.max ?? null;

export const getAgentVersion = (db: DbHandle, agentId: string, version: number) =>
  C.getOne(db, av, eq(av.agentId, agentId), eq(av.version, version));

export const recordPublishedVersion = (tx: Transaction, agentId: string, version: number) =>
  C.updateById(tx, ag, agentId, { publishedVersion: version, publishedAt: new Date() });

export const publishEnabledVersion = (tx: Transaction, agentId: string, version: number | null) => {
  const now = new Date();
  return C.updateById(tx, ag, agentId, {
    publishedVersion: version,
    publishedAt: now,
    enabled: true,
    updatedAt: now,
  });
};

export async function assertDefinitionResources(
  db: DbHandle | Transaction,
  def: AgentDefinition,
): Promise<void> {
  if (def.agent.parentId !== null || def.resources.subAgents.length === 0) return;
  const children = await Promise.all(
    def.resources.subAgents.map(async ({ id, name, publishedVersion }) => {
      if (publishedVersion === null) {
        throw new AppError(
          'INVALID_INPUT',
          `子智能体「${name}」尚未发布，无法固定版本；请先发布子智能体`,
        );
      }
      const ver = await getAgentVersion(db, id, publishedVersion);
      if (!ver) {
        throw new AppError(
          'INVALID_INPUT',
          `子智能体「${name}」的发布版本不存在；请重新发布子智能体`,
        );
      }
      return ver.definition;
    }),
  );
  const res = [def, ...children.filter((c) => c !== null)].map((i) => i.resources);
  const sMap = new Map<string, AgentDefinition['resources']['servers'][number]>();
  const sNames = new Map<string, string>();
  for (const s of res.flatMap((i) => i.servers)) {
    const snap = (x: typeof s) => ({
      name: x.name,
      kind: x.kind,
      config: x.config,
      secretsEncrypted: x.secretsEncrypted,
      tools: [...(x.tools ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
    });
    const owner = sNames.get(s.name);
    if (owner !== undefined && owner !== s.id) {
      throw new AppError(
        'INVALID_INPUT',
        `父子专家共享的 MCP Server 名称「${s.name}」对应不同资源；请重新命名或重新发布相关专家后再发布`,
      );
    }
    sNames.set(s.name, s.id);
    const prev = sMap.get(s.id);
    if (prev && !Bun.deepEquals(snap(prev), snap(s), true)) {
      throw new AppError(
        'INVALID_INPUT',
        `父子专家共享的 MCP Server「${s.name}」快照内容不一致；请重新发布相关专家后再发布`,
      );
    }
    sMap.set(s.id, s);
  }
  const skMap = new Map<string, AgentDefinition['resources']['skills'][number]>();
  for (const x of res.flatMap((i) => i.skills)) {
    const snap = (s: typeof x) => ({
      name: s.name,
      description: s.description,
      body: s.body,
      license: s.license,
      compatibility: s.compatibility,
      metadata: s.metadata,
      files: s.files
        .map(({ path, content }) => ({ path, content }))
        .sort((a, b) => a.path.localeCompare(b.path)),
    });
    const prev = skMap.get(x.slug);
    if (prev && !Bun.deepEquals(snap(prev), snap(x), true)) {
      throw new AppError(
        'INVALID_INPUT',
        `父子专家共享的技能「${x.slug}」内容不一致；请重新发布相关专家后再发布`,
      );
    }
    skMap.set(x.slug, x);
  }
}

// ── Agents Core ──

export function toAgent(
  r: AgentRow,
  serverIds: string[],
  skillIds: string[],
  subAgentIds: string[] = [],
  pluginBindings: Agent['pluginBindings'] = [],
): Agent & { archivedAt: string | null; deletedAt: string | null } {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    role: r.role,
    description: r.description,
    createdBy: r.createdBy,
    ownerBusinessId: r.ownerBusinessId,
    model: r.model,
    systemPrompt: r.systemPromptMd,
    serverIds,
    skillIds,
    pluginBindings,
    subAgentIds,
    parentId: r.parentId,
    runtimeEnvironmentId: r.runtimeEnvironmentId,
    allowedTools: r.allowedTools,
    disallowedTools: r.disallowedTools,
    permissionMode: r.permissionMode,
    uiFormat: r.uiFormat,
    maxTurns: r.maxTurns,
    maxBudgetUsd: Number(r.maxBudgetUsd),
    monthlyBudgetUsd: r.monthlyBudgetUsd === null ? null : Number(r.monthlyBudgetUsd),
    budgetAlertRatio: Number(r.budgetAlertRatio),
    timeoutMs: r.timeoutMs,
    ...(r.effort === null ? {} : { effort: r.effort }),
    enabled: r.enabled,
    visibility: r.visibility,
    tags: r.tags,
    isDefault: r.isDefault,
    publishedVersion: r.publishedVersion,
    publishedAt: r.publishedAt?.toISOString() ?? null,
    archivedAt: r.archivedAt?.toISOString() ?? null,
    deletedAt: r.deletedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

const orgVisible = sql`(${ag.visibility} = 'organization' and ${ag.publishedVersion} is not null and ${ag.enabled} and ${activeAgentWhere})`;

function readScope(access: AccessFilter): SQL | undefined {
  const sc = new Set(access.scopes);
  if (sc.has('platform')) return undefined;
  const v: SQL[] = [];
  if (sc.has('owned_agents')) v.push(eq(ag.ownerBusinessId, access.businessId));
  if (sc.has('authorized_agents')) {
    v.push(
      sql`(${ag.ownerBusinessId} = ${access.businessId} or exists (select 1 from ${amem} m where m.agent_id = ${ag.id} and m.business_id = ${access.businessId} and m.can_use) or ${orgVisible})`,
    );
  }
  if (sc.has('maintained_agents')) {
    v.push(
      sql`(${ag.ownerBusinessId} = ${access.businessId} or exists (select 1 from ${amem} m where m.agent_id = ${ag.id} and m.business_id = ${access.businessId} and m.can_maintain))`,
    );
  }
  return v.length === 0 ? sql`false` : or(...v);
}

const listScope = (a: AccessFilter) => {
  const s = readScope(a);
  return s === undefined ? undefined : or(eq(ag.isDefault, true), s);
};

export type AgentListOptions = {
  q?: string | undefined;
  tag?: string | undefined;
  favorite?: boolean | undefined;
  sort?: 'name' | 'recent' | undefined;
  status?: AgentLifecycleStatus;
  enabled?: boolean;
  limit?: number;
};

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

function agentListing(
  db: Database,
  access: AccessFilter,
  configAccess: AccessFilter | undefined,
  opts: AgentListOptions,
) {
  const cfgScope = configAccess ? readScope(configAccess) : sql`false`;
  const status = opts.status ?? 'active';
  const lifeVis =
    status === 'active' || access.scopes.includes('platform')
      ? undefined
      : access.scopes.includes('owned_agents')
        ? eq(ag.ownerBusinessId, access.businessId)
        : sql`false`;
  const fav = sql`exists (select 1 from ${afav} where ${afav.agentId} = ${ag.id} and ${afav.businessId} = ${access.businessId})`;
  const lastUsedAt = sql<Date | null>`(select max(${ar.createdAt}) from ${ar} where ${ar.agentId} = ${ag.id} and ${ar.initiatedBy} = ${access.businessId})`;
  const q = opts.q?.trim();
  const scope = and(
    listScope(access),
    agentLifecycleWhere(status),
    lifeVis,
    C.optEq(ag.enabled, opts.enabled),
    !q
      ? undefined
      : or(
          sql`strpos(lower(${ag.name}), lower(${q})) > 0`,
          sql`strpos(lower(${ag.role}), lower(${q})) > 0`,
          sql`strpos(lower(${ag.description}), lower(${q})) > 0`,
          sql`strpos(lower(${ag.slug}), lower(${q})) > 0`,
          sql`exists (select 1 from jsonb_array_elements_text(${ag.tags}) as tag(value) where strpos(lower(tag.value), lower(${q})) > 0)`,
        ),
    opts.tag === undefined ? undefined : sql`${ag.tags} @> ${JSON.stringify([opts.tag])}::jsonb`,
    opts.favorite === undefined ? undefined : opts.favorite ? fav : sql`not ${fav}`,
  );
  const order =
    opts.sort === 'name'
      ? [asc(ag.name), asc(ag.id)]
      : opts.sort === 'recent'
        ? [sql`${lastUsedAt} desc nulls last`, asc(ag.name), asc(ag.id)]
        : [desc(ag.createdAt), desc(ag.id)];
  const load = (limit?: number, bound?: SQL) => {
    const query = db
      .select({
        ...getTableColumns(ag),
        serverIds: sql<
          string[] | null
        >`case when ${cfgScope ?? sql`true`} and not ${ag.isDefault} then coalesce(array_agg(${asrv.serverId} order by ${asrv.serverId}) filter (where ${asrv.serverId} is not null), '{}'::text[]) else null end`,
        isFavorite: sql<boolean>`${fav}`,
        lastUsedAt,
      })
      .from(ag)
      .leftJoin(asrv, eq(asrv.agentId, ag.id))
      .where(and(scope, bound))
      .groupBy(ag.id)
      .orderBy(...order);
    return limit === undefined ? query : query.limit(limit);
  };
  return { scope, lastUsedAt, load };
}

export function listAgents(
  db: Database,
  options: AgentPageOptions,
): Promise<C.CursorPage<AgentListRow> | null>;
export function listAgents(
  db: Database,
  access: AccessFilter,
  configAccess?: AccessFilter,
  options?: AgentListOptions,
): Promise<AgentListRow[]>;
export async function listAgents(
  db: Database,
  a: AccessFilter | AgentPageOptions,
  cfg?: AccessFilter,
  opts: AgentListOptions = {},
): Promise<AgentListRow[] | C.CursorPage<AgentListRow> | null> {
  if (!('access' in a)) return agentListing(db, a, cfg, opts).load(opts.limit);
  const { access, configAccess, sort = 'createdAt', cursor, cursorSort, limit } = a;
  const { scope, lastUsedAt, load } = agentListing(db, access, configAccess, a);
  let bound: SQL | undefined;
  if (cursor !== undefined) {
    if (cursorSort !== sort) return null;
    const [anc] = await db
      .select({
        id: ag.id,
        name: ag.name,
        time: C.cursorValueSql<string | null>(sort === 'recent' ? lastUsedAt : ag.createdAt),
      })
      .from(ag)
      .where(and(scope, eq(ag.id, cursor)))
      .limit(1);
    if (!anc) return null;
    if (sort === 'name') bound = sql`(${ag.name}, ${ag.id}) > (${anc.name}, ${anc.id})`;
    else if (sort === 'createdAt') {
      bound = sql`(${ag.createdAt}, ${ag.id}) < (${anc.time}::timestamptz, ${anc.id})`;
    } else {
      const after = sql`(${ag.name}, ${ag.id}) > (${anc.name}, ${anc.id})`;
      bound =
        anc.time === null
          ? sql`${lastUsedAt} is null and ${after}`
          : sql`(${lastUsedAt} is null or ${lastUsedAt} < ${anc.time}::timestamptz or (${lastUsedAt} = ${anc.time}::timestamptz and ${after}))`;
    }
  }
  const rows = await load(limit + 1, bound);
  const items = rows.slice(0, limit);
  const last = rows.length > limit ? items.at(-1) : undefined;
  return { items, nextCursor: last ? encodeCursor([sort, last.id]) : null };
}

export async function listAgentReference(db: Database, a: AccessFilter, cfg: AccessFilter) {
  const rows = await listAgents(db, a, cfg, { sort: 'name', limit: 501 });
  return { items: rows.slice(0, 500), truncated: rows.length > 500 };
}

export async function listServerBoundAgents(db: Database, serverId: string, access: AccessFilter) {
  const scope = access.scopes.length === 0 ? sql`false` : listScope(access);
  const rows = await db
    .select({
      id: ag.id,
      name: ag.name,
      visible: scope === undefined ? sql<boolean>`true` : sql<boolean>`coalesce((${scope}), false)`,
    })
    .from(asrv)
    .innerJoin(ag, eq(ag.id, asrv.agentId))
    .where(and(eq(asrv.serverId, serverId), activeAgentWhere))
    .orderBy(asc(ag.name), asc(ag.id));
  const visible = rows.filter((r) => r.visible).map(({ id, name }) => ({ id, name }));
  return { agents: visible, hiddenCount: rows.length - visible.length };
}

export async function listAgentTags(db: Database, access: AccessFilter): Promise<string[]> {
  const tag = sql<string>`jsonb_array_elements_text(${ag.tags})`.as('tag');
  return (
    await db
      .selectDistinct({ tag })
      .from(ag)
      .where(and(listScope(access), activeAgentWhere))
      .orderBy(asc(tag))
  ).map((r) => r.tag);
}

export async function setAgentFavorite(
  db: DbHandle,
  businessId: string,
  agentId: string,
  favorite: boolean,
) {
  if (favorite) await db.insert(afav).values({ businessId, agentId }).onConflictDoNothing();
  else await C.deleteWhere(db, afav, eq(afav.businessId, businessId), eq(afav.agentId, agentId));
  return favorite;
}

export const archiveAgent = (db: DbHandle, id: string) => {
  const now = new Date();
  return C.updateById(db, ag, id, { archivedAt: now, updatedAt: now }, isNull(ag.deletedAt));
};
export const restoreAgent = (db: DbHandle, id: string) =>
  C.updateById(db, ag, id, { archivedAt: null, deletedAt: null, updatedAt: new Date() });
export const softDeleteAgent = (db: DbHandle, id: string) => {
  const now = new Date();
  return C.updateExists(db, ag, { deletedAt: now, updatedAt: now }, eq(ag.id, id));
};
export const getAgent = (db: DbHandle, id: string) => C.getById(db, ag, id);
export const sumAgentSpendSince = async (db: DbHandle, agentId: string, since: Date) =>
  Number(
    (
      await db
        .select({ t: sql<number>`coalesce(sum(${ar.costUsd}), 0)::float` })
        .from(ar)
        .where(and(eq(ar.agentId, agentId), gte(ar.startedAt, since)))
    )[0]?.t ?? 0,
  );
export const findAgentSlug = (db: DbHandle, id: string) => C.val(db, ag, ag.slug, eq(ag.id, id));
export const getDefaultAgent = (db: DbHandle) => C.getOne(db, ag, eq(ag.isDefault, true));

export async function ensureDefaultAgent(tx: Transaction, ownerBusinessId: string) {
  const existing = await getDefaultAgent(tx);
  if (existing) return existing;
  if (await C.existsWhere(tx, ag, eq(ag.slug, DEFAULT_SLUG))) {
    throw new AppError('CONFLICT', `slug '${DEFAULT_SLUG}' 已被普通专家占用，无法创建通用助手`);
  }
  const id = newId('agent');
  const row = await C.insertOne(tx, ag, {
    id,
    slug: DEFAULT_SLUG,
    name: DEFAULT_NAME,
    role: DEFAULT_NAME,
    description: '',
    systemPromptMd: '',
    model: agentInputSchema.shape.model.parse(undefined),
    createdBy: ownerBusinessId,
    ownerBusinessId,
    isDefault: true,
    enabled: true,
    parentId: null,
    runtimeEnvironmentId: null,
    memoryPolicy: { ...DEFAULT_MEMORY_POLICY, enabled: false },
  });
  const def = await loadLiveDefinition(tx, id);
  if (!def) throw new Error('default agent definition not found');
  if (def.resources.runtimeEnvironment === null) return row;
  const pub = await recordPublishedVersion(
    tx,
    id,
    await insertAgentVersion(tx, id, def.agent, def),
  );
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
    const pub =
      agent.publishedVersion === null
        ? null
        : await getAgentVersion(tx, agent.id, agent.publishedVersion);
    if (pub?.definition?.resources.runtimeEnvironment != null) return;
    await recordPublishedVersion(
      tx,
      agent.id,
      await insertAgentVersion(tx, agent.id, live.agent, live, 'default environment ready'),
    );
  });
}

export async function getAgentMemoryPolicy(db: DbHandle, id: string): Promise<MemoryPolicy | null> {
  const row = await C.val(db, ag, ag.memoryPolicy, eq(ag.id, id));
  return row ? resolveMemoryPolicy(row) : null;
}

export const updateAgentMemoryPolicy = (db: DbHandle, id: string, memoryPolicy: MemoryPolicy) =>
  C.updateExists(db, ag, { memoryPolicy }, eq(ag.id, id));

export async function lockSubAgentBindings(
  tx: Transaction,
  selfId: string | null,
  subAgentIds: string[],
): Promise<void> {
  await C.lockAgentBindings(tx);
  if (new Set(subAgentIds).size !== subAgentIds.length) {
    throw new AppError('INVALID_INPUT', SUB_AGENT_DUPLICATE_MESSAGE);
  }
  if (selfId !== null && subAgentIds.includes(selfId)) {
    throw new AppError('INVALID_INPUT', SUB_AGENT_SELF_MESSAGE);
  }
  if (selfId !== null && (await getAgent(tx, selfId))?.parentId != null && subAgentIds.length > 0) {
    throw new AppError('INVALID_INPUT', 'a sub-agent cannot have its own sub-agents');
  }
  if (subAgentIds.length === 0) return;
  const rows = await tx
    .select(C.pickCols(ag, 'id', 'name', 'parentId'))
    .from(ag)
    .where(inArray(ag.id, subAgentIds));
  if (rows.length !== subAgentIds.length)
    throw new AppError('INVALID_INPUT', SUB_AGENT_MISSING_MESSAGE);
  const nameOf = (id: string | null | undefined) => rows.find((c) => c.id === id)?.name ?? id;
  for (const r of rows) {
    if (r.parentId !== null && r.parentId !== selfId) {
      throw new AppError(
        'INVALID_INPUT',
        `「${r.name}」已经是其他智能体的子智能体；只支持一层委派`,
      );
    }
  }
  const nested = await C.val(tx, ag, ag.parentId, inArray(ag.parentId, subAgentIds));
  if (nested) {
    throw new AppError(
      'INVALID_INPUT',
      `「${nameOf(nested)}」自己还有子智能体；只支持一层委派，请先解除它的子智能体`,
    );
  }
  const bound = await C.val(tx, apl, apl.agentId, inArray(apl.agentId, subAgentIds));
  if (bound) {
    throw new AppError(
      'INVALID_INPUT',
      `「${nameOf(bound)}」绑定了插件；插件只在会话级加载，请先解除它的插件绑定`,
    );
  }
  const wfIds = await listAgentIdsWithWorkflows(tx, subAgentIds);
  if (wfIds.size > 0) {
    const id = subAgentIds.find((x) => wfIds.has(x));
    throw new AppError(
      'INVALID_INPUT',
      `「${nameOf(id)}」已有工作流；工作流是 project 级能力，请先删除它的工作流再设为子智能体`,
    );
  }
}

export async function hasActiveRunUsingAgents(db: DbHandle, agentIds: string[]): Promise<boolean> {
  if (agentIds.length === 0) return false;
  const liveIds = await C.pluck(db, ag, ag.id, {
    where: [inArray(ag.id, agentIds), eq(ag.enabled, true)],
  });
  const [active] = await db
    .select({ id: ar.id })
    .from(ar)
    .leftJoin(av, and(eq(av.agentId, ar.agentId), eq(av.version, ar.agentVersion)))
    .where(
      and(
        inArray(ar.status, [...ACTIVE_RUN_STATUSES]),
        ne(ar.trigger, 'review'),
        or(
          inArray(ar.agentId, agentIds),
          ...liveIds.map(
            (id) =>
              sql`coalesce(${ar.definitionSnapshot}, ${av.definition})->'resources'->'subAgents' @> jsonb_build_array(jsonb_build_object('id', ${id}::text))`,
          ),
        ),
      ),
    )
    .limit(1);
  return active !== undefined;
}

export async function assertAgentsIdle(db: DbHandle, agentIds: string[]): Promise<void> {
  if (await hasActiveRunUsingAgents(db, agentIds)) {
    throw new AppError('CONFLICT', '智能体或其委派关系中仍有运行未结束，请等待完成或取消后再修改');
  }
}

const sameIdSet = (a: string[], b: string[]) => {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

async function writePluginBindings(
  tx: Transaction,
  agentId: string,
  bindings: Agent['pluginBindings'],
) {
  if (bindings.length > 0 && (await getAgent(tx, agentId))?.parentId != null) {
    throw new AppError('INVALID_INPUT', SUB_AGENT_PLUGIN_BINDING_MESSAGE);
  }
  await C.replaceChild(
    tx,
    apl,
    apl.agentId,
    agentId,
    bindings.map((b) => ({ agentId, ...b })),
  );
}

async function setBindings(
  tx: Transaction,
  agentId: string,
  serverIds?: string[],
  skillIds?: string[],
  replace = false,
) {
  if (serverIds !== undefined) {
    const rows = serverIds.map((serverId) => ({ agentId, serverId }));
    if (replace) await C.replaceChild(tx, asrv, asrv.agentId, agentId, rows);
    else if (rows.length > 0) await tx.insert(asrv).values(rows);
  }
  if (skillIds !== undefined) {
    const rows = skillIds.map((skillId) => ({ agentId, skillId }));
    if (replace) await C.replaceChild(tx, ask, ask.agentId, agentId, rows);
    else if (rows.length > 0) await tx.insert(ask).values(rows);
  }
}

async function claimSubAgents(
  tx: Transaction,
  parentId: string,
  ids: string[],
  msg: string,
  onlyFree = false,
) {
  if (ids.length === 0) return;
  const claimed = await tx
    .update(ag)
    .set({ parentId })
    .where(
      C.whereAnd(
        inArray(ag.id, ids),
        onlyFree ? isNull(ag.parentId) : undefined,
        onlyFree ? ne(ag.id, parentId) : undefined,
      ),
    )
    .returning({ id: ag.id });
  if (claimed.length !== ids.length) throw new AppError('INVALID_INPUT', msg);
}

export async function createAgent(
  db: DbHandle,
  input: AgentWrite,
  serverIds: string[],
  skillIds: string[],
  subAgentIds: string[] = [],
  pluginBindings: Agent['pluginBindings'] = [],
): Promise<AgentRow> {
  assertNotReservedSlug(input.slug);
  const id = newId('agent');
  const row = await retryOnVersionConflict(() =>
    db.transaction(async (tx) => {
      if (pluginBindings.length > 0) await C.lockAgentBindings(tx);
      if (subAgentIds.length > 0) {
        await lockSubAgentBindings(tx, id, subAgentIds);
        await assertAgentsIdle(tx, subAgentIds);
      }
      await C.insertOne(tx, ag, { id, ...input });
      await claimSubAgents(tx, id, subAgentIds, SUB_AGENT_MISSING_MESSAGE);
      await setBindings(tx, id, serverIds, skillIds);
      await writePluginBindings(tx, id, pluginBindings);
      const def = await loadLiveDefinition(tx, id);
      if (!def) throw new Error('created agent definition not found');
      await assertDefinitionResources(tx, def);
      return recordPublishedVersion(tx, id, await insertAgentVersion(tx, id, def.agent, def));
    }),
  );
  if (!row) throw new Error('agent insert returned no row');
  return row;
}

export async function duplicateAgent(
  db: Database,
  sourceId: string,
  input: AgentDuplicateInput,
  ownerBusinessId: string,
): Promise<Agent | null> {
  assertNotReservedSlug(input.slug);
  try {
    return await retryOnVersionConflict(() =>
      db.transaction(
        async (tx) => {
          await C.lockAgentBindings(tx);
          const source = await C.forShare(tx, ag, eq(ag.id, sourceId));
          if (!source) return null;
          const [serverIds, skillIds, pluginMap, rules, styles, workflows, hooks] =
            await Promise.all([
              getAgentServerIds(tx, sourceId),
              getAgentSkillIds(tx, sourceId),
              listAgentPluginBindingInputs(tx, [sourceId]),
              C.listRows(tx, arul, { where: [eq(arul.agentId, sourceId)] }),
              C.listRows(tx, aos, { where: [eq(aos.agentId, sourceId)] }),
              C.listRows(tx, awf, { where: [eq(awf.agentId, sourceId)] }),
              C.listRows(tx, ahf, { where: [eq(ahf.agentId, sourceId)] }),
            ]);
          const pluginBindings = pluginMap.get(sourceId) ?? [];
          const id = newId('agent');
          const {
            id: _1,
            slug: _2,
            name: _3,
            createdBy: _4,
            ownerBusinessId: _5,
            parentId: _6,
            isDefault: _7,
            publishedVersion: _8,
            publishedAt: _9,
            archivedAt: _10,
            deletedAt: _11,
            createdAt: _12,
            updatedAt: _13,
            ...cloneCols
          } = source;
          await C.insertOne(tx, ag, {
            ...cloneCols,
            id,
            slug: input.slug,
            name: input.name,
            createdBy: ownerBusinessId,
            ownerBusinessId,
            parentId: null,
          });
          await setBindings(tx, id, serverIds, skillIds);
          await writePluginBindings(tx, id, pluginBindings);
          if (rules.length) {
            await tx.insert(arul).values(
              rules.map(({ slug, content, globs }) => ({
                id: newId('rule'),
                agentId: id,
                slug,
                content,
                globs,
              })),
            );
          }
          if (styles.length) {
            await tx.insert(aos).values(
              styles.map(({ slug, description, keepCodingInstructions, body, isSelected }) => ({
                id: newId('outputStyle'),
                agentId: id,
                slug,
                description,
                keepCodingInstructions,
                body,
                isSelected,
              })),
            );
          }
          if (workflows.length) {
            await tx.insert(awf).values(
              workflows.map(({ slug, name, description, content }) => ({
                id: newId('agentWorkflow'),
                agentId: id,
                slug,
                name,
                description,
                content,
              })),
            );
          }
          if (hooks.length) {
            await tx
              .insert(ahf)
              .values(hooks.map((r) => ({ ...r, id: newId('agentHookFile'), agentId: id })));
          }
          const def = await loadLiveDefinition(tx, id);
          if (!def) throw new Error('duplicated agent definition not found');
          const pub = await recordPublishedVersion(
            tx,
            id,
            await insertAgentVersion(tx, id, def.agent, def),
          );
          if (!pub) throw new Error('duplicated agent not found');
          return toAgent(pub, serverIds, skillIds, [], pluginBindings);
        },
        { isolationLevel: 'repeatable read' },
      ),
    );
  } catch (err) {
    if (C.isPgCode(err, '40001')) {
      throw new AppError('CONFLICT', 'agent duplication conflict, retry later', {
        retryable: true,
      });
    }
    throw err;
  }
}

export const updateAgent = (
  db: Database,
  id: string,
  patch: AgentPatch,
  serverIds?: string[],
  skillIds?: string[],
  note: string | null = null,
  subAgentIds?: string[],
  expectedUpdatedAt?: Date,
  pluginBindings?: Agent['pluginBindings'],
) =>
  retryOnVersionConflict(() =>
    db.transaction((tx) =>
      updateAgentTx(
        tx,
        id,
        patch,
        serverIds,
        skillIds,
        note,
        subAgentIds,
        expectedUpdatedAt,
        pluginBindings,
      ),
    ),
  );

export async function updateAgentTx(
  tx: Transaction,
  id: string,
  patch: AgentPatch,
  serverIds?: string[],
  skillIds?: string[],
  note: string | null = null,
  subAgentIds?: string[],
  expectedUpdatedAt?: Date,
  pluginBindings?: Agent['pluginBindings'],
): Promise<AgentRow | null> {
  const changesSet = subAgentIds !== undefined || patch.enabled !== undefined;
  if (changesSet || (pluginBindings?.length ?? 0) > 0) await C.lockAgentBindings(tx);
  if (subAgentIds !== undefined) await lockSubAgentBindings(tx, id, subAgentIds);
  if (changesSet) {
    const cur = await getAgent(tx, id);
    if (cur) {
      if (subAgentIds !== undefined) {
        const prev = await getAgentSubAgentIds(tx, id);
        if (!sameIdSet(prev, subAgentIds))
          await assertAgentsIdle(tx, [id, ...prev, ...subAgentIds]);
      }
      if (patch.enabled !== undefined && patch.enabled !== cur.enabled) {
        await assertAgentsIdle(tx, cur.parentId === null ? [id] : [id, cur.parentId]);
      }
    }
  }
  const row = await C.updateFresh(tx, ag, id, patch, expectedUpdatedAt, CONFIG_STALE_MESSAGE);
  if (!row) return null;
  if (subAgentIds !== undefined) {
    await tx
      .update(ag)
      .set({ parentId: null })
      .where(and(eq(ag.parentId, id), ne(ag.id, id)));
    await claimSubAgents(tx, id, subAgentIds, SUB_AGENT_MISSING_MESSAGE);
  }
  await setBindings(tx, id, serverIds, skillIds, true);
  if (pluginBindings !== undefined) await writePluginBindings(tx, id, pluginBindings);
  const def = await loadLiveDefinition(tx, id);
  if (!def) return null;
  await insertAgentVersion(tx, id, def.agent, def, note);
  return row;
}

export const getAgentServerIds = (db: DbHandle, id: string) =>
  C.pluck(db, asrv, asrv.serverId, {
    where: [eq(asrv.agentId, id)],
    orderBy: [asc(asrv.serverId)],
  });
export const getPublishedSkillIds = async (db: DbHandle, ids: string[]) =>
  ids.length === 0
    ? new Set<string>()
    : new Set(
        await C.pluck(db, sk, sk.id, { where: [inArray(sk.id, ids), eq(sk.status, 'published')] }),
      );
export const getAgentSkillIds = (db: DbHandle, id: string) =>
  C.pluck(db, ask, ask.skillId, { where: [eq(ask.agentId, id)], orderBy: [asc(ask.skillId)] });
export const listSubAgents = (db: Database, id: string) =>
  C.listRows(db, ag, { where: [eq(ag.parentId, id)], orderBy: [asc(ag.id)] });
export const getAgentSubAgentIds = (db: DbHandle, id: string) =>
  C.pluck(db, ag, ag.id, { where: [eq(ag.parentId, id)], orderBy: [asc(ag.id)] });

export async function listAgentSubAgentIds(db: Database, agentIds: string[]) {
  const out = new Map<string, string[]>();
  if (agentIds.length === 0) return out;
  const rows = await db
    .select({ id: ag.id, parentId: ag.parentId })
    .from(ag)
    .where(inArray(ag.parentId, agentIds))
    .orderBy(asc(ag.id));
  for (const r of rows) {
    if (!r.parentId) continue;
    const list = out.get(r.parentId);
    if (list) list.push(r.id);
    else out.set(r.parentId, [r.id]);
  }
  return out;
}

export const getAgentsByIds = (db: DbHandle, ids: string[]) =>
  ids.length === 0 ? Promise.resolve([]) : C.listRows(db, ag, { where: [inArray(ag.id, ids)] });

export const getResourceOwners = (
  db: DbHandle,
  kind: 'skill' | 'server' | 'plugin' | 'runtime_environment',
  ids: string[],
) => {
  if (ids.length === 0) return Promise.resolve([]);
  const t = C.resourceTables[kind];
  return db
    .select({ id: t.id, ownerBusinessId: t.ownerBusinessId })
    .from(t)
    .where(inArray(t.id, ids));
};

export async function getBoundServersByAgentIds(db: DbHandle, agentIds: string[]) {
  const out = new Map<string, Array<typeof sv.$inferSelect>>();
  if (agentIds.length === 0) return out;
  const rows = await db
    .select({ agentId: asrv.agentId, server: sv })
    .from(asrv)
    .innerJoin(sv, eq(asrv.serverId, sv.id))
    .where(inArray(asrv.agentId, agentIds))
    .orderBy(asc(asrv.agentId), asc(asrv.serverId));
  for (const r of rows) {
    const list = out.get(r.agentId);
    if (list) list.push(r.server);
    else out.set(r.agentId, [r.server]);
  }
  return out;
}

export const getBoundSkills = async (db: Database, agentId: string) =>
  (await getBoundSkillsByAgentIds(db, [agentId])).get(agentId) ?? [];

export async function getBoundSkillsByAgentIds(db: Database, agentIds: string[]) {
  const out = new Map<string, Array<typeof sk.$inferSelect>>();
  if (agentIds.length === 0) return out;
  const rows = await db
    .select({ agentId: ask.agentId, skill: sk })
    .from(ask)
    .innerJoin(sk, eq(ask.skillId, sk.id))
    .where(and(inArray(ask.agentId, agentIds), eq(sk.status, 'published')))
    .orderBy(asc(ask.agentId), asc(sk.slug));
  for (const r of rows) {
    const list = out.get(r.agentId);
    if (list) list.push(r.skill);
    else out.set(r.agentId, [r.skill]);
  }
  return out;
}

const isoDates = <T extends { createdAt: Date; updatedAt: Date }>(rows: T[]) =>
  rows.map((r) => ({
    ...r,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));

export async function loadLiveDefinition(
  db: DbHandle,
  agentId: string,
): Promise<AgentDefinition | null> {
  const row = await getAgent(db, agentId);
  if (!row) return null;
  const [serverRows, skillRows, pluginRows, subRows, rules, styles, workflows, hooks, envs] =
    await Promise.all([
      db
        .select(C.pickCols(sv, 'id', 'name', 'kind', 'config', 'secretsEncrypted', 'updatedAt'))
        .from(asrv)
        .innerJoin(sv, eq(asrv.serverId, sv.id))
        .where(eq(asrv.agentId, agentId))
        .orderBy(asc(sv.id)),
      db
        .select(getTableColumns(sk))
        .from(ask)
        .innerJoin(sk, eq(ask.skillId, sk.id))
        .where(and(eq(ask.agentId, agentId), eq(sk.status, 'published')))
        .orderBy(asc(sk.id)),
      db
        .select({ ...getTableColumns(pl), allowHooks: apl.allowHooks, allowMcp: apl.allowMcp })
        .from(apl)
        .innerJoin(pl, eq(apl.pluginId, pl.id))
        .where(eq(apl.agentId, agentId))
        .orderBy(asc(pl.id)),
      db
        .select(C.pickCols(ag, 'id', 'name', 'updatedAt', 'publishedVersion'))
        .from(ag)
        .where(eq(ag.parentId, agentId))
        .orderBy(asc(ag.id)),
      listRules(db, agentId),
      C.listRows(db, aos, { where: [eq(aos.agentId, agentId)], orderBy: [asc(aos.slug)] }),
      C.listRows(db, awf, { where: [eq(awf.agentId, agentId)], orderBy: [asc(awf.slug)] }),
      C.listRows(db, ahf, { where: [eq(ahf.agentId, agentId)], orderBy: [asc(ahf.path)] }),
      db
        .select({ id: rte.id, name: rte.name, versionId: rte.onlineVersionId })
        .from(rte)
        .where(
          row.runtimeEnvironmentId === null
            ? eq(rte.isDefault, true)
            : eq(rte.id, row.runtimeEnvironmentId),
        ),
    ]);
  const genIds = serverRows.filter((i) => i.kind === 'generated').map((i) => i.id);
  const [skFiles, plFiles, tools] = await Promise.all([
    getSkillFilesBySkillIds(
      db,
      skillRows.map((i) => i.id),
    ),
    getPluginFilesByPluginIds(
      db,
      pluginRows.map((i) => i.id),
    ),
    genIds.length === 0
      ? []
      : C.listRows(db, at, {
          where: [inArray(at.serverId, genIds)],
          orderBy: [asc(at.createdAt), asc(at.id)],
        }),
  ]);
  const toolsBySrv = Object.groupBy(
    tools.map((i) => apiToolSchema.parse({ ...i, createdAt: i.createdAt.toISOString() })),
    (i) => i.serverId,
  );
  return {
    agent: {
      ...toAgent(
        row,
        serverRows.map((i) => i.id),
        skillRows.map((i) => i.id),
        subRows.map((i) => i.id),
        pluginRows.map(({ id: pluginId, allowHooks, allowMcp }) => ({
          pluginId,
          allowHooks,
          allowMcp,
        })),
      ),
      hasDraft: false,
    },
    rules: isoDates(rules),
    outputStyles: isoDates(styles),
    workflows: isoDates(workflows),
    hooks: { enabled: row.hooksEnabled, config: row.hooksConfig, files: isoDates(hooks) },
    memoryPolicy: resolveMemoryPolicy(row.memoryPolicy),
    resources: {
      servers: serverRows.map((i) => ({
        ...i,
        updatedAt: i.updatedAt.toISOString(),
        ...(i.kind === 'generated' ? { tools: toolsBySrv[i.id] ?? [] } : {}),
      })),
      skills: skillRows.map((i) => ({
        ...toSkillDefinition(i),
        ...C.pickCols(i, 'id', 'sourceId', 'status', 'reviewedBy', 'reviewNote'),
        submittedAt: i.submittedAt?.toISOString() ?? null,
        reviewedAt: i.reviewedAt?.toISOString() ?? null,
        createdAt: i.createdAt.toISOString(),
        updatedAt: i.updatedAt.toISOString(),
        files: (skFiles.get(i.id) ?? []).map(({ path, content }) => ({ path, content })),
      })),
      plugins: pluginRows.map((i) => ({
        ...C.pickCols(i, 'id', 'slug', 'runtimeName', 'name', 'description', 'version', 'sourceId'),
        capabilities: pluginInputSchema.shape.capabilities.parse(i.manifest),
        createdAt: i.createdAt.toISOString(),
        updatedAt: i.updatedAt.toISOString(),
        files: (plFiles.get(i.id) ?? []).map(({ path, content, executable }) => ({
          path,
          content,
          executable,
        })),
      })),
      subAgents: subRows.map((i) => ({ ...i, updatedAt: i.updatedAt.toISOString() })),
      runtimeEnvironment: envs[0] ?? null,
    },
  };
}

// ── Definitions & Publishing ──

export async function recordDraftVersionTx(
  tx: Transaction,
  agentId: string,
  note: string | null = null,
) {
  const def = await loadLiveDefinition(tx, agentId);
  return def ? insertAgentVersion(tx, agentId, def.agent, def, note) : null;
}

async function lockPublishTarget(tx: Transaction, agentId: string) {
  await C.lockAgentBindings(tx);
  const agent = await C.forUpd(tx, ag, eq(ag.id, agentId));
  if (!agent) return null;
  if (!agent.enabled)
    await assertAgentsIdle(tx, agent.parentId === null ? [agent.id] : [agent.id, agent.parentId]);
  return agent;
}

export const publishCurrent = (db: DbHandle, agentId: string, note: string | null = null) =>
  retryOnVersionConflict(() =>
    db.transaction(async (tx) => {
      if (!(await lockPublishTarget(tx, agentId))) return null;
      const def = await loadLiveDefinition(tx, agentId);
      if (!def) return null;
      await assertDefinitionResources(tx, def);
      return publishEnabledVersion(
        tx,
        agentId,
        await insertAgentVersion(tx, agentId, def.agent, def, note ?? '发布'),
      );
    }),
  );

async function applyDefinition(tx: Transaction, cur: AgentRow, def: AgentDefinition) {
  const { agent } = def;
  const id = cur.id;
  if (cur.parentId === null) {
    await lockSubAgentBindings(tx, id, agent.subAgentIds);
    const prev = await getAgentSubAgentIds(tx, id);
    if (!sameIdSet(prev, agent.subAgentIds))
      await assertAgentsIdle(tx, [id, ...prev, ...agent.subAgentIds]);
    await tx.update(ag).set({ parentId: null }).where(eq(ag.parentId, id));
    await claimSubAgents(
      tx,
      id,
      agent.subAgentIds,
      '选中的子智能体已被删除或已绑定，请刷新后重新选择',
      true,
    );
  } else {
    await assertAgentsIdle(tx, [id, cur.parentId]);
    if (agent.pluginBindings.length > 0 || def.workflows.length > 0) {
      throw new AppError('INVALID_INPUT', '子智能体不能绑定插件或工作流');
    }
  }
  await tx
    .update(ag)
    .set({
      name: agent.name,
      role: agent.role,
      description: agent.description,
      model: agent.model,
      systemPromptMd: agent.systemPrompt,
      allowedTools: agent.allowedTools,
      disallowedTools: agent.disallowedTools,
      permissionMode: agent.permissionMode,
      uiFormat: agent.uiFormat,
      effort: agent.effort ?? null,
      visibility: agent.visibility ?? 'private',
      tags: agent.tags ?? [],
      maxTurns: agent.maxTurns,
      maxBudgetUsd: String(agent.maxBudgetUsd),
      monthlyBudgetUsd: agent.monthlyBudgetUsd === null ? null : String(agent.monthlyBudgetUsd),
      budgetAlertRatio: String(agent.budgetAlertRatio),
      timeoutMs: agent.timeoutMs,
      runtimeEnvironmentId: agent.runtimeEnvironmentId,
      memoryPolicy: def.memoryPolicy,
      hooksEnabled: def.hooks.enabled,
      hooksConfig: def.hooks.config,
    })
    .where(eq(ag.id, id));
  await setBindings(tx, id, agent.serverIds, agent.skillIds, true);
  await C.replaceChild(
    tx,
    apl,
    apl.agentId,
    id,
    agent.pluginBindings.map((b) => ({ agentId: id, ...b })),
  );
  const withDates = <T extends { createdAt: string; updatedAt: string }>(items: T[]) =>
    items.map((i) => ({
      ...i,
      agentId: id,
      createdAt: new Date(i.createdAt),
      updatedAt: new Date(i.updatedAt),
    }));
  await C.replaceChild(tx, arul, arul.agentId, id, withDates(def.rules));
  await C.replaceChild(tx, aos, aos.agentId, id, withDates(def.outputStyles));
  await C.replaceChild(tx, awf, awf.agentId, id, withDates(def.workflows));
  await C.replaceChild(tx, ahf, ahf.agentId, id, withDates(def.hooks.files));
}

export const publishDefinition = (db: DbHandle, id: string, def: AgentDefinition, note: string) =>
  retryOnVersionConflict(() =>
    db.transaction(async (tx) => {
      const agent = await lockPublishTarget(tx, id);
      if (!agent) return null;
      await applyDefinition(tx, agent, def);
      const fresh = await loadLiveDefinition(tx, id);
      if (!fresh) return null;
      fresh.resources = def.resources;
      await assertDefinitionResources(tx, fresh);
      return publishEnabledVersion(
        tx,
        id,
        await insertAgentVersion(tx, id, fresh.agent, fresh, note),
      );
    }),
  );

export async function markLatestPublishedTx(tx: Transaction, id: string) {
  if (!(await C.forUpd(tx, ag, eq(ag.id, id)))) return null;
  return publishEnabledVersion(tx, id, await latestAgentVersion(tx, id));
}

export const setAgentEnabled = (db: DbHandle, id: string, enabled: boolean) =>
  db.transaction(async (tx) => {
    await C.lockAgentBindings(tx);
    const agent = await C.forUpd(tx, ag, eq(ag.id, id));
    if (!agent) return null;
    if (agent.enabled !== enabled) {
      await assertAgentsIdle(tx, agent.parentId === null ? [agent.id] : [agent.id, agent.parentId]);
    }
    return C.updateById(tx, ag, id, { enabled, updatedAt: new Date() });
  });

// ── Package Import ──

type ImpRule = { slug: string; content: string; globs: string };
type ImpStyle = {
  slug: string;
  description: string;
  keepCodingInstructions: boolean;
  body: string;
  isSelected: boolean;
};
type ImpWf = { slug: string; name: string; description: string; content: string };

const importServerCfg = (i: ServerInput): Record<string, unknown> =>
  i.kind === 'stdio'
    ? { command: i.command, args: i.args }
    : i.kind === 'http'
      ? { url: i.url }
      : {
          baseUrl: i.baseUrl,
          mcpToken: crypto
            .getRandomValues(new Uint8Array(32))
            .toBase64({ alphabet: 'base64url', omitPadding: true }),
        };

const metaKey = (m: Record<string, unknown> | undefined) =>
  !m || Object.keys(m).length === 0
    ? ''
    : JSON.stringify(m, (_k, v: unknown) =>
        v === null || typeof v !== 'object' || Array.isArray(v)
          ? v
          : Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      );

async function uniqueSlug(tx: Transaction, base: string) {
  if (!(await C.existsWhere(tx, ag, eq(ag.slug, base)))) return base;
  const cand = (n: number) => `${base.slice(0, Math.min(60, 64 - `-${n}`.length))}-${n}`;
  let n = 2;
  while (await C.existsWhere(tx, ag, eq(ag.slug, cand(n)))) n += 1;
  return cand(n);
}

async function insertImpFiles(
  tx: Transaction,
  agentId: string,
  rules: ImpRule[],
  styles: ImpStyle[],
  wfs: ImpWf[],
) {
  if (rules.length)
    await tx.insert(arul).values(rules.map((r) => ({ id: newId('rule'), agentId, ...r })));
  if (styles.length)
    await tx.insert(aos).values(styles.map((s) => ({ id: newId('outputStyle'), agentId, ...s })));
  if (wfs.length)
    await tx.insert(awf).values(wfs.map((w) => ({ id: newId('agentWorkflow'), agentId, ...w })));
}

export async function importAgentPackage(
  db: Database,
  input: {
    businessId: string;
    agent: {
      slug: string;
      values: Omit<AgentWrite, 'slug' | 'createdBy' | 'ownerBusinessId' | 'parentId'>;
      serverNames: string[];
      skillSlugs: string[];
    };
    servers: Array<{
      input: ServerInput;
      tools: Array<ApiToolInput & { enabled: boolean }> | undefined;
      secretKeys: string[];
      knowledge: boolean;
      dataDomain: boolean;
    }>;
    skills: Array<{
      slug: string;
      name: string;
      description: string;
      body: string;
      license?: string;
      compatibility?: string;
      metadata?: Record<string, unknown>;
      files: Array<{ path: string; content: string }>;
    }>;
    rules: ImpRule[];
    styles: ImpStyle[];
    workflows: ImpWf[];
    hooks: {
      config: Record<string, unknown> | null;
      files: Array<{ path: string; content: string; executable: boolean }>;
    };
    children: Array<{
      slug: string;
      values: Omit<
        AgentWrite,
        'slug' | 'createdBy' | 'ownerBusinessId' | 'parentId' | 'runtimeEnvironmentId'
      >;
      serverNames: string[];
      skillSlugs: string[];
      rules: ImpRule[];
      outputStyles: ImpStyle[];
    }>;
  },
  authorizeResource?: (r: {
    kind: 'server' | 'skill';
    resourceId: string;
    ownerBusinessId: string | null;
  }) => Promise<void>,
) {
  const warnings: string[] = [];
  const created = await C.rethrowUnique(
    () =>
      db.transaction(async (tx) => {
        const createdServers: string[] = [];
        const reusedServers: string[] = [];
        const createdSkills: string[] = [];
        const existSrvs = input.servers.length
          ? await C.listRows(tx, sv, {
              where: [
                inArray(
                  sv.name,
                  input.servers.map((e) => e.input.name),
                ),
              ],
            })
          : [];
        const srvByName = new Map(existSrvs.map((r) => [r.name, r]));
        const srvIds = new Map(existSrvs.map((r) => [r.name, r.id]));
        for (const { input: sIn, tools, secretKeys, knowledge, dataDomain } of input.servers) {
          const ex = srvByName.get(sIn.name);
          if (ex) {
            await authorizeResource?.({
              kind: 'server',
              resourceId: ex.id,
              ownerBusinessId: ex.ownerBusinessId,
            });
            if ((ex.kind === 'knowledge' || ex.kind === 'data_domain') && sIn.kind === 'http') {
              reusedServers.push(sIn.name);
              const lb = ex.kind === 'knowledge' ? '知识库' : '数据域';
              warnings.push(
                `「${sIn.name}」是${lb}连接，已复用对应的${lb}；凭据由运行时注入，不需要重新填写`,
              );
              continue;
            }
            if (ex.kind !== sIn.kind) {
              fail(
                'INVALID_INPUT',
                `已存在同名 Server「${sIn.name}」，但类型不同（${ex.kind} / ${sIn.kind}），无法复用；请先在包内改名`,
              );
            }
            reusedServers.push(sIn.name);
            const { mcpToken: _, ...nonSecret } = importServerCfg(sIn);
            if (
              Object.entries(nonSecret).some(
                ([k, v]) => JSON.stringify(ex.config[k]) !== JSON.stringify(v),
              )
            ) {
              warnings.push(`已存在同名 Server「${sIn.name}」，其配置与导入包不同，已保留原配置`);
            }
            if (tools?.length) {
              warnings.push(
                `已存在同名 Server「${sIn.name}」，其 ${tools.length} 个工具保留原配置，未按导入包覆盖`,
              );
            }
            continue;
          }
          const row = await C.insertOne(tx, sv, {
            id: newId('server'),
            name: sIn.name,
            kind: sIn.kind,
            description: sIn.description,
            config: importServerCfg(sIn),
            secretsEncrypted: null,
            ownerBusinessId: input.businessId,
          });
          if (secretKeys.length) {
            warnings.push(
              knowledge
                ? `「${sIn.name}」是知识库连接：请在本实例的专家配置里绑定对应知识库，导出的地址与凭据不会生效`
                : dataDomain
                  ? `「${sIn.name}」是数据域连接：请在本实例的专家配置里绑定对应数据域，导出的地址与凭据不会生效`
                  : `「${sIn.name}」的密钥需要重新填写：${secretKeys.join(', ')}`,
            );
          }
          srvIds.set(row.name, row.id);
          createdServers.push(row.name);
          if (tools?.length) {
            await tx
              .insert(at)
              .values(tools.map((t) => ({ id: newId('tool'), serverId: row.id, ...t })));
          }
        }
        const existSks = input.skills.length
          ? await C.listRows(tx, sk, {
              where: [
                inArray(
                  sk.slug,
                  input.skills.map((s) => s.slug),
                ),
              ],
            })
          : [];
        const skBySlug = new Map(existSks.map((r) => [r.slug, r]));
        const skIds = new Map(existSks.map((r) => [r.slug, r.id]));
        const skFiles = await C.groupByCol(
          tx,
          sf,
          sf.skillId,
          existSks.map((s) => s.id),
          'skillId',
        );
        for (const skIn of input.skills) {
          const ex = skBySlug.get(skIn.slug);
          if (ex) {
            await authorizeResource?.({
              kind: 'skill',
              resourceId: ex.id,
              ownerBusinessId: ex.ownerBusinessId,
            });
            if (
              ex.name !== skIn.name ||
              ex.description !== skIn.description ||
              ex.body !== skIn.body
            ) {
              warnings.push(`已存在同名技能「${skIn.slug}」，其内容与导入包不同，已保留原配置`);
            }
            if (
              (ex.license ?? null) !== (skIn.license ?? null) ||
              (ex.compatibility ?? null) !== (skIn.compatibility ?? null) ||
              metaKey(ex.metadata) !== metaKey(skIn.metadata)
            ) {
              warnings.push(`已存在同名技能「${skIn.slug}」，其来源信息与导入包不同，已保留原配置`);
            }
            const files = skFiles.get(ex.id) ?? [];
            const contents = new Map(files.map((f) => [f.path, f.content]));
            if (
              files.length !== skIn.files.length ||
              skIn.files.some((f) => contents.get(f.path) !== f.content)
            ) {
              warnings.push(`已存在同名技能「${skIn.slug}」，其资源文件与导入包不同，已保留原文件`);
            }
            continue;
          }
          const { files, ...vals } = skIn;
          const row = await C.insertOne(tx, sk, {
            id: newId('skill'),
            ...vals,
            ownerBusinessId: input.businessId,
          });
          if (files.length) {
            await tx
              .insert(sf)
              .values(files.map((f) => ({ id: newId('skillFile'), skillId: row.id, ...f })));
          }
          skIds.set(row.slug, row.id);
          createdSkills.push(row.slug);
        }
        const slug = await uniqueSlug(tx, input.agent.slug);
        if (slug !== input.agent.slug)
          warnings.push(`slug "${input.agent.slug}" 已存在，导入为 "${slug}"`);
        const resolve = (names: string[], map: Map<string, string>) =>
          names.map((n) => map.get(n)).filter((id): id is string => id !== undefined);
        const serverIds = resolve(input.agent.serverNames, srvIds);
        const skillIds = resolve(input.agent.skillSlugs, skIds);
        const row = await C.insertOne(tx, ag, {
          id: newId('agent'),
          slug,
          createdBy: input.businessId,
          ownerBusinessId: input.businessId,
          ...input.agent.values,
          hooksEnabled: false,
          hooksConfig: input.hooks.config,
        });
        await setBindings(tx, row.id, serverIds, skillIds);
        await insertImpFiles(tx, row.id, input.rules, input.styles, input.workflows);
        if (input.hooks.files.length) {
          await tx
            .insert(ahf)
            .values(
              input.hooks.files.map((f) => ({ id: newId('agentHookFile'), agentId: row.id, ...f })),
            );
        }
        const createdSubAgents: string[] = [];
        const childIds: string[] = [];
        for (const ch of input.children) {
          const cSlug = await uniqueSlug(tx, ch.slug);
          if (cSlug !== ch.slug)
            warnings.push(`子智能体 slug "${ch.slug}" 已存在，导入为 "${cSlug}"`);
          const cRow = await C.insertOne(tx, ag, {
            id: newId('agent'),
            slug: cSlug,
            parentId: row.id,
            createdBy: input.businessId,
            ownerBusinessId: input.businessId,
            ...ch.values,
          });
          await setBindings(
            tx,
            cRow.id,
            resolve(ch.serverNames, srvIds),
            resolve(ch.skillSlugs, skIds),
          );
          await insertImpFiles(tx, cRow.id, ch.rules, ch.outputStyles, []);
          childIds.push(cRow.id);
          createdSubAgents.push(cRow.slug);
        }
        let rootRow = row;
        for (const id of [...childIds, row.id]) {
          const def = await loadLiveDefinition(tx, id);
          if (!def) throw new Error('imported agent disappeared before versioning');
          if (id === row.id) await assertDefinitionResources(tx, def);
          const pub = await recordPublishedVersion(
            tx,
            id,
            await insertAgentVersion(tx, id, def.agent, def),
          );
          if (id === row.id && pub) rootRow = pub;
        }
        return {
          agent: toAgent(rootRow, serverIds, skillIds, childIds),
          createdServers,
          reusedServers,
          createdSkills,
          createdSubAgents,
        };
      }),
    () => fail('CONFLICT', '导入期间同名 Server、技能或智能体被其他请求占用，请重试'),
  );
  return { ...created, warnings };
}
