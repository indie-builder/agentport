import * as core from '@agentport/core';
import {
  type agentOutputStyles,
  type agentRules,
  type apiTools,
  apiTools as apiToolsTable,
  type Database,
  agentOutputStyles as outputStylesTable,
  repo,
  agentRules as rulesTable,
  type servers,
  type skills,
} from '@agentport/db';
import * as sp from '@agentport/shared';
import { asc, inArray } from 'drizzle-orm';
import { encodeZipArchive } from '../../lib/package-zip.js';
import { unsupportedAllowedTool } from './shared.js';

type ServerRow = typeof servers.$inferSelect;
type SkillRow = typeof skills.$inferSelect;
type RuleRow = typeof agentRules.$inferSelect;
type StyleRow = typeof agentOutputStyles.$inferSelect;
const L = sp.AGENT_PACKAGE_LIMITS;
const P = sp.AGENT_PACKAGE_PATHS;

export interface PackageResourceAuthorization {
  kind: 'server' | 'skill' | 'plugin' | 'runtime_environment';
  resourceId: string;
  ownerBusinessId: string | null;
}
export interface PackageAuthorization {
  authorizeResource?: (resource: PackageResourceAuthorization) => Promise<void>;
}

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string) {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const k = keyOf(r);
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}

export function assertLimit(
  count: number,
  max: number,
  msg: string,
  code: 'INVALID_INPUT' | 'CONFLICT' = 'INVALID_INPUT',
) {
  if (count > max) core.fail(code, msg);
}

export function checkAllowedTools(tools: string[], path: string) {
  const reason = unsupportedAllowedTool(tools);
  if (reason !== undefined) core.fail('INVALID_INPUT', reason, { path: `${path}/allowedTools` });
  return tools;
}

export function assertSkillResourcePaths(
  skill: string,
  files: Array<{ path: string; content: string }>,
  mode: 'import' | 'export' = 'import',
) {
  const msg = `技能「${skill}」的资源文件超过 ${L.skillFiles} 个，请减少后重试`;
  assertLimit(files.length, L.skillFiles, msg, mode === 'export' ? 'CONFLICT' : 'INVALID_INPUT');
  for (const f of files) {
    const p = sp.skillFileInputSchema.shape.path.safeParse(f.path);
    if (!p.success) {
      const m = `技能「${skill}」的资源路径「${f.path}」不合法：${p.error.issues[0]?.message ?? '路径格式不合法'}`;
      core.fail('INVALID_INPUT', m, { path: `.claude/skills/${skill}/${f.path}` });
    }
  }
  const conflict = sp.findSkillResourcePathConflict(files.map((f) => f.path));
  if (conflict !== undefined) {
    const m = `技能「${skill}」的资源路径「${conflict.path}」冲突或占用了 SKILL.md`;
    core.fail('INVALID_INPUT', m, { path: `.claude/skills/${skill}/${conflict.path}` });
  }
  return files;
}

export const dataDomainTokenEnv = (name: string) =>
  `DATA_DOMAIN_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_TOKEN`;

function managedEntries(
  row: Pick<ServerRow, 'id' | 'name' | 'description' | 'kind'>,
  selfUrl: string,
) {
  const url = `${selfUrl.replace(/\/$/, '')}${sp.mcpEndpointPath(row.id)}`;
  const env =
    row.kind === 'knowledge' ? sp.knowledgeTokenEnv(row.name) : dataDomainTokenEnv(row.name);
  return {
    server: {
      name: row.name,
      description: row.description,
      kind: 'http' as const,
      url,
      secretKeys: [env],
    },
    mcpEntry: { type: 'http' as const, url, headers: { Authorization: `Bearer \${${env}}` } },
  };
}

function exportUrl(value: string) {
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return value;
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return value;
  }
}

const strArgs = (args: unknown) =>
  Array.isArray(args) ? args.filter((v): v is string => typeof v === 'string') : [];

