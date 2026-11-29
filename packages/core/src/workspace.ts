import {
  type AgentInput,
  agentHookFilePathSchema,
  agentHooksConfigSchema,
  disallowedToolsFor,
  displayNameSchema,
  type McpJsonArtifactEntry,
  type MemoryPolicy,
  type OpenUiToolDescriptor,
  type PreviewMcpJsonArtifactEntry,
  SANDBOX_RUNTIME_ENV,
  slugSchema,
  type WorkspaceFiles,
} from '@agentport/shared';
import { fail } from './errors.js';
import { CHILD_AGENT_FRONTMATTER_KEYS } from './official-files.js';
import type { SkillProvenance } from './skill-md.js';
import { renderClaudeMd, wrapGeneratedSuffix } from './workspace-claude.js';

export type { WorkspaceFiles };

export interface WorkspaceAgent {
  slug: string;
  name: string;
  description?: string;
  model: string;
  systemPrompt: string;
  maxTurns: number;
  permissionMode?: AgentInput['permissionMode'];
  uiFormat?: AgentInput['uiFormat'];
  effort?: AgentInput['effort'] | null;
  allowedTools?: string[];
  disallowedTools?: string[];
  serverNames?: string[];
  skills?: WorkspaceSkill[];
}

export interface WorkspaceSkill extends SkillProvenance {
  slug: string;
  name: string;
  description: string;
  body: string;
  files?: Array<{ path: string; content: string }>;
}

export interface WorkspaceInput<
  TEntry extends McpJsonArtifactEntry | PreviewMcpJsonArtifactEntry = McpJsonArtifactEntry,
> {
  agent: WorkspaceAgent;
  servers: Array<{ name: string; entry: TEntry }>;
  skills?: WorkspaceSkill[];
  subAgents?: WorkspaceAgent[];
  workflows?: Array<{ slug: string; content: string }>;
  rules?: Array<{ slug: string; content: string; globs?: string }>;
  outputStyles?: Array<{
    slug: string;
    description: string;
    keepCodingInstructions: boolean;
    body: string;
  }>;
  selectedOutputStyle?: string | null;
  hooks?: Record<string, unknown> | null;
  hookFiles?: Array<{ path: string; content: string; executable: boolean }>;
  plugins?: WorkspacePlugin[];
  toolsAllow?: string[];
  toolsDeny?: string[];
  openuiTools?: OpenUiToolDescriptor[];
  memoryPolicy?: MemoryPolicy;
}

export interface WorkspacePlugin {
  slug: string;
  runtimeName: string;
  skillNames: string[];
  mcpServerNames: string[];
  hasAgents: boolean;
  files: Array<{ path: string; content: string; executable: boolean }>;
}

const yamlString = (value: string): string => JSON.stringify(value);
const yamlList = (values: string[]): string => `[${values.map(yamlString).join(', ')}]`;
type FrontmatterField = readonly [string, string | readonly string[] | undefined];

function renderFrontmatter(entries: readonly FrontmatterField[]): string[] {
  const lines: string[] = [];
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length > 0) lines.push(`${key}:`, ...value.map((i) => `  - ${yamlString(i)}`));
    } else lines.push(`${key}: ${value}`);
  }
  return lines.length === 0 ? [] : ['---', ...lines, '---'];
}

function assertDisplayName(name: string): void {
  const parsed = displayNameSchema.safeParse(name);
  if (!parsed.success) {
    fail('INVALID_INPUT', `显示名无效：${parsed.error.issues[0]?.message}`, { path: '/name' });
  }
}

function splitGlobs(value: string): string[] {
  const patterns: string[] = [];
  let depth = 0;
  let inBracket = false;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\') i++;
    else if (ch === '[') inBracket = true;
    else if (ch === ']') inBracket = false;
    else if (!inBracket && ch === '{') depth++;
    else if (!inBracket && ch === '}') depth = Math.max(0, depth - 1);
    else if (!inBracket && ch === ',' && depth === 0) {
      patterns.push(value.slice(start, i));
      start = i + 1;
    }
  }
  patterns.push(value.slice(start));
  return patterns.map((p) => p.trim()).filter(Boolean);
}

