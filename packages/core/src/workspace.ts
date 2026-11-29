import * as s from '@agentport/shared';
import { invalidInput } from './errors.js';
import {
  CHILD_AGENT_FRONTMATTER_KEYS,
  escapeGeneratedBoundaryLines,
  GENERATED_SUFFIX_END,
  GENERATED_SUFFIX_START,
  type SkillProvenance,
} from './official-files.js';
import { openuiSystemPrompt } from './openui.js';
import { isRecord } from './record.js';

export type WorkspaceFiles = s.WorkspaceFiles;
export interface WorkspaceAgent {
  slug: string;
  name: string;
  description?: string;
  model: string;
  systemPrompt: string;
  maxTurns: number;
  permissionMode?: s.AgentInput['permissionMode'];
  uiFormat?: s.AgentInput['uiFormat'];
  effort?: s.AgentInput['effort'] | null;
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
export interface WorkspacePlugin {
  slug: string;
  runtimeName: string;
  skillNames: string[];
  mcpServerNames: string[];
  hasAgents: boolean;
  files: Array<{ path: string; content: string; executable: boolean }>;
}
export interface WorkspaceInput<
  TEntry extends s.McpJsonArtifactEntry | s.PreviewMcpJsonArtifactEntry = s.McpJsonArtifactEntry,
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
  openuiTools?: s.OpenUiToolDescriptor[];
  memoryPolicy?: s.MemoryPolicy;
}

const yamlStr = (v: string) => JSON.stringify(v);
const yamlList = (vs: string[]) => `[${vs.map(yamlStr).join(', ')}]`;
type FrontmatterField = readonly [string, string | readonly string[] | undefined];

function renderFrontmatter(entries: readonly FrontmatterField[]) {
  const lines = entries.flatMap(([k, v]) =>
    v === undefined
      ? []
      : Array.isArray(v)
        ? v.length
          ? [`${k}:`, ...v.map((i) => `  - ${yamlStr(i)}`)]
          : []
        : [`${k}: ${v}`],
  );
  return lines.length === 0 ? [] : ['---', ...lines, '---'];
}

function assertDisplayName(name: string) {
  const parsed = s.displayNameSchema.safeParse(name);
  if (!parsed.success) invalidInput(`显示名无效：${parsed.error.issues[0]?.message}`, '/name');
}

