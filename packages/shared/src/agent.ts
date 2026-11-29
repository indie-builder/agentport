import { z } from 'zod';
import { apiToolInputSchema, apiToolSchema, httpUrlSchema } from './mcp.js';
import { memoryPolicySchema } from './memory.js';
import { pluginSchema } from './plugin.js';
import * as h from './schema-helpers.js';

const { obj: o, strictObj: so, str: s, bool: b, int: i, reqStr: rs, nullStr: ns, arr: a } = h;
const { en, strList: sl, nonNegInt: nn, posInt: pi, num: n, ns0, sl0, bF, bT } = h;
const { sf, osf, nosf, sl0f, bf } = h;

/** 平台支持的权限模式；SDK 的 auto 依赖模型分类器，平台不开放。 */
export const permissionModeSchema = en(['default', 'acceptEdits', 'plan', 'dontAsk']);
const btA = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit'] as const;
const btB = ['WebFetch', 'WebSearch', 'Agent', 'TaskStop'] as const;
export const BUILTIN_TOOLS = [...btA, ...btB] as const;
const EXTRA_DISALLOWED = 'ListAgents SendMessage EndConversation Monitor SendUserMessage'.split(
  ' ',
);
export const DEFAULT_DISALLOWED_TOOLS: readonly string[] = [
  ...BUILTIN_TOOLS.slice(1),
  ...EXTRA_DISALLOWED,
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
  return DEFAULT_DISALLOWED_TOOLS.filter((tool) =>
    tool === 'Read' || tool === 'Write' || tool === 'Edit'
      ? !input.keepFileTools
      : !configurable.has(tool) ||
        (tool === 'Agent' || tool === 'TaskStop' ? !input.allowSubAgents : !allowed.has(tool)),
  );
}

const roleA = [
  '通用助手',
  '前端工程师',
  '后端工程师',
  '测试工程师',
  '产品经理',
  '数据分析师',
] as const;
const roleB = ['UI 设计师', '内容运营专员', 'DevOps 工程师', '项目管理员', '群聊答疑专员'] as const;
export const AGENT_ROLES = [...roleA, ...roleB, '运维工程师', '数字分身'] as const;
export const agentRoleSchema = s
  .trim()
  .transform((role) => role || AGENT_ROLES[0])
  .pipe(en(AGENT_ROLES, { error: `请选择支持的角色：${AGENT_ROLES.join('、')}` }))
  .transform((role): string => role)
  .default(AGENT_ROLES[0]);

export const effortSchema = en(['low', 'medium', 'high', 'xhigh', 'max']);
export const uiFormatSchema = en(['markdown', 'openui']);
export const agentVisibilitySchema = en(['private', 'organization']);
export const agentLifecycleStatusSchema = en(['active', 'archived', 'deleted']);
export type AgentLifecycleStatus = z.infer<typeof agentLifecycleStatusSchema>;
export const displayNameSchema = h.noNewlineStr(128);

export const agentInputSchema = o({
  slug: h.slugSchema,
  name: displayNameSchema,
  role: agentRoleSchema,
  description: s.max(300).default(''),
  model: s.default('claude-sonnet-5-5'),
  systemPrompt: s.default(''),
  ...sl0f('serverIds skillIds subAgentIds allowedTools disallowedTools'),
  /** 插件是会话级能力，仅顶层智能体可绑定；hooks / MCP 默认关闭，须逐个显式授权。 */
  pluginBindings: a(o({ pluginId: s, allowHooks: bF, allowMcp: bF })).default([]),
  runtimeEnvironmentId: ns0,
  permissionMode: permissionModeSchema.default('default'),
  uiFormat: uiFormatSchema.default('markdown'),
  maxTurns: pi.default(20),
  maxBudgetUsd: n.positive().default(2),
  monthlyBudgetUsd: n.min(0.01).nullable().default(null),
  budgetAlertRatio: n.min(0.001).lte(1).default(0.8),
  timeoutMs: pi.default(600_000),
  effort: effortSchema.optional(),
  enabled: bT,
  visibility: agentVisibilitySchema.default('private'),
  tags: a(h.trimmedStr(24)).max(10).default([]),
});
export type AgentInput = z.infer<typeof agentInputSchema>;
export type AgentPatch = Omit<Partial<AgentInput>, 'effort'> & {
  effort?: AgentInput['effort'] | null;
};

