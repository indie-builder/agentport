import * as S from '@agentport/shared';

import { invalidInput } from './errors.js';

export type { WorkspaceFiles } from '@agentport/shared';

export const GENERATED_SUFFIX_START = '<!-- agentport:generated:start -->';
export const GENERATED_SUFFIX_END = '<!-- agentport:generated:end -->';
export const CHILD_AGENT_FRONTMATTER_KEYS: ReadonlySet<string> = new Set(
  'name,description,model,maxTurns,effort,skills,disallowedTools,mcpServers,memory'.split(','),
);

type ExecFile = { path: string; content: string; executable: boolean };
export interface SkillProvenance {
  license?: string;
  compatibility?: string;
  metadata?: Record<string, unknown>;
}
export type WorkspaceSkill = SkillProvenance &
  Record<'slug' | 'name' | 'description' | 'body', string> & { files?: Array<{ path: string; content: string }> };
export type WorkspaceAgent = Record<'slug' | 'name' | 'model' | 'systemPrompt', string> & {
  description?: string;
  maxTurns: number;
  permissionMode?: S.AgentInput['permissionMode'];
  uiFormat?: S.AgentInput['uiFormat'];
  effort?: S.AgentInput['effort'] | null;
  allowedTools?: string[];
  disallowedTools?: string[];
  serverNames?: string[];
  skills?: WorkspaceSkill[];
};
export type WorkspacePlugin = {
  slug: string;
  runtimeName: string;
  skillNames: string[];
  mcpServerNames: string[];
  hasAgents: boolean;
  files: ExecFile[];
};
export interface WorkspaceInput<
  TEntry extends S.McpJsonArtifactEntry | S.PreviewMcpJsonArtifactEntry = S.McpJsonArtifactEntry,
> {
  agent: WorkspaceAgent;
  servers: Array<{ name: string; kind?: string; entry: TEntry }>;
  skills?: WorkspaceSkill[];
  subAgents?: WorkspaceAgent[];
  workflows?: Array<{ slug: string; content: string }>;
  rules?: Array<{ slug: string; content: string; globs?: string }>;
  outputStyles?: Array<{ slug: string; description: string; keepCodingInstructions: boolean; body: string }>;
  selectedOutputStyle?: string | null;
  hooks?: Record<string, unknown> | null;
  hookFiles?: ExecFile[];
  plugins?: WorkspacePlugin[];
  toolsAllow?: string[];
  toolsDeny?: string[];
  openuiTools?: S.OpenUiToolDescriptor[];
  openuiPrompt?: string | undefined;
  memoryPolicy?: S.MemoryPolicy;
}

const yamlStr = (v: string) => JSON.stringify(v);
const yamlList = (vs: string[]) => `[${vs.map(yamlStr).join(', ')}]`;
const inlineText = (v: string) => v.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
const escapeBoundaries = (content: string) =>
  content
    .split('\n')
    .map((line) => {
      const t = line.trim();
      return t === GENERATED_SUFFIX_START || t === GENERATED_SUFFIX_END ? line.replace(t, `\\${t}`) : line;
    })
    .join('\n');
