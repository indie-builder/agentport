import { z } from 'zod';
import { slugSchema } from '../params.js';
import {
  entityMeta,
  int,
  noNewlineStr,
  nullStr,
  optStr,
  posInt,
  strList,
  trimmedStr,
} from '../schema-helpers.js';

/** 平台支持的权限模式；SDK 的 auto 依赖模型分类器，平台不开放。 */
export const permissionModeSchema = z.enum(['default', 'acceptEdits', 'plan', 'dontAsk']);

export const BUILTIN_TOOLS = [
  'Bash',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'Agent',
  'TaskStop',
] as const;

export const DEFAULT_DISALLOWED_TOOLS: readonly string[] = [
  ...BUILTIN_TOOLS.slice(1),
  'ListAgents',
  'SendMessage',
  'EndConversation',
  'Monitor',
  'SendUserMessage',
];

export const SUB_AGENT_DUPLICATE_MESSAGE = '同一个智能体被重复选为子智能体，请去掉重复项';
export const SUB_AGENT_SELF_MESSAGE = '智能体不能把自己设为子智能体';
export const SUB_AGENT_MISSING_MESSAGE = '选中的子智能体已被删除，请刷新后重新选择';
export const SUB_AGENT_PLUGIN_BINDING_MESSAGE = '子智能体不能绑定插件；插件在会话级加载';

export const CONFIGURABLE_DISALLOWED_TOOLS: readonly string[] = [
  'Agent',
  'TaskStop',
  'ListAgents',
  'SendMessage',
];

export function disallowedToolsFor(input: {
  allowedTools: readonly string[];
  allowSubAgents: boolean;
  keepFileTools: boolean;
}): string[] {
  const configurable = new Set(CONFIGURABLE_DISALLOWED_TOOLS);
  const allowed = new Set(input.allowedTools);
  return DEFAULT_DISALLOWED_TOOLS.filter((tool) => {
    if (tool === 'Read' || tool === 'Write' || tool === 'Edit') return !input.keepFileTools;
    if (!configurable.has(tool)) return true;
    if (tool === 'Agent' || tool === 'TaskStop') return !input.allowSubAgents;
    return !allowed.has(tool);
  });
}

export const AGENT_ROLES = [
  '通用助手',
  '前端工程师',
  '后端工程师',
  '测试工程师',
  '产品经理',
  '数据分析师',
  'UI 设计师',
  '内容运营专员',
  'DevOps 工程师',
  '项目管理员',
  '群聊答疑专员',
  '运维工程师',
  '数字分身',
] as const;

export const agentRoleSchema = z
  .string()
  .trim()
  .transform((role) => role || AGENT_ROLES[0])
  .pipe(z.enum(AGENT_ROLES, { error: `请选择支持的角色：${AGENT_ROLES.join('、')}` }))
  .transform((role): string => role)
  .default(AGENT_ROLES[0]);

export const effortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export const uiFormatSchema = z.enum(['markdown', 'openui']);
export const agentVisibilitySchema = z.enum(['private', 'organization']);
export const agentLifecycleStatusSchema = z.enum(['active', 'archived', 'deleted']);
export type AgentLifecycleStatus = z.infer<typeof agentLifecycleStatusSchema>;

export const displayNameSchema = noNewlineStr(128);

export const agentInputSchema = z.object({
  slug: slugSchema,
  name: displayNameSchema,
  role: agentRoleSchema,
  description: z.string().max(300).default(''),
  model: z.string().default('claude-sonnet-5-5'),
  systemPrompt: z.string().default(''),
  serverIds: strList.default([]),
  skillIds: strList.default([]),
  /**
   * 绑定的插件。插件是会话级能力（SDK `plugins` 无法按子智能体隔离），仅顶层智能体可绑定。
   * hooks / MCP 默认关闭，需要逐个显式授权。
   */
  pluginBindings: z
    .array(
      z.object({
        pluginId: z.string(),
        allowHooks: z.boolean().default(false),
        allowMcp: z.boolean().default(false),
      }),
    )
    .default([]),
  subAgentIds: strList.default([]),
  runtimeEnvironmentId: nullStr.default(null),
  allowedTools: strList.default([]),
  disallowedTools: strList.default([]),
  permissionMode: permissionModeSchema.default('default'),
  uiFormat: uiFormatSchema.default('markdown'),
  maxTurns: posInt.default(20),
  maxBudgetUsd: z.number().positive().default(2),
  monthlyBudgetUsd: z.number().min(0.01).nullable().default(null),
  budgetAlertRatio: z.number().min(0.001).lte(1).default(0.8),
  timeoutMs: posInt.default(600_000),
  effort: effortSchema.optional(),
  enabled: z.boolean().default(true),
  visibility: agentVisibilitySchema.default('private'),
  tags: z.array(trimmedStr(24)).max(10).default([]),
});

export type AgentInput = z.infer<typeof agentInputSchema>;
export type AgentPatch = Omit<Partial<AgentInput>, 'effort'> & {
  effort?: AgentInput['effort'] | null;
};

export const agentSchema = agentInputSchema.extend({
  ...entityMeta,
  role: z.string().default('通用助手'),
  createdBy: z.string(),
  ownerBusinessId: z.string(),
  parentId: nullStr,
  isDefault: z.boolean(),
  publishedVersion: z.number().nullable().optional(),
  publishedAt: nullStr.optional(),
  hasDraft: z.boolean().optional(),
  archivedAt: nullStr.optional(),
  deletedAt: nullStr.optional(),
});
export type Agent = z.infer<typeof agentSchema>;

export const agentBudgetStateSchema = z.enum(['unlimited', 'ok', 'alert', 'exceeded']);

export const agentBudgetStatusSchema = z.object({
  monthlyBudgetUsd: z.number().nullable(),
  budgetAlertRatio: z.number(),
  periodStart: z.string(),
  spentUsd: z.number(),
  ratio: z.number().nullable(),
  state: agentBudgetStateSchema,
});
export type AgentBudgetStatus = z.infer<typeof agentBudgetStatusSchema>;

export const agentSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  isDefault: z.boolean(),
  createdBy: z.string(),
  ownerBusinessId: z.string(),
  role: optStr,
  slug: optStr,
  parentId: nullStr.optional(),
  createdAt: optStr,
  uiFormat: uiFormatSchema.optional(),
  serverIds: strList.optional(),
  skillIds: strList.optional(),
  model: optStr,
  maxBudgetUsd: z.number().optional(),
  timeoutMs: int.optional(),
  visibility: agentVisibilitySchema.default('private'),
  tags: strList.default([]),
  archivedAt: nullStr.optional(),
  deletedAt: nullStr.optional(),
  isFavorite: z.boolean().default(false),
  lastUsedAt: nullStr.optional(),
});
export type AgentSummary = z.infer<typeof agentSummarySchema>;

export const agentOptionsSchema = z.object({
  servers: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string() })),
  skills: z.array(
    z.object({ id: z.string(), slug: z.string(), name: z.string(), description: z.string() }),
  ),
  plugins: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() })),
  runtimeEnvironments: z.array(
    z.object({ id: z.string(), name: z.string(), hasOnlineVersion: z.boolean() }),
  ),
});
export type AgentOptions = z.infer<typeof agentOptionsSchema>;

export const agentDuplicateInputSchema = z.object({
  slug: slugSchema,
  name: z.string().trim().pipe(displayNameSchema),
});
export type AgentDuplicateInput = z.infer<typeof agentDuplicateInputSchema>;
