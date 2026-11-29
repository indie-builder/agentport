import { fail, notFound } from '@agentport/core';
import { repo as allRepo, type Database } from '@agentport/db';
import type { Agent, AgentDefinition, AgentInput } from '@agentport/shared';
import {
  AGENT_ROLES,
  maskUrlCredentials,
  SUB_AGENT_DUPLICATE_MESSAGE,
  SUB_AGENT_MISSING_MESSAGE,
  SUB_AGENT_SELF_MESSAGE,
} from '@agentport/shared';
import type { Logger } from 'pino';
import { authorizeResourceAccess } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';
import { importAgentPackage, type parseAgentPackage } from './package.js';
import { toAgentConfigValues } from './write.js';

const repo = allRepo.agents;

const BINDING_RESOURCES = {
  server: { permissionId: 'servers.read', message: '连接器不存在，可能已被删除；请刷新后重新选择' },
  skill: { permissionId: 'skills.read', message: '技能不存在，可能已被删除；请刷新后重新选择' },
  plugin: { permissionId: 'plugins.read', message: '插件不存在，可能已被删除；请刷新后重新选择' },
  runtime_environment: {
    permissionId: 'runtime_environments.read',
    message: '运行环境不存在，可能已被删除；请刷新后重新选择',
  },
} as const;

export const agentSlugConflictMessage = '该 slug 已被其他智能体占用，请换一个';
export const agentReferenceConflict = {
  code: 'INVALID_REFERENCE',
  message: '引用的 MCP Server、技能或插件不存在，请刷新后重新选择',
} as const;

type AgentWriteDependencies = {
  db: Database;
  log: Logger;
  actor: string;
  requestId: string;
};

function auditWrite(deps: AgentWriteDependencies, action: string, target: string, input?: unknown) {
  return allRepo.audit.writeAudit(deps.db, deps.log, {
    actor: deps.actor,
    action,
    target,
    ...(input === undefined ? {} : { input }),
    status: 'ok',
    requestId: deps.requestId,
  });
}

export async function authorizeBoundResources(
  context: RequestContext,
  bindings: {
    serverIds?: readonly string[] | undefined;
    skillIds?: readonly string[] | undefined;
    pluginIds?: readonly string[] | undefined;
    runtimeEnvironmentId?: string | null | undefined;
  },
): Promise<void> {
  const resources = [
    ['server', bindings.serverIds ?? []],
    ['skill', bindings.skillIds ?? []],
    ['plugin', bindings.pluginIds ?? []],
    [
      'runtime_environment',
      bindings.runtimeEnvironmentId == null ? [] : [bindings.runtimeEnvironmentId],
    ],
  ] as const;
  for (const [kind, ids] of resources) {
    const unique = [...new Set(ids)];
    if (unique.length === 0) continue;
    const { permissionId, message } = BINDING_RESOURCES[kind];
    const rows = await repo.getResourceOwners(context.db, kind, unique);
    if (rows.length !== unique.length) {
      fail(kind === 'runtime_environment' ? 'INVALID_INPUT' : 'INVALID_REFERENCE', message);
    }
    for (const row of rows) {
      await authorizeResourceAccess(
        context,
        permissionId,
        { kind, resourceId: row.id, ownerBusinessId: row.ownerBusinessId, level: 'read' },
        message,
      );
    }
    if (kind === 'skill') {
      const published = await repo.getPublishedSkillIds(context.db, unique);
      if (published.size !== unique.length) {
        fail('INVALID_INPUT', '技能不可用或未发布，请刷新后重新选择');
      }
    }
  }
}

export function toWrite(
  input: Omit<AgentInput, 'serverIds' | 'skillIds' | 'subAgentIds' | 'pluginBindings'>,
  ownerBusinessId: string,
): allRepo.agents.AgentWrite {
  return {
    slug: input.slug,
    ...toAgentConfigValues(input),
    createdBy: ownerBusinessId,
    ownerBusinessId,
  };
}

