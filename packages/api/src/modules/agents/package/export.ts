import type { WorkspaceSkill } from '@agentport/core';
import {
  fail,
  isAppError,
  renderOutputStyleMd,
  renderRuleMd,
  renderSkillMd,
  renderSubAgentMd,
  renderWorkspace,
  toWorkspaceAgent,
  toWorkspaceInput,
  unionById,
} from '@agentport/core';
import type { Database } from '@agentport/db';
import { agentOutputStyles, agentRules, apiTools, repo } from '@agentport/db';
import {
  AGENT_PACKAGE_LIMITS,
  AGENT_PACKAGE_MAX_BYTES,
  AGENT_PACKAGE_MAX_ENTRIES,
  AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
  AGENT_PACKAGE_PATHS,
  AGENT_PACKAGE_SIDECAR,
  AGENT_PACKAGE_SIDECAR_VERSION,
  agentPackageSidecarSchema,
  PORTABLE_TODO_ENV,
} from '@agentport/shared';
import { asc, inArray } from 'drizzle-orm';
import { encodeZipArchive } from '../../../lib/package-zip.js';
import {
  assertDefinitionLimits,
  toExportedServer,
  toPortableRules,
  toPortableStyles,
  toPreviewEntry,
} from './export-helpers.js';
import {
  type AgentPackageFiles,
  assertLimit,
  assertSkillResourcePaths,
  groupBy,
  type PackageAuthorization,
  type SkillRow,
} from './shared.js';

