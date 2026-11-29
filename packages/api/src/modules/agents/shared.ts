import * as core from '@agentport/core';
import { resolveWorkspaceMemoryPolicy, toWorkspaceInput } from '@agentport/core/workspace-input';
import { repo as allRepo, type Database, type schema } from '@agentport/db';
import * as sp from '@agentport/shared';
import * as acc from '../../http/access.js';
import type { AppContext, RequestContext } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';
import { loadOrNotFound } from '../../http/route-helpers.js';

export const repo = allRepo.agents;
export function invalid(message: string): never {
  core.fail('INVALID_INPUT', message);
}
export const requireLoadedAgent = (row: allRepo.agents.AgentRow | null | undefined) =>
  loadOrNotFound(row, 'agent');

export async function withAgentConflict<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    rethrowConflict(err, '该 slug 已被其他智能体占用，请换一个', {
      code: 'INVALID_REFERENCE',
      message: '引用的 MCP Server、技能或插件不存在，请刷新后重新选择',
    });
  }
}

export async function authorizeAgent(
  ctx: RequestContext,
  row: allRepo.agents.AgentRow,
  permissionIds: sp.PermissionId | sp.PermissionId[],
) {
  const obj = { agentId: row.id, createdBy: row.createdBy };
  for (const pid of Array.isArray(permissionIds) ? permissionIds : [permissionIds]) {
    await acc.authorize(ctx, pid, obj);
    for (const dep of sp.grantDependencies(pid)) await acc.authorize(ctx, dep, obj);
  }
}

export async function authorizedAgent(
  ctx: RequestContext,
  id: string,
  permissionIds: sp.PermissionId | sp.PermissionId[],
) {
  const row = requireLoadedAgent(await repo.getAgent(ctx.db, id));
  await authorizeAgent(ctx, row, permissionIds);
  return row;
}

export const auditAgent = (ctx: RequestContext, action: string, target: string, input?: unknown) =>
  allRepo.audit.writeAudit(ctx.db, ctx.log, {
    actor: acc.requireUser(ctx).businessId,
    action,
    target,
    ...(input === undefined ? {} : { input }),
    status: 'ok',
    requestId: ctx.requestId,
  });

const blockedTools = new Set(
  sp.DEFAULT_DISALLOWED_TOOLS.filter((t) => !sp.CONFIGURABLE_DISALLOWED_TOOLS.includes(t)),
);
export function unsupportedAllowedTool(tools: string[]) {
  const tool = tools.find((r) => blockedTools.has(r.split('(')[0]?.trim() ?? r));
  return tool === undefined
    ? undefined
    : `allowedTools 中的「${tool}」被运行时固定禁用，无法放行；请移除该项`;
}

const DIRECT_KEYS = [
  'name',
  'role',
  'description',
  'model',
  'allowedTools',
  'disallowedTools',
  'permissionMode',
  'uiFormat',
  'effort',
  'enabled',
  'visibility',
  'tags',
  'maxTurns',
  'timeoutMs',
  'runtimeEnvironmentId',
] as const;

export function toAgentPatch(
  input: { [K in keyof sp.AgentPatch]?: sp.AgentPatch[K] | undefined },
): Partial<allRepo.agents.AgentWrite> {
  const patch: Partial<allRepo.agents.AgentWrite> = {};
  for (const k of DIRECT_KEYS)
    if (input[k] !== undefined) (patch as Record<string, unknown>)[k] = input[k];
  if (input.systemPrompt !== undefined) patch.systemPromptMd = input.systemPrompt;
  if (input.maxBudgetUsd !== undefined) patch.maxBudgetUsd = String(input.maxBudgetUsd);
  if (input.monthlyBudgetUsd !== undefined)
    patch.monthlyBudgetUsd =
      input.monthlyBudgetUsd === null ? null : String(input.monthlyBudgetUsd);
  if (input.budgetAlertRatio !== undefined) patch.budgetAlertRatio = String(input.budgetAlertRatio);
  return patch;
}

export type AgentConfigInput = Omit<
  sp.AgentInput,
  'slug' | 'serverIds' | 'skillIds' | 'subAgentIds' | 'pluginBindings'
