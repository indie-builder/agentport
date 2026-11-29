import { AppError } from '@agentport/core';
import {
  type Agent,
  type AgentDuplicateInput,
  type MemoryPolicy,
  SUB_AGENT_MISSING_MESSAGE,
  SUB_AGENT_PLUGIN_BINDING_MESSAGE,
} from '@agentport/shared';
import { and, eq, inArray, isNull, ne, type SQL } from 'drizzle-orm';
import type { PgColumn, PgInsertValue, PgTable } from 'drizzle-orm/pg-core';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import {
  agentFavorites,
  agentHookFiles,
  agentOutputStyles,
  agentPlugins,
  agentRules,
  agentServers,
  agentSkills,
  agents,
  agentWorkflows,
} from '../../schema.js';
import {
  assertDefinitionResources,
  insertAgentVersion,
  recordPublishedVersion,
  retryOnVersionConflict,
} from '../agent-versions.js';
import { firstOrNull, insertOne, replaceAgentChildren, updateWithStaleCheck } from '../crud.js';
import { lockAgentBindings } from '../locks.js';
import { isPgCode } from '../pg-errors.js';
import { listAgentPluginBindingInputs } from '../plugins.js';
import { type AgentPatch, type AgentWrite, loadLiveDefinition, toAgent } from './definition.js';
import { type AgentRow, getAgent, getAgentServerIds, getAgentSkillIds } from './queries.js';
import { assertAgentsIdle, getAgentSubAgentIds, lockSubAgentBindings } from './subagents.js';

function assertNotReservedSlug(slug: string): void {
  if (slug === 'assistant') {
    throw new AppError('INVALID_INPUT', "slug 'assistant' 保留给平台通用助手，请换一个");
  }
}

export async function setAgentFavorite(
  db: DbHandle,
  businessId: string,
  agentId: string,
  favorite: boolean,
): Promise<boolean> {
  if (favorite) {
    await db.insert(agentFavorites).values({ businessId, agentId }).onConflictDoNothing();
  } else {
    await db
      .delete(agentFavorites)
      .where(and(eq(agentFavorites.businessId, businessId), eq(agentFavorites.agentId, agentId)));
  }
  return favorite;
}

async function setAgentLifecycleFields(
  db: DbHandle,
  where: SQL | undefined,
  fields: Partial<Pick<AgentRow, 'archivedAt' | 'deletedAt'>>,
): Promise<AgentRow | null> {
  const now = new Date();
  return firstOrNull(
    await db
      .update(agents)
      .set({ ...fields, updatedAt: now })
      .where(where)
      .returning(),
  );
}

export function archiveAgent(db: DbHandle, agentId: string): Promise<AgentRow | null> {
  return setAgentLifecycleFields(db, and(eq(agents.id, agentId), isNull(agents.deletedAt)), {
    archivedAt: new Date(),
  });
}

export function restoreAgent(db: DbHandle, agentId: string): Promise<AgentRow | null> {
  return setAgentLifecycleFields(db, eq(agents.id, agentId), { archivedAt: null, deletedAt: null });
}

export async function softDeleteAgent(db: DbHandle, agentId: string): Promise<boolean> {
  return (
    (await setAgentLifecycleFields(db, eq(agents.id, agentId), { deletedAt: new Date() })) !== null
  );
}

export async function updateAgentMemoryPolicy(
  db: DbHandle,
  agentId: string,
  policy: MemoryPolicy,
): Promise<boolean> {
  const rows = await db
    .update(agents)
    .set({ memoryPolicy: policy })
    .where(eq(agents.id, agentId))
    .returning({ id: agents.id });
  return rows.length > 0;
}

