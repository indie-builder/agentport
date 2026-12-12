import { fail, notFound } from '@agentport/core';
import { type Database, plugins as pluginsTable, repo as allRepo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';

import {
  agentAccess,
  authorizeResourceAccess,
  getCachedUserAccess,
  hasPermission,
  requireUser,
  resourceAccessFilter,
} from '../../http/access.js';
import { auditedMutation, domainAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { AppError } from '../../http/errors.js';
import { requireFound } from '../../http/orpc.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import { toAgentConfigValues } from './write.js';

const repo = allRepo.agents;
export const auditAgent = domainAudit('agent');
export const agentConflict = {
  unique: '该 slug 已被其他智能体占用，请换一个',
  reference: { code: 'INVALID_REFERENCE' as const, message: '引用的 MCP Server、技能或插件不存在，请刷新后重新选择' },
};
const BINDING_META = {
  server: ['servers.read', '连接器不存在，可能已被删除；请刷新后重新选择'],
  skill: ['skills.read', '技能不存在，可能已被删除；请刷新后重新选择'],
  plugin: ['plugins.read', '插件不存在，可能已被删除；请刷新后重新选择'],
  runtime_environment: ['runtime_environments.read', '运行环境不存在，可能已被删除；请刷新后重新选择'],
} as const;
const authRead = (
  c: Ctx,
  p: S.PermissionId,
  kind: S.ResourceKind,
  r: { id: string; ownerBusinessId: string | null },
  msg: string,
) => authorizeResourceAccess(c, p, { kind, resourceId: r.id, ownerBusinessId: r.ownerBusinessId, level: 'read' }, msg);

export async function authorizeBoundResources(
  c: Ctx,
  b: {
    serverIds?: readonly string[] | undefined;
    skillIds?: readonly string[] | undefined;
    pluginIds?: readonly string[] | undefined;
    runtimeEnvironmentId?: string | null | undefined;
  },
): Promise<void> {
  const uniqServers = [...new Set(b.serverIds ?? [])];
  if (uniqServers.length) {
    const [, msg] = BINDING_META.server;
    const { servers: sT } = schema;
    const rows = await c.db
      .select({ id: sT.id, kind: sT.kind, config: sT.config, ownerBusinessId: sT.ownerBusinessId })
      .from(sT)
      .where(inArray(sT.id, uniqServers));
    if (rows.length !== uniqServers.length) fail('INVALID_REFERENCE', msg);
    for (const r of rows) {
      if (r.kind === 'data_domain' || r.kind === 'knowledge') {
        const isDd = r.kind === 'data_domain';
        const refId = r.config[isDd ? 'dataDomainId' : 'knowledgeBaseId'];
        const target =
          typeof refId === 'string' && refId
            ? await (isDd ? allRepo.platform.getDataDomain(c.db, refId) : allRepo.knowledge.getBase(c.db, refId))
            : null;
        if (!target) fail('INVALID_REFERENCE', msg);
        await authRead(
          c,
          isDd ? 'data_domains.read' : 'knowledge.read',
          isDd ? 'data_domain' : 'knowledge_base',
          target,
          msg,
        );
      } else await authRead(c, 'servers.read', 'server', r, msg);
    }
  }
  for (const [kind, ids] of [
    ['skill', b.skillIds ?? []],
    ['plugin', b.pluginIds ?? []],
    ['runtime_environment', b.runtimeEnvironmentId ? [b.runtimeEnvironmentId] : []],
  ] as const) {
    const uniq = [...new Set(ids)];
    if (!uniq.length) continue;
    const [perm, msg] = BINDING_META[kind];
    const rows = await repo.getResourceOwners(c.db, kind, uniq);
    if (rows.length !== uniq.length) fail(kind === 'runtime_environment' ? 'INVALID_INPUT' : 'INVALID_REFERENCE', msg);
    for (const r of rows) await authRead(c, perm, kind, r, msg);
    if (kind === 'skill' && (await repo.getPublishedSkillIds(c.db, uniq)).size !== uniq.length)
      fail('INVALID_INPUT', '技能不可用或未发布，请刷新后重新选择');
  }
}

export const toWrite = (
  input: Omit<S.AgentInput, 'serverIds' | 'skillIds' | 'subAgentIds' | 'pluginBindings'>,
  ownerBusinessId: string,
): allRepo.agents.AgentWrite => ({
  slug: input.slug,
  ...toAgentConfigValues(input),
  createdBy: ownerBusinessId,
  ownerBusinessId,
});

export async function validateSubAgents(db: Database, selfId: string | null, ids: string[]) {
  if (new Set(ids).size !== ids.length) return S.SUB_AGENT_DUPLICATE_MESSAGE;
  if (selfId !== null && ids.includes(selfId)) return S.SUB_AGENT_SELF_MESSAGE;
  const rows = await repo.getAgentsByIds(db, ids);
  if (rows.length !== ids.length) return S.SUB_AGENT_MISSING_MESSAGE;
  const rIds = rows.map((r) => r.id);
  const [nested, bindings, wfIds] = await Promise.all([
    repo.listAgentSubAgentIds(db, rIds),
    allRepo.servers.listAgentPluginBindingInputs(db, rIds),
    repo.listAgentIdsWithWorkflows(db, rIds),
  ]);
  for (const r of rows) {
    if (r.parentId !== null && r.parentId !== selfId) return `「${r.name}」已经是其他智能体的子智能体；只支持一层委派`;
    if ((nested.get(r.id) ?? []).length > 0)
      return `「${r.name}」自己还有子智能体；只支持一层委派，请先解除它的子智能体`;
    if ((bindings.get(r.id) ?? []).length > 0)
      return `「${r.name}」绑定了插件；插件只在会话级加载，请先解除它的插件绑定`;
    if (wfIds.has(r.id)) return `「${r.name}」已有工作流；工作流是 project 级能力，请先删除它的工作流再设为子智能体`;
  }
  return undefined;
}

export async function validateRuntimeEnvironment(db: Database, id: string | null) {
  if (id === null) return undefined;
  const env = await allRepo.platform.getRuntimeEnvironment(db, id);
  if (!env) return '选中的运行环境不存在，可能已被删除；请刷新后重新选择';
  if ((await allRepo.platform.resolveOnlineRuntimeEnvironment(db, id)) === null)
    return `「${env.name}」还没有可用的线上版本；请先完成构建并发布后再绑定`;
  return undefined;
}

export async function agentDetail(db: Database, row: allRepo.agents.AgentRow): Promise<S.Agent> {
  const [sIds, skIds, subIds, pBinds, latest] = await Promise.all([
    repo.getAgentServerIds(db, row.id),
    repo.getAgentSkillIds(db, row.id),
    repo.getAgentSubAgentIds(db, row.id),
    allRepo.servers.listAgentPluginBindingInputs(db, [row.id]),
    repo.latestAgentVersion(db, row.id),
  ]);
  return {
    ...repo.toAgent(row, sIds, skIds, subIds, pBinds.get(row.id) ?? []),
    hasDraft: latest !== null && (row.publishedVersion === null || latest > row.publishedVersion),
  };
}

function toVersionDefinition(def: S.AgentDefinition): S.AgentDefinition {
  const mask = (v: unknown) => (typeof v === 'string' ? S.maskUrlCredentials(v) : '');
  const cfg = (kind: string, c: Record<string, unknown>): Record<string, unknown> =>
    kind === 'stdio'
      ? { command: c.command ?? '', args: c.args ?? [] }
      : kind === 'http'
        ? { url: mask(c.url) }
        : kind === 'generated'
          ? { baseUrl: mask(c.baseUrl) }
          : kind === 'knowledge'
            ? { knowledgeBaseId: c.knowledgeBaseId ?? '' }
            : kind === 'data_domain'
              ? { dataDomainId: c.dataDomainId ?? '' }
              : {};
  return {
    ...def,
    resources: {
      ...def.resources,
      servers: def.resources.servers.map(({ secretsEncrypted: _, config, ...r }) => ({
        ...r,
        config: cfg(r.kind, config),
      })),
    },
  };
}

export async function transferAgent(c: Ctx, row: allRepo.agents.AgentRow, ownerId: string) {
  const target = await allRepo.access.getIdentity(c.db, ownerId);
  if (!target?.accountActive) return fail('INVALID_INPUT', '新负责人必须是已登记且未停用的账户');
  const { grants } = await getCachedUserAccess(c.db, ownerId);
  if (!grants.some((g) => g.permissionId === 'agents.create' && (g.scope === 'own_data' || g.scope === 'platform')))
    return fail('INVALID_INPUT', '新负责人需要具备「创建专家」权限');
  if (!(await allRepo.access.transferAgent(c.db, row.id, ownerId))) return notFound('agent');
  await auditAgent(c, 'transferred', row.id, ownerId);
  return agentDetail(c.db, requireFound(await repo.getAgent(c.db, row.id), 'agent'));
}

const runRollback = (c: Ctx, version: number, run: () => Promise<allRepo.agents.AgentRow | null>) =>
  auditedMutation(
    c,
    { domain: 'agent', action: 'rolled_back', target: (r) => r.id, input: { version }, conflict: agentConflict },
    async () => requireFound(await run(), 'agent'),
  );

export function restoreAgentVersion(
  c: Ctx,
  cur: allRepo.agents.AgentRow,
  target: { version: number; snapshot: S.Agent },
) {
  const s = target.snapshot;
  const write: Partial<allRepo.agents.AgentWrite> = {
    slug: cur.slug,
    ...toAgentConfigValues({
      ...s,
      role: S.AGENT_ROLES.some((r) => r === s.role) ? s.role : cur.role,
      uiFormat: s.uiFormat ?? 'markdown',
      runtimeEnvironmentId: s.runtimeEnvironmentId ?? null,
      monthlyBudgetUsd:
        'monthlyBudgetUsd' in s
          ? s.monthlyBudgetUsd
          : cur.monthlyBudgetUsd === null
            ? null
            : Number(cur.monthlyBudgetUsd),
      budgetAlertRatio: 'budgetAlertRatio' in s ? s.budgetAlertRatio : Number(cur.budgetAlertRatio),
    }),
    enabled: true,
  };
  return runRollback(c, target.version, () =>
    repo.retryOnVersionConflict(() =>
      c.db.transaction(async (tx) => {
        const pb = (s as { pluginBindings?: S.Agent['pluginBindings'] }).pluginBindings;
        const up = await repo.updateAgentTx(
          tx,
          cur.id,
          write,
          s.serverIds,
          s.skillIds,
          `rollback to v${target.version}`,
          s.subAgentIds,
          undefined,
          pb,
        );
        return up ? repo.markLatestPublishedTx(tx, cur.id) : null;
      }),
    ),
  );
}

export const publishAgentDefinitionRollback = (
  c: Ctx,
  cur: allRepo.agents.AgentRow,
  t: { version: number; definition: S.AgentDefinition },
) => runRollback(c, t.version, () => repo.publishDefinition(c.db, cur.id, t.definition, `rollback to v${t.version}`));

export async function loadAgentBindingOptions(c: Ctx) {
  if (!hasPermission(c, 'agents.bindings.manage')) throw new AppError('FORBIDDEN', '没有管理专家资源绑定的权限');
  const rw = allRepo.access.resourceScopeWhere;
  const { dataDomains: ddT, knowledgeBases: kbT, servers: sT, skills: skT, runtimeEnvironments: eT } = schema;
  const sCols = { id: sT.id, name: sT.name, kind: sT.kind };
  const opt = async <T>(p: S.PermissionId, kind: S.ResourceKind, run: (a: S.ResourceAccessFilter) => Promise<T[]>) =>
    hasPermission(c, p) ? run(await resourceAccessFilter(c, p, kind, 'read')) : ([] as T[]);
  const [plainServers, ddServers, kbServers, skills, plugins, envs] = await Promise.all([
    opt('servers.read', 'server', (a) =>
      c.db
        .select(sCols)
        .from(sT)
        .where(and(notInArray(sT.kind, ['knowledge', 'data_domain']), rw(a, sT.id, sT.ownerBusinessId)))
        .orderBy(sT.name),
    ),
    opt('data_domains.read', 'data_domain', (a) =>
      c.db
        .select(sCols)
        .from(sT)
        .innerJoin(ddT, sql`${sT.config}->>'dataDomainId' = ${ddT.id}`)
        .where(and(eq(sT.kind, 'data_domain'), rw(a, ddT.id, ddT.ownerBusinessId)))
        .orderBy(sT.name),
    ),
    opt('knowledge.read', 'knowledge_base', (a) =>
      c.db
        .select(sCols)
        .from(sT)
        .innerJoin(kbT, sql`${sT.config}->>'knowledgeBaseId' = ${kbT.id}`)
        .where(and(eq(sT.kind, 'knowledge'), rw(a, kbT.id, kbT.ownerBusinessId)))
        .orderBy(sT.name),
    ),
    opt('skills.read', 'skill', (a) =>
      c.db
        .select({ id: skT.id, slug: skT.slug, name: skT.name, description: skT.description })
        .from(skT)
        .where(and(rw(a, skT.id, skT.ownerBusinessId), eq(skT.status, 'published')))
        .orderBy(skT.name),
    ),
    opt('plugins.read', 'plugin', (a) =>
      c.db
        .select({ id: pluginsTable.id, slug: pluginsTable.slug, name: pluginsTable.name })
        .from(pluginsTable)
        .where(rw(a, pluginsTable.id, pluginsTable.ownerBusinessId))
        .orderBy(pluginsTable.name),
    ),
    opt('runtime_environments.read', 'runtime_environment', (a) =>
      c.db
        .select({ id: eT.id, name: eT.name, onlineVersionId: eT.onlineVersionId })
        .from(eT)
        .where(rw(a, eT.id, eT.ownerBusinessId))
        .orderBy(eT.name),
    ),
  ]);
  return {
    servers: [...plainServers, ...ddServers, ...kbServers].sort((a, b) => a.name.localeCompare(b.name)),
    skills,
    plugins,
    runtimeEnvironments: envs.map(({ id, name, onlineVersionId }) => ({
      id,
      name,
      hasOnlineVersion: onlineVersionId !== null,
    })),
  };
}

export async function startAgentTrial(
  c: Ctx,
  cur: allRepo.agents.AgentRow,
  definition: S.AgentDefinition,
  submitted: string,
) {
  const { businessId } = requireUser(c);
  await requireRunQueueCapacity();
  const policy = await enforceContentPolicy({
    db: c.db,
    log: c.log,
    requestId: c.requestId,
    actor: businessId,
    anthropicBaseUrl: c.config.ANTHROPIC_BASE_URL,
    agentId: cur.id,
    origin: 'trial',
    sourceKind: 'run_prompt',
    sourceId: c.requestId,
    texts: [submitted],
    payload: ([text]) => ({ data: text, binding: { prompt: submitted } }),
  });
  const prompt = policy.payload;
  const { run, conversationId } = await allRepo.chat.admitChatRun(c.db, {
    agentId: cur.id,
    message: prompt,
    title: `试跑: ${prompt.slice(0, 60)}`,
    trigger: 'chat',
    subject: { kind: 'user', businessId },
    ...(cur.publishedVersion !== null && { agentVersion: cur.publishedVersion }),
    definitionSnapshot: definition,
    allowDisabled: true,
    ...(policy.eventId !== null && { policyEventId: policy.eventId }),
    ...(policy.approvalId !== null && { consumePolicyApprovalId: policy.approvalId }),
  });
  await enqueueRunOrRollback(
    c,
    { runId: run.id, agentId: cur.id, conversationId, prompt, requestId: c.requestId },
    { cleanupMessage: 'trial enqueue failure cleanup failed' },
  );
  await auditAgent(c, 'trial.started', cur.id, { runId: run.id, conversationId });
  return { runId: run.id, conversationId };
}

const DEF_PERMS = [
  'agents.config.read',
  'agents.rules.read',
  'agents.styles.read',
  'agents.workflows.read',
  'agents.hooks.read',
  'agents.memory.read',
] as const;
export const defResources = (d: S.AgentDefinition) => ({
  serverIds: d.resources.servers.map((s) => s.id),
  skillIds: d.resources.skills.map((s) => s.id),
  pluginIds: d.resources.plugins.map((p) => p.id),
  runtimeEnvironmentId: d.resources.runtimeEnvironment?.id,
});

export async function getAgentVersionDetail(c: Ctx, cur: allRepo.agents.AgentRow, version: number, missingMsg: string) {
  const row = await repo.getAgentVersion(c.db, cur.id, version);
  if (!row) return fail('NOT_FOUND', missingMsg);
  const allowed = row.definition === null ? null : new Set((await agentAccess(c, cur.id)).permissionIds);
  let state: 'available' | 'forbidden' | 'legacy' =
    row.definition === null
      ? 'legacy'
      : allowed && DEF_PERMS.every((id) => allowed.has(id))
        ? 'available'
        : 'forbidden';
  if (state === 'available' && row.definition) {
    try {
      await authorizeBoundResources(c, defResources(row.definition));
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      state = 'forbidden';
    }
  }
  return {
    version: row.version,
    snapshot: { ...row.snapshot, isDefault: cur.isDefault },
    definition: state === 'available' && row.definition ? toVersionDefinition(row.definition) : null,
    definitionState: state,
    createdAt: row.createdAt,
  };
}