>;
export const toAgentConfigValues = (input: AgentConfigInput) =>
  toAgentPatch({ ...input, effort: input.effort ?? null }) as Omit<
    allRepo.agents.AgentWrite,
    'slug' | 'createdBy' | 'ownerBusinessId'
  >;

export const toWrite = (
  input: AgentConfigInput & { slug: string },
  owner: string,
): allRepo.agents.AgentWrite => ({
  slug: input.slug,
  ...toAgentConfigValues(input),
  createdBy: owner,
  ownerBusinessId: owner,
});

const BINDING_RESOURCES = {
  server: { permissionId: 'servers.read', message: '连接器不存在，可能已被删除；请刷新后重新选择' },
  skill: { permissionId: 'skills.read', message: '技能不存在，可能已被删除；请刷新后重新选择' },
  plugin: { permissionId: 'plugins.read', message: '插件不存在，可能已被删除；请刷新后重新选择' },
  runtime_environment: {
    permissionId: 'runtime_environments.read',
    message: '运行环境不存在，可能已被删除；请刷新后重新选择',
  },
} as const;

export async function authorizeBoundResources(
  ctx: RequestContext,
  b: {
    serverIds?: readonly string[] | undefined;
    skillIds?: readonly string[] | undefined;
    pluginIds?: readonly string[] | undefined;
    runtimeEnvironmentId?: string | null | undefined;
  },
) {
  const envIds = b.runtimeEnvironmentId == null ? [] : [b.runtimeEnvironmentId];
  const groups = [
    ['server', b.serverIds ?? []],
    ['skill', b.skillIds ?? []],
    ['plugin', b.pluginIds ?? []],
    ['runtime_environment', envIds],
  ] as const;
  for (const [kind, ids] of groups) {
    const unique = [...new Set(ids)];
    if (!unique.length) continue;
    const { permissionId, message } = BINDING_RESOURCES[kind];
    const rows = await repo.getResourceOwners(ctx.db, kind, unique);
    if (rows.length !== unique.length)
      core.fail(kind === 'runtime_environment' ? 'INVALID_INPUT' : 'INVALID_REFERENCE', message);
    for (const r of rows) {
      const res = {
        kind,
        resourceId: r.id,
        ownerBusinessId: r.ownerBusinessId,
        level: 'read' as const,
      };
      await acc.authorizeResourceAccess(ctx, permissionId, res, message);
    }
    if (
      kind === 'skill' &&
      (await repo.getPublishedSkillIds(ctx.db, unique)).size !== unique.length
    )
      core.fail('INVALID_INPUT', '技能不可用或未发布，请刷新后重新选择');
  }
}

export async function authorizeSubAgentBindings(ctx: RequestContext, subAgentIds: string[]) {
  for (const id of subAgentIds) {
    const child = await repo.getAgent(ctx.db, id);
    if (child) await authorizeAgent(ctx, child, 'agents.bindings.manage');
  }
}

async function validateSubAgentList(
  ctx: RequestContext,
  selfId: string | null,
  parentId: string | null,
  subAgentIds: string[],
) {
  if (parentId !== null && subAgentIds.length > 0)
    invalid('a sub-agent cannot have its own sub-agents');
  if (new Set(subAgentIds).size !== subAgentIds.length) invalid(sp.SUB_AGENT_DUPLICATE_MESSAGE);
  if (selfId !== null && subAgentIds.includes(selfId)) invalid(sp.SUB_AGENT_SELF_MESSAGE);
  const rows = await repo.getAgentsByIds(ctx.db, subAgentIds);
  if (rows.length !== subAgentIds.length) invalid(sp.SUB_AGENT_MISSING_MESSAGE);
  const ids = rows.map((r) => r.id);
  const [nested, bindings, wfAgents] = await Promise.all([
    repo.listAgentSubAgentIds(ctx.db, ids),
    allRepo.plugins.listAgentPluginBindingInputs(ctx.db, ids),
    allRepo.workflows.listAgentIdsWithWorkflows(ctx.db, ids),
  ]);
  for (const r of rows) {
    if (r.parentId !== null && r.parentId !== selfId)
      invalid(`「${r.name}」已经是其他智能体的子智能体；只支持一层委派`);
    if ((nested.get(r.id) ?? []).length > 0)
      invalid(`「${r.name}」自己还有子智能体；只支持一层委派，请先解除它的子智能体`);
    if ((bindings.get(r.id) ?? []).length > 0)
      invalid(`「${r.name}」绑定了插件；插件只在会话级加载，请先解除它的插件绑定`);
    if (wfAgents.has(r.id))
      invalid(`「${r.name}」已有工作流；工作流是 project 级能力，请先删除它的工作流再设为子智能体`);
  }
  await authorizeSubAgentBindings(ctx, subAgentIds);
}