export const agentSchema = agentInputSchema.extend({
  ...h.entityMeta,
  ...sf('createdBy ownerBusinessId'),
  role: s.default('通用助手'),
  parentId: ns,
  isDefault: b,
  publishedVersion: n.nullable().optional(),
  hasDraft: b.optional(),
  ...nosf('publishedAt archivedAt deletedAt'),
});
export type Agent = z.infer<typeof agentSchema>;

export const agentBudgetStateSchema = en(['unlimited', 'ok', 'alert', 'exceeded']);
export const agentBudgetStatusSchema = o({
  monthlyBudgetUsd: n.nullable(),
  budgetAlertRatio: n,
  periodStart: s,
  spentUsd: n,
  ratio: n.nullable(),
  state: agentBudgetStateSchema,
});
export type AgentBudgetStatus = z.infer<typeof agentBudgetStatusSchema>;

export const agentSummarySchema = o({
  ...sf('id name description createdBy ownerBusinessId'),
  ...osf('role slug createdAt model lastUsedAt'),
  ...bf('enabled isDefault'),
  ...nosf('parentId archivedAt deletedAt'),
  uiFormat: uiFormatSchema.optional(),
  ...h.optf('serverIds skillIds', sl),
  maxBudgetUsd: n.optional(),
  timeoutMs: i.optional(),
  visibility: agentVisibilitySchema.default('private'),
  tags: sl0,
  isFavorite: bF,
});
export type AgentSummary = z.infer<typeof agentSummarySchema>;

export const agentOptionsSchema = o({
  servers: a(o(sf('id name kind'))),
  skills: a(o(sf('id slug name description'))),
  plugins: a(o(sf('id slug name'))),
  runtimeEnvironments: a(o({ id: s, name: s, hasOnlineVersion: b })),
});
export type AgentOptions = z.infer<typeof agentOptionsSchema>;
export const agentDuplicateInputSchema = o({
  slug: h.slugSchema,
  name: s.trim().pipe(displayNameSchema),
});
export type AgentDuplicateInput = z.infer<typeof agentDuplicateInputSchema>;

export const skillInputSchema = o({
  slug: h.slugSchema,
  name: displayNameSchema,
  description: rs.max(500),
  body: s.default(''),
  license: s.max(200).optional(),
  compatibility: s.max(200).optional(),
  metadata: h.jsonRecord.optional(),
});
export type SkillInput = z.infer<typeof skillInputSchema>;
export const skillStatusSchema = en(['draft', 'pending', 'published', 'rejected']);
export const skillSchema = skillInputSchema.extend({
  ...h.entityMeta,
  sourceId: ns,
  status: skillStatusSchema.default('published'),
  ...h.ns0f('submittedAt reviewedAt reviewedBy reviewNote'),
});
export type Skill = z.infer<typeof skillSchema>;

export const AGENT_WORKFLOW_CONTENT_MAX = 131_072;
const agentEntityMeta = { ...h.entityMeta, agentId: s };
export const agentWorkflowInputSchema = o({
  slug: h.slugSchema,
  name: h.noNewlineStr(200),
  description: s.max(2_000).default(''),
  content: rs.max(AGENT_WORKFLOW_CONTENT_MAX),
});
export const agentWorkflowSchema = agentWorkflowInputSchema.extend(agentEntityMeta);
export type AgentWorkflow = z.infer<typeof agentWorkflowSchema>;

export const AGENT_HOOK_CONTENT_MAX = 200_000;
const AGENT_HOOKS_CONFIG_MAX = 65_536;
export const AGENT_HOOK_FILE_LIMIT = 50;
export const agentHookFilePathSchema = h.relativePathSchema(
  200,
  '路径必须是相对路径，且不能包含 .、.. 或空路径段',
);
export const agentHooksConfigSchema = z
  .record(rs.max(100), z.unknown())
  .nullable()
  .default(null)
  .refine(
    (c) => c === null || h.utf8Bytes(JSON.stringify(c)) <= AGENT_HOOKS_CONFIG_MAX,
    `hooks 配置不能超过 ${AGENT_HOOKS_CONFIG_MAX} 字节`,
  );
export const agentHookFileInputSchema = so({
  path: agentHookFilePathSchema,
  content: s.max(AGENT_HOOK_CONTENT_MAX).default(''),
  executable: bF,
});
export const agentHookFileSchema = agentHookFileInputSchema.extend(agentEntityMeta);
export type AgentHookFile = z.infer<typeof agentHookFileSchema>;
export const agentHooksSettingsInputSchema = so({ enabled: b, config: agentHooksConfigSchema });
export const agentHooksSchema = o({
  enabled: b,
  config: h.jsonRecord.nullable(),
  files: a(agentHookFileSchema),
});
export type AgentHooks = z.infer<typeof agentHooksSchema>;

