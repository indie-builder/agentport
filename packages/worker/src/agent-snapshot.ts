import { type Database, repo, schema } from '@agentport/db';
import type { AgentDefinition } from '@agentport/shared';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';

type AgentRow = typeof schema.agents.$inferSelect;

export function applyAgentDefinition(definition: AgentDefinition): AgentRow {
  const { agent } = definition;
  return {
    id: agent.id,
    slug: agent.slug,
    parentId: agent.parentId,
    enabled: agent.enabled,
    createdBy: agent.createdBy,
    ownerBusinessId: agent.ownerBusinessId,
    isDefault: agent.isDefault,
    visibility: agent.visibility ?? 'private',
    tags: agent.tags ?? [],
    publishedVersion: agent.publishedVersion ?? null,
    publishedAt: agent.publishedAt == null ? null : new Date(agent.publishedAt),
    archivedAt: agent.archivedAt == null ? null : new Date(agent.archivedAt),
    deletedAt: agent.deletedAt == null ? null : new Date(agent.deletedAt),
    createdAt: new Date(agent.createdAt),
    updatedAt: new Date(agent.updatedAt),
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
    maxTurns: agent.maxTurns,
    maxBudgetUsd: String(agent.maxBudgetUsd),
    monthlyBudgetUsd: agent.monthlyBudgetUsd === null ? null : String(agent.monthlyBudgetUsd),
    budgetAlertRatio: String(agent.budgetAlertRatio),
    timeoutMs: agent.timeoutMs,
    runtimeEnvironmentId: agent.runtimeEnvironmentId,
    memoryPolicy: definition.memoryPolicy,
    hooksEnabled: definition.hooks.enabled,
    hooksConfig: definition.hooks.config,
  };
}

async function resolveAgentVersionSnapshot(
  db: Database,
  run: {
    agentId: string;
    agentVersion: number | null;
    definitionSnapshot: AgentDefinition | null;
  },
  options: { requireVersion?: boolean; logger?: Logger } = {},
): Promise<AgentDefinition | null> {
  if (run.definitionSnapshot !== null) return run.definitionSnapshot;
  if (run.agentVersion === null) return null;
  const version = await repo.agentVersions.getAgentVersion(db, run.agentId, run.agentVersion);
  if (!version) {
    if (options.requireVersion) {
      throw new Error(`agent ${run.agentId} version ${run.agentVersion} not found`);
    }
    return null;
  }
  if (version.definition === null) {
    options.logger?.warn(
      { agentVersion: run.agentVersion },
      'legacy agent version has no definition snapshot',
    );
  }
  return version.definition;
}

export async function resolveAgentExecutionConfig(
  db: Database,
  run: {
    agentId: string;
    agentVersion: number | null;
    definitionSnapshot: AgentDefinition | null;
    model?: string | null;
  },
  options: { requireVersion?: boolean; logger?: Logger } = {},
): Promise<{
  agent: AgentRow;
  definition: AgentDefinition | null;
  effectiveAgent: AgentRow;
}> {
  const [agent] = await db
    .select()
    .from(schema.agents)
    .where(eq(schema.agents.id, run.agentId))
    .limit(1);
  if (!agent) throw new Error(`agent ${run.agentId} not found`);
  const definition = await resolveAgentVersionSnapshot(db, run, options);
  const baseAgent = definition === null ? agent : applyAgentDefinition(definition);
  const effectiveAgent =
    definition === null && run.model ? { ...baseAgent, model: run.model } : baseAgent;
  return { agent, definition, effectiveAgent };
}