export async function validateSubAgents(
  db: Database,
  selfId: string | null,
  subAgentIds: string[],
): Promise<string | undefined> {
  if (new Set(subAgentIds).size !== subAgentIds.length) return SUB_AGENT_DUPLICATE_MESSAGE;
  if (selfId !== null && subAgentIds.includes(selfId)) return SUB_AGENT_SELF_MESSAGE;
  const rows = await repo.getAgentsByIds(db, subAgentIds);
  if (rows.length !== subAgentIds.length) return SUB_AGENT_MISSING_MESSAGE;
  const ids = rows.map((row) => row.id);
  const [nested, bindings, workflowAgentIds] = await Promise.all([
    repo.listAgentSubAgentIds(db, ids),
    allRepo.plugins.listAgentPluginBindingInputs(db, ids),
    allRepo.workflows.listAgentIdsWithWorkflows(db, ids),
  ]);
  for (const row of rows) {
    if (row.parentId !== null && row.parentId !== selfId) {
      return `「${row.name}」已经是其他智能体的子智能体；只支持一层委派`;
    }
    if ((nested.get(row.id) ?? []).length > 0) {
      return `「${row.name}」自己还有子智能体；只支持一层委派，请先解除它的子智能体`;
    }
    if ((bindings.get(row.id) ?? []).length > 0) {
      return `「${row.name}」绑定了插件；插件只在会话级加载，请先解除它的插件绑定`;
    }
    if (workflowAgentIds.has(row.id)) {
      return `「${row.name}」已有工作流；工作流是 project 级能力，请先删除它的工作流再设为子智能体`;
    }
  }
  return undefined;
}

export async function validateRuntimeEnvironment(
  db: Database,
  id: string | null,
): Promise<string | undefined> {
  if (id === null) return undefined;
  const env = await allRepo.runtimeEnvironments.getRuntimeEnvironment(db, id);
  if (!env) return '选中的运行环境不存在，可能已被删除；请刷新后重新选择';
  if ((await allRepo.runtimeEnvironments.resolveOnlineRuntimeEnvironment(db, id)) === null) {
    return `「${env.name}」还没有可用的线上版本；请先完成构建并发布后再绑定`;
  }
  return undefined;
}

export async function createAgent(deps: AgentWriteDependencies, input: AgentInput) {
  const { serverIds, skillIds, subAgentIds, pluginBindings, ...rest } = input;
  try {
    const row = await repo.createAgent(
      deps.db,
      toWrite(rest, deps.actor),
      serverIds,
      skillIds,
      subAgentIds,
      pluginBindings,
    );
    await auditWrite(deps, 'agent.created', row.id, input);
    return repo.toAgent(row, serverIds, skillIds, subAgentIds, pluginBindings);
  } catch (error) {
    rethrowConflict(error, agentSlugConflictMessage, agentReferenceConflict);
  }
}

export async function agentDetail(db: Database, row: allRepo.agents.AgentRow): Promise<Agent> {
  const [serverIds, skillIds, subAgentIds, pluginBindings, latest] = await Promise.all([
    repo.getAgentServerIds(db, row.id),
    repo.getAgentSkillIds(db, row.id),
    repo.getAgentSubAgentIds(db, row.id),
    allRepo.plugins.listAgentPluginBindingInputs(db, [row.id]),
    allRepo.agentVersions.latestAgentVersion(db, row.id),
  ]);
  return {
    ...repo.toAgent(row, serverIds, skillIds, subAgentIds, pluginBindings.get(row.id) ?? []),
    hasDraft: latest !== null && (row.publishedVersion === null || latest > row.publishedVersion),
  };
}

export function toVersionDefinition(definition: AgentDefinition): AgentDefinition {
  const mask = (value: unknown) => (typeof value === 'string' ? maskUrlCredentials(value) : '');
  return {
    ...definition,
    resources: {
      ...definition.resources,
      servers: definition.resources.servers.map(({ secretsEncrypted: _, config, ...rest }) => {
        const byKind: Record<string, Record<string, unknown>> = {
          stdio: { command: config.command ?? '', args: config.args ?? [] },
          http: { url: mask(config.url) },
          generated: { baseUrl: mask(config.baseUrl) },
          knowledge: { knowledgeBaseId: config.knowledgeBaseId ?? '' },
          data_domain: { dataDomainId: config.dataDomainId ?? '' },
        };
        return { ...rest, config: byKind[rest.kind] ?? {} };
      }),
    },
  };
}

