import { fail } from '@agentport/core';
import { type AgentDefinition, DEFAULT_ROLES, PERMISSIONS } from '@agentport/shared';
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as s from '../schema.js';
import { BOOTSTRAP_ID } from './access.js';
import {
  assertDefinitionResources,
  insertAgentVersion,
  latestAgentVersion,
  publishEnabledVersion,
  retryOnVersionConflict,
} from './agent-configs.js';
import {
  type AgentRow,
  assertAgentsIdle,
  ensureDefaultAgent,
  getAgentSubAgentIds,
  loadLiveDefinition,
  lockSubAgentBindings,
} from './agents.js';
import { getOneWhere, lockById, replaceAgentChildren, updateById } from './crud.js';
import { lockAgentBindings, lockBootstrap } from './locks.js';

export { assertDefinitionResources, loadLiveDefinition };

export async function recordDraftVersionTx(
  tx: Transaction,
  agentId: string,
  note: string | null = null,
) {
  const definition = await loadLiveDefinition(tx, agentId);
  return definition ? insertAgentVersion(tx, agentId, definition.agent, definition, note) : null;
}

async function lockPublishTarget(tx: Transaction, agentId: string) {
  await lockAgentBindings(tx);
  const agent = await lockById(tx, s.agents, agentId);
  if (!agent) return null;
  if (!agent.enabled)
    await assertAgentsIdle(tx, agent.parentId === null ? [agent.id] : [agent.id, agent.parentId]);
  return agent;
}

const publishAgent = (
  db: DbHandle,
  agentId: string,
  note: string,
  prepare?: (tx: Transaction, agent: AgentRow) => Promise<AgentDefinition | null>,
) =>
  retryOnVersionConflict(() =>
    db.transaction(async (tx) => {
      const agent = await lockPublishTarget(tx, agentId);
      if (!agent) return null;
      const definition = prepare ? await prepare(tx, agent) : await loadLiveDefinition(tx, agentId);
      if (!definition) return null;
      await assertDefinitionResources(tx, definition);
      const version = await insertAgentVersion(tx, agentId, definition.agent, definition, note);
      return publishEnabledVersion(tx, agentId, version);
    }),
  );

export const publishCurrent = (db: DbHandle, agentId: string, note: string | null = null) =>
  publishAgent(db, agentId, note ?? '发布');

export const publishDefinition = (
  db: DbHandle,
  agentId: string,
  definition: AgentDefinition,
  note: string,
) =>
  publishAgent(db, agentId, note, async (tx, agent) => {
    await applyDefinition(tx, agent, definition);
    const fresh = await loadLiveDefinition(tx, agentId);
    if (!fresh) return null;
    fresh.resources = definition.resources;
    return fresh;
  });

export async function markLatestPublishedTx(tx: Transaction, agentId: string) {
  if ((await lockById(tx, s.agents, agentId)) === null) return null;
  return publishEnabledVersion(tx, agentId, await latestAgentVersion(tx, agentId));
}

export const setAgentEnabled = (db: DbHandle, agentId: string, enabled: boolean) =>
  db.transaction(async (tx) => {
    await lockAgentBindings(tx);
    const agent = await lockById(tx, s.agents, agentId);
    if (!agent) return null;
    if (agent.enabled !== enabled)
      await assertAgentsIdle(tx, agent.parentId === null ? [agent.id] : [agent.id, agent.parentId]);
    return updateById(tx, s.agents, agentId, { enabled, updatedAt: new Date() });
  });

async function applyDefinition(tx: Transaction, current: AgentRow, definition: AgentDefinition) {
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
    await tx.update(s.agents).set({ parentId: null }).where(eq(s.agents.parentId, agentId));
    if (agent.subAgentIds.length > 0) {
      const claimed = await tx
        .update(s.agents)
        .set({ parentId: agentId })
        .where(
          and(
            inArray(s.agents.id, agent.subAgentIds),
            isNull(s.agents.parentId),
            ne(s.agents.id, agentId),
          ),
        )
        .returning({ id: s.agents.id });
      if (claimed.length !== agent.subAgentIds.length)
        fail('INVALID_INPUT', '选中的子智能体已被删除或已绑定，请刷新后重新选择');
    }
  } else {
    await assertAgentsIdle(tx, [agentId, current.parentId]);
    if (agent.pluginBindings.length > 0 || definition.workflows.length > 0)
      fail('INVALID_INPUT', '子智能体不能绑定插件或工作流');
  }
  await updateById(tx, s.agents, agentId, {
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
  });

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
    s.agentServers,
    agentId,
    agent.serverIds.map((serverId) => ({ agentId, serverId })),
  );
  await replaceAgentChildren(
    tx,
    s.agentSkills,
    agentId,
    agent.skillIds.map((skillId) => ({ agentId, skillId })),
  );
  await replaceAgentChildren(
    tx,
    s.agentPlugins,
    agentId,
    agent.pluginBindings.map((b) => ({ agentId, ...b })),
  );
  await replaceAgentChildren(tx, s.agentRules, agentId, withAgentDates(definition.rules));
  await replaceAgentChildren(
    tx,
    s.agentOutputStyles,
    agentId,
    withAgentDates(definition.outputStyles),
  );
  await replaceAgentChildren(tx, s.agentWorkflows, agentId, withAgentDates(definition.workflows));
  await replaceAgentChildren(tx, s.agentHookFiles, agentId, withAgentDates(definition.hooks.files));
}