function splitGlobs(value: string) {
  const patterns: string[] = [];
  let [depth, inBracket, start] = [0, false, 0];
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

const wrapGeneratedSuffix = (headerLines: string[], generatedBody: string) =>
  [
    ...headerLines,
    '',
    GENERATED_SUFFIX_START,
    escapeGeneratedBoundaryLines(generatedBody),
    GENERATED_SUFFIX_END,
    '',
  ].join('\n');
const inlineText = (v: string) => v.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
const section = (heading: string, body: string | false, prefix = '##') =>
  body ? ['', `${prefix} ${heading}`, '', body] : [];

function memoryAccessLine(policy: s.MemoryPolicy) {
  const main = !policy.enabled
    ? `专家记忆已停用：本轮不挂载 \`${s.MEMORY_CONTAINER_DIR}/\`，不要读取或写入该目录。`
    : policy.writeMode === 'proposal_only'
      ? `主会话只能用 \`Read\` 访问 \`${s.MEMORY_CONTAINER_DIR}/\` 内的 Markdown 原生记忆；该目录本轮只读，\`Write\`、\`Edit\` 会被拒绝。需要改进记忆时，把建议写进最终回复，由用户或管理员通过记忆提案审核后写入。`
      : `主会话可用 \`Read\`、\`Write\`、\`Edit\` 访问 \`${s.MEMORY_CONTAINER_DIR}/\` 内的 Markdown 原生记忆；`;
  const w = s.memoryWritable(policy);
  return `${main}只读可用 \`Read\` 打开 \`.claude/skills/<slug>/references/\` 下的 Markdown。已登记的子智能体只允许${w ? '读写' : '读取'}自己的 project 记忆（\`.claude/agent-memory/<slug>/\` 内的 Markdown）${w ? '' : '，写入会被拒绝'}；其他目录与未登记子智能体的原生文件工具请求均被拒绝。`;
}

export function renderClaudeMd<
  TEntry extends s.McpJsonArtifactEntry | s.PreviewMcpJsonArtifactEntry,
>(input: {
  agent: {
    name: string;
    systemPrompt: string;
    permissionMode?: string;
    uiFormat?: string;
    serverNames?: string[];
  };
  servers: Array<{ name: string; entry: TEntry }>;
  skills?: Array<{ slug: string; description: string }>;
  subAgents?: Array<{ slug: string; name: string; description?: string; maxTurns: number }>;
  toolsDeny?: string[];
  openuiTools?: s.OpenUiToolDescriptor[];
  memoryPolicy?: s.MemoryPolicy;
}): string {
  const { agent, skills = [], subAgents = [], toolsDeny = [] } = input;
  const bound = agent.serverNames;
  const servers =
    bound === undefined ? input.servers : input.servers.filter((srv) => bound.includes(srv.name));
  const bash = toolsDeny.includes('Bash')
    ? null
    : toolsDeny.some((t) => t.startsWith('Bash('))
      ? '`Bash`（默认启用，受命令级禁用规则约束）'
      : '`Bash`（默认启用，在沙箱容器内执行命令）';

  const toolIntro =
    servers.length > 0
      ? `本工作区通过 \`.mcp.json\` 绑定以下 MCP Server：\n\n${servers.map((srv) => `- \`${srv.name}\` → 工具名形如 \`mcp__${srv.name}__<tool>\``).join('\n')}\n\n以上是主会话绑定的 MCP Server；子智能体只使用各自定义文件中声明的 MCP Server。`
      : skills.length > 0
        ? `当前没有绑定 MCP Server，你没有 MCP 工具；可用能力只有下方列出的技能、原生记忆${bash ? `与${bash}` : ''}。`
        : bash
          ? `当前没有绑定 MCP Server，也没有可用技能；主会话有 ${bash} 与下述原生记忆。`
          : '当前没有绑定 MCP Server，也没有可用技能；主会话不可使用 `Bash`（已被显式禁用），只有下述原生记忆。';

  const generated = [
    `## 工具使用\n\n${toolIntro}`,
    ...(subAgents.length > 0 ? ['\n内置的 `Agent` 工具已启用，仅用于委派给上面的子智能体。'] : []),
    `\n业务能力使用 \`mcp__*\` MCP 工具；${bash ?? '`Bash` 已被显式禁用'}，网络工具仍禁用。`,
    memoryAccessLine(input.memoryPolicy ?? s.DEFAULT_MEMORY_POLICY),
    `交付给用户的文件写到 \`${s.OUTPUTS_CONTAINER_DIR}/\`。完成后告诉用户打开右上角「会话成果」即可预览或下载，只用这个叫法。修改已有交付时继续用同一路径覆盖，本轮没有新增或修改的文件不必重写；原生文件工具在目录之外不可写${bash ? '，`Bash` 在容器内执行，可访问容器内已挂载的目录' : ''}。`,
    '如需更多能力，请让管理员在平台中为智能体绑定对应的 MCP Server。\n\n## 任务清单\n\n多步骤任务用原生 `TodoWrite` 维护清单，用户会在界面上看到进度。\n简单问答或单步操作不需要清单。',
    ...section(
      '澄清提问',
      agent.permissionMode !== 'dontAsk' &&
        '目标缺少关键信息、不同选择会明显改变交付结果时，用原生 `AskUserQuestion` 向用户确认（1–4 个问题，每题 2–4 个选项），不要猜测后直接交付。\n它只用于澄清需求，不是工具授权；需要批准的副作用仍按上面的等待规则处理。',
    ),
    ...section(
      '可用技能',
      skills.length > 0 &&
        `${skills.map((sk) => `- \`${sk.slug}\`：${inlineText(sk.description)}`).join('\n')}\n\n需要时用原生 \`Skill\` 工具调用对应技能，技能名就是上面的 slug。`,
    ),
    ...section(
      '等待规则',
      subAgents.length > 0 &&
        '本平台的智能体之间是**同步调用**：调用方发起后要等到被调用方返回，才能继续。\n\n后台执行已被运行时禁用，`Agent` 调用会一直等到子智能体返回；\n如果你提前结束本轮，调用方（用户或其他智能体）拿不到结果。\n- 子智能体只返回最终文本。中间的 `tool_start` / `tool_result` 由平台记录，你不需要转述。\n- 子智能体受自身 `maxTurns` 限制；整轮委派计入主运行的总超时，主运行超时会中止本轮。',
    ),
    ...section(
      '工具调用中的等待',
      servers.length > 0 &&
        '- MCP 工具是同步调用：返回前不要假设结果已经可用。\n- 标记为「需要批准」的工具会先返回一条 `需要批准：<tool>`。\n  这不是失败：把这句话原样告诉用户，等管理员在运行详情页批准后重试同一调用。',
      '###',
    ),
    ...section(
      '可用子智能体',
      subAgents.length > 0 &&
        `用 \`Agent\` 工具把任务委派给以下子智能体。它们不能再向下委派。\n\n| slug | 适用场景 | 最大轮次 |\n|---|---|---|\n${subAgents.map((sub) => `| \`${sub.slug}\` | ${inlineText(sub.description || sub.name)} | ${sub.maxTurns} |`).join('\n')}\n\n委派前先读上面的「等待规则」。`,
    ),
    ...section('生成式 UI', agent.uiFormat === 'openui' && openuiSystemPrompt(input.openuiTools)),
    '',
  ].join('\n');

  return wrapGeneratedSuffix([`# ${agent.name}`, '', agent.systemPrompt.trim()], generated);
}