function snapshotToWrite(
  snapshot: Agent,
  current: allRepo.agents.AgentRow,
): Partial<allRepo.agents.AgentWrite> {
  return {
    slug: current.slug,
    ...toAgentConfigValues({
      ...snapshot,
      role: AGENT_ROLES.some((role) => role === snapshot.role) ? snapshot.role : current.role,
      uiFormat: snapshot.uiFormat ?? 'markdown',
      runtimeEnvironmentId: snapshot.runtimeEnvironmentId ?? null,
      monthlyBudgetUsd:
        'monthlyBudgetUsd' in snapshot
          ? snapshot.monthlyBudgetUsd
          : current.monthlyBudgetUsd === null
            ? null
            : Number(current.monthlyBudgetUsd),
      budgetAlertRatio:
        'budgetAlertRatio' in snapshot
          ? snapshot.budgetAlertRatio
          : Number(current.budgetAlertRatio),
    }),
  };
}

export async function importAgent(
  deps: AgentWriteDependencies,
  parsed: ReturnType<typeof parseAgentPackage>,
  options: Parameters<typeof importAgentPackage>[2],
  authorization?: Parameters<typeof importAgentPackage>[3],
) {
  const { counts, ...response } = await importAgentPackage(deps.db, parsed, options, authorization);
  await auditWrite(deps, 'agent.imported', response.agent.id, {
    slug: response.agent.slug,
    servers: { created: response.createdServers.length, reused: response.reusedServers.length },
    skills: response.createdSkills.length,
    files: counts.files,
    workflows: counts.workflows,
    rules: counts.rules,
    outputStyles: counts.outputStyles,
    hookFiles: counts.hookFiles,
    subAgents: response.createdSubAgents.length,
  });
  return response;
}

export async function transferAgent(
  deps: AgentWriteDependencies,
  row: allRepo.agents.AgentRow,
  ownerBusinessId: string,
) {
  const target = await allRepo.accounts.getIdentity(deps.db, ownerBusinessId);
  if (!target?.accountActive) {
    return fail('INVALID_INPUT', '新负责人必须是已登记且未停用的账户');
  }
  const targetAccess = await allRepo.access.getUserAccess(deps.db, ownerBusinessId);
  const canCreate = targetAccess.grants.some(
    (grant) =>
      grant.permissionId === 'agents.create' &&
      (grant.scope === 'own_data' || grant.scope === 'platform'),
  );
  if (!canCreate) {
    return fail('INVALID_INPUT', '新负责人需要具备「创建专家」权限');
  }
  if (!(await allRepo.access.transferAgent(deps.db, row.id, ownerBusinessId))) {
    return notFound('agent');
  }
  await auditWrite(deps, 'agent.transferred', row.id, ownerBusinessId);
  const updated = await repo.getAgent(deps.db, row.id);
  return updated ? agentDetail(deps.db, updated) : notFound('agent');
}

export async function restoreAgentVersion(
  deps: AgentWriteDependencies,
  current: allRepo.agents.AgentRow,
  target: { version: number; snapshot: Agent },
) {
  const snapshot = target.snapshot;
  try {
    const row = await allRepo.agentVersions.retryOnVersionConflict(() =>
      deps.db.transaction(async (tx) => {
        const updated = await allRepo.agents.updateAgentTx(
          tx,
          current.id,
          { ...snapshotToWrite(snapshot, current), enabled: true },
          snapshot.serverIds,
          snapshot.skillIds,
          `rollback to v${target.version}`,
          snapshot.subAgentIds,
          undefined,
          (snapshot as { pluginBindings?: Agent['pluginBindings'] }).pluginBindings,
        );
        return updated ? allRepo.agentDefinitions.markLatestPublishedTx(tx, current.id) : null;
      }),
    );
    if (!row) return notFound('agent');
    await auditWrite(deps, 'agent.rolled_back', row.id, { version: target.version });
    return row;
  } catch (err) {
    rethrowConflict(err, agentSlugConflictMessage, agentReferenceConflict);
  }
}