async function toExportedServer(
  row: ServerRow,
  key: string,
  tools: (typeof apiTools.$inferSelect)[] | undefined,
  selfUrl: string,
): Promise<sp.PackageServer> {
  if (row.kind === 'knowledge' || row.kind === 'data_domain')
    return managedEntries(row, selfUrl).server;
  const secretKeys = row.secretsEncrypted
    ? Object.keys(await core.decryptSecrets(row.secretsEncrypted, key)).sort()
    : [];
  const base = { name: row.name, description: row.description, secretKeys };
  if (row.kind === 'stdio') {
    const command = typeof row.config.command === 'string' ? row.config.command : '';
    return { ...base, kind: 'stdio', command, args: strArgs(row.config.args) };
  }
  const raw = row.kind === 'generated' ? row.config.baseUrl : row.config.url;
  const url = exportUrl(typeof raw === 'string' ? raw : '');
  if (row.kind === 'http') return { ...base, kind: 'http', url };
  const mappedTools = tools?.map((t) => ({
    name: t.name,
    description: t.description,
    method: t.method as sp.ApiToolInput['method'],
    pathTemplate: t.pathTemplate,
    inputSchema: t.inputSchema,
    paramsIn: t.paramsIn,
    enabled: t.enabled,
    approvalMode: t.approvalMode,
  }));
  return {
    ...base,
    kind: 'generated',
    baseUrl: url,
    ...(mappedTools === undefined ? {} : { tools: mappedTools }),
  };
}

function toPreviewEntry(row: ServerRow, selfUrl: string): sp.McpJsonArtifactEntry {
  if (row.kind === 'knowledge' || row.kind === 'data_domain')
    return managedEntries(row, selfUrl).mcpEntry;
  if (row.kind === 'stdio') {
    const command = typeof row.config.command === 'string' ? row.config.command : '';
    return { command, args: strArgs(row.config.args), env: {} };
  }
  const url =
    row.kind === 'generated'
      ? `${selfUrl.replace(/\/$/, '')}${sp.mcpEndpointPath(row.id)}`
      : exportUrl(typeof row.config.url === 'string' ? row.config.url : '');
  return { type: 'http', url, headers: {} };
}

const toRules = (rows: RuleRow[]) =>
  rows.map(({ slug, content, globs }) => ({ slug, content, globs }));
const toStyles = (rows: StyleRow[]) =>
  rows.map(({ slug, description, keepCodingInstructions, body, isSelected }) => ({
    slug,
    description,
    keepCodingInstructions,
    body,
    isSelected,
  }));

function assertDefLimits(rules: RuleRow[], styles: StyleRow[], owner: string, path: string) {
  assertLimit(
    rules.length,
    L.rules,
    `「${owner}」的规则超过 ${L.rules} 条，请减少后重试`,
    'CONFLICT',
  );
  assertLimit(
    styles.length,
    L.outputStyles,
    `「${owner}」的输出风格超过 ${L.outputStyles} 个，请减少后重试`,
    'CONFLICT',
  );
  for (const [label, entries] of [
    ['规则', rules],
    ['输出风格', styles],
  ] as const) {
    const slugs = new Set<string>();
    for (const e of entries) {
      if (!sp.slugSchema.safeParse(e.slug).success || slugs.has(e.slug))
        core.fail('INVALID_INPUT', `${owner} 的${label}必须使用合法、唯一的 slug`, {
          path: `${path}/${e.slug}`,
        });
      slugs.add(e.slug);
    }
  }
}

