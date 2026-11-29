import {
  fail,
  parseChildAgentMd,
  parseClaudeMd,
  parseOutputStyleMd,
  parseRuleMd,
  parseSkillMd,
  parseWorkflowMeta,
} from '@agentport/core';
import type { AgentPackageSidecar } from '@agentport/shared';
import {
  AGENT_PACKAGE_LIMITS,
  AGENT_PACKAGE_PATHS,
  AGENT_PACKAGE_SIDECAR,
  AGENT_PACKAGE_SIDECAR_VERSION,
  agentHookFileInputSchema,
  agentHookFilePathSchema,
  agentHooksConfigSchema,
  agentPackageSidecarSchema,
  slugSchema,
} from '@agentport/shared';
import { MCP_JSON_INVALID_MESSAGE } from '../../../http/errors.js';
import { assertLimit, assertSkillResourcePaths, checkAllowedTools } from './shared.js';

const ROOT_FILES = new Set<string>([
  AGENT_PACKAGE_PATHS.claudeMd,
  AGENT_PACKAGE_PATHS.mcpJson,
  AGENT_PACKAGE_PATHS.settings,
  AGENT_PACKAGE_SIDECAR,
]);
const MD_DIRS = [
  AGENT_PACKAGE_PATHS.agentsDir,
  AGENT_PACKAGE_PATHS.rulesDir,
  AGENT_PACKAGE_PATHS.outputStylesDir,
] as const;

function isKnownPath(path: string): boolean {
  if (ROOT_FILES.has(path)) return true;
  for (const prefix of MD_DIRS) {
    if (path.startsWith(prefix)) return /^[^/]+\.md$/.test(path.slice(prefix.length));
  }
  if (path.startsWith(AGENT_PACKAGE_PATHS.skillsDir)) {
    const rest = path.slice(AGENT_PACKAGE_PATHS.skillsDir.length).split('/');
    return rest.length >= 2 && (rest[0] ?? '').length > 0;
  }
  if (path.startsWith(AGENT_PACKAGE_PATHS.workflowsDir)) {
    return /^[^/]+\.js$/.test(path.slice(AGENT_PACKAGE_PATHS.workflowsDir.length));
  }
  return (
    path.startsWith(AGENT_PACKAGE_PATHS.hooksDir) &&
    agentHookFilePathSchema.safeParse(path.slice(AGENT_PACKAGE_PATHS.hooksDir.length)).success
  );
}

function listMarkdown(files: Map<string, string>, prefix: string) {
  return [...files]
    .filter(([path]) => path.startsWith(prefix))
    .map(([path, content]) => ({ name: path.slice(prefix.length), path, content }))
    .filter((entry) => entry.name.endsWith('.md') && !entry.name.includes('/'))
    .map((entry) => ({ slug: entry.name.slice(0, -3), path: entry.path, content: entry.content }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

function duplicateSlugs(entries: Array<{ slug: string }>, label: string, path: string): void {
  const seen = new Set<string>();
  for (const { slug } of entries) {
    if (seen.has(slug)) fail('INVALID_INPUT', `${label}「${slug}」重复`, { path });
    seen.add(slug);
  }
}

function checkRefs(refs: string[], known: Set<string>, label: string, path: string): void {
  const seen = new Set<string>();
  for (const value of refs) {
    if (seen.has(value)) fail('INVALID_INPUT', `「${value}」被重复引用`, { path });
    seen.add(value);
    if (!known.has(value))
      fail('INVALID_INPUT', `引用的「${value}」不在包内的 ${label} 中`, { path });
  }
}

function parseJson(text: string, message: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return fail('INVALID_INPUT', message, { path });
  }
}

function parseSidecar(raw: unknown): AgentPackageSidecar {
  const parsed = agentPackageSidecarSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    fail('INVALID_INPUT', `${AGENT_PACKAGE_SIDECAR} 不合法：${issue?.message ?? '字段校验失败'}`, {
      path: `${AGENT_PACKAGE_SIDECAR}/${(issue?.path ?? []).map(String).join('/')}`,
    });
  }
  return parsed.data;
}

function parseSluggedMarkdown<T extends { slug: string }>(
  files: Map<string, string>,
  prefix: string,
  label: string,
  max: number,
  parseEntry: (content: string, slug: string, path: string) => T,
): T[] {
  const entries = listMarkdown(files, prefix);
  for (const file of entries) {
    if (!slugSchema.safeParse(file.slug).success) {
      fail('INVALID_INPUT', `${label}文件名「${file.slug}」必须是合法 slug`, { path: file.path });
    }
  }
  const items = entries.map((file) => parseEntry(file.content, file.slug, file.path));
  duplicateSlugs(items, label, prefix);
  assertLimit(
    items.length,
    max,
    `${label}超过 ${max} ${label === '规则' ? '条' : '个'}，请减少后重试`,
  );
  return items;
}

function readPortableSettings(settings: string | undefined): {
  outputStyle: string | null;
  hooks: Record<string, unknown> | null;
} {
  if (settings === undefined) return { outputStyle: null, hooks: null };
  const raw = parseJson(
    settings,
    '.claude/settings.json 不是合法 JSON',
    AGENT_PACKAGE_PATHS.settings,
  );
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail('INVALID_INPUT', '.claude/settings.json 顶层必须是对象', {
      path: AGENT_PACKAGE_PATHS.settings,
    });
  }
  if (Object.keys(raw).some((key) => key !== 'outputStyle' && key !== 'env' && key !== 'hooks')) {
    fail('INVALID_INPUT', '.claude/settings.json 含平台不支持的配置项', {
      path: AGENT_PACKAGE_PATHS.settings,
    });
  }
  const record = raw as Record<string, unknown>;
  if (record.outputStyle !== undefined && typeof record.outputStyle !== 'string') {
    fail('INVALID_INPUT', '.claude/settings.json 的 outputStyle 必须是字符串', {
      path: `${AGENT_PACKAGE_PATHS.settings}/outputStyle`,
    });
  }
  const parsedHooks = agentHooksConfigSchema.safeParse(record.hooks);
  if (!parsedHooks.success) {
    fail('INVALID_INPUT', '.claude/settings.json 的 hooks 配置无效或超过大小上限', {
      path: `${AGENT_PACKAGE_PATHS.settings}/hooks`,
    });
  }
  return {
    outputStyle: typeof record.outputStyle === 'string' ? record.outputStyle : null,
    hooks: parsedHooks.data,
  };
}

