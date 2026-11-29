import { fail, notFound } from '@agentport/core';
import { repo as allRepo, type Database } from '@agentport/db';
import type { AgentDefinition } from '@agentport/shared';
import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { loadOrNotFound } from '../../http/route-helpers.js';
import { authorizeAgent } from './access.js';
import {
  agentDetail,
  authorizeBoundResources,
  validateRuntimeEnvironment,
  validateSubAgents,
} from './use-cases.js';
import { unsupportedAllowedTool } from './write.js';

export const repo = allRepo.agents;

export function invalid(message: string): never {
  return fail('INVALID_INPUT', message);
}

export function auditAgent(
  context: RequestContext,
  action: string,
  target: string,
  input?: unknown,
) {
  return allRepo.audit.writeAudit(context.db, context.log, {
    actor: requireUser(context).businessId,
    action,
    target,
    ...(input === undefined ? {} : { input }),
    status: 'ok',
    requestId: context.requestId,
  });
}

export function toSummary(
  row: allRepo.agents.AgentRow,
  serverIds?: string[],
  extras: { isFavorite?: boolean; lastUsedAt?: string | null } = {},
) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    isDefault: row.isDefault,
    createdBy: row.createdBy,
    ownerBusinessId: row.ownerBusinessId,
    slug: row.slug,
    role: row.role,
    model: row.model,
    uiFormat: row.uiFormat,
    parentId: row.parentId,
    visibility: row.visibility,
    tags: row.tags,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    isFavorite: extras.isFavorite ?? false,
    lastUsedAt: extras.lastUsedAt ?? null,
    createdAt: row.createdAt.toISOString(),
    ...(serverIds === undefined ? {} : { serverIds }),
  };
}

export function toListSummary(
  row: Awaited<ReturnType<typeof repo.listAgentReference>>['items'][number],
) {
  return toSummary(row, row.serverIds ?? undefined, {
    isFavorite: row.isFavorite,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  });
}

export async function agentView(
  context: RequestContext,
  row: allRepo.agents.AgentRow,
  canReadConfig: boolean,
) {
  return canReadConfig
    ? { kind: 'detail' as const, agent: await agentDetail(context.db, row) }
    : { kind: 'summary' as const, agent: toSummary(row) };
}

export type AgentTx = Parameters<Parameters<Database['transaction']>[0]>[0];

export async function withDraftVersion<T>(
  context: RequestContext,
  agentId: string,
  action: string,
  fn: (tx: AgentTx) => Promise<T | null | false>,
  options: {
    auditInput?: (result: T) => unknown;
    onMissing?: () => never;
  } = {},
): Promise<T> {
  const result = await allRepo.agentVersions.retryOnVersionConflict(() =>
    context.db.transaction(async (tx) => {
      const value = await fn(tx);
      if (value === null || value === false) return value;
      await allRepo.agentDefinitions.recordDraftVersionTx(tx, agentId, null);
      return value;
    }),
  );
  if (result === null || result === false) {
    if (options.onMissing) options.onMissing();
    return notFound('agent');
  }
  await auditAgent(
    context,
    action,
    agentId,
    options.auditInput ? options.auditInput(result) : undefined,
  );
  return result;
}

export async function authorizeSubAgentBindings(
  context: RequestContext,
  subAgentIds: string[],
): Promise<void> {
  for (const id of subAgentIds) {
    const child = await repo.getAgent(context.db, id);
    if (!child) continue;
    await authorizeAgent(context, child, 'agents.bindings.manage');
  }
}

export async function validateSubAgentList(
  context: RequestContext,
  selfId: string | null,
  parentId: string | null,
  subAgentIds: string[],
): Promise<void> {
  if (parentId !== null && subAgentIds.length > 0) {
    invalid('a sub-agent cannot have its own sub-agents');
  }
  const subAgentError = await validateSubAgents(context.db, selfId, subAgentIds);
  if (subAgentError) invalid(subAgentError);
  await authorizeSubAgentBindings(context, subAgentIds);
}

export async function validateDefinition(
  context: RequestContext,
  current: allRepo.agents.AgentRow,
  definition: AgentDefinition,
): Promise<void> {
  const { agent } = definition;
  const envError = await validateRuntimeEnvironment(context.db, agent.runtimeEnvironmentId);
  if (envError) invalid(envError);
  const toolError = unsupportedAllowedTool(agent.allowedTools);
  if (toolError) invalid(toolError);
  await validateSubAgentList(context, current.id, current.parentId, agent.subAgentIds);
  await allRepo.agentDefinitions.assertDefinitionResources(context.db, definition);
}

export function authorizeDefinitionResources(
  context: RequestContext,
  resources: AgentDefinition['resources'],
) {
  return authorizeBoundResources(context, {
    serverIds: resources.servers.map((server) => server.id),
    skillIds: resources.skills.map((skill) => skill.id),
    pluginIds: resources.plugins.map((plugin) => plugin.id),
    runtimeEnvironmentId: resources.runtimeEnvironment?.id,
  });
}

export function requireLoadedAgent(
  row: allRepo.agents.AgentRow | null | undefined,
): allRepo.agents.AgentRow {
  return loadOrNotFound(row, 'agent');
}
