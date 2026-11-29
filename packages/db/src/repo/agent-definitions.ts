import { AppError } from '@agentport/core';
import type { AgentDefinition } from '@agentport/shared';
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { DbHandle, Transaction } from '../client.js';
import {
  agentHookFiles,
  agentOutputStyles,
  agentPlugins,
  agentRules,
  agentServers,
  agentSkills,
  agents,
  agentWorkflows,
} from '../schema.js';
import {
  assertDefinitionResources,
  insertAgentVersion,
  latestAgentVersion,
  publishEnabledVersion,
  retryOnVersionConflict,
} from './agent-versions.js';
import {
  type AgentRow,
  assertAgentsIdle,
  getAgentSubAgentIds,
  loadLiveDefinition,
  lockSubAgentBindings,
} from './agents.js';
import { firstOrNull, replaceAgentChildren } from './crud.js';
import { lockAgentBindings } from './locks.js';

export { loadLiveDefinition } from './agents.js';
export { assertDefinitionResources };

export async function recordDraftVersionTx(
  tx: Transaction,
  agentId: string,
  note: string | null = null,
): Promise<number | null> {
  const definition = await loadLiveDefinition(tx, agentId);
  if (!definition) return null;
  return insertAgentVersion(tx, agentId, definition.agent, definition, note);
}

async function lockAgentRow(tx: Transaction, agentId: string): Promise<AgentRow | null> {
  return firstOrNull(await tx.select().from(agents).where(eq(agents.id, agentId)).for('update'));
}

async function lockPublishTarget(tx: Transaction, agentId: string): Promise<AgentRow | null> {
  await lockAgentBindings(tx);
  const agent = await lockAgentRow(tx, agentId);
  if (!agent) return null;
  if (agent.enabled === false) {
    await assertAgentsIdle(tx, agent.parentId === null ? [agent.id] : [agent.id, agent.parentId]);
  }
  return agent;
}

export async function publishCurrent(
  db: DbHandle,
  agentId: string,
  note: string | null = null,
): Promise<AgentRow | null> {
  return retryOnVersionConflict(() =>
    db.transaction(async (tx) => {
      if ((await lockPublishTarget(tx, agentId)) === null) return null;
      const definition = await loadLiveDefinition(tx, agentId);
      if (!definition) return null;
      await assertDefinitionResources(tx, definition);
      const version = await insertAgentVersion(
        tx,
        agentId,
        definition.agent,
        definition,
        note ?? '发布',
      );
      return publishEnabledVersion(tx, agentId, version);
    }),
  );
}

export async function publishDefinition(
  db: DbHandle,
  agentId: string,
  definition: AgentDefinition,
  note: string,
): Promise<AgentRow | null> {
  return retryOnVersionConflict(() =>
    db.transaction(async (tx) => {
      const agent = await lockPublishTarget(tx, agentId);
      if (!agent) return null;
      await applyDefinition(tx, agent, definition);
      const fresh = await loadLiveDefinition(tx, agentId);
      if (!fresh) return null;
      fresh.resources = definition.resources;
      await assertDefinitionResources(tx, fresh);
      const version = await insertAgentVersion(tx, agentId, fresh.agent, fresh, note);
      return publishEnabledVersion(tx, agentId, version);
    }),
  );
}

export async function markLatestPublishedTx(
  tx: Transaction,
  agentId: string,
): Promise<AgentRow | null> {
  if ((await lockAgentRow(tx, agentId)) === null) return null;
  const version = await latestAgentVersion(tx, agentId);
  return publishEnabledVersion(tx, agentId, version);
}

export async function setAgentEnabled(
  db: DbHandle,
  agentId: string,
  enabled: boolean,
): Promise<AgentRow | null> {
  return db.transaction(async (tx) => {
    await lockAgentBindings(tx);
    const agent = await lockAgentRow(tx, agentId);
    if (!agent) return null;
    if (agent.enabled !== enabled) {
      await assertAgentsIdle(tx, agent.parentId === null ? [agent.id] : [agent.id, agent.parentId]);
    }
    return firstOrNull(
      await tx
        .update(agents)
        .set({ enabled, updatedAt: new Date() })
        .where(eq(agents.id, agentId))
        .returning(),
    );
  });
}

async function applyDefinition(
  tx: Transaction,
  current: AgentRow,
  definition: AgentDefinition,
): Promise<void> {
  const { agent } = definition;
  const agentId = current.id;
  if (current.parentId === null) {
    await lockSubAgentBindings(tx, agentId, agent.subAgentIds);
    const currentChildren = await getAgentSubAgentIds(tx, agentId);
    const nextChildren = new Set(agent.subAgentIds);
    if (
      currentChildren.length !== nextChildren.size ||
      currentChildren.some((id) => !nextChildren.has(id))
    ) {
      await assertAgentsIdle(tx, [agentId, ...currentChildren, ...agent.subAgentIds]);
    }
    await tx.update(agents).set({ parentId: null }).where(eq(agents.parentId, agentId));
    if (agent.subAgentIds.length > 0) {
      const claimed = await tx
        .update(agents)
        .set({ parentId: agentId })
        .where(
          and(
            inArray(agents.id, agent.subAgentIds),
            isNull(agents.parentId),
            ne(agents.id, agentId),
          ),
        )
        .returning({ id: agents.id });
      if (claimed.length !== agent.subAgentIds.length) {
        throw new AppError('INVALID_INPUT', '选中的子智能体已被删除或已绑定，请刷新后重新选择');
      }
    }
  } else {
    await assertAgentsIdle(tx, [agentId, current.parentId]);
    if (agent.pluginBindings.length > 0 || definition.workflows.length > 0) {
      throw new AppError('INVALID_INPUT', '子智能体不能绑定插件或工作流');
    }
  }
  await tx
    .update(agents)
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
      memoryPolicy: definition.memoryPolicy,
      hooksEnabled: definition.hooks.enabled,
      hooksConfig: definition.hooks.config,
    })
    .where(eq(agents.id, agentId));

  const withAgentDates = <T extends { createdAt: string; updatedAt: string }>(
    items: readonly T[],
  ) =>
    items.map((item) => ({
      ...item,
      agentId,
      createdAt: new Date(item.createdAt),
      updatedAt: new Date(item.updatedAt),
    }));

  await replaceAgentChildren(
    tx,
    agentServers,
    agentId,
    agent.serverIds.map((serverId) => ({ agentId, serverId })),
  );
  await replaceAgentChildren(
    tx,
    agentSkills,
    agentId,
    agent.skillIds.map((skillId) => ({ agentId, skillId })),
  );
  await replaceAgentChildren(
    tx,
    agentPlugins,
    agentId,
    agent.pluginBindings.map((binding) => ({ agentId, ...binding })),
  );
  await replaceAgentChildren(tx, agentRules, agentId, withAgentDates(definition.rules));
  await replaceAgentChildren(
    tx,
    agentOutputStyles,
    agentId,
    withAgentDates(definition.outputStyles),
  );
  await replaceAgentChildren(tx, agentWorkflows, agentId, withAgentDates(definition.workflows));
  await replaceAgentChildren(tx, agentHookFiles, agentId, withAgentDates(definition.hooks.files));
}