async function validateRuntimeEnvironment(db: Database, id: string | null) {
  if (id === null) return undefined;
  const env = await allRepo.runtimeEnvironments.getRuntimeEnvironment(db, id);
  if (!env) return '选中的运行环境不存在，可能已被删除；请刷新后重新选择';
  if ((await allRepo.runtimeEnvironments.resolveOnlineRuntimeEnvironment(db, id)) === null)
    return `「${env.name}」还没有可用的线上版本；请先完成构建并发布后再绑定`;
  return undefined;
}

export async function checkAgentConfig(
  ctx: RequestContext,
  selfId: string | null,
  parentId: string | null,
  opts: {
    allowedTools?: string[] | undefined;
    subAgentIds?: string[] | undefined;
    serverIds?: readonly string[] | undefined;
    skillIds?: readonly string[] | undefined;
    pluginBindings?: readonly { pluginId: string }[] | undefined;
    runtimeEnvironmentId?: string | null | undefined;
  },
) {
  const toolErr = unsupportedAllowedTool(opts.allowedTools ?? []);
  if (toolErr) invalid(toolErr);
  if (opts.subAgentIds !== undefined)
    await validateSubAgentList(ctx, selfId, parentId, opts.subAgentIds);
  const pluginIds = opts.pluginBindings?.map((b) => b.pluginId);
  const hasBindings =
    opts.serverIds !== undefined ||
    opts.skillIds !== undefined ||
    pluginIds !== undefined ||
    opts.runtimeEnvironmentId !== undefined;
  if (hasBindings) await authorizeBoundResources(ctx, { ...opts, pluginIds });
  if (opts.runtimeEnvironmentId !== undefined) {
    const envErr = await validateRuntimeEnvironment(ctx.db, opts.runtimeEnvironmentId);
    if (envErr) invalid(envErr);
  }
}

export async function validateDefinition(
  ctx: RequestContext,
  current: allRepo.agents.AgentRow,
  def: sp.AgentDefinition,
) {
  const envError = await validateRuntimeEnvironment(ctx.db, def.agent.runtimeEnvironmentId);
  if (envError) invalid(envError);
  const toolError = unsupportedAllowedTool(def.agent.allowedTools);
  if (toolError) invalid(toolError);
  await validateSubAgentList(ctx, current.id, current.parentId, def.agent.subAgentIds);
  await allRepo.agentDefinitions.assertDefinitionResources(ctx.db, def);
}

export const authorizeDefinitionResources = (
  ctx: RequestContext,
  res: sp.AgentDefinition['resources'],
) =>
  authorizeBoundResources(ctx, {
    serverIds: res.servers.map((s) => s.id),
    skillIds: res.skills.map((s) => s.id),
    pluginIds: res.plugins.map((p) => p.id),
    runtimeEnvironmentId: res.runtimeEnvironment?.id,
  });

export const toSummary = (
  r: allRepo.agents.AgentRow,
  serverIds?: string[],
  extras: { isFavorite?: boolean; lastUsedAt?: string | null } = {},
) => ({
  id: r.id,
  name: r.name,
  description: r.description,
  enabled: r.enabled,
  isDefault: r.isDefault,
  createdBy: r.createdBy,
  ownerBusinessId: r.ownerBusinessId,
  slug: r.slug,
  role: r.role,
  model: r.model,
  uiFormat: r.uiFormat,
  parentId: r.parentId,
  visibility: r.visibility,
  tags: r.tags,
  archivedAt: r.archivedAt?.toISOString() ?? null,
  deletedAt: r.deletedAt?.toISOString() ?? null,
  isFavorite: extras.isFavorite ?? false,
  createdAt: r.createdAt.toISOString(),
  ...(extras.lastUsedAt ? { lastUsedAt: extras.lastUsedAt } : {}),
  ...(serverIds === undefined ? {} : { serverIds }),
});

