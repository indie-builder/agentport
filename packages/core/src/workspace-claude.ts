import {
  DEFAULT_MEMORY_POLICY,
  type McpJsonArtifactEntry,
  MEMORY_CONTAINER_DIR,
  type MemoryPolicy,
  memoryWritable,
  type OpenUiToolDescriptor,
  OUTPUTS_CONTAINER_DIR,
  type PreviewMcpJsonArtifactEntry,
} from '@agentport/shared';
import {
  escapeGeneratedBoundaryLines,
  GENERATED_SUFFIX_END,
  GENERATED_SUFFIX_START,
} from './official-files.js';
import { openuiSystemPrompt } from './openui-prompt.js';

export const wrapGeneratedSuffix = (headerLines: string[], generatedBody: string): string =>
  [
    ...headerLines,
    '',
    GENERATED_SUFFIX_START,
    escapeGeneratedBoundaryLines(generatedBody),
    GENERATED_SUFFIX_END,
    '',
  ].join('\n');

const inlineText = (value: string): string =>
  value.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
const section = (heading: string, body: string | false, prefix = '##'): string[] =>
  body ? ['', `${prefix} ${heading}`, '', body] : [];

function memoryAccessLine(policy: MemoryPolicy): string {
  const main = !policy.enabled
    ? `专家记忆已停用：本轮不挂载 \`${MEMORY_CONTAINER_DIR}/\`，不要读取或写入该目录。`
    : policy.writeMode === 'proposal_only'
      ? `主会话只能用 \`Read\` 访问 \`${MEMORY_CONTAINER_DIR}/\` 内的 Markdown 原生记忆；该目录本轮只读，\`Write\`、\`Edit\` 会被拒绝。需要改进记忆时，把建议写进最终回复，由用户或管理员通过记忆提案审核后写入。`
      : `主会话可用 \`Read\`、\`Write\`、\`Edit\` 访问 \`${MEMORY_CONTAINER_DIR}/\` 内的 Markdown 原生记忆；`;
  const w = memoryWritable(policy);
  return `${main}只读可用 \`Read\` 打开 \`.claude/skills/<slug>/references/\` 下的 Markdown。已登记的子智能体只允许${w ? '读写' : '读取'}自己的 project 记忆（\`.claude/agent-memory/<slug>/\` 内的 Markdown）${w ? '' : '，写入会被拒绝'}；其他目录与未登记子智能体的原生文件工具请求均被拒绝。`;
}

export function renderClaudeMd<
  TEntry extends McpJsonArtifactEntry | PreviewMcpJsonArtifactEntry,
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
  openuiTools?: OpenUiToolDescriptor[];
  memoryPolicy?: MemoryPolicy;
}): string {
  const { agent, skills = [], subAgents = [], toolsDeny = [] } = input;
  const bound = agent.serverNames;
  const servers =
    bound === undefined ? input.servers : input.servers.filter((s) => bound.includes(s.name));
  const bash = toolsDeny.includes('Bash')
    ? null
    : toolsDeny.some((tool) => tool.startsWith('Bash('))
      ? '`Bash`（默认启用，受命令级禁用规则约束）'
      : '`Bash`（默认启用，在沙箱容器内执行命令）';

  const toolIntro =
    servers.length > 0
      ? `本工作区通过 \`.mcp.json\` 绑定以下 MCP Server：\n\n${servers
          .map((s) => `- \`${s.name}\` → 工具名形如 \`mcp__${s.name}__<tool>\``)
          .join(
            '\n',
          )}\n\n以上是主会话绑定的 MCP Server；子智能体只使用各自定义文件中声明的 MCP Server。`
      : skills.length > 0
        ? `当前没有绑定 MCP Server，你没有 MCP 工具；可用能力只有下方列出的技能、原生记忆${bash ? `与${bash}` : ''}。`
        : bash
          ? `当前没有绑定 MCP Server，也没有可用技能；主会话有 ${bash} 与下述原生记忆。`
          : '当前没有绑定 MCP Server，也没有可用技能；主会话不可使用 `Bash`（已被显式禁用），只有下述原生记忆。';

  const generated = [
    `## 工具使用\n\n${toolIntro}`,
    ...(subAgents.length > 0 ? ['\n内置的 `Agent` 工具已启用，仅用于委派给上面的子智能体。'] : []),
    `\n业务能力使用 \`mcp__*\` MCP 工具；${bash ?? '`Bash` 已被显式禁用'}，网络工具仍禁用。`,
    memoryAccessLine(input.memoryPolicy ?? DEFAULT_MEMORY_POLICY),
    `交付给用户的文件写到 \`${OUTPUTS_CONTAINER_DIR}/\`。完成后告诉用户打开右上角「会话成果」即可预览或下载，只用这个叫法。修改已有交付时继续用同一路径覆盖，本轮没有新增或修改的文件不必重写；原生文件工具在目录之外不可写${bash ? '，`Bash` 在容器内执行，可访问容器内已挂载的目录' : ''}。`,
    '如需更多能力，请让管理员在平台中为智能体绑定对应的 MCP Server。\n\n## 任务清单\n\n多步骤任务用原生 `TodoWrite` 维护清单，用户会在界面上看到进度。\n简单问答或单步操作不需要清单。',
    // dontAsk 下 SDK 直接拒绝提问（见官方权限流程），提示词不能承诺做不到的事。
    ...section(
      '澄清提问',
      agent.permissionMode !== 'dontAsk' &&
        '目标缺少关键信息、不同选择会明显改变交付结果时，用原生 `AskUserQuestion` 向用户确认（1–4 个问题，每题 2–4 个选项），不要猜测后直接交付。\n它只用于澄清需求，不是工具授权；需要批准的副作用仍按上面的等待规则处理。',
    ),
    ...section(
      '可用技能',
      skills.length > 0 &&
        `${skills.map((s) => `- \`${s.slug}\`：${inlineText(s.description)}`).join('\n')}\n\n需要时用原生 \`Skill\` 工具调用对应技能，技能名就是上面的 slug。`,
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
        `用 \`Agent\` 工具把任务委派给以下子智能体。它们不能再向下委派。\n\n| slug | 适用场景 | 最大轮次 |\n|---|---|---|\n${subAgents.map((s) => `| \`${s.slug}\` | ${inlineText(s.description || s.name)} | ${s.maxTurns} |`).join('\n')}\n\n委派前先读上面的「等待规则」。`,
    ),
    ...section('生成式 UI', agent.uiFormat === 'openui' && openuiSystemPrompt(input.openuiTools)),
    '',
  ].join('\n');

  return wrapGeneratedSuffix([`# ${agent.name}`, '', agent.systemPrompt.trim()], generated);
}