async function seedDefaultRoles(tx: Transaction) {
  const now = new Date();
  for (const role of DEFAULT_ROLES) {
    if (await getOneWhere(tx, s.roles, eq(s.roles.systemKey, role.systemKey))) continue;
    const id = newId('role');
    await tx
      .insert(s.roles)
      .values({ id, name: role.name, systemKey: role.systemKey, createdAt: now, updatedAt: now });
    if (role.grants.length > 0) {
      await tx
        .insert(s.rolePermissions)
        .values(
          role.grants.map((g) => ({ roleId: id, permissionId: g.permissionId, scope: g.scope })),
        );
    }
  }
  const admin = await getOneWhere(tx, s.roles, eq(s.roles.systemKey, 'admin'));
  if (!admin) throw new Error('default admin role seed failed');
  return admin.id;
}

async function ensureAdminRolePermissions(tx: Transaction) {
  const admin = await getOneWhere(tx, s.roles, eq(s.roles.systemKey, 'admin'));
  if (!admin) return;
  await tx
    .insert(s.rolePermissions)
    .values(
      PERMISSIONS.map((p) => ({
        roleId: admin.id,
        permissionId: p.id,
        scope: 'platform' as const,
      })),
    )
    .onConflictDoNothing();
}

export const bootstrap = {
  ensureDefaultAssistant: (db: Database, adminBusinessId: string) =>
    db.transaction(async (tx) => {
      await lockBootstrap(tx);
      await ensureDefaultAgent(tx, adminBusinessId);
      await ensureAdminRolePermissions(tx);
    }),
  ensureBootstrap: (
    db: Database,
    input: {
      adminUser: string;
      adminBusinessId: string;
      createPasswordHash: () => Promise<string>;
    },
  ) =>
    db.transaction(async (tx) => {
      await lockBootstrap(tx);
      await ensureDefaultAgent(tx, input.adminBusinessId);
      await ensureAdminRolePermissions(tx);
      const initialized = await getOneWhere(
        tx,
        s.platformBootstrap,
        eq(s.platformBootstrap.id, BOOTSTRAP_ID),
      );
      if (initialized !== null && initialized.adminBusinessId !== null) return;
      const [existingAdmin] = await tx
        .select({ businessId: s.authUsers.businessId })
        .from(s.userRoles)
        .innerJoin(s.roles, eq(s.roles.id, s.userRoles.roleId))
        .innerJoin(s.authUsers, eq(s.authUsers.businessId, s.userRoles.businessId))
        .where(and(eq(s.roles.systemKey, 'admin'), eq(s.authUsers.disabled, false)))
        .limit(1);
      const adminBusinessId = existingAdmin?.businessId ?? input.adminBusinessId;
      if (!existingAdmin) {
        const adminRoleId = await seedDefaultRoles(tx);
        const now = new Date();
        const authUserId = crypto.randomUUID();
        const password = await input.createPasswordHash();
        await tx.insert(s.authUsers).values({
          id: authUserId,
          name: input.adminUser,
          email: `${authUserId}@agentport.invalid`,
          emailVerified: true,
          username: input.adminUser,
          businessId: input.adminBusinessId,
          disabled: false,
          createdAt: now,
          updatedAt: now,
        });
        await tx.insert(s.authAccounts).values({
          id: crypto.randomUUID(),
          accountId: authUserId,
          providerId: 'credential',
          userId: authUserId,
          password,
          createdAt: now,
          updatedAt: now,
        });
        await tx
          .insert(s.userRoles)
          .values({ businessId: input.adminBusinessId, roleId: adminRoleId });
      }
      const initializedAt = new Date();
      await tx
        .insert(s.platformBootstrap)
        .values({ id: BOOTSTRAP_ID, adminBusinessId, initializedAt })
        .onConflictDoUpdate({
          target: s.platformBootstrap.id,
          set: { adminBusinessId, initializedAt },
        });
    }),
};
