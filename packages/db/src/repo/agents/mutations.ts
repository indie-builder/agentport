import { AppError, fail } from '@agentport/core';
import {
  ACTIVE_RUN_STATUSES,
  type Agent,
  type AgentDuplicateInput,
  agentInputSchema,
  DEFAULT_MEMORY_POLICY,
  type MemoryPolicy,
  SUB_AGENT_DUPLICATE_MESSAGE,
  SUB_AGENT_MISSING_MESSAGE,
  SUB_AGENT_PLUGIN_BINDING_MESSAGE,
  SUB_AGENT_SELF_MESSAGE,
} from '@agentport/shared';
import { and, asc, eq, inArray, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import type { PgColumn, PgInsertValue, PgTable } from 'drizzle-orm/pg-core';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import * as s from '../../schema.js';
import {
  assertDefinitionResources,
  getAgentVersion,
  insertAgentVersion,
  listAgentIdsWithWorkflows,
  recordPublishedVersion,
  retryOnVersionConflict,
} from '../agent-configs.js';
import { listAgentPluginBindingInputs } from '../capabilities.js';
import * as c from '../crud.js';
import { lockAgentBindings, lockBootstrap } from '../locks.js';
import { isPgCode } from '../pg-errors.js';
import {
  type AgentPatch,
  type AgentRow,
  type AgentWrite,
  getAgent,
  getAgentServerIds,
  getAgentSkillIds,
  getDefaultAgent,
  loadLiveDefinition,
  toAgent,
} from './queries.js';

export async function lockSubAgentBindings(
  tx: Transaction,
  selfId: string | null,
  subAgentIds: string[],
) {
  await lockAgentBindings(tx);
  if (new Set(subAgentIds).size !== subAgentIds.length)
    fail('INVALID_INPUT', SUB_AGENT_DUPLICATE_MESSAGE);
  if (selfId !== null && subAgentIds.includes(selfId))
    fail('INVALID_INPUT', SUB_AGENT_SELF_MESSAGE);
  if (selfId !== null && subAgentIds.length > 0 && (await getAgent(tx, selfId))?.parentId != null) {
    fail('INVALID_INPUT', 'a sub-agent cannot have its own sub-agents');
  }
  if (subAgentIds.length === 0) return;
  const rows = await tx
    .select({ id: s.agents.id, name: s.agents.name, parentId: s.agents.parentId })
    .from(s.agents)
    .where(inArray(s.agents.id, subAgentIds));
  if (rows.length !== subAgentIds.length) fail('INVALID_INPUT', SUB_AGENT_MISSING_MESSAGE);
  const byId = new Map(rows.map((row) => [row.id, row.name]));
  for (const row of rows) {
    if (row.parentId !== null && row.parentId !== selfId)
      fail('INVALID_INPUT', `「${row.name}」已经是其他智能体的子智能体；只支持一层委派`);
  }
  const nestedParent = await c.pickVal(
    tx,
    s.agents,
    s.agents.parentId,
    inArray(s.agents.parentId, subAgentIds),
  );
  if (nestedParent !== null) {
    fail(
      'INVALID_INPUT',
      `「${byId.get(nestedParent) ?? nestedParent}」自己还有子智能体；只支持一层委派，请先解除它的子智能体`,
    );
  }
  const boundAgent = await c.pickVal(
    tx,
    s.agentPlugins,
    s.agentPlugins.agentId,
    inArray(s.agentPlugins.agentId, subAgentIds),
  );
  if (boundAgent !== null) {
    fail(
      'INVALID_INPUT',
      `「${byId.get(boundAgent) ?? boundAgent}」绑定了插件；插件只在会话级加载，请先解除它的插件绑定`,
    );
  }
  const workflowAgentIds = await listAgentIdsWithWorkflows(tx, subAgentIds);
  if (workflowAgentIds.size > 0) {
    const agentId = subAgentIds.find((id) => workflowAgentIds.has(id));
    fail(
      'INVALID_INPUT',
      `「${(agentId ? byId.get(agentId) : undefined) ?? agentId}」已有工作流；工作流是 project 级能力，请先删除它的工作流再设为子智能体`,
    );
  }
}

export async function hasActiveRunUsingAgents(db: DbHandle, agentIds: string[]) {
  if (agentIds.length === 0) return false;
  const liveIds = (
    await db
      .select({ id: s.agents.id })
      .from(s.agents)
      .where(and(inArray(s.agents.id, agentIds), eq(s.agents.enabled, true)))
  ).map(({ id }) => id);
  const [active] = await db
    .select({ id: s.agentRuns.id })
    .from(s.agentRuns)
    .leftJoin(
      s.agentVersions,
      and(
        eq(s.agentVersions.agentId, s.agentRuns.agentId),
        eq(s.agentVersions.version, s.agentRuns.agentVersion),
      ),
    )
    .where(
      and(
        inArray(s.agentRuns.status, [...ACTIVE_RUN_STATUSES]),
        ne(s.agentRuns.trigger, 'review'),
        or(
          inArray(s.agentRuns.agentId, agentIds),
          ...liveIds.map(
            (id) =>
              sql`coalesce(${s.agentRuns.definitionSnapshot}, ${s.agentVersions.definition})->'resources'->'subAgents' @> jsonb_build_array(jsonb_build_object('id', ${id}::text))`,
          ),
        ),
      ),
    )
    .limit(1);
  return active !== undefined;
}

export async function assertAgentsIdle(db: DbHandle, agentIds: string[]) {
  if (await hasActiveRunUsingAgents(db, agentIds))
    fail('CONFLICT', '智能体或其委派关系中仍有运行未结束，请等待完成或取消后再修改');
}

export const listSubAgents = (db: Database, agentId: string) =>
  c.listWhere(db, s.agents, eq(s.agents.parentId, agentId), asc(s.agents.id));

export async function getAgentSubAgentIds(db: DbHandle, agentId: string) {
  return (
    await db
      .select({ id: s.agents.id })
      .from(s.agents)
      .where(eq(s.agents.parentId, agentId))
      .orderBy(asc(s.agents.id))
  ).map((r) => r.id);
}

export async function listAgentSubAgentIds(db: Database, agentIds: string[]) {
  const out = new Map<string, string[]>();
  if (agentIds.length === 0) return out;
  const rows = await db
    .select({ id: s.agents.id, parentId: s.agents.parentId })
    .from(s.agents)
    .where(inArray(s.agents.parentId, agentIds))
    .orderBy(asc(s.agents.id));
  for (const [parentId, items] of c.mapGroupBy(rows, (row) => row.parentId)) {
    if (parentId !== null)
      out.set(
        parentId,
        items.map((row) => row.id),
      );
  }
  return out;
}

const assertNotReservedSlug = (slug: string) => {
  if (slug === 'assistant') fail('INVALID_INPUT', "slug 'assistant' 保留给平台通用助手，请换一个");
};

export async function setAgentFavorite(
  db: DbHandle,
  businessId: string,
  agentId: string,
  favorite: boolean,
) {
  if (favorite)
    await db.insert(s.agentFavorites).values({ businessId, agentId }).onConflictDoNothing();
  else
    await c.deleteWhere(
      db,
      s.agentFavorites,
      and(eq(s.agentFavorites.businessId, businessId), eq(s.agentFavorites.agentId, agentId)),
    );
  return favorite;
}

const setLifecycle = (
  db: DbHandle,
  where: SQL | undefined,
  fields: Partial<Pick<AgentRow, 'archivedAt' | 'deletedAt'>>,
) => c.updateOne(db, s.agents, where, c.touchPatch(fields));

export const archiveAgent = (db: DbHandle, agentId: string) =>
  setLifecycle(db, and(eq(s.agents.id, agentId), isNull(s.agents.deletedAt)), {
    archivedAt: new Date(),
  });

export const restoreAgent = (db: DbHandle, agentId: string) =>
  setLifecycle(db, eq(s.agents.id, agentId), { archivedAt: null, deletedAt: null });

export const softDeleteAgent = async (db: DbHandle, agentId: string) =>
  (await setLifecycle(db, eq(s.agents.id, agentId), { deletedAt: new Date() })) !== null;

export const updateAgentMemoryPolicy = (db: DbHandle, agentId: string, policy: MemoryPolicy) =>
  c.updateAny(db, s.agents, eq(s.agents.id, agentId), { memoryPolicy: policy });

function sameIdSet(left: string[], right: string[]) {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

async function claimSubAgents(tx: Transaction, parentId: string, subAgentIds: string[]) {
  if (subAgentIds.length === 0) return;
  const claimed = await tx
    .update(s.agents)
    .set({ parentId })
    .where(inArray(s.agents.id, subAgentIds))
    .returning({ id: s.agents.id });
  if (claimed.length !== subAgentIds.length) fail('INVALID_INPUT', SUB_AGENT_MISSING_MESSAGE);
}

async function syncAgentAssociations(
  tx: Transaction,
  agentId: string,
  serverIds?: string[],
  skillIds?: string[],
  pluginBindings?: Agent['pluginBindings'],
) {
  if (serverIds !== undefined)
    await c.replaceAgentChildren(
      tx,
      s.agentServers,
      agentId,
      serverIds.map((serverId) => ({ agentId, serverId })),
    );
  if (skillIds !== undefined)
    await c.replaceAgentChildren(
      tx,
      s.agentSkills,
      agentId,
      skillIds.map((skillId) => ({ agentId, skillId })),
    );
  if (pluginBindings !== undefined) {
    if (pluginBindings.length > 0 && (await getAgent(tx, agentId))?.parentId !== null)
      fail('INVALID_INPUT', SUB_AGENT_PLUGIN_BINDING_MESSAGE);
    await c.replaceAgentChildren(
      tx,
      s.agentPlugins,
      agentId,
      pluginBindings.map((b) => ({ agentId, ...b })),
    );
  }
}

type ChildConfigTable = PgTable & {
  id: PgColumn;
  agentId: PgColumn;
  createdAt: PgColumn;
  updatedAt: PgColumn;
};

async function cloneChildRows<TTable extends ChildConfigTable>(
  tx: Transaction,
  table: TTable,
  entity: Parameters<typeof newId>[0],
  sourceId: string,
  targetId: string,
) {
  const rows = (await c.listWhere(tx, table, eq(table.agentId, sourceId))) as Array<
    Record<string, unknown> & { id: string; agentId: string; createdAt: Date; updatedAt: Date }
  >;
  await c.replaceAgentChildren(
    tx,
    table,
    targetId,
    rows.map(
      ({ createdAt: _c, updatedAt: _u, ...row }) =>
        ({ ...row, id: newId(entity), agentId: targetId }) as PgInsertValue<TTable>,
    ),
  );
}

async function publishAgentSnapshot(
  tx: Transaction,
  agentId: string,
  checkResources: boolean,
  label: string,
) {
  const definition = await loadLiveDefinition(tx, agentId);
  if (!definition) throw new Error(`${label} definition not found`);
  if (checkResources) await assertDefinitionResources(tx, definition);
  const version = await insertAgentVersion(tx, agentId, definition.agent, definition);
  const published = await recordPublishedVersion(tx, agentId, version);
  if (!published) throw new Error(`${label} publish returned no row`);
  return published;
}

export function createAgent(
  db: DbHandle,
  input: AgentWrite,
  serverIds: string[],
  skillIds: string[],
  subAgentIds: string[] = [],
  pluginBindings: Agent['pluginBindings'] = [],
) {
  assertNotReservedSlug(input.slug);
  return retryOnVersionConflict(() =>
    db.transaction(async (tx) => {
      if (pluginBindings.length > 0) await lockAgentBindings(tx);
      const created = await c.insertNew(tx, s.agents, 'agent', input);
      if (subAgentIds.length > 0) {
        await lockSubAgentBindings(tx, created.id, subAgentIds);
        await assertAgentsIdle(tx, subAgentIds);
      }
      await claimSubAgents(tx, created.id, subAgentIds);
      await syncAgentAssociations(tx, created.id, serverIds, skillIds, pluginBindings);
      return publishAgentSnapshot(tx, created.id, true, 'created agent');
    }),
  );
}

export async function duplicateAgent(
  db: Database,
  sourceId: string,
  input: AgentDuplicateInput,
  ownerBusinessId: string,
) {
  assertNotReservedSlug(input.slug);
  try {
    return await retryOnVersionConflict(() =>
      db.transaction(
        async (tx) => {
          await lockAgentBindings(tx);
          const source = await c.lockById(tx, s.agents, sourceId, 'share');
          if (!source) return null;
          const [serverIds, skillIds, pluginBindingMap] = await Promise.all([
            getAgentServerIds(tx, sourceId),
            getAgentSkillIds(tx, sourceId),
            listAgentPluginBindingInputs(tx, [sourceId]),
          ]);
          const pluginBindings = pluginBindingMap.get(sourceId) ?? [];
          const {
            id: _id,
            createdAt: _ca,
            updatedAt: _ua,
            publishedVersion: _pv,
            publishedAt: _pa,
            archivedAt: _aa,
            deletedAt: _da,
            isDefault: _def,
            ...copyable
          } = source;
          const created = await c.insertNew(tx, s.agents, 'agent', {
            ...copyable,
            slug: input.slug,
            name: input.name,
            createdBy: ownerBusinessId,
            ownerBusinessId,
            parentId: null,
          });
          await syncAgentAssociations(tx, created.id, serverIds, skillIds, pluginBindings);
          for (const [table, entity] of [
            [s.agentRules, 'rule'],
            [s.agentOutputStyles, 'outputStyle'],
            [s.agentWorkflows, 'agentWorkflow'],
            [s.agentHookFiles, 'agentHookFile'],
          ] as const) {
            await cloneChildRows(tx, table, entity, sourceId, created.id);
          }
          const published = await publishAgentSnapshot(tx, created.id, false, 'duplicated agent');
          return toAgent(published, serverIds, skillIds, [], pluginBindings);
        },
        { isolationLevel: 'repeatable read' },
      ),
    );
  } catch (err) {
    if (isPgCode(err, '40001'))
      throw new AppError('CONFLICT', 'agent duplication conflict, retry later', {
        retryable: true,
      });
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
) {
  const changesSet = subAgentIds !== undefined || patch.enabled !== undefined;
  if (changesSet || (pluginBindings?.length ?? 0) > 0) await lockAgentBindings(tx);
  if (subAgentIds !== undefined) await lockSubAgentBindings(tx, id, subAgentIds);
  const current = changesSet ? await getAgent(tx, id) : null;
  if (current) {
    const previousChildren =
      subAgentIds === undefined ? undefined : await getAgentSubAgentIds(tx, id);
    if (previousChildren && subAgentIds && !sameIdSet(previousChildren, subAgentIds))
      await assertAgentsIdle(tx, [id, ...previousChildren, ...subAgentIds]);
    if (patch.enabled !== undefined && patch.enabled !== current.enabled)
      await assertAgentsIdle(tx, current.parentId === null ? [id] : [id, current.parentId]);
  }
  const row = await c.updateWithStaleCheck(tx, s.agents, {
    where: eq(s.agents.id, id),
    set: patch,
    expectedUpdatedAt,
  });
  if (!row) return null;
  if (subAgentIds !== undefined) {
    await tx
      .update(s.agents)
      .set({ parentId: null })
      .where(and(eq(s.agents.parentId, id), ne(s.agents.id, id)));
    await claimSubAgents(tx, id, subAgentIds);
  }
  await syncAgentAssociations(tx, id, serverIds, skillIds, pluginBindings);
  const definition = await loadLiveDefinition(tx, id);
  if (!definition) return null;
  await insertAgentVersion(tx, id, definition.agent, definition, note);
  return row;
}

const DEFAULT_AGENT_SLUG = 'assistant';
const DEFAULT_AGENT_NAME = '通用助手';

export async function ensureDefaultAgent(
  tx: Transaction,
  ownerBusinessId: string,
): Promise<AgentRow> {
  const existing = await getDefaultAgent(tx);
  if (existing !== null) return existing;
  if (await c.existsWhere(tx, s.agents, eq(s.agents.slug, DEFAULT_AGENT_SLUG))) {
    fail('CONFLICT', `slug '${DEFAULT_AGENT_SLUG}' 已被普通专家占用，无法创建通用助手`);
  }
  const row = await c.insertNew(tx, s.agents, 'agent', {
    slug: DEFAULT_AGENT_SLUG,
    name: DEFAULT_AGENT_NAME,
    role: DEFAULT_AGENT_NAME,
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
  const definition = await loadLiveDefinition(tx, row.id);
  if (!definition) throw new Error('default agent definition not found');
  if (definition.resources.runtimeEnvironment === null) return row;
  const version = await insertAgentVersion(tx, row.id, definition.agent, definition);
  const published = await recordPublishedVersion(tx, row.id, version);
  if (!published) throw new Error('default agent publish returned no row');
  return published;
}

export const publishDefaultAgentIfNeeded = (db: Database) =>
  db.transaction(async (tx) => {
    await lockBootstrap(tx);
    const agent = await getDefaultAgent(tx);
    if (agent === null) return;
    const live = await loadLiveDefinition(tx, agent.id);
    if (live === null || live.resources.runtimeEnvironment === null) return;
    const published =
      agent.publishedVersion === null
        ? null
        : await getAgentVersion(tx, agent.id, agent.publishedVersion);
    if (published?.definition?.resources.runtimeEnvironment != null) return;
    const version = await insertAgentVersion(
      tx,
      agent.id,
      live.agent,
      live,
      'default environment ready',
    );
    await recordPublishedVersion(tx, agent.id, version);
  });