export const renderOutputStyleMd = (style: {
  slug: string;
  description: string;
  keepCodingInstructions: boolean;
  body: string;
}) =>
  [
    ...renderFrontmatter([
      ['name', yamlStr(style.slug)],
      ['description', style.description ? yamlStr(style.description) : undefined],
      ['keep-coding-instructions', style.keepCodingInstructions ? 'true' : 'false'],
    ]),
    '',
    style.body.trim(),
    '',
  ].join('\n');

export function renderRuleMd(rule: { slug: string; content: string; globs?: string }) {
  const globs = splitGlobs(rule.globs ?? '');
  return globs.length === 0
    ? `${rule.content.trim()}\n`
    : [...renderFrontmatter([['paths', globs]]), '', rule.content.trim(), ''].join('\n');
}

function renderAgentMd<TEntry extends s.McpJsonArtifactEntry | s.PreviewMcpJsonArtifactEntry>(
  input: WorkspaceInput<TEntry>,
  standalone = false,
) {
  const { agent, servers, skills = [] } = input;
  const bound = agent.serverNames;
  const ownNames = bound ?? servers.map((srv) => srv.name);
  const ownServers = servers.filter((srv) => ownNames.includes(srv.name));
  const hasSubAgents = (input.subAgents ?? []).length > 0;
  const baseTools = [
    ...new Set([
      'Bash',
      ...(input.toolsAllow?.length
        ? input.toolsAllow
        : ownServers.map((srv) => `mcp__${srv.name}__*`)),
    ]),
  ];
  const disallowed = [
    ...new Set([
      ...s.disallowedToolsFor({
        allowedTools: input.toolsAllow ?? [],
        allowSubAgents: !standalone && hasSubAgents,
        keepFileTools: standalone,
      }),
      ...(bound === undefined
        ? []
        : servers.filter((srv) => !ownNames.includes(srv.name)).map((srv) => `mcp__${srv.name}`)),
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
    ['name', yamlStr(agent.slug)],
    ['description', yamlStr(description)],
    ['model', yamlStr(agent.model)],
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
        ? ownServers.map((srv) => srv.name)
        : undefined,
    ],
    ['disallowedTools', yamlList(disallowed)],
    ['maxTurns', `${agent.maxTurns}`],
    ['skills', skills.length > 0 ? yamlList(skills.map((sk) => sk.slug)) : undefined],
    ['effort', agent.effort ? yamlStr(agent.effort) : undefined],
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
  if (standalone)
    return wrapGeneratedSuffix(
      [...header, '', agent.systemPrompt.trim()],
      '你是被父智能体同步调用的：直接执行任务并返回最终文本。\n不要再委派给其他智能体（`Agent`/`TaskStop` 已禁用）。\n不能向用户提问（`AskUserQuestion` 仅主会话可用）；缺少关键信息时在最终文本里说明，由父智能体决定是否向用户确认。',
    );
  const ref = hasSubAgents
    ? '完整系统提示见 `CLAUDE.md`；需要时用 `Agent` 工具委派给 `CLAUDE.md` 中列出的子智能体。'
    : '完整系统提示见 `CLAUDE.md`。';
  return `${header.join('\n')}\n\n${ref}\n`;
}

export function renderSubAgentMd(input: {
  agent: WorkspaceAgent;
  servers: Array<{ name: string; entry: s.McpJsonArtifactEntry | s.PreviewMcpJsonArtifactEntry }>;
  skills?: WorkspaceSkill[];
}) {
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

export function renderSkillMd(skill: WorkspaceSkill) {
  assertDisplayName(skill.name);
  return [
    ...renderFrontmatter([
      ['name', yamlStr(skill.slug)],
      ['description', yamlStr(skill.description)],
      ['license', skill.license === undefined ? undefined : yamlStr(skill.license)],
      [
        'compatibility',
        skill.compatibility === undefined ? undefined : yamlStr(skill.compatibility),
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
  TEntry extends s.McpJsonArtifactEntry | s.PreviewMcpJsonArtifactEntry = s.McpJsonArtifactEntry,
>(input: WorkspaceInput<TEntry>): WorkspaceFiles {
  assertDisplayName(input.agent.name);
  const hooks = input.hooks ?? null;
  if (hooks !== null && !s.agentHooksConfigSchema.safeParse(hooks).success)
    invalidInput('hooks 配置无效或超过大小上限', '/hooks');
  const allSkills = new Map<string, WorkspaceSkill>();
  for (const sk of [
    ...(input.skills ?? []),
    ...(input.subAgents ?? []).flatMap((a) => a.skills ?? []),
  ])
    if (!allSkills.has(sk.slug)) allSkills.set(sk.slug, sk);
  const workflows = (input.workflows ?? []).map((w) =>
    s.slugSchema.safeParse(w.slug).success
      ? w
      : invalidInput(`工作流 slug 无效：${w.slug}`, '/workflows'),
  );
  const hookFiles = (input.hookFiles ?? []).map((f) =>
    s.agentHookFilePathSchema.safeParse(f.path).success
      ? f
      : invalidInput(`hook 脚本路径无效：${f.path}`, '/hooks'),
  );
  return {
    mcpJson: `${JSON.stringify({ mcpServers: Object.fromEntries(input.servers.map((srv) => [srv.name, srv.entry])) }, null, 2)}\n`,
    claudeMd: renderClaudeMd(input),
    agentMd: renderAgentMd(input),
    skills: [...allSkills.values()].map((sk) => ({
      slug: sk.slug,
      content: renderSkillMd(sk),
      files: sk.files ?? [],
    })),
    subAgents: (input.subAgents ?? []).map((a) => ({
      slug: a.slug,
      content: renderSubAgentMd({
        agent: a,
        servers: input.servers,
        ...(a.skills && { skills: a.skills }),
      }),
    })),
    workflows,
    rules: (input.rules ?? []).map((r) => ({ slug: r.slug, content: renderRuleMd(r) })),
    outputStyles: (input.outputStyles ?? []).map((st) => ({
      slug: st.slug,
      content: renderOutputStyleMd(st),
    })),
    selectedOutputStyle: input.selectedOutputStyle ?? null,
    hookFiles,
    plugins: (input.plugins ?? []).map((p) => ({ slug: p.slug, files: p.files })),
    settingsJson: `${JSON.stringify({ env: s.SANDBOX_RUNTIME_ENV, ...(input.selectedOutputStyle && { outputStyle: input.selectedOutputStyle }), ...(hooks !== null && Object.keys(hooks).length > 0 && { hooks }) }, null, 2)}\n`,
  };
}

const parseObject = (content: string) => {
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export function renderPlugin(params: {
  slug: string;
  runtimeName: string;
  allowHooks: boolean;
  allowMcp: boolean;
  files: Array<{ path: string; content: string; executable: boolean }>;
}): WorkspacePlugin {
  const [MANIFEST_PATH, MCP_PATH] = ['.claude-plugin/plugin.json', '.mcp.json'];
  const kept = params.files.filter(
    (f) =>
      (params.allowHooks || (f.path !== 'hooks' && !f.path.startsWith('hooks/'))) &&
      (params.allowMcp || f.path !== MCP_PATH),
  );
  const manifestFile = kept.find((f) => f.path === MANIFEST_PATH);
  const manifest = manifestFile ? parseObject(manifestFile.content) : null;
  const rewrite =
    manifest !== null &&
    (manifest.name !== params.runtimeName ||
      (!params.allowHooks && manifest.hooks !== undefined) ||
      (!params.allowMcp && manifest.mcpServers !== undefined));
  if (manifest !== null) {
    if (!params.allowHooks) delete manifest.hooks;
    if (!params.allowMcp) delete manifest.mcpServers;
    manifest.name = params.runtimeName;
  }
  const files = kept.map((f) =>
    f.path === MANIFEST_PATH && rewrite && manifest !== null
      ? { ...f, content: `${JSON.stringify(manifest, null, 2)}\n` }
      : f,
  );
  const mcpNames = new Set<string>();
  if (params.allowMcp) {
    if (manifest && isRecord(manifest.mcpServers))
      for (const n of Object.keys(manifest.mcpServers)) mcpNames.add(n);
    const mcpContent = files.find((f) => f.path === MCP_PATH)?.content;
    const parsedMcp = mcpContent === undefined ? null : parseObject(mcpContent);
    const servers = parsedMcp === null ? null : (parsedMcp.mcpServers ?? parsedMcp);
    if (isRecord(servers)) for (const n of Object.keys(servers)) mcpNames.add(n);
  }
  return {
    slug: params.slug,
    runtimeName: params.runtimeName,
    skillNames: files.flatMap((f) => {
      const m = /^skills\/([^/]+)\/SKILL\.md$/.exec(f.path);
      return m?.[1] ? [m[1]] : [];
    }),
    mcpServerNames: [...mcpNames],
    hasAgents: files.some((f) => /^agents\/.+\.md$/.test(f.path)),
    files,
  };
}