const assertDisplayName = (name: string) => {
  const parsed = S.displayNameSchema.safeParse(name);
  if (!parsed.success) invalidInput(`显示名无效：${parsed.error.issues[0]?.message}`, '/name');
};
const summarize = (prompt: string, fallback: string) => {
  const line =
    prompt
      .split('\n')
      .map((l) => l.trim().replace(/^#+\s*/, ''))
      .find(Boolean) ?? fallback;
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
};
function splitGlobs(value: string): string[] {
  const out: string[] = [];
  let [depth, inBracket, start] = [0, false, 0];
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') inBracket = true;
    else if (ch === ']') inBracket = false;
    else if (!inBracket && ch === '{') depth++;
    else if (!inBracket && ch === '}') depth = Math.max(0, depth - 1);
    else if (!inBracket && ch === ',' && depth === 0) {
      out.push(value.slice(start, i));
      start = i + 1;
    }
  }
  return [...out, value.slice(start)].map((p) => p.trim()).filter(Boolean);
}
export const renderOutputStyleMd = (s: {
  slug: string;
  description: string;
  keepCodingInstructions: boolean;
  body: string;
}) =>
  `---\nname: ${yamlStr(s.slug)}\n${s.description ? `description: ${yamlStr(s.description)}\n` : ''}keep-coding-instructions: ${s.keepCodingInstructions}\n---\n\n${s.body.trim()}\n`;
export function renderRuleMd(rule: { slug: string; content: string; globs?: string }): string {
  const globs = splitGlobs(rule.globs ?? '');
  return globs.length
    ? `---\npaths:\n${globs.map((g) => `  - ${yamlStr(g)}`).join('\n')}\n---\n\n${rule.content.trim()}\n`
    : `${rule.content.trim()}\n`;
}

function memoryAccessLine(policy: S.MemoryPolicy): string {
  const main = !policy.enabled
    ? `专家记忆已停用：本轮不挂载 \`${S.MEMORY_CONTAINER_DIR}/\`，不要读取或写入该目录。`
    : policy.writeMode === 'proposal_only'
      ? `主会话只能用 \`Read\` 访问 \`${S.MEMORY_CONTAINER_DIR}/\` 内的 Markdown 原生记忆；该目录本轮只读，\`Write\`、\`Edit\` 会被拒绝。需要改进记忆时，把建议写进最终回复，由用户或管理员通过记忆提案审核后写入。`
      : `主会话可用 \`Read\`、\`Write\`、\`Edit\` 访问 \`${S.MEMORY_CONTAINER_DIR}/\` 内的 Markdown 原生记忆；`;
  const w = S.memoryWritable(policy);
  return `${main}只读可用 \`Read\` 打开 \`.claude/skills/<slug>/references/\` 下的 Markdown。已登记的子智能体只允许${w ? '读写' : '读取'}自己的 project 记忆（\`.claude/agent-memory/<slug>/\` 内的 Markdown）${w ? '' : '，写入会被拒绝'}；其他目录与未登记子智能体的原生文件工具请求均被拒绝。`;
}
function renderClaudeMd<TEntry extends S.McpJsonArtifactEntry | S.PreviewMcpJsonArtifactEntry>(
  input: WorkspaceInput<TEntry>,
): string {
  const { agent, skills = [], subAgents = [], toolsDeny = [] } = input;
  const bound = agent.serverNames;
  const servers = bound === undefined ? input.servers : input.servers.filter((s) => bound.includes(s.name));
  const hasDataDomain = servers.some(
    (s) => s.kind === 'data_domain' || (s.kind === undefined && s.name.startsWith('dd-')),
  );
  const bashCap = toolsDeny.includes('Bash')
    ? null
    : toolsDeny.some((t) => t.startsWith('Bash('))
      ? '`Bash`（默认启用，受命令级禁用规则约束）'
      : '`Bash`（默认启用，在沙箱容器内执行命令）';
  const toolBlock =
    servers.length === 0
      ? skills.length === 0
        ? bashCap
          ? `当前没有绑定 MCP Server，也没有可用技能；主会话有 ${bashCap} 与下述原生记忆。`
          : '当前没有绑定 MCP Server，也没有可用技能；主会话不可使用 `Bash`（已被显式禁用），只有下述原生记忆。'
        : `当前没有绑定 MCP Server，你没有 MCP 工具；可用能力只有下方列出的技能、原生记忆${bashCap ? `与${bashCap}` : ''}。`
      : `本工作区通过 \`.mcp.json\` 绑定以下 MCP Server：\n\n${servers.map((s) => `- \`${s.name}\` → 工具名形如 \`mcp__${s.name}__<tool>\``).join('\n')}\n\n以上是主会话绑定的 MCP Server；子智能体只使用各自定义文件中声明的 MCP Server。`;
  const sections = [
    `## 工具使用\n\n${toolBlock}`,
    subAgents.length > 0 && '内置的 `Agent` 工具已启用，仅用于委派给上面的子智能体。',
    [
      `业务能力使用 \`mcp__*\` MCP 工具；${bashCap ?? '`Bash` 已被显式禁用'}，网络工具仍禁用。`,
      memoryAccessLine(input.memoryPolicy ?? S.DEFAULT_MEMORY_POLICY),
      `交付给用户的文件写到 \`${S.OUTPUTS_CONTAINER_DIR}/\`。完成后告诉用户打开右上角「会话成果」即可预览或下载，只用这个叫法。修改已有交付时继续用同一路径覆盖，本轮没有新增或修改的文件不必重写；原生文件工具在目录之外不可写${bashCap ? '，`Bash` 在容器内执行，可访问容器内已挂载的目录' : ''}。`,
      '如需更多能力，请让管理员在平台中为智能体绑定对应的 MCP Server。',
    ].join('\n'),
    '## 任务清单\n\n多步骤任务用原生 `TodoWrite` 维护清单，用户会在界面上看到进度。\n简单问答或单步操作不需要清单。',
    agent.permissionMode !== 'dontAsk' &&
      '## 澄清提问\n\n目标缺少关键信息、不同选择会明显改变交付结果时，用原生 `AskUserQuestion` 向用户确认（1–4 个问题，每题 2–4 个选项），不要猜测后直接交付。\n它只用于澄清需求，不是工具授权；需要批准的副作用仍按上面的等待规则处理。',
    skills.length > 0 &&
      `## 可用技能\n\n${skills.map((s) => `- \`${s.slug}\`：${inlineText(s.description)}`).join('\n')}\n\n需要时用原生 \`Skill\` 工具调用对应技能，技能名就是上面的 slug。`,
    subAgents.length > 0 &&
      '## 等待规则\n\n本平台的智能体之间是**同步调用**：调用方发起后要等到被调用方返回，才能继续。\n\n后台执行已被运行时禁用，`Agent` 调用会一直等到子智能体返回；\n如果你提前结束本轮，调用方（用户或其他智能体）拿不到结果。\n- 子智能体只返回最终文本。中间的 `tool_start` / `tool_result` 由平台记录，你不需要转述。\n- 子智能体受自身 `maxTurns` 限制；整轮委派计入主运行的总超时，主运行超时会中止本轮。',
    servers.length > 0 &&
      '### 工具调用中的等待\n\n- MCP 工具是同步调用：返回前不要假设结果已经可用。\n- 标记为「需要批准」的工具会先返回一条 `需要批准：<tool>`。\n  这不是失败：把这句话原样告诉用户，等管理员在运行详情页批准后重试同一调用。',
    hasDataDomain &&
      '## 数据域查询规范\n\n1. 查询前先调用 `get_instructions`、`recall_queries`、`list_models` / `list_cubes` 了解业务口径、样例 SQL 与语义模型，再用 `describe_model` / `describe_cube` 查字段，避免直接拉取超大完整 MDL。\n2. 优先使用 `query_cube` 查询已治理指标；手写 SQL 只引用未限定表名（如 `orders`，勿写 `catalog.schema.table`），复杂查询先用 `dry_plan` 校验再执行 `run_sql`。\n3. 若 `run_sql` 返回 `pending_approval`，告知用户到对应「数据域详情页」审批通过后再重试相同 SQL；若失败则按返回的 `code`/`phase` 提示修正后重试。',
    subAgents.length > 0 &&
      `## 可用子智能体\n\n用 \`Agent\` 工具把任务委派给以下子智能体。它们不能再向下委派。\n\n| slug | 适用场景 | 最大轮次 |\n|---|---|---|\n${subAgents.map((s) => `| \`${s.slug}\` | ${inlineText(s.description || s.name)} | ${s.maxTurns} |`).join('\n')}\n\n委派前先读上面的「等待规则」。`,
    agent.uiFormat === 'openui' && input.openuiPrompt && `## 生成式 UI\n\n${input.openuiPrompt}`,
  ].filter(Boolean);
  return `# ${agent.name}\n\n${agent.systemPrompt.trim()}\n\n${GENERATED_SUFFIX_START}\n${escapeBoundaries(`${sections.join('\n\n')}\n`)}\n${GENERATED_SUFFIX_END}\n`;
}