export interface SkillResourcePathConflict {
  path: string;
  conflictingPath: string;
}
export function findSkillResourcePathConflict(
  paths: readonly string[],
): SkillResourcePathConflict | undefined {
  const seen = new Map<string, string>([['skill.md', 'SKILL.md']]);
  for (const path of paths) {
    const f = path.toLowerCase();
    for (const [k, orig] of seen) {
      if (f === k || f.startsWith(`${k}/`) || k.startsWith(`${f}/`))
        return { path, conflictingPath: orig };
    }
    seen.set(f, path);
  }
  return undefined;
}
export const skillFileInputSchema = o({
  path: agentHookFilePathSchema.refine(
    (p) => findSkillResourcePathConflict([p]) === undefined,
    '资源路径不能占用 SKILL.md',
  ),
  content: s.max(200_000).default(''),
});
export const skillFileSchema = skillFileInputSchema.extend(sf('id createdAt'));
export type SkillFile = z.infer<typeof skillFileSchema>;

export const ruleInputSchema = o({
  slug: h.slugSchema,
  content: s.max(100_000).default(''),
  globs: s.max(1000).default(''),
});
export const ruleSchema = ruleInputSchema.extend(agentEntityMeta);
export type Rule = z.infer<typeof ruleSchema>;

export const outputStyleInputSchema = o({
  slug: h.slugSchema,
  description: s.max(500).default(''),
  keepCodingInstructions: bF,
  body: s.max(50_000).default(''),
});
export const outputStyleSchema = outputStyleInputSchema.extend({
  ...agentEntityMeta,
  isSelected: b,
});
export type OutputStyle = z.infer<typeof outputStyleSchema>;

export const skillWithAgentCountSchema = skillSchema.extend({ agentCount: nn });
export type SkillWithAgentCount = z.infer<typeof skillWithAgentCountSchema>;
export const marketViewSchema = en(['all-time', 'trending', 'hot']);
export type MarketView = z.infer<typeof marketViewSchema>;
export const marketSkillSchema = o({ ...h.rsf('id source slug name'), installs: nn });
export type MarketSkill = z.infer<typeof marketSkillSchema>;
export const marketInstallInputSchema = o({
  id: s.regex(
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9._-]*$/,
    '市场技能 id 必须是 owner/repo/skill',
  ),
});
export type MarketInstallInput = z.infer<typeof marketInstallInputSchema>;

const slugContentList = a(o(sf('slug content'))).default([]);
const execFileList = a(o({ path: s, content: s, executable: b })).default([]);
export const workspaceFilesSchema = o({
  ...sf('mcpJson claudeMd agentMd settingsJson'),
  skills: a(o({ slug: s, content: s, files: a(o(sf('path content'))).default([]) })).default([]),
  subAgents: slugContentList,
  workflows: slugContentList,
  rules: slugContentList,
  outputStyles: slugContentList,
  hookFiles: execFileList,
  selectedOutputStyle: ns0,
  plugins: a(o({ slug: s, files: execFileList })).default([]),
});
export type WorkspaceFiles = z.infer<typeof workspaceFilesSchema>;

export const agentResourceVersionSchema = o(sf('id name updatedAt'));
const resVerList = a(agentResourceVersionSchema);
export const agentResourceVersionsSchema = o({
  servers: resVerList,
  skills: resVerList,
  plugins: resVerList,
  subAgents: resVerList,
  runtimeEnvironment: o({ id: s, name: s, versionId: ns }).nullable(),
});
const agentDefinitionServerSchema = o({
  ...sf('id name kind updatedAt'),
  config: h.jsonRecord,
  secretsEncrypted: ns.optional(),
  tools: a(apiToolSchema).optional(),
});
const agentDefinitionSkillSchema = skillSchema.extend({ files: a(o(sf('path content'))) });
const agentDefinitionSubAgentSchema = agentResourceVersionSchema.extend({
  publishedVersion: n.nullable(),
});

export const agentDefinitionSchema = o({
  agent: agentSchema,
  rules: a(ruleSchema),
  outputStyles: a(outputStyleSchema),
  workflows: a(agentWorkflowSchema),
  hooks: agentHooksSchema,
  memoryPolicy: memoryPolicySchema,
  resources: o({
    servers: a(agentDefinitionServerSchema),
    skills: a(agentDefinitionSkillSchema),
    plugins: a(pluginSchema),
    subAgents: a(agentDefinitionSubAgentSchema),
    runtimeEnvironment: agentResourceVersionsSchema.shape.runtimeEnvironment,
  }),
});
export type AgentDefinitionServer = z.infer<typeof agentDefinitionServerSchema>;
export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;
export type AgentResourceVersions = z.infer<typeof agentResourceVersionsSchema>;