export function parseAgentPackage(
  files: Map<string, string>,
  options: { slug?: string; name?: string; executables?: ReadonlyMap<string, boolean> },
) {
  for (const path of files.keys()) {
    if (!isKnownPath(path)) fail('INVALID_INPUT', `包内包含平台不支持的路径「${path}」`, { path });
  }
  const claudeMd = files.get(AGENT_PACKAGE_PATHS.claudeMd);
  if (claudeMd === undefined) {
    fail('INVALID_INPUT', '专家包缺少根 CLAUDE.md；它承载智能体的系统提示', {
      path: AGENT_PACKAGE_PATHS.claudeMd,
    });
  }
  const parsedClaude = parseClaudeMd(claudeMd);
  const sidecarText = files.get(AGENT_PACKAGE_SIDECAR);
  let sidecar: AgentPackageSidecar;
  if (sidecarText === undefined) {
    const mcpJson = files.get(AGENT_PACKAGE_PATHS.mcpJson);
    if (mcpJson !== undefined) {
      const parsedMcp = parseJson(mcpJson, MCP_JSON_INVALID_MESSAGE, AGENT_PACKAGE_PATHS.mcpJson);
      const servers =
        typeof parsedMcp === 'object' && parsedMcp !== null
          ? (parsedMcp as { mcpServers?: unknown }).mcpServers
          : undefined;
      if (typeof servers === 'object' && servers !== null && Object.keys(servers).length > 0) {
        fail(
          'INVALID_INPUT',
          '目录包含 MCP 配置；连接器绑定与凭据属于平台元数据，请附带 agentport.json 或先在平台创建连接器',
          { path: AGENT_PACKAGE_PATHS.mcpJson },
        );
      }
    }
    const rawSlug = options.slug ?? parsedClaude.name;
    if (!slugSchema.safeParse(rawSlug).success) {
      fail(
        'INVALID_INPUT',
        '没有 sidecar 时 slug 必须由 ?slug= 提供，或 CLAUDE.md 首行本身就是合法 slug',
        {
          path: 'slug',
        },
      );
    }
    sidecar = parseSidecar({
      version: AGENT_PACKAGE_SIDECAR_VERSION,
      agent: { slug: rawSlug, name: options.name ?? parsedClaude.name },
    });
  } else {
    sidecar = parseSidecar(
      parseJson(sidecarText, `${AGENT_PACKAGE_SIDECAR} 不是合法 JSON`, AGENT_PACKAGE_SIDECAR),
    );
  }
  const rootInput = {
    slug: options.slug ?? sidecar.agent.slug,
    name: options.name ?? sidecar.agent.name,
    role: sidecar.agent.role,
    description: sidecar.agent.description,
    model: sidecar.agent.model,
    systemPrompt: parsedClaude.systemPrompt,
    allowedTools: checkAllowedTools(sidecar.agent.allowedTools, `${AGENT_PACKAGE_SIDECAR}/agent`),
    disallowedTools: sidecar.agent.disallowedTools,
    pluginBindings: [],
    permissionMode: sidecar.agent.permissionMode,
    uiFormat: sidecar.agent.uiFormat,
    maxTurns: sidecar.agent.maxTurns,
    maxBudgetUsd: sidecar.agent.maxBudgetUsd,
    monthlyBudgetUsd: sidecar.agent.monthlyBudgetUsd,
    budgetAlertRatio: sidecar.agent.budgetAlertRatio,
    timeoutMs: sidecar.agent.timeoutMs,
    ...(sidecar.agent.effort === undefined ? {} : { effort: sidecar.agent.effort }),
    enabled: sidecar.agent.enabled,
    visibility: 'private' as const,
    tags: [],
  };
  const rules = parseSluggedMarkdown(
    files,
    AGENT_PACKAGE_PATHS.rulesDir,
    '规则',
    AGENT_PACKAGE_LIMITS.rules,
    parseRuleMd,
  );
  const portableSettings = readPortableSettings(files.get(AGENT_PACKAGE_PATHS.settings));
  const selectedStyle = portableSettings.outputStyle;
  const hookFiles = [...files]
    .filter(([path]) => path.startsWith(AGENT_PACKAGE_PATHS.hooksDir))
    .map(([path, content]) => {
      const parsed = agentHookFileInputSchema.safeParse({
        path: path.slice(AGENT_PACKAGE_PATHS.hooksDir.length),
        content,
        executable: options.executables?.get(path) ?? false,
      });
      if (!parsed.success) {
        fail(
          'INVALID_INPUT',
          `hook 脚本不合法：${parsed.error.issues[0]?.message ?? '字段校验失败'}`,
          {
            path,
          },
        );
      }
      return parsed.data;
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  assertLimit(
    hookFiles.length,
    AGENT_PACKAGE_LIMITS.hookFiles,
    `hook 脚本超过 ${AGENT_PACKAGE_LIMITS.hookFiles} 个，请减少后重试`,
  );
  const styleBodies = parseSluggedMarkdown(
    files,
    AGENT_PACKAGE_PATHS.outputStylesDir,
    '输出风格',
    AGENT_PACKAGE_LIMITS.outputStyles,
    parseOutputStyleMd,
  );
  const styles = styleBodies.map((style) => ({
    ...style,
    isSelected: style.slug === selectedStyle,
  }));
  if (selectedStyle !== null && !styleBodies.some((style) => style.slug === selectedStyle)) {
    fail('INVALID_INPUT', `.claude/settings.json 引用的输出风格「${selectedStyle}」不存在`, {
      path: AGENT_PACKAGE_PATHS.settings,
    });
  }
  const workflowList = [...files]
    .filter(([path]) => path.startsWith(AGENT_PACKAGE_PATHS.workflowsDir))
    .map(([path, content]) => {
      const slug = path.slice(AGENT_PACKAGE_PATHS.workflowsDir.length).replace(/\.js$/, '');
      if (!slugSchema.safeParse(slug).success) {
        fail('INVALID_INPUT', `工作流文件名「${slug}」必须是合法 slug`, { path });
      }
      return { slug, ...parseWorkflowMeta(content), content };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
  duplicateSlugs(workflowList, '工作流', AGENT_PACKAGE_PATHS.workflowsDir);
  assertLimit(
    workflowList.length,
    AGENT_PACKAGE_LIMITS.workflows,
    `工作流超过 ${AGENT_PACKAGE_LIMITS.workflows} 个，请减少后重试`,
  );
  const skillDirectories = new Map<string, Map<string, string>>();
  for (const [path, content] of files) {
    if (!path.startsWith(AGENT_PACKAGE_PATHS.skillsDir)) continue;
    const [slug = '', ...rest] = path.slice(AGENT_PACKAGE_PATHS.skillsDir.length).split('/');
    const entries = skillDirectories.get(slug) ?? new Map<string, string>();
    entries.set(rest.join('/'), content);
    skillDirectories.set(slug, entries);
  }
  const skillList = [...skillDirectories]
    .map(([slug, entries]) => {
      const skillMd = entries.get('SKILL.md');
      if (skillMd === undefined) {
        fail('INVALID_INPUT', `技能「${slug}」缺少 SKILL.md`, {
          path: `${AGENT_PACKAGE_PATHS.skillsDir}${slug}/SKILL.md`,
        });
      }
      const resources = [...entries]
        .filter(([path]) => path !== 'SKILL.md')
        .map(([path, content]) => ({ path, content }))
        .sort((a, b) => a.path.localeCompare(b.path));
      return {
        ...parseSkillMd(skillMd, { slug }).skill,
        files: assertSkillResourcePaths(slug, resources),
      };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
  assertLimit(
    skillList.length,
    AGENT_PACKAGE_LIMITS.resources,
    `技能数量超过 ${AGENT_PACKAGE_LIMITS.resources} 个`,
  );
  const serverNames = new Set(sidecar.servers.map((server) => server.name));
  if (serverNames.size !== sidecar.servers.length) {
    fail('INVALID_INPUT', 'sidecar 中 Server 名称重复', {
      path: `${AGENT_PACKAGE_SIDECAR}/servers`,
    });
  }
  const skillSlugs = new Set(skillList.map((skill) => skill.slug));
  checkRefs(sidecar.agent.serverNames, serverNames, 'servers', `${AGENT_PACKAGE_SIDECAR}/agent`);
  checkRefs(sidecar.agent.skillSlugs, skillSlugs, 'skills', `${AGENT_PACKAGE_SIDECAR}/agent`);
  const childFiles = listMarkdown(files, AGENT_PACKAGE_PATHS.agentsDir);
  assertLimit(
    childFiles.length,
    AGENT_PACKAGE_LIMITS.subAgents,
    `子智能体超过 ${AGENT_PACKAGE_LIMITS.subAgents} 个`,
  );
  const sidecarChildren = new Map(sidecar.subAgents.map((child) => [child.slug, child]));
  const children = childFiles.map((file) => {
    const parsed = parseChildAgentMd(file.content, file.path);
    if (parsed.slug !== file.slug) {
      fail('INVALID_INPUT', '子智能体文件名必须与 frontmatter 的 name 一致', { path: file.path });
    }
    checkRefs(parsed.skills, skillSlugs, 'skills', file.path);
    checkRefs(parsed.mcpServers, serverNames, 'servers', file.path);
    const meta = sidecarChildren.get(parsed.slug);
    duplicateSlugs(meta?.rules ?? [], '子定义规则', `${AGENT_PACKAGE_SIDECAR}/subAgents`);
    duplicateSlugs(
      meta?.outputStyles ?? [],
      '子定义输出风格',
      `${AGENT_PACKAGE_SIDECAR}/subAgents`,
    );
    if ((meta?.outputStyles ?? []).filter((style) => style.isSelected).length > 1) {
      fail('INVALID_INPUT', '子定义最多只能选中一个输出风格', {
        path: `${AGENT_PACKAGE_SIDECAR}/subAgents`,
      });
    }
    return {
      input: {
        slug: parsed.slug,
        name: parsed.name,
        role: '通用助手',
        description: parsed.description,
        model: parsed.model,
        systemPrompt: parsed.systemPrompt,
        allowedTools: checkAllowedTools(
          meta?.allowedTools ?? [],
          `${AGENT_PACKAGE_SIDECAR}/subAgents`,
        ),
        disallowedTools: parsed.disallowedTools,
        pluginBindings: [],
        permissionMode: meta?.permissionMode ?? 'default',
        uiFormat: 'markdown' as const,
        maxTurns: parsed.maxTurns,
        maxBudgetUsd: meta?.maxBudgetUsd ?? 2,
        monthlyBudgetUsd: null,
        budgetAlertRatio: 0.8,
        timeoutMs: meta?.timeoutMs ?? 600000,
        ...(parsed.effort === undefined ? {} : { effort: parsed.effort }),
        enabled: meta?.enabled ?? true,
        visibility: 'private' as const,
        tags: [],
      },
      serverNames: parsed.mcpServers,
      skillSlugs: parsed.skills,
      rules: meta?.rules ?? [],
      outputStyles: meta?.outputStyles ?? [],
    };
  });
  duplicateSlugs(
    children.map((child) => ({ slug: child.input.slug })),
    '子智能体',
    AGENT_PACKAGE_PATHS.agentsDir,
  );
  for (const child of sidecar.subAgents) {
    if (!childFiles.some((file) => file.slug === child.slug)) {
      fail('INVALID_INPUT', `sidecar 引用的子智能体「${child.slug}」缺少子定义文件`, {
        path: `${AGENT_PACKAGE_PATHS.agentsDir}${child.slug}.md`,
      });
    }
  }
  return {
    agent: {
      input: rootInput,
      serverNames: sidecar.agent.serverNames,
      skillSlugs: sidecar.agent.skillSlugs,
    },
    servers: sidecar.servers,
    children,
    skills: skillList,
    workflows: workflowList,
    rules,
    styles,
    hooks: { config: portableSettings.hooks, files: hookFiles },
    ...(sidecar.agent.runtimeEnvironmentName === undefined
      ? {}
      : { runtimeEnvironmentName: sidecar.agent.runtimeEnvironmentName }),
  };
}