function renderAgentMd<TEntry extends S.McpJsonArtifactEntry | S.PreviewMcpJsonArtifactEntry>(
  input: WorkspaceInput<TEntry>,
  standalone = false,
): string {
  const { agent, servers, skills = [] } = input;
  const bound = agent.serverNames;
  const ownNames = bound ?? servers.map((s) => s.name);
  const ownServers = servers.filter((s) => ownNames.includes(s.name));
  const tools = [
    ...new Set(['Bash', ...(input.toolsAllow?.length ? input.toolsAllow : ownServers.map((s) => `mcp__${s.name}__*`))]),
  ];
  const hasSubAgents = (input.subAgents?.length ?? 0) > 0;
  const foreign = bound === undefined ? [] : servers.filter((s) => !ownNames.includes(s.name));
  const disallowed = [
    ...new Set([
      ...S.disallowedToolsFor({
        allowedTools: input.toolsAllow ?? [],
        allowSubAgents: !standalone && hasSubAgents,
        keepFileTools: standalone,
      }),
      ...foreign.map((s) => `mcp__${s.name}`),
      ...(input.toolsDeny ?? []),
    ]),
  ];
  const description = agent.description?.trim() || summarize(agent.systemPrompt, `${agent.name} 智能体`);
  const fm = [
    `name: ${yamlStr(agent.slug)}`,
    `description: ${yamlStr(description)}`,
    `model: ${yamlStr(agent.model)}`,
    !standalone && `tools: ${yamlList(hasSubAgents ? [...new Set([...tools, 'Agent'])] : tools)}`,
    standalone && 'memory: project',
    standalone &&
      bound !== undefined &&
      ownServers.length > 0 &&
      `mcpServers:\n${ownServers.map((s) => `  - ${yamlStr(s.name)}`).join('\n')}`,
    `disallowedTools: ${yamlList(disallowed)}`,
    `maxTurns: ${agent.maxTurns}`,
    skills.length > 0 && `skills: ${yamlList(skills.map((s) => s.slug))}`,
    agent.effort && `effort: ${yamlStr(agent.effort)}`,
  ].filter(Boolean);
  const body = standalone
    ? `${agent.systemPrompt.trim()}\n\n${GENERATED_SUFFIX_START}\n你是被父智能体同步调用的：直接执行任务并返回最终文本。\n不要再委派给其他智能体（\`Agent\`/\`TaskStop\` 已禁用）。\n不能向用户提问（\`AskUserQuestion\` 仅主会话可用）；缺少关键信息时在最终文本里说明，由父智能体决定是否向用户确认。\n${GENERATED_SUFFIX_END}\n`
    : `${hasSubAgents ? '完整系统提示见 `CLAUDE.md`；需要时用 `Agent` 工具委派给 `CLAUDE.md` 中列出的子智能体。' : '完整系统提示见 `CLAUDE.md`。'}\n`;
  return `---\n${fm.join('\n')}\n---\n\n# ${agent.name}\n\n${description}\n\n${body}`;
}