function sameIdSet(left: string[], right: string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

async function claimSubAgents(tx: Transaction, parentId: string, subAgentIds: string[]) {
  if (subAgentIds.length === 0) return;
  const claimed = await tx
    .update(agents)
    .set({ parentId })
    .where(inArray(agents.id, subAgentIds))
    .returning({ id: agents.id });
  if (claimed.length !== subAgentIds.length) {
    throw new AppError('INVALID_INPUT', SUB_AGENT_MISSING_MESSAGE);
  }
}

async function syncAgentAssociations(
  tx: Transaction,
  agentId: string,
  serverIds?: string[],
  skillIds?: string[],
  pluginBindings?: Agent['pluginBindings'],
): Promise<void> {
  if (serverIds !== undefined) {
    await replaceAgentChildren(
      tx,
      agentServers,
      agentId,
      serverIds.map((serverId) => ({ agentId, serverId })),
    );
  }
  if (skillIds !== undefined) {
    await replaceAgentChildren(
      tx,
      agentSkills,
      agentId,
      skillIds.map((skillId) => ({ agentId, skillId })),
    );
  }
  if (pluginBindings !== undefined) {
    if (pluginBindings.length > 0 && (await getAgent(tx, agentId))?.parentId !== null) {
      throw new AppError('INVALID_INPUT', SUB_AGENT_PLUGIN_BINDING_MESSAGE);
    }
    await replaceAgentChildren(
      tx,
      agentPlugins,
      agentId,
      pluginBindings.map((binding) => ({ agentId, ...binding })),
    );
  }
}

async function cloneChildRows<
  TTable extends PgTable & {
    id: PgColumn;
    agentId: PgColumn;
    createdAt: PgColumn;
    updatedAt: PgColumn;
  },
>(
  tx: Transaction,
  table: TTable,
  entity: Parameters<typeof newId>[0],
  sourceId: string,
  targetId: string,
): Promise<void> {
  const rows = (await tx
    .select()
    .from(table as PgTable)
    .where(eq(table.agentId, sourceId))) as Array<
    Record<string, unknown> & { id: string; agentId: string; createdAt: Date; updatedAt: Date }
  >;
  await replaceAgentChildren(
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
): Promise<AgentRow> {
  const definition = await loadLiveDefinition(tx, agentId);
  if (!definition) throw new Error(`${label} definition not found`);
  if (checkResources) await assertDefinitionResources(tx, definition);
  const version = await insertAgentVersion(tx, agentId, definition.agent, definition);
  const published = await recordPublishedVersion(tx, agentId, version);
  if (!published) throw new Error(`${label} publish returned no row`);
  return published;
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
  return retryOnVersionConflict(() =>
    db.transaction(async (tx) => {
      if (pluginBindings.length > 0) await lockAgentBindings(tx);
      if (subAgentIds.length > 0) {
        await lockSubAgentBindings(tx, id, subAgentIds);
        await assertAgentsIdle(tx, subAgentIds);
      }
      insertOne(
        await tx
          .insert(agents)
          .values({ id, ...input })
          .returning(),
        'agent',
      );
      await claimSubAgents(tx, id, subAgentIds);
      await syncAgentAssociations(tx, id, serverIds, skillIds, pluginBindings);
      return publishAgentSnapshot(tx, id, true, 'created agent');
    }),
  );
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
          await lockAgentBindings(tx);
          const source = firstOrNull(
            await tx.select().from(agents).where(eq(agents.id, sourceId)).limit(1).for('share'),
          );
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

          const id = newId('agent');
          insertOne(
            await tx
              .insert(agents)
              .values({
                ...copyable,
                id,
                slug: input.slug,
                name: input.name,
                createdBy: ownerBusinessId,
                ownerBusinessId,
                parentId: null,
              })
              .returning(),
            'agent',
          );

          await syncAgentAssociations(tx, id, serverIds, skillIds, pluginBindings);
          await cloneChildRows(tx, agentRules, 'rule', sourceId, id);
          await cloneChildRows(tx, agentOutputStyles, 'outputStyle', sourceId, id);
          await cloneChildRows(tx, agentWorkflows, 'agentWorkflow', sourceId, id);
          await cloneChildRows(tx, agentHookFiles, 'agentHookFile', sourceId, id);

          const published = await publishAgentSnapshot(tx, id, false, 'duplicated agent');
          return toAgent(published, serverIds, skillIds, [], pluginBindings);
        },
        { isolationLevel: 'repeatable read' },
      ),
    );
  } catch (err) {
    if (isPgCode(err, '40001')) {
      throw new AppError('CONFLICT', 'agent duplication conflict, retry later', {
        retryable: true,
      });
    }
    throw err;
  }
}

export async function updateAgent(
  db: Database,
  id: string,
  patch: AgentPatch,
  serverIds?: string[],
  skillIds?: string[],
  note: string | null = null,
  subAgentIds?: string[],
  expectedUpdatedAt?: Date,
  pluginBindings?: Agent['pluginBindings'],
): Promise<AgentRow | null> {
  return retryOnVersionConflict(() =>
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
}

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
  if (changesSet || (pluginBindings?.length ?? 0) > 0) await lockAgentBindings(tx);
  if (subAgentIds !== undefined) await lockSubAgentBindings(tx, id, subAgentIds);
  const current = changesSet ? await getAgent(tx, id) : null;
  if (current) {
    const previousChildren =
      subAgentIds === undefined ? undefined : await getAgentSubAgentIds(tx, id);
    if (previousChildren && subAgentIds && !sameIdSet(previousChildren, subAgentIds)) {
      await assertAgentsIdle(tx, [id, ...previousChildren, ...subAgentIds]);
    }
    if (patch.enabled !== undefined && patch.enabled !== current.enabled) {
      await assertAgentsIdle(tx, current.parentId === null ? [id] : [id, current.parentId]);
    }
  }
  const row = await updateWithStaleCheck(tx, agents, {
    where: eq(agents.id, id),
    set: patch,
    expectedUpdatedAt,
  });
  if (!row) return null;
  if (subAgentIds !== undefined) {
    await tx
      .update(agents)
      .set({ parentId: null })
      .where(and(eq(agents.parentId, id), ne(agents.id, id)));
    await claimSubAgents(tx, id, subAgentIds);
  }
  await syncAgentAssociations(tx, id, serverIds, skillIds, pluginBindings);
  const definition = await loadLiveDefinition(tx, id);
  if (!definition) return null;
  await insertAgentVersion(tx, id, definition.agent, definition, note);
  return row;
}