export async function buildAgentPackage(
  db: Database,
  key: string,
  selfUrl: string,
  row: repo.agents.AgentRow,
  authorization?: PackageAuthorization,
) {
  const limit = (n: number, max: number, msg: string) => assertLimit(n, max, msg, 'CONFLICT');
  const ra = repo.agents;
  const children = await ra.listSubAgents(db, row.id);
  limit(
    children.length,
    L.subAgents,
    `该智能体有 ${children.length} 个子智能体，超过导出上限 ${L.subAgents} 个；请先减少子智能体`,
  );
  const agentIds = [row.id, ...children.map((c) => c.id)];
  const [serversByAgent, skillsByAgent, ruleRows, styleRows, workflows] = await Promise.all([
    ra.getBoundServersByAgentIds(db, agentIds),
    ra.getBoundSkillsByAgentIds(db, agentIds),
    db
      .select()
      .from(rulesTable)
      .where(inArray(rulesTable.agentId, agentIds))
      .orderBy(asc(rulesTable.agentId), asc(rulesTable.slug)),
    db
      .select()
      .from(outputStylesTable)
      .where(inArray(outputStylesTable.agentId, agentIds))
      .orderBy(asc(outputStylesTable.agentId), asc(outputStylesTable.slug)),
    row.parentId === null ? repo.workflows.listWorkflows(db, row.id) : Promise.resolve([]),
  ]);
  const rulesMap = groupBy(ruleRows, (r) => r.agentId);
  const stylesMap = groupBy(styleRows, (s) => s.agentId);
  const rootServers = serversByAgent.get(row.id) ?? [];
  const rootSkills = skillsByAgent.get(row.id) ?? [];
  const allServers = core.unionById([
    rootServers,
    ...children.map((c) => serversByAgent.get(c.id) ?? []),
  ]);
  const allSkills = core.unionById([
    rootSkills,
    ...children.map((c) => skillsByAgent.get(c.id) ?? []),
  ]);
  limit(
    allServers.length,
    L.resources,
    `导出包含 ${allServers.length} 个 Server，超过上限 ${L.resources}；请先减少绑定`,
  );
  limit(
    allSkills.length,
    L.resources,
    `导出包含 ${allSkills.length} 个技能，超过上限 ${L.resources}；请先减少绑定`,
  );

  const authAll = async <T extends { id: string; ownerBusinessId: string | null }>(
    kind: PackageResourceAuthorization['kind'],
    list: T[],
  ) => {
    for (const item of list)
      await authorization?.authorizeResource?.({
        kind,
        resourceId: item.id,
        ownerBusinessId: item.ownerBusinessId,
      });
  };
  await authAll('server', allServers);
  await authAll('skill', allSkills);
  const skillFiles = await repo.skillFiles.getSkillFilesBySkillIds(
    db,
    allSkills.map((s) => s.id),
  );
  const withFiles = (skill: SkillRow): core.WorkspaceSkill => ({
    ...repo.skills.toSkillDefinition(skill),
    files: skillFiles.get(skill.id) ?? [],
  });
  limit(
    workflows.length,
    L.workflows,
    `该智能体有 ${workflows.length} 个工作流，超过导出上限 ${L.workflows} 个；请先减少工作流`,
  );
  const rootRules = rulesMap.get(row.id) ?? [];
  const rootStyles = stylesMap.get(row.id) ?? [];
  assertDefLimits(rootRules, rootStyles, row.slug, '');
  for (const c of children)
    assertDefLimits(
      rulesMap.get(c.id) ?? [],
      stylesMap.get(c.id) ?? [],
      c.slug,
      `${P.agentsDir}${c.slug}.md`,
    );
  for (const s of allSkills) assertSkillResourcePaths(s.slug, skillFiles.get(s.id) ?? [], 'export');

  const files: Record<string, string> = {};
  const allSrvEntries = allServers.map((s) => ({
    name: s.name,
    entry: toPreviewEntry(s, selfUrl),
  }));
  const selectedStyle = rootStyles.find((s) => s.isSelected)?.slug ?? null;
  const hookFiles = await repo.hooks.listHookFiles(db, row.id);
  limit(
    hookFiles.length,
    L.hookFiles,
    `该智能体有 ${hookFiles.length} 个 hook 脚本，超过导出上限 ${L.hookFiles} 个；请先减少脚本`,
  );
  const ws = core.renderWorkspace(
    core.toWorkspaceInput({
      agent: { ...row, serverNames: rootServers.map((s) => s.name) },
      servers: allSrvEntries,
      skills: rootSkills.map(withFiles),
      subAgents: children.map((c) => ({
        ...c,
        serverNames: (serversByAgent.get(c.id) ?? []).map((s) => s.name),
        skills: (skillsByAgent.get(c.id) ?? []).map(withFiles),
      })),
      rules: toRules(rootRules),
      outputStyles: toStyles(rootStyles),
      selectedOutputStyle: selectedStyle,
    }),
  );
  files[P.claudeMd] = ws.claudeMd;
  files[P.mcpJson] = ws.mcpJson;
  for (const r of rootRules) files[`${P.rulesDir}${r.slug}.md`] = core.renderRuleMd(r);
  for (const s of rootStyles)
    files[`${P.outputStylesDir}${s.slug}.md`] = core.renderOutputStyleMd(s);
  for (const w of workflows) files[`${P.workflowsDir}${w.slug}.js`] = w.content;
  const executablePaths: string[] = [];
  for (const f of hookFiles) {
    const path = `${P.hooksDir}${f.path}`;
    files[path] = f.content;
    if (f.executable) executablePaths.push(path);
  }
  const settings = {
    env: sp.PORTABLE_TODO_ENV,
    ...(selectedStyle === null ? {} : { outputStyle: selectedStyle }),
    ...(row.hooksEnabled && row.hooksConfig ? { hooks: row.hooksConfig } : {}),
  };
  files[P.settings] = `${JSON.stringify(settings, null, 2)}\n`;
  for (const skill of allSkills) {
    const base = `${P.skillsDir}${skill.slug}/`;
    files[`${base}SKILL.md`] = core.renderSkillMd(withFiles(skill));
    for (const f of skillFiles.get(skill.id) ?? []) files[`${base}${f.path}`] = f.content;
  }
  for (const c of children) {
    files[`${P.agentsDir}${c.slug}.md`] = core.renderSubAgentMd({
      agent: core.toWorkspaceAgent({
        ...c,
        serverNames: (serversByAgent.get(c.id) ?? []).map((s) => s.name),
      }),
      servers: allSrvEntries,
      skills: (skillsByAgent.get(c.id) ?? []).map(withFiles),
    });
  }
  const genIds = allServers.filter((s) => s.kind === 'generated').map((s) => s.id);
  const toolRows = genIds.length
    ? await db
        .select()
        .from(apiToolsTable)
        .where(inArray(apiToolsTable.serverId, genIds))
        .orderBy(asc(apiToolsTable.createdAt), asc(apiToolsTable.id))
    : [];
  const toolsById = groupBy(toolRows, (t) => t.serverId);
  const runtimeEnv =
    row.runtimeEnvironmentId === null
      ? null
      : await repo.runtimeEnvironments.getRuntimeEnvironmentRow(db, row.runtimeEnvironmentId);
  if (row.runtimeEnvironmentId !== null && runtimeEnv === null)
    core.fail('CONFLICT', '该专家绑定的运行环境已不存在，无法导出；请重新选择运行环境');
  if (runtimeEnv) await authAll('runtime_environment', [runtimeEnv]);

  const parsed = sp.agentPackageSidecarSchema.safeParse({
    version: sp.AGENT_PACKAGE_SIDECAR_VERSION,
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
      serverNames: rootServers.map((s) => s.name),
      skillSlugs: rootSkills.map((s) => s.slug),
      ...(runtimeEnv === null ? {} : { runtimeEnvironmentName: runtimeEnv.name }),
    },
    servers: await Promise.all(
      allServers.map((s) =>
        toExportedServer(
          s,
          key,
          s.kind === 'generated' ? (toolsById.get(s.id) ?? []) : undefined,
          selfUrl,
        ),
      ),
    ),
    subAgents: children.map((c) => ({
      slug: c.slug,
      permissionMode: c.permissionMode,
      maxBudgetUsd: Number(c.maxBudgetUsd),
      timeoutMs: c.timeoutMs,
      enabled: c.enabled,
      allowedTools: c.allowedTools,
      disallowedTools: c.disallowedTools,
      rules: toRules(rulesMap.get(c.id) ?? []),
      outputStyles: toStyles(stylesMap.get(c.id) ?? []),
    })),
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.map(String).join('/');
    const msg = `智能体定义无法导出：${issue?.message ?? '字段不合法'}`;
    core.fail('INVALID_INPUT', msg, path === undefined ? undefined : { path });
  }
  files[sp.AGENT_PACKAGE_SIDECAR] = `${JSON.stringify(parsed.data, null, 2)}\n`;
  const boundPlugins =
    (await repo.plugins.listAgentPluginBindingInputs(db, [row.id])).get(row.id) ?? [];
  if (authorization?.authorizeResource) {
    for (const b of boundPlugins) {
      const p = await repo.plugins.getPlugin(db, b.pluginId);
      if (p) await authAll('plugin', [p]);
    }
  }
  const warnings = boundPlugins.length
    ? [
        `该专家绑定了 ${boundPlugins.length} 个插件，插件代码不随专家包导出；导入后需要在本机插件库重新绑定`,
      ]
    : [];
  return { files, slug: row.slug, warnings, executablePaths };
}

export async function packAgentPackage(pkg: {
  files: Record<string, string>;
  executablePaths?: readonly string[];
}) {
  const execs = new Set(pkg.executablePaths);
  const entries = Object.entries(pkg.files).map(([path, data]) => ({
    path,
    data,
    executable: execs.has(path),
  }));
  try {
    return await encodeZipArchive(entries, {
      maxEntries: sp.AGENT_PACKAGE_MAX_ENTRIES,
      maxUncompressedBytes: sp.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
      maxArchiveBytes: sp.AGENT_PACKAGE_MAX_BYTES,
      verify: true,
    });
  } catch (err) {
    if (core.isAppError(err) && err.code === 'CONFLICT') {
      if (err.message.startsWith(`ZIP 解压后总大小超过 ${sp.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES}`))
        core.fail('CONFLICT', '专家包解压后超过 4 MiB，请减少提示词、技能或工具定义后重试', {
          cause: err,
        });
      if (err.message.startsWith(`ZIP 包压缩后超过 ${sp.AGENT_PACKAGE_MAX_BYTES}`))
        core.fail('CONFLICT', '专家包超过 1 MiB，请减少提示词、技能或工具定义后重试', {
          cause: err,
        });
    }
    throw err;
  }
}