export const toListSummary = (
  r: Awaited<ReturnType<typeof repo.listAgentReference>>['items'][number],
) =>
  toSummary(r, r.serverIds ?? undefined, {
    isFavorite: r.isFavorite,
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
  });

export async function agentDetail(db: Database, r: allRepo.agents.AgentRow) {
  const [serverIds, skillIds, subAgentIds, pluginBindings, latest] = await Promise.all([
    repo.getAgentServerIds(db, r.id),
    repo.getAgentSkillIds(db, r.id),
    repo.getAgentSubAgentIds(db, r.id),
    allRepo.plugins.listAgentPluginBindingInputs(db, [r.id]),
    allRepo.agentVersions.latestAgentVersion(db, r.id),
  ]);
  return {
    ...repo.toAgent(r, serverIds, skillIds, subAgentIds, pluginBindings.get(r.id) ?? []),
    hasDraft: latest !== null && (r.publishedVersion === null || latest > r.publishedVersion),
  };
}

export const agentView = async (
  ctx: RequestContext,
  row: allRepo.agents.AgentRow,
  canRead: boolean,
) =>
  canRead
    ? { kind: 'detail' as const, agent: await agentDetail(ctx.db, row) }
    : { kind: 'summary' as const, agent: toSummary(row) };

export const agentViewFor = async (ctx: RequestContext, row: allRepo.agents.AgentRow) =>
  agentView(
    ctx,
    row,
    (await acc.agentAccess(ctx, row.id)).permissionIds.includes('agents.config.read'),
  );

type AgentTx = Parameters<Parameters<Database['transaction']>[0]>[0];

export async function withDraftVersion<T>(
  ctx: RequestContext,
  agentId: string,
  action: string,
  fn: (tx: AgentTx) => Promise<T | null | false>,
  opts: { auditInput?: (result: T) => unknown; onMissing?: () => never } = {},
): Promise<T> {
  const result = await allRepo.agentVersions.retryOnVersionConflict(() =>
    ctx.db.transaction(async (tx) => {
      const value = await fn(tx);
      if (value === null || value === false) return value;
      await allRepo.agentDefinitions.recordDraftVersionTx(tx, agentId, null);
      return value;
    }),
  );
  if (result === null || result === false) {
    if (opts.onMissing) opts.onMissing();
    return core.notFound('agent');
  }
  await auditAgent(ctx, action, agentId, opts.auditInput ? opts.auditInput(result) : undefined);
  return result;
}

const RUNTIME_AUTH_NOTE = 'Authorization 由运行时注入，不在此显示。';
const maskValues = (keys: string[], omitAuth = false) =>
  Object.fromEntries(
    keys
      .filter((k) => !(omitAuth && k.toLowerCase() === 'authorization'))
      .map((k) => [k, sp.SECRET_MASK]),
  );

function toWorkspaceEntry(
  row: typeof schema.servers.$inferSelect,
  secretKeys: string[],
  sandboxApiUrl: string,
): sp.PreviewMcpJsonArtifactEntry {
  const ref = {
    apiUrl: sandboxApiUrl,
    serverId: row.id,
    runId: '<run-id>',
    runToken: '<run-token>',
  };
  if (row.kind === 'knowledge' || row.kind === 'data_domain')
    return { ...sp.knowledgeMcpEntry(ref), _note: RUNTIME_AUTH_NOTE };
  const cfg = row.kind === 'stdio' ? row.config.env : row.config.headers;
  const values = maskValues([
    ...(cfg && typeof cfg === 'object' ? Object.keys(cfg) : []),
    ...secretKeys,
  ]);
  if (row.kind === 'stdio' || row.kind === 'http') return sp.previewMcpEntry(row, values);
  return {
    ...sp.generatedMcpEntry(ref, values),
    headers: maskValues(Object.keys(values), true),
    _note: RUNTIME_AUTH_NOTE,
  };
}

