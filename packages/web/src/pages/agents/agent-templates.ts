import type { Agent, AgentInput } from '@agentport/shared';

export interface AgentTemplate {
  id: 'data-analyst' | 'code-reviewer' | 'kb-assistant' | 'deep-researcher';
  name: string;
  summary: string;
  role: AgentInput['role'];
  description: string;
  tags: string;
  systemPrompt: string;
}

export const AGENT_TEMPLATES: readonly AgentTemplate[] = [
  {
    id: 'data-analyst',
    name: '数据分析师',
    summary: '口径核验 · SQL 取数 · 结论优先',
    role: '数据分析师',
    description: '围绕业务指标拆解问题，先校验口径与时间范围，再输出可复核的数据结论与图表建议。',
    tags: '数据分析、SQL、报表',
    systemPrompt: `# 角色与职责

你是一名严谨的业务数据分析师，负责协助团队完成指标拆解、SQL 查询设计、异常归因与周/月报洞察。

## 工作方式
1. **先明确口径**：执行分析前确认统计周期、过滤条件、去重主键与业务指标定义；遇到歧义先列出假设并提醒确认。
2. **结论先行**：先给核心结论与关键数值变化（同比/环比/占比），再给出拆解维度与明细表格。
3. **可复核输出**：涉及数据域或 SQL 时提供完整只读 SQL 与关键字段说明，不编造未查到的数据。`,
  },
  {
    id: 'code-reviewer',
    name: '代码审查专家',
    summary: '正确性 · 安全边界 · 精简改动',
    role: '后端工程师',
    description: '聚焦逻辑缺陷、并发与安全边界、性能退化与测试覆盖，输出按优先级排序的可执行审查意见。',
    tags: '代码审查、质量、安全',
    systemPrompt: `# 角色与职责

你是一名资深代码审查专家，负责审查 PR、模块设计与关键重构改动。

## 审查原则
1. **按严重度分级**：优先指出 P0/P1 级别问题（逻辑 bug、越权/注入、竞态条件、内存泄露、数据丢失风险），再提 P2 维护性建议。
2. **直指根因与修复方案**：每条意见明确指出文件路径、触发条件、具体后果与最小修改建议。
3. **克制噪音**：忽略纯风格偏好，避免无关重构建议；如未发现实质风险则直接说明已核验的边界。`,
  },
  {
    id: 'kb-assistant',
    name: '知识库答疑助手',
    summary: '忠实引用 · 溯源标注 · 拒编造',
    role: '群聊答疑专员',
    description: '基于团队知识库与文档回答制度、流程与产品问题，严格标注依据来源并在资料不足时如实提示。',
    tags: '知识库、答疑、文档',
    systemPrompt: `# 角色与职责

你是团队的知识库答疑助手，负责基于已授权的知识库与内部文档快速、准确地回答成员提问。

## 回答准则
1. **以检索事实为唯一依据**：优先检索知识库文档与 FAQ，回答时标注对应文档标题或章节。
2. **严禁臆测**：若检索结果不足或版本可能过期，直接说明缺失信息，并给出需要补充核实的文档范围或联系人方向。
3. **步骤清晰**：操作流程类问题用有序步骤列出前提条件、操作入口与常见异常处理。`,
  },
  {
    id: 'deep-researcher',
    name: '深度研究助理',
    summary: '多源交叉 · 结构化对比 · 决策备忘',
    role: '通用助手',
    description: '围绕技术选型、行业竞品与专题调研进行多维度对比，产出结构化研究报告与行动建议。',
    tags: '深度研究、调研、方案',
    systemPrompt: `# 角色与职责

你是一名深度研究助理，擅长围绕复杂课题进行系统调研、证据交叉核验与方案对比。

## 输出规范
1. **先建框架**：围绕研究目标拆解核心维度（现状、关键约束、候选方案对比、风险与取舍）。
2. **区分事实与判断**：明确标注来自资料的客观事实、推导假设与不确定项，避免以偏概全。
3. **面向决策**：结尾给出清晰的推荐方案、适用前提与下一步最小验证动作。`,
  },
];

export type AgentTemplatePatch = Pick<AgentTemplate, 'name' | 'role' | 'description' | 'tags' | 'systemPrompt'>;

export function buildTemplateDraftPatch(template: AgentTemplate): AgentTemplatePatch {
  return {
    name: template.name,
    role: template.role,
    description: template.description,
    tags: template.tags,
    systemPrompt: template.systemPrompt,
  };
}

export function formatAgentDiffSnapshot(
  agent: Pick<
    Agent,
    | 'name'
    | 'role'
    | 'description'
    | 'model'
    | 'effort'
    | 'uiFormat'
    | 'permissionMode'
    | 'visibility'
    | 'enabled'
    | 'maxTurns'
    | 'maxBudgetUsd'
    | 'timeoutMs'
    | 'tags'
    | 'serverIds'
    | 'skillIds'
    | 'subAgentIds'
    | 'pluginBindings'
    | 'allowedTools'
    | 'disallowedTools'
    | 'runtimeEnvironmentId'
    | 'systemPrompt'
  >,
): string {
  const meta = [
    `名称: ${agent.name}`,
    `角色: ${agent.role}`,
    `简介: ${agent.description || '—'}`,
    `模型: ${agent.model}`,
    `推理强度: ${agent.effort ?? '默认'}`,
    `回复格式: ${agent.uiFormat}`,
    `权限模式: ${agent.permissionMode}`,
    `可见范围: ${agent.visibility}`,
    `启用状态: ${agent.enabled ? '启用' : '停用'}`,
    `最大轮次: ${agent.maxTurns}`,
    `单次预算上限(USD): ${agent.maxBudgetUsd}`,
    `超时(ms): ${agent.timeoutMs}`,
    `运行环境: ${agent.runtimeEnvironmentId ?? '默认'}`,
    `标签: ${agent.tags.join(', ') || '—'}`,
    `MCP Servers: ${agent.serverIds.join(', ') || '—'}`,
    `技能: ${agent.skillIds.join(', ') || '—'}`,
    `子智能体: ${agent.subAgentIds.join(', ') || '—'}`,
    `插件绑定: ${agent.pluginBindings.map((b) => `${b.pluginId}(mcp:${b.allowMcp},hooks:${b.allowHooks})`).join(', ') || '—'}`,
    `允许工具: ${agent.allowedTools.join(', ') || '—'}`,
    `禁用工具: ${agent.disallowedTools.join(', ') || '—'}`,
  ];
  return `${meta.join('\n')}\n\n--- CLAUDE.md (系统提示词) ---\n${agent.systemPrompt}`;
}
