import { fail, notFound } from '@agentport/core';
import { type Database, plugins as pluginsTable, repo as allRepo, schema } from '@agentport/db';
import type { Agent, AgentDefinition, AgentInput, PermissionId, ResourceKind } from '@agentport/shared';
import {
  AGENT_ROLES,
  maskUrlCredentials,
  SUB_AGENT_DUPLICATE_MESSAGE,
  SUB_AGENT_MISSING_MESSAGE,
  SUB_AGENT_SELF_MESSAGE,
} from '@agentport/shared';
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';

import {
  agentAccess,
  authorizeResourceAccess,
  hasPermission,
  requireUser,
  resourceAccessFilter,
} from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';
import { AppError, rethrowConflict } from '../../http/errors.js';
import { requireFound } from '../../http/orpc.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import { toAgentConfigValues } from './write.js';

const repo = allRepo.agents;
export const auditAgent = domainAudit('agent');
export const agentSlugConflictMessage = '该 slug 已被其他智能体占用，请换一个';
export const agentReferenceConflict = {
  code: 'INVALID_REFERENCE',
  message: '引用的 MCP Server、技能或插件不存在，请刷新后重新选择',
} as const;

const BINDING_META = {
  server: ['servers.read', '连接器不存在，可能已被删除；请刷新后重新选择'],
  skill: ['skills.read', '技能不存在，可能已被删除；请刷新后重新选择'],
  plugin: ['plugins.read', '插件不存在，可能已被删除；请刷新后重新选择'],
  runtime_environment: ['runtime_environments.read', '运行环境不存在，可能已被删除；请刷新后重新选择'],
} as const;

export async function authorizeBoundResources(
  ctx: RequestContext,
  b: {
    serverIds?: readonly string[] | undefined;
    skillIds?: readonly string[] | undefined;
    pluginIds?: readonly string[] | undefined;
    runtimeEnvironmentId?: string | null | undefined;
  },
): Promise<void> {
  const uniqServers = [...new Set(b.serverIds ?? [])];
  if (uniqServers.length) {
    const [, serverMsg] = BINDING_META.server;
    const rows = await ctx.db
      .select({
        id: schema.servers.id,
        kind: schema.servers.kind,
        config: schema.servers.config,
        ownerBusinessId: schema.servers.ownerBusinessId,
      })
      .from(schema.servers)
      .where(inArray(schema.servers.id, uniqServers));
    if (rows.length !== uniqServers.length) fail('INVALID_REFERENCE', serverMsg);
    for (const r of rows) {
      if (r.kind === 'data_domain') {
        const domId = typeof r.config.dataDomainId === 'string' ? r.config.dataDomainId : '';
        const dom = domId ? await allRepo.platform.getDataDomain(ctx.db, domId) : null;
        if (!dom) fail('INVALID_REFERENCE', serverMsg);
        await authorizeResourceAccess(
          ctx,
          'data_domains.read',
          { kind: 'data_domain', resourceId: dom.id, ownerBusinessId: dom.ownerBusinessId, level: 'read' },
          serverMsg,
        );
      } else if (r.kind === 'knowledge') {
        const kbId = typeof r.config.knowledgeBaseId === 'string' ? r.config.knowledgeBaseId : '';
        const kb = kbId ? await allRepo.knowledge.getBase(ctx.db, kbId) : null;
        if (!kb) fail('INVALID_REFERENCE', serverMsg);
        await authorizeResourceAccess(
          ctx,
          'knowledge.read',
          { kind: 'knowledge_base', resourceId: kb.id, ownerBusinessId: kb.ownerBusinessId, level: 'read' },
          serverMsg,
        );
      } else {
        await authorizeResourceAccess(
          ctx,
          'servers.read',
          { kind: 'server', resourceId: r.id, ownerBusinessId: r.ownerBusinessId, level: 'read' },
          serverMsg,
        );
      }
    }
  }
  const entries = [
    ['skill', b.skillIds ?? []],
    ['plugin', b.pluginIds ?? []],
    ['runtime_environment', b.runtimeEnvironmentId ? [b.runtimeEnvironmentId] : []],
  ] as const;
  for (const [kind, ids] of entries) {
    const uniq = [...new Set(ids)];
    if (!uniq.length) continue;
    const [perm, msg] = BINDING_META[kind];
    const rows = await repo.getResourceOwners(ctx.db, kind, uniq);
    if (rows.length !== uniq.length) fail(kind === 'runtime_environment' ? 'INVALID_INPUT' : 'INVALID_REFERENCE', msg);
    for (const r of rows)
      await authorizeResourceAccess(
        ctx,
        perm,
        { kind, resourceId: r.id, ownerBusinessId: r.ownerBusinessId, level: 'read' },
        msg,
      );
    if (kind === 'skill' && (await repo.getPublishedSkillIds(ctx.db, uniq)).size !== uniq.length)
      fail('INVALID_INPUT', '技能不可用或未发布，请刷新后重新选择');
  }
}