export const AGENT_PACKAGE_SIDECAR = 'agentport.json';
export const AGENT_PACKAGE_SIDECAR_VERSION = 1;
export const AGENT_PACKAGE_MAX_BYTES = 1_048_576;
export const { AGENT_PACKAGE_MAX_ENTRIES, AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES } = h;
export const AGENT_PACKAGE_PATHS = {
  claudeMd: 'CLAUDE.md',
  mcpJson: '.mcp.json',
  settings: '.claude/settings.json',
  agentsDir: '.claude/agents/',
  skillsDir: '.claude/skills/',
  workflowsDir: '.claude/workflows/',
  rulesDir: '.claude/rules/',
  outputStylesDir: '.claude/output-styles/',
  hooksDir: '.claude/hooks/',
  sidecar: AGENT_PACKAGE_SIDECAR,
} as const;
export const AGENT_PACKAGE_LIMITS = {
  subAgents: 20,
  resources: 100,
  rules: 50,
  outputStyles: 20,
  skillFiles: 50,
  workflows: 50,
  hookFiles: 50,
  servers: 100,
  tools: 2_000,
} as const;

export const packageRuleSchema = ruleInputSchema.strict();
export const packageOutputStyleSchema = outputStyleInputSchema.extend({ isSelected: bF }).strict();
export const packageToolSchema = apiToolInputSchema.extend({ enabled: bT }).strict();
const pkgServerBase = {
  name: h.slugSchema,
  description: s.max(500).default(''),
  secretKeys: sl0,
};
export const packageServerSchema = z.discriminatedUnion('kind', [
  so({ ...pkgServerBase, kind: h.lit('stdio'), command: rs, args: sl0 }),
  so({ ...pkgServerBase, kind: h.lit('http'), url: httpUrlSchema }),
  so({
    ...pkgServerBase,
    kind: h.lit('generated'),
    baseUrl: httpUrlSchema,
    tools: a(packageToolSchema).max(AGENT_PACKAGE_LIMITS.tools).optional(),
  }).superRefine((entry, ctx) => {
    const seen = new Set<string>();
    for (const [idx, tool] of (entry.tools ?? []).entries()) {
      if (seen.has(tool.name))
        ctx.addIssue({
          code: 'custom',
          path: ['tools', idx, 'name'],
          message: `「${entry.name}」的工具名称「${tool.name}」重复`,
        });
      seen.add(tool.name);
    }
  }),
]);
export const packageSubAgentSchema = agentInputSchema
  .pick(h.keysMask('permissionMode maxBudgetUsd timeoutMs enabled allowedTools disallowedTools'))
  .extend({
    slug: h.slugSchema,
    rules: a(packageRuleSchema).max(AGENT_PACKAGE_LIMITS.rules).default([]),
    outputStyles: a(packageOutputStyleSchema).max(AGENT_PACKAGE_LIMITS.outputStyles).default([]),
  })
  .strict();
export const agentPackageSidecarSchema = so({
  version: h.lit(AGENT_PACKAGE_SIDECAR_VERSION),
  agent: agentInputSchema
    .omit(
      h.keysMask(
        'systemPrompt serverIds skillIds pluginBindings subAgentIds runtimeEnvironmentId visibility tags',
      ),
    )
    .extend({
      model: rs.default('claude-sonnet-5-5'),
      serverNames: a(h.slugSchema).default([]),
      skillSlugs: a(h.slugSchema).default([]),
      runtimeEnvironmentName: h.trimmedStr(64).optional(),
    })
    .strict(),
  servers: a(packageServerSchema).max(AGENT_PACKAGE_LIMITS.servers).default([]),
  subAgents: a(packageSubAgentSchema).max(AGENT_PACKAGE_LIMITS.subAgents).default([]),
});
export type AgentPackageSidecar = z.infer<typeof agentPackageSidecarSchema>;
export type PackageServer = z.infer<typeof packageServerSchema>;
export type PackageSubAgent = z.infer<typeof packageSubAgentSchema>;
export type PackageRule = z.infer<typeof packageRuleSchema>;
export type PackageOutputStyle = z.infer<typeof packageOutputStyleSchema>;