export function renderOutputStyleMd(style: {
  slug: string;
  description: string;
  keepCodingInstructions: boolean;
  body: string;
}): string {
  return [
    ...renderFrontmatter([
      ['name', yamlString(style.slug)],
      ['description', style.description ? yamlString(style.description) : undefined],
      ['keep-coding-instructions', style.keepCodingInstructions ? 'true' : 'false'],
    ]),
    '',
    style.body.trim(),
    '',
  ].join('\n');
}

export function renderRuleMd(rule: { slug: string; content: string; globs?: string }): string {
  const globs = splitGlobs(rule.globs ?? '');
  return globs.length === 0
    ? `${rule.content.trim()}\n`
    : [...renderFrontmatter([['paths', globs]]), '', rule.content.trim(), ''].join('\n');
}

function renderAgentMd<TEntry extends McpJsonArtifactEntry | PreviewMcpJsonArtifactEntry>(
  input: WorkspaceInput<TEntry>,
  standalone = false,
): string {
  const { agent, servers, skills = [] } = input;
  const bound = agent.serverNames;
  const ownNames = bound ?? servers.map((s) => s.name);
  const ownServers = servers.filter((s) => ownNames.includes(s.name));
  const hasSubAgents = (input.subAgents ?? []).length > 0;
  const baseTools = [
    ...new Set([
      'Bash',
      ...(input.toolsAllow?.length ? input.toolsAllow : ownServers.map((s) => `mcp__${s.name}__*`)),
    ]),
  ];
  const disallowed = [
    ...new Set([
      // 文件工具禁用只留给主定义；子定义靠官方 memory: project 读写自己的记忆目录，
      // 平台默认禁用会覆盖 SDK 对这三个工具的自动启用。用户显式 deny 仍在末尾合并。
      ...disallowedToolsFor({
        allowedTools: input.toolsAllow ?? [],
        allowSubAgents: !standalone && hasSubAgents,
        keepFileTools: standalone,
      }),
      ...(bound === undefined
        ? []
        : servers.filter((s) => !ownNames.includes(s.name)).map((s) => `mcp__${s.name}`)),
      ...(input.toolsDeny ?? []),
    ]),
  ];
  const summary =
    agent.systemPrompt
      .split('\n')
      .map((l) => l.trim().replace(/^#+\s*/, ''))
      .find(Boolean) ?? `${agent.name} 智能体`;
  const description =
    agent.description?.trim() || (summary.length > 200 ? `${summary.slice(0, 200)}…` : summary);
  const entries: FrontmatterField[] = [
    ['name', yamlString(agent.slug)],
    ['description', yamlString(description)],
    ['model', yamlString(agent.model)],
    [
      'tools',
      standalone
        ? undefined
        : yamlList(hasSubAgents ? [...new Set([...baseTools, 'Agent'])] : baseTools),
    ],
    ['memory', standalone ? 'project' : undefined],
    [
      'mcpServers',
      standalone && bound !== undefined && ownServers.length > 0
        ? ownServers.map((s) => s.name)
        : undefined,
    ],
    ['disallowedTools', yamlList(disallowed)],
    ['maxTurns', `${agent.maxTurns}`],
    ['skills', skills.length > 0 ? yamlList(skills.map((s) => s.slug)) : undefined],
    ['effort', agent.effort ? yamlString(agent.effort) : undefined],
  ];
  const header = [
    ...renderFrontmatter(
      entries.filter(([k]) => !standalone || CHILD_AGENT_FRONTMATTER_KEYS.has(k)),
    ),
    '',
    `# ${agent.name}`,
    '',
    description,
  ];
  if (standalone) {
    return wrapGeneratedSuffix(
      [...header, '', agent.systemPrompt.trim()],
      '你是被父智能体同步调用的：直接执行任务并返回最终文本。\n不要再委派给其他智能体（`Agent`/`TaskStop` 已禁用）。\n不能向用户提问（`AskUserQuestion` 仅主会话可用）；缺少关键信息时在最终文本里说明，由父智能体决定是否向用户确认。',
    );
  }
  const ref = hasSubAgents
    ? '完整系统提示见 `CLAUDE.md`；需要时用 `Agent` 工具委派给 `CLAUDE.md` 中列出的子智能体。'
    : '完整系统提示见 `CLAUDE.md`。';
  return `${header.join('\n')}\n\n${ref}\n`;
}

export function renderSubAgentMd(input: {
  agent: WorkspaceAgent;
  servers: Array<{ name: string; entry: McpJsonArtifactEntry | PreviewMcpJsonArtifactEntry }>;
  skills?: WorkspaceSkill[];
}): string {
  assertDisplayName(input.agent.name);
  return renderAgentMd(
    {
      agent: input.agent,
      servers: input.servers,
      skills: input.skills ?? [],
      ...(input.agent.allowedTools?.length ? { toolsAllow: input.agent.allowedTools } : {}),
      ...(input.agent.disallowedTools?.length ? { toolsDeny: input.agent.disallowedTools } : {}),
    },
    true,
  );
}

export function renderSkillMd(skill: WorkspaceSkill): string {
  assertDisplayName(skill.name);
  return [
    ...renderFrontmatter([
      ['name', yamlString(skill.slug)],
      ['description', yamlString(skill.description)],
      ['license', skill.license === undefined ? undefined : yamlString(skill.license)],
      [
        'compatibility',
        skill.compatibility === undefined ? undefined : yamlString(skill.compatibility),
      ],
      ['metadata', skill.metadata === undefined ? undefined : JSON.stringify(skill.metadata)],
    ]),
    '',
    `# ${skill.name}`,
    '',
    skill.body.trim(),
    '',
  ].join('\n');
}

export function unionById<T extends { id: string }>(lists: readonly (readonly T[])[]): T[] {
  const out = new Map<string, T>();
  for (const list of lists) for (const item of list) if (!out.has(item.id)) out.set(item.id, item);
  return [...out.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function renderWorkspace<
  TEntry extends McpJsonArtifactEntry | PreviewMcpJsonArtifactEntry = McpJsonArtifactEntry,
>(input: WorkspaceInput<TEntry>): WorkspaceFiles {
  assertDisplayName(input.agent.name);
  const hooks = input.hooks ?? null;
  if (hooks !== null && !agentHooksConfigSchema.safeParse(hooks).success) {
    fail('INVALID_INPUT', 'hooks 配置无效或超过大小上限', { path: '/hooks' });
  }
  const allSkills = new Map<string, WorkspaceSkill>();
  for (const skill of [
    ...(input.skills ?? []),
    ...(input.subAgents ?? []).flatMap((a) => a.skills ?? []),
  ]) {
    if (!allSkills.has(skill.slug)) allSkills.set(skill.slug, skill);
  }
  const workflows = (input.workflows ?? []).map((w) => {
    if (!slugSchema.safeParse(w.slug).success)
      fail('INVALID_INPUT', `工作流 slug 无效：${w.slug}`, { path: '/workflows' });
    return w;
  });
  const hookFiles = (input.hookFiles ?? []).map((f) => {
    if (!agentHookFilePathSchema.safeParse(f.path).success)
      fail('INVALID_INPUT', `hook 脚本路径无效：${f.path}`, { path: '/hooks' });
    return f;
  });
  return {
    mcpJson: `${JSON.stringify({ mcpServers: Object.fromEntries(input.servers.map((s) => [s.name, s.entry])) }, null, 2)}\n`,
    claudeMd: renderClaudeMd(input),
    agentMd: renderAgentMd(input),
    skills: [...allSkills.values()].map((s) => ({
      slug: s.slug,
      content: renderSkillMd(s),
      files: s.files ?? [],
    })),
    subAgents: (input.subAgents ?? []).map((a) => ({
      slug: a.slug,
      content: renderSubAgentMd({
        agent: a,
        servers: input.servers,
        ...(a.skills ? { skills: a.skills } : {}),
      }),
    })),
    workflows,
    rules: (input.rules ?? []).map((r) => ({ slug: r.slug, content: renderRuleMd(r) })),
    outputStyles: (input.outputStyles ?? []).map((s) => ({
      slug: s.slug,
      content: renderOutputStyleMd(s),
    })),
    selectedOutputStyle: input.selectedOutputStyle ?? null,
    hookFiles,
    plugins: (input.plugins ?? []).map((p) => ({ slug: p.slug, files: p.files })),
    settingsJson: `${JSON.stringify(
      {
        env: SANDBOX_RUNTIME_ENV,
        ...(input.selectedOutputStyle ? { outputStyle: input.selectedOutputStyle } : {}),
        ...(hooks !== null && Object.keys(hooks).length > 0 ? { hooks } : {}),
      },
      null,
      2,
    )}\n`,
  };
}