export async function renderAgentWorkspace(
  app: Pick<AppContext, 'db' | 'config'>,
  agentId: string,
) {
  const agent = await repo.getAgent(app.db, agentId);
  if (!agent) return null;
  const [skills, subAgentRows] = await Promise.all([
    repo.getBoundSkills(app.db, agent.id),
    repo.listSubAgents(app.db, agent.id),
  ]);
  const enabledChildren = subAgentRows.filter((r) => r.enabled);
  const enabledIds = enabledChildren.map((r) => r.id);
  const [serversByAgent, childSkills] = await Promise.all([
    repo.getBoundServersByAgentIds(app.db, [agent.id, ...enabledIds]),
    repo.getBoundSkillsByAgentIds(app.db, enabledIds),
  ]);
  const rootServers = serversByAgent.get(agent.id) ?? [];
  const serverRows = core.unionById([
    rootServers,
    ...enabledChildren.map((r) => serversByAgent.get(r.id) ?? []),
  ]);
  const servers = await Promise.all(
    serverRows.map(async (r) => {
      const secrets = r.secretsEncrypted
        ? Object.keys(await core.decryptSecrets(r.secretsEncrypted, app.config.APP_SECRET_KEY))
        : [];
      return { name: r.name, entry: toWorkspaceEntry(r, secrets, app.config.SANDBOX_API_URL) };
    }),
  );
  const skillIds = [...new Set([...skills, ...[...childSkills.values()].flat()].map((s) => s.id))];
  const skillFiles = await allRepo.skillFiles.getSkillFilesBySkillIds(app.db, skillIds);
  const withFiles = (s: (typeof skills)[number]) => ({
    ...allRepo.skills.toSkillDefinition(s),
    files: (skillFiles.get(s.id) ?? []).map((f) => ({ path: f.path, content: f.content })),
  });
  const memoryPolicy = resolveWorkspaceMemoryPolicy(agent.memoryPolicy, { mode: 'preview' });
  const isRoot = agent.parentId === null;
  const [rules, workflows, hookFiles, styleRows, openuiTools, pluginBindings] = await Promise.all([
    memoryPolicy.injectRules ? allRepo.rules.listRules(app.db, agent.id) : Promise.resolve([]),
    isRoot ? allRepo.workflows.listWorkflows(app.db, agent.id) : Promise.resolve([]),
    agent.hooksEnabled
      ? allRepo.hooks
          .listHookFiles(app.db, agent.id)
          .then((rows) =>
            rows.map((f) => ({ path: f.path, content: f.content, executable: f.executable })),
          )
      : Promise.resolve([]),
    allRepo.outputStyles.listOutputStyles(app.db, agent.id),
    agent.uiFormat === 'openui'
      ? allRepo.openui.listOpenUiTools(app.db, agent.id)
      : Promise.resolve([]),
    isRoot ? allRepo.plugins.listAgentPluginBindings(app.db, agent.id) : Promise.resolve([]),
  ]);
  const { outputStyles, selectedOutputStyle } = core.toOutputStyleSelection(styleRows);
  const pluginIds = pluginBindings.map(({ plugin }) => plugin.id);
  const pluginFiles = await allRepo.plugins.getPluginFilesByPluginIds(app.db, pluginIds);
  return core.renderWorkspace(
    toWorkspaceInput({
      memoryPolicy,
      agent: { ...agent, serverNames: rootServers.map((s) => s.name) },
      servers,
      skills: skills.map(withFiles),
      subAgents: subAgentRows.map((r) => ({
        ...r,
        skills: (childSkills.get(r.id) ?? []).map(withFiles),
        serverNames: (serversByAgent.get(r.id) ?? []).map((s) => s.name),
      })),
      workflows,
      rules,
      outputStyles,
      selectedOutputStyle,
      ...(agent.hooksEnabled && agent.hooksConfig ? { hooks: agent.hooksConfig } : {}),
      hookFiles,
      openuiTools,
      plugins: pluginBindings.map(({ plugin, allowHooks, allowMcp }) =>
        core.renderPlugin({
          slug: plugin.slug,
          runtimeName: plugin.runtimeName,
          allowHooks,
          allowMcp,
          files: (pluginFiles.get(plugin.id) ?? []).map((f) => ({
            path: f.path,
            content: f.content,
            executable: f.executable,
          })),
        }),
      ),
    }),
  );
}