export const toWrite = (
  input: Omit<AgentInput, 'serverIds' | 'skillIds' | 'subAgentIds' | 'pluginBindings'>,
  ownerBusinessId: string,
): allRepo.agents.AgentWrite => ({
  slug: input.slug,
  ...toAgentConfigValues(input),
  createdBy: ownerBusinessId,
  ownerBusinessId,
});

export async function validateSubAgents(db: Database, selfId: string | null, ids: string[]) {
  if (new Set(ids).size !== ids.length) return SUB_AGENT_DUPLICATE_MESSAGE;
  if (selfId !== null && ids.includes(selfId)) return SUB_AGENT_SELF_MESSAGE;
  const rows = await repo.getAgentsByIds(db, ids);
  if (rows.length !== ids.length) return SUB_AGENT_MISSING_MESSAGE;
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

export async function agentDetail(db: Database, row: allRepo.agents.AgentRow): Promise<Agent> {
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

function toVersionDefinition(def: AgentDefinition): AgentDefinition {
  const mask = (v: unknown) => (typeof v === 'string' ? maskUrlCredentials(v) : '');
  return {
    ...def,
    resources: {
      ...def.resources,
      servers: def.resources.servers.map(({ secretsEncrypted: _, config: c, ...rest }) => ({
        ...rest,
        config:
          rest.kind === 'stdio'
            ? { command: c.command ?? '', args: c.args ?? [] }
            : rest.kind === 'http'
              ? { url: mask(c.url) }
              : rest.kind === 'generated'
                ? { baseUrl: mask(c.baseUrl) }
                : rest.kind === 'knowledge'
                  ? { knowledgeBaseId: c.knowledgeBaseId ?? '' }
                  : rest.kind === 'data_domain'
                    ? { dataDomainId: c.dataDomainId ?? '' }
                    : {},
      })),
    },
  };
}

export async function transferAgent(ctx: RequestContext, row: allRepo.agents.AgentRow, ownerId: string) {
  const target = await allRepo.access.getIdentity(ctx.db, ownerId);
  if (!target?.accountActive) return fail('INVALID_INPUT', '新负责人必须是已登记且未停用的账户');
  const { grants } = await allRepo.access.getUserAccess(ctx.db, ownerId);
  if (!grants.some((g) => g.permissionId === 'agents.create' && (g.scope === 'own_data' || g.scope === 'platform')))
    return fail('INVALID_INPUT', '新负责人需要具备「创建专家」权限');
  if (!(await allRepo.access.transferAgent(ctx.db, row.id, ownerId))) return notFound('agent');
  await auditAgent(ctx, 'transferred', row.id, ownerId);
  const updated = await repo.getAgent(ctx.db, row.id);
  return updated ? agentDetail(ctx.db, updated) : notFound('agent');
}

export async function restoreAgentVersion(
  ctx: RequestContext,
  cur: allRepo.agents.AgentRow,
  target: { version: number; snapshot: Agent },
) {
  const s = target.snapshot;
  const write: Partial<allRepo.agents.AgentWrite> = {
    slug: cur.slug,
    ...toAgentConfigValues({
      ...s,
      role: AGENT_ROLES.some((r) => r === s.role) ? s.role : cur.role,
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
  try {
    const row = await repo.retryOnVersionConflict(() =>
      ctx.db.transaction(async (tx) => {
        const up = await repo.updateAgentTx(
          tx,
          cur.id,
          write,
          s.serverIds,
          s.skillIds,
          `rollback to v${target.version}`,
          s.subAgentIds,
          undefined,
          (s as { pluginBindings?: Agent['pluginBindings'] }).pluginBindings,
        );
        return up ? repo.markLatestPublishedTx(tx, cur.id) : null;
      }),
    );
    if (!row) return notFound('agent');
    await auditAgent(ctx, 'rolled_back', row.id, { version: target.version });
    return row;
  } catch (err) {
    rethrowConflict(err, agentSlugConflictMessage, agentReferenceConflict);
  }
}

const optAccessFilter = (ctx: RequestContext, perm: PermissionId, kind: ResourceKind) =>
  hasPermission(ctx, perm) ? resourceAccessFilter(ctx, perm, kind, 'read') : Promise.resolve(null);

export async function loadAgentBindingOptions(ctx: RequestContext) {
  if (!hasPermission(ctx, 'agents.bindings.manage')) throw new AppError('FORBIDDEN', '没有管理专家资源绑定的权限');
  const [sAcc, ddAcc, kbAcc, skAcc, pAcc, eAcc] = await Promise.all([
    optAccessFilter(ctx, 'servers.read', 'server'),
    optAccessFilter(ctx, 'data_domains.read', 'data_domain'),
    optAccessFilter(ctx, 'knowledge.read', 'knowledge_base'),
    optAccessFilter(ctx, 'skills.read', 'skill'),
    optAccessFilter(ctx, 'plugins.read', 'plugin'),
    optAccessFilter(ctx, 'runtime_environments.read', 'runtime_environment'),
  ]);
  const rw = allRepo.access.resourceScopeWhere;
  const { dataDomains: ddT, knowledgeBases: kbT, servers: sT, skills: skT, runtimeEnvironments: eT } = schema;
  const [plainServers, ddServers, kbServers, skills, plugins, envs] = await Promise.all([
    sAcc
      ? ctx.db
          .select({ id: sT.id, name: sT.name, kind: sT.kind })
          .from(sT)
          .where(and(notInArray(sT.kind, ['knowledge', 'data_domain']), rw(sAcc, sT.id, sT.ownerBusinessId)))
          .orderBy(sT.name)
      : Promise.resolve([]),
    ddAcc
      ? ctx.db
          .select({ id: sT.id, name: sT.name, kind: sT.kind })
          .from(sT)
          .innerJoin(ddT, sql`${sT.config}->>'dataDomainId' = ${ddT.id}`)
          .where(and(eq(sT.kind, 'data_domain'), rw(ddAcc, ddT.id, ddT.ownerBusinessId)))
          .orderBy(sT.name)
      : Promise.resolve([]),
    kbAcc
      ? ctx.db
          .select({ id: sT.id, name: sT.name, kind: sT.kind })
          .from(sT)
          .innerJoin(kbT, sql`${sT.config}->>'knowledgeBaseId' = ${kbT.id}`)
          .where(and(eq(sT.kind, 'knowledge'), rw(kbAcc, kbT.id, kbT.ownerBusinessId)))
          .orderBy(sT.name)
      : Promise.resolve([]),
    skAcc
      ? ctx.db
          .select({ id: skT.id, slug: skT.slug, name: skT.name, description: skT.description })
          .from(skT)
          .where(and(rw(skAcc, skT.id, skT.ownerBusinessId), eq(skT.status, 'published')))
          .orderBy(skT.name)
      : Promise.resolve([]),
    pAcc
      ? ctx.db
          .select({ id: pluginsTable.id, slug: pluginsTable.slug, name: pluginsTable.name })
          .from(pluginsTable)
          .where(rw(pAcc, pluginsTable.id, pluginsTable.ownerBusinessId))
          .orderBy(pluginsTable.name)
      : Promise.resolve([]),
    eAcc
      ? ctx.db
          .select({ id: eT.id, name: eT.name, onlineVersionId: eT.onlineVersionId })
          .from(eT)
          .where(rw(eAcc, eT.id, eT.ownerBusinessId))
          .orderBy(eT.name)
      : Promise.resolve([]),
  ]);
  const servers = [...plainServers, ...ddServers, ...kbServers].sort((a, b) => a.name.localeCompare(b.name));
  return {
    servers,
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
  ctx: RequestContext,
  cur: allRepo.agents.AgentRow,
  definition: AgentDefinition,
  submitted: string,
) {
  const { businessId } = requireUser(ctx);
  await requireRunQueueCapacity();
  const policy = await enforceContentPolicy({
    db: ctx.db,
    log: ctx.log,
    requestId: ctx.requestId,
    actor: businessId,
    anthropicBaseUrl: ctx.config.ANTHROPIC_BASE_URL,
    agentId: cur.id,
    origin: 'trial',
    sourceKind: 'run_prompt',
    sourceId: ctx.requestId,
    texts: [submitted],
    payload: ([text]) => ({ data: text, binding: { prompt: submitted } }),
  });
  const prompt = policy.payload;
  const { run, conversationId } = await allRepo.chat.admitChatRun(ctx.db, {
    agentId: cur.id,
    message: prompt,
    title: `试跑: ${prompt.slice(0, 60)}`,
    trigger: 'chat',
    subject: { kind: 'user', businessId },
    ...(cur.publishedVersion === null ? {} : { agentVersion: cur.publishedVersion }),
    definitionSnapshot: definition,
    allowDisabled: true,
    ...(policy.eventId === null ? {} : { policyEventId: policy.eventId }),
    ...(policy.approvalId === null ? {} : { consumePolicyApprovalId: policy.approvalId }),
  });
  await enqueueRunOrRollback(
    ctx,
    { runId: run.id, agentId: cur.id, conversationId, prompt, requestId: ctx.requestId },
    { cleanupMessage: 'trial enqueue failure cleanup failed' },
  );
  await auditAgent(ctx, 'trial.started', cur.id, { runId: run.id, conversationId });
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

export const defResources = (d: AgentDefinition) => ({
  serverIds: d.resources.servers.map((s) => s.id),
  skillIds: d.resources.skills.map((s) => s.id),
  pluginIds: d.resources.plugins.map((p) => p.id),
  runtimeEnvironmentId: d.resources.runtimeEnvironment?.id,
});

export async function getAgentVersionDetail(
  ctx: RequestContext,
  cur: allRepo.agents.AgentRow,
  version: number,
  missingMsg: string,
) {
  const row = await repo.getAgentVersion(ctx.db, cur.id, version);
  if (!row) return fail('NOT_FOUND', missingMsg);
  const allowed = row.definition === null ? null : new Set((await agentAccess(ctx, cur.id)).permissionIds);
  let state: 'available' | 'forbidden' | 'legacy' =
    row.definition === null
      ? 'legacy'
      : allowed && DEF_PERMS.every((id) => allowed.has(id))
        ? 'available'
        : 'forbidden';
  if (state === 'available' && row.definition) {
    try {
      await authorizeBoundResources(ctx, defResources(row.definition));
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
    createdAt: row.createdAt.toISOString(),
  };
}

export async function publishAgentDefinitionRollback(
  ctx: RequestContext,
  cur: allRepo.agents.AgentRow,
  target: { version: number; definition: AgentDefinition },
) {
  const row = requireFound(
    await repo
      .publishDefinition(ctx.db, cur.id, target.definition, `rollback to v${target.version}`)
      .catch((e) => rethrowConflict(e, agentSlugConflictMessage, agentReferenceConflict)),
    'agent',
  );
  await auditAgent(ctx, 'rolled_back', row.id, { version: target.version });
  return row;
}
