import { AppError } from '@agentport/core';
import {
  type Agent,
  type AgentDefinition,
  agentInputSchema,
  apiToolSchema,
  DEFAULT_MEMORY_POLICY,
  pluginInputSchema,
  resolveMemoryPolicy,
} from '@agentport/shared';
import { and, asc, eq, getTableColumns, inArray } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import {
  agentHookFiles,
  agentOutputStyles,
  agentPlugins,
  agentRules,
  agentServers,
  agentSkills,
  agents,
  agentWorkflows,
  apiTools,
  plugins,
  runtimeEnvironments,
  servers,
  skills,
} from '../../schema.js';
import { getAgentVersion, insertAgentVersion, recordPublishedVersion } from '../agent-versions.js';
import { existsWhere, insertOne } from '../crud.js';
import { lockBootstrap } from '../locks.js';
import { getPluginFilesByPluginIds } from '../plugins.js';
import { definedPatch } from '../query-helpers.js';
import { getSkillFilesBySkillIds } from '../skill-files.js';
import { toSkillDefinition } from '../skills.js';
import { type AgentRow, getAgent, getDefaultAgent } from './queries.js';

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
> & {
  parentId?: string | null;
  runtimeEnvironmentId?: string | null;
};

export type AgentPatch = Partial<Omit<AgentWrite, 'createdBy' | 'ownerBusinessId'>>;

const DEFAULT_AGENT_SLUG = 'assistant';
const DEFAULT_AGENT_NAME = '通用助手';

function isoTimestamps<T extends { createdAt: Date; updatedAt: Date }>(item: T) {
  return {
    ...item,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  };
}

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
    ...definedPatch({ effort: row.effort ?? undefined }),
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
    rules,
    outputStyles,
    workflows,
    hookFiles,
    environments,
  ] = await Promise.all([
    db
      .select({
        id: servers.id,
        name: servers.name,
        kind: servers.kind,
        config: servers.config,
        secretsEncrypted: servers.secretsEncrypted,
        updatedAt: servers.updatedAt,
      })
      .from(agentServers)
      .innerJoin(servers, eq(agentServers.serverId, servers.id))
      .where(eq(agentServers.agentId, agentId))
      .orderBy(asc(servers.id)),
    db
      .select(getTableColumns(skills))
      .from(agentSkills)
      .innerJoin(skills, eq(agentSkills.skillId, skills.id))
      .where(and(eq(agentSkills.agentId, agentId), eq(skills.status, 'published')))
      .orderBy(asc(skills.id)),
    db
      .select({
        ...getTableColumns(plugins),
        allowHooks: agentPlugins.allowHooks,
        allowMcp: agentPlugins.allowMcp,
      })
      .from(agentPlugins)
      .innerJoin(plugins, eq(agentPlugins.pluginId, plugins.id))
      .where(eq(agentPlugins.agentId, agentId))
      .orderBy(asc(plugins.id)),
    db
      .select({
        id: agents.id,
        name: agents.name,
        updatedAt: agents.updatedAt,
        publishedVersion: agents.publishedVersion,
      })
      .from(agents)
      .where(eq(agents.parentId, agentId))
      .orderBy(asc(agents.id)),
    db
      .select()
      .from(agentRules)
      .where(eq(agentRules.agentId, agentId))
      .orderBy(asc(agentRules.slug)),
    db
      .select()
      .from(agentOutputStyles)
      .where(eq(agentOutputStyles.agentId, agentId))
      .orderBy(asc(agentOutputStyles.slug)),
    db
      .select()
      .from(agentWorkflows)
      .where(eq(agentWorkflows.agentId, agentId))
      .orderBy(asc(agentWorkflows.slug)),
    db
      .select()
      .from(agentHookFiles)
      .where(eq(agentHookFiles.agentId, agentId))
      .orderBy(asc(agentHookFiles.path)),
    db
      .select({
        id: runtimeEnvironments.id,
        name: runtimeEnvironments.name,
        versionId: runtimeEnvironments.onlineVersionId,
      })
      .from(runtimeEnvironments)
      .where(
        row.runtimeEnvironmentId === null
          ? eq(runtimeEnvironments.isDefault, true)
          : eq(runtimeEnvironments.id, row.runtimeEnvironmentId),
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
      : db
          .select()
          .from(apiTools)
          .where(inArray(apiTools.serverId, generatedServerIds))
          .orderBy(asc(apiTools.createdAt), asc(apiTools.id)),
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
        serverRows.map((item) => item.id),
        skillRows.map((item) => item.id),
        subAgentRows.map((item) => item.id),
        pluginRows.map((item) => ({
          pluginId: item.id,
          allowHooks: item.allowHooks,
          allowMcp: item.allowMcp,
        })),
      ),
      hasDraft: false,
    },
    rules: rules.map(isoTimestamps),
    outputStyles: outputStyles.map(isoTimestamps),
    workflows: workflows.map(isoTimestamps),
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

export async function ensureDefaultAgent(
  tx: Transaction,
  ownerBusinessId: string,
): Promise<AgentRow> {
  const existing = await getDefaultAgent(tx);
  if (existing !== null) return existing;
  if (await existsWhere(tx, agents, eq(agents.slug, DEFAULT_AGENT_SLUG))) {
    throw new AppError(
      'CONFLICT',
      `slug '${DEFAULT_AGENT_SLUG}' 已被普通专家占用，无法创建通用助手`,
    );
  }
  const id = newId('agent');
  const row = insertOne(
    await tx
      .insert(agents)
      .values({
        id,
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
      })
      .returning(),
    'default agent',
  );
  const definition = await loadLiveDefinition(tx, id);
  if (!definition) throw new Error('default agent definition not found');
  if (definition.resources.runtimeEnvironment === null) return row;
  const version = await insertAgentVersion(tx, id, definition.agent, definition);
  const published = await recordPublishedVersion(tx, id, version);
  if (!published) throw new Error('default agent publish returned no row');
  return published;
}

export async function publishDefaultAgentIfNeeded(db: Database): Promise<void> {
  await db.transaction(async (tx) => {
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
}