export function renderSubAgentMd(input: {
  agent: WorkspaceAgent;
  servers: Array<{ name: string; entry: S.McpJsonArtifactEntry | S.PreviewMcpJsonArtifactEntry }>;
  skills?: WorkspaceSkill[];
}): string {
  assertDisplayName(input.agent.name);
  const { agent, servers, skills = [] } = input;
  return renderAgentMd(
    {
      agent,
      servers,
      skills,
      ...(agent.allowedTools?.length && { toolsAllow: agent.allowedTools }),
      ...(agent.disallowedTools?.length && { toolsDeny: agent.disallowedTools }),
    },
    true,
  );
}
export function renderSkillMd(skill: WorkspaceSkill): string {
  assertDisplayName(skill.name);
  const fm = [
    `name: ${yamlStr(skill.slug)}`,
    `description: ${yamlStr(skill.description)}`,
    skill.license !== undefined && `license: ${yamlStr(skill.license)}`,
    skill.compatibility !== undefined && `compatibility: ${yamlStr(skill.compatibility)}`,
    skill.metadata !== undefined && `metadata: ${JSON.stringify(skill.metadata)}`,
  ]
    .filter(Boolean)
    .join('\n');
  return `---\n${fm}\n---\n\n# ${skill.name}\n\n${skill.body.trim()}\n`;
}
export function unionById<T extends { id: string }>(lists: readonly (readonly T[])[]): T[] {
  const out = new Map<string, T>();
  for (const list of lists) for (const item of list) if (!out.has(item.id)) out.set(item.id, item);
  return [...out.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function renderWorkspace<
  TEntry extends S.McpJsonArtifactEntry | S.PreviewMcpJsonArtifactEntry = S.McpJsonArtifactEntry,
>(input: WorkspaceInput<TEntry>): S.WorkspaceFiles {
  assertDisplayName(input.agent.name);
  const mcpServers = Object.fromEntries(input.servers.map((s) => [s.name, s.entry]));
  const allSkills = new Map<string, WorkspaceSkill>();
  for (const s of [...(input.skills ?? []), ...(input.subAgents ?? []).flatMap((a) => a.skills ?? [])])
    if (!allSkills.has(s.slug)) allSkills.set(s.slug, s);
  const hooks = input.hooks ?? null;
  if (hooks !== null && !S.agentHooksConfigSchema.safeParse(hooks).success)
    invalidInput('hooks 配置无效或超过大小上限', '/hooks');
  const settings = {
    env: S.SANDBOX_RUNTIME_ENV,
    ...(input.selectedOutputStyle && { outputStyle: input.selectedOutputStyle }),
    ...(hooks && Object.keys(hooks).length > 0 && { hooks }),
  };
  return {
    mcpJson: `${JSON.stringify({ mcpServers }, null, 2)}\n`,
    claudeMd: renderClaudeMd(input),
    agentMd: renderAgentMd(input),
    skills: [...allSkills.values()].map((s) => ({ slug: s.slug, content: renderSkillMd(s), files: s.files ?? [] })),
    subAgents: (input.subAgents ?? []).map((a) => ({
      slug: a.slug,
      content: renderSubAgentMd({ agent: a, servers: input.servers, ...(a.skills && { skills: a.skills }) }),
    })),
    workflows: (input.workflows ?? []).map((w) =>
      S.slugSchema.safeParse(w.slug).success ? w : invalidInput(`工作流 slug 无效：${w.slug}`, '/workflows'),
    ),
    rules: (input.rules ?? []).map((r) => ({ slug: r.slug, content: renderRuleMd(r) })),
    outputStyles: (input.outputStyles ?? []).map((s) => ({ slug: s.slug, content: renderOutputStyleMd(s) })),
    selectedOutputStyle: input.selectedOutputStyle ?? null,
    hookFiles: (input.hookFiles ?? []).map((f) =>
      S.agentHookFilePathSchema.safeParse(f.path).success ? f : invalidInput(`hook 脚本路径无效：${f.path}`, '/hooks'),
    ),
    plugins: (input.plugins ?? []).map((p) => ({ slug: p.slug, files: p.files })),
    settingsJson: `${JSON.stringify(settings, null, 2)}\n`,
  };
}