export async function buildAgentPackage(
  db: Database,
  key: string,
  selfUrl: string,
  row: repo.agents.AgentRow,
  authorization?: PackageAuthorization,
): Promise<AgentPackageFiles> {
  const children = await repo.agents.listSubAgents(db, row.id);
  assertLimit(
    children.length,
    AGENT_PACKAGE_LIMITS.subAgents,
    `该智能体有 ${children.length} 个子智能体，超过导出上限 ${AGENT_PACKAGE_LIMITS.subAgents} 个；请先减少子智能体`,
    'CONFLICT',
  );
  const agentIds = [row.id, ...children.map((child) => child.id)];
  const [serversByAgent, skillsByAgent, ruleRows, styleRows, workflows] = await Promise.all([
    repo.agents.getBoundServersByAgentIds(db, agentIds),
    repo.agents.getBoundSkillsByAgentIds(db, agentIds),
    db
      .select()
      .from(agentRules)
      .where(inArray(agentRules.agentId, agentIds))
      .orderBy(asc(agentRules.agentId), asc(agentRules.slug)),
    db
      .select()
      .from(agentOutputStyles)
      .where(inArray(agentOutputStyles.agentId, agentIds))
      .orderBy(asc(agentOutputStyles.agentId), asc(agentOutputStyles.slug)),
    row.parentId === null ? repo.workflows.listWorkflows(db, row.id) : Promise.resolve([]),
  ]);
  const rulesMap = groupBy(ruleRows, (r) => r.agentId);
  const stylesMap = groupBy(styleRows, (s) => s.agentId);
  const rootServers = serversByAgent.get(row.id) ?? [];
  const rootSkills = skillsByAgent.get(row.id) ?? [];
  const allServers = unionById([
    rootServers,
    ...children.map((child) => serversByAgent.get(child.id) ?? []),
  ]);
  const allSkills = unionById([
    rootSkills,
    ...children.map((child) => skillsByAgent.get(child.id) ?? []),
  ]);
  assertLimit(
    allServers.length,
    AGENT_PACKAGE_LIMITS.resources,
    `导出包含 ${allServers.length} 个 Server，超过上限 ${AGENT_PACKAGE_LIMITS.resources}；请先减少绑定`,
    'CONFLICT',
  );
  assertLimit(
    allSkills.length,
    AGENT_PACKAGE_LIMITS.resources,
    `导出包含 ${allSkills.length} 个技能，超过上限 ${AGENT_PACKAGE_LIMITS.resources}；请先减少绑定`,
    'CONFLICT',
  );
  for (const server of allServers) {
    await authorization?.authorizeResource?.({
      kind: 'server',
      resourceId: server.id,
      ownerBusinessId: server.ownerBusinessId,
    });
  }
  for (const skill of allSkills) {
    await authorization?.authorizeResource?.({
      kind: 'skill',
      resourceId: skill.id,
      ownerBusinessId: skill.ownerBusinessId,
    });
  }
  const skillFiles = await repo.skillFiles.getSkillFilesBySkillIds(
    db,
    allSkills.map((skill) => skill.id),
  );
  const withFiles = (skill: SkillRow): WorkspaceSkill => ({
    ...repo.skills.toSkillDefinition(skill),
    files: skillFiles.get(skill.id) ?? [],
  });
  assertLimit(
    workflows.length,
    AGENT_PACKAGE_LIMITS.workflows,
    `该智能体有 ${workflows.length} 个工作流，超过导出上限 ${AGENT_PACKAGE_LIMITS.workflows} 个；请先减少工作流`,
    'CONFLICT',
  );
  const rootRules = rulesMap.get(row.id) ?? [];
  const rootStyles = stylesMap.get(row.id) ?? [];
  assertDefinitionLimits(rootRules, rootStyles, row.slug, '');
  for (const child of children) {
    assertDefinitionLimits(
      rulesMap.get(child.id) ?? [],
      stylesMap.get(child.id) ?? [],
      child.slug,
      `${AGENT_PACKAGE_PATHS.agentsDir}${child.slug}.md`,
    );
  }
  for (const skill of allSkills) {
    assertSkillResourcePaths(skill.slug, skillFiles.get(skill.id) ?? [], 'export');
  }
  const files: Record<string, string> = {};
  const allServerEntries = allServers.map((server) => ({
    name: server.name,
    entry: toPreviewEntry(server, selfUrl),
  }));
  const selectedOutputStyle = rootStyles.find((style) => style.isSelected)?.slug ?? null;
  const hookFiles = await repo.hooks.listHookFiles(db, row.id);
  assertLimit(
    hookFiles.length,
    AGENT_PACKAGE_LIMITS.hookFiles,
    `该智能体有 ${hookFiles.length} 个 hook 脚本，超过导出上限 ${AGENT_PACKAGE_LIMITS.hookFiles} 个；请先减少脚本`,
    'CONFLICT',
  );
  const workspace = renderWorkspace(
    toWorkspaceInput({
      agent: { ...row, serverNames: rootServers.map((server) => server.name) },
      servers: allServerEntries,
      skills: rootSkills.map(withFiles),
      subAgents: children.map((child) => ({
        ...child,
        serverNames: (serversByAgent.get(child.id) ?? []).map((server) => server.name),
        skills: (skillsByAgent.get(child.id) ?? []).map(withFiles),
      })),
      rules: toPortableRules(rootRules),
      outputStyles: toPortableStyles(rootStyles),
      selectedOutputStyle,
    }),
  );
  files[AGENT_PACKAGE_PATHS.claudeMd] = workspace.claudeMd;
  files[AGENT_PACKAGE_PATHS.mcpJson] = workspace.mcpJson;
  for (const rule of rootRules) {
    files[`${AGENT_PACKAGE_PATHS.rulesDir}${rule.slug}.md`] = renderRuleMd(rule);
  }
  for (const style of rootStyles) {
    files[`${AGENT_PACKAGE_PATHS.outputStylesDir}${style.slug}.md`] = renderOutputStyleMd(style);
  }
  for (const workflow of workflows) {
    files[`${AGENT_PACKAGE_PATHS.workflowsDir}${workflow.slug}.js`] = workflow.content;
  }
  const executablePaths: string[] = [];
  for (const file of hookFiles) {
    const path = `${AGENT_PACKAGE_PATHS.hooksDir}${file.path}`;
    files[path] = file.content;
    if (file.executable) executablePaths.push(path);
  }
  files[AGENT_PACKAGE_PATHS.settings] = `${JSON.stringify(
    {
      env: PORTABLE_TODO_ENV,
      ...(selectedOutputStyle === null ? {} : { outputStyle: selectedOutputStyle }),
      ...(row.hooksEnabled && row.hooksConfig ? { hooks: row.hooksConfig } : {}),
    },
    null,
    2,
  )}\n`;
  for (const skill of allSkills) {
    const base = `${AGENT_PACKAGE_PATHS.skillsDir}${skill.slug}/`;
    files[`${base}SKILL.md`] = renderSkillMd(withFiles(skill));
    for (const file of skillFiles.get(skill.id) ?? []) files[`${base}${file.path}`] = file.content;
  }
  for (const child of children) {
    files[`${AGENT_PACKAGE_PATHS.agentsDir}${child.slug}.md`] = renderSubAgentMd({
      agent: toWorkspaceAgent({
        ...child,
        serverNames: (serversByAgent.get(child.id) ?? []).map((server) => server.name),
      }),
      servers: allServerEntries,
      skills: (skillsByAgent.get(child.id) ?? []).map(withFiles),
    });
  }
  const generatedIds = allServers
    .filter((server) => server.kind === 'generated')
    .map((server) => server.id);
  const toolRows =
    generatedIds.length === 0
      ? []
      : await db
          .select()
          .from(apiTools)
          .where(inArray(apiTools.serverId, generatedIds))
          .orderBy(asc(apiTools.createdAt), asc(apiTools.id));
  const toolsByServerId = groupBy(toolRows, (tool) => tool.serverId);
  const runtimeEnvironment =
    row.runtimeEnvironmentId === null
      ? null
      : await repo.runtimeEnvironments.getRuntimeEnvironmentRow(db, row.runtimeEnvironmentId);
  if (row.runtimeEnvironmentId !== null && runtimeEnvironment === null) {
    fail('CONFLICT', '该专家绑定的运行环境已不存在，无法导出；请重新选择运行环境');
  }
  if (runtimeEnvironment !== null) {
    await authorization?.authorizeResource?.({
      kind: 'runtime_environment',
      resourceId: runtimeEnvironment.id,
      ownerBusinessId: runtimeEnvironment.ownerBusinessId,
    });
  }
  const sidecar = {
    version: AGENT_PACKAGE_SIDECAR_VERSION,
    agent: {
      slug: row.slug,
      name: row.name,
      role: row.role,
      description: row.description,
      model: row.model,
      permissionMode: row.permissionMode,
      uiFormat: row.uiFormat,
      maxTurns: row.maxTurns,
      maxBudgetUsd: Number(row.maxBudgetUsd),
      monthlyBudgetUsd: row.monthlyBudgetUsd === null ? null : Number(row.monthlyBudgetUsd),
      budgetAlertRatio: Number(row.budgetAlertRatio),
      timeoutMs: row.timeoutMs,
      ...(row.effort === null ? {} : { effort: row.effort }),
      enabled: row.enabled,
      allowedTools: row.allowedTools,
      disallowedTools: row.disallowedTools,
      serverNames: rootServers.map((server) => server.name),
      skillSlugs: rootSkills.map((skill) => skill.slug),
      ...(runtimeEnvironment === null ? {} : { runtimeEnvironmentName: runtimeEnvironment.name }),
    },
    servers: await Promise.all(
      allServers.map((server) =>
        toExportedServer(
          server,
          key,
          server.kind === 'generated' ? (toolsByServerId.get(server.id) ?? []) : undefined,
          selfUrl,
        ),
      ),
    ),
    subAgents: children.map((child) => ({
      slug: child.slug,
      permissionMode: child.permissionMode,
      maxBudgetUsd: Number(child.maxBudgetUsd),
      timeoutMs: child.timeoutMs,
      enabled: child.enabled,
      allowedTools: child.allowedTools,
      disallowedTools: child.disallowedTools,
      rules: toPortableRules(rulesMap.get(child.id) ?? []),
      outputStyles: toPortableStyles(stylesMap.get(child.id) ?? []),
    })),
  };
  const parsed = agentPackageSidecarSchema.safeParse(sidecar);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.map(String).join('/');
    fail('INVALID_INPUT', `智能体定义无法导出：${issue?.message ?? '字段不合法'}`, {
      ...(path === undefined ? {} : { path }),
    });
  }
  files[AGENT_PACKAGE_SIDECAR] = `${JSON.stringify(parsed.data, null, 2)}\n`;
  const pluginBindings = await repo.plugins.listAgentPluginBindingInputs(db, [row.id]);
  const boundPlugins = pluginBindings.get(row.id) ?? [];
  if (authorization?.authorizeResource !== undefined) {
    for (const binding of boundPlugins) {
      const plugin = await repo.plugins.getPlugin(db, binding.pluginId);
      if (plugin !== null) {
        await authorization.authorizeResource({
          kind: 'plugin',
          resourceId: plugin.id,
          ownerBusinessId: plugin.ownerBusinessId,
        });
      }
    }
  }
  const warnings =
    boundPlugins.length === 0
      ? []
      : [
          `该专家绑定了 ${boundPlugins.length} 个插件，插件代码不随专家包导出；导入后需要在本机插件库重新绑定`,
        ];
  return { files, slug: row.slug, warnings, executablePaths };
}

export async function packAgentPackage(pkg: AgentPackageFiles): Promise<Buffer> {
  const executablePaths = new Set(pkg.executablePaths);
  try {
    return await encodeZipArchive(
      Object.entries(pkg.files).map(([path, data]) => ({
        path,
        data,
        executable: executablePaths.has(path),
      })),
      {
        maxEntries: AGENT_PACKAGE_MAX_ENTRIES,
        maxUncompressedBytes: AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
        maxArchiveBytes: AGENT_PACKAGE_MAX_BYTES,
        verify: true,
      },
    );
  } catch (error) {
    if (isAppError(error) && error.code === 'CONFLICT') {
      if (
        error.message.startsWith(`ZIP 解压后总大小超过 ${AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES}`)
      ) {
        fail('CONFLICT', '专家包解压后超过 4 MiB，请减少提示词、技能或工具定义后重试', {
          cause: error,
        });
      }
      if (error.message.startsWith(`ZIP 包压缩后超过 ${AGENT_PACKAGE_MAX_BYTES}`)) {
        fail('CONFLICT', '专家包超过 1 MiB，请减少提示词、技能或工具定义后重试', {
          cause: error,
        });
      }
    }
    throw error;
  }
}
