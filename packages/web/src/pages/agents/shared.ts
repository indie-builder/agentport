import {
  type Agent,
  AGENT_ROLES,
  agentDuplicateInputSchema,
  type AgentInput,
  agentInputSchema,
  type AgentOptions,
  type AgentSummary,
  type DataDomain,
  type KnowledgeBase,
  type PermissionId,
  type Server,
} from '@agentport/shared';
import { z } from 'zod';

import { hasAnyGrant } from '../../lib/access.js';
import type { AgentFiles } from '../../lib/api.js';
import {
  type AgentInstruction,
  agentInstructions as instructionItems,
  type AgentSection,
  type AgentTab,
  agentTabs as tabItems,
} from '../../lib/detail-tabs.js';
import { withFieldMessages } from '../../lib/form.js';

export const models = ['group/flash', 'auto/deepseek-v4.1-flash', 'workbuddy/kimi-k3-2'];
export const roleOptions = AGENT_ROLES.map((role) => ({ value: role, label: role }));
const agentDefaults = agentInputSchema.parse({ slug: 'default', name: 'default' });

export const emptyInput: AgentInput = {
  slug: '',
  name: '',
  role: '通用助手',
  description: '',
  model: agentDefaults.model,
  systemPrompt: '',
  serverIds: [],
  skillIds: [],
  pluginBindings: [],
  subAgentIds: [],
  allowedTools: [],
  disallowedTools: [],
  permissionMode: 'default',
  uiFormat: 'markdown',
  maxTurns: agentDefaults.maxTurns,
  maxBudgetUsd: agentDefaults.maxBudgetUsd,
  monthlyBudgetUsd: agentDefaults.monthlyBudgetUsd,
  budgetAlertRatio: agentDefaults.budgetAlertRatio,
  timeoutMs: agentDefaults.timeoutMs,
  enabled: true,
  visibility: 'private',
  tags: [],
  runtimeEnvironmentId: null,
};

export const toInput = (a: Agent): AgentInput => ({
  slug: a.slug,
  name: a.name,
  role: a.role?.trim() ? a.role : '通用助手',
  description: a.description,
  model: a.model,
  systemPrompt: a.systemPrompt,
  serverIds: a.serverIds,
  skillIds: a.skillIds,
  pluginBindings: a.pluginBindings,
  subAgentIds: a.subAgentIds,
  allowedTools: a.allowedTools,
  disallowedTools: a.disallowedTools,
  permissionMode: a.permissionMode,
  uiFormat: a.uiFormat,
  maxTurns: a.maxTurns,
  maxBudgetUsd: a.maxBudgetUsd,
  monthlyBudgetUsd: a.monthlyBudgetUsd,
  budgetAlertRatio: a.budgetAlertRatio,
  timeoutMs: a.timeoutMs,
  enabled: a.enabled,
  visibility: a.visibility ?? 'private',
  tags: a.tags ?? [],
  runtimeEnvironmentId: a.runtimeEnvironmentId,
  effort: a.effort,
});

const POS_INT = '必须大于 0，请调整后再保存';
const INVALID_NUM = '请填写有效内容';
const FILE_TOOLS = ['Read', 'Write', 'Edit'] as const;

export const isFileTool = (tool: string): tool is (typeof FILE_TOOLS)[number] =>
  FILE_TOOLS.includes(tool as (typeof FILE_TOOLS)[number]);
export const toolLines = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
const tagList = (text: string): string[] =>
  text
    .split(/[,，、]/)
    .map((t) => t.trim())
    .filter(Boolean);

export type AgentDraft = Omit<AgentInput, 'allowedTools' | 'tags'> & {
  allowedTools: string;
  tags: string;
};
export const draftFromInput = (input: AgentInput): AgentDraft => ({
  ...input,
  allowedTools: input.allowedTools.join('\n'),
  tags: input.tags.join('、'),
});
export const inputFromDraft = (draft: AgentDraft): AgentInput => ({
  ...draft,
  allowedTools: toolLines(draft.allowedTools),
  tags: tagList(draft.tags),
});

const shape = agentInputSchema.shape;
const posNum = (s: z.ZodType) =>
  withFieldMessages(z.number({ error: INVALID_NUM }), s, {
    invalidType: INVALID_NUM,
    tooSmall: POS_INT,
  });

export const agentFormSchema = z
  .object({
    slug: shape.slug,
    name: withFieldMessages(z.string().trim(), shape.name, {
      tooSmall: '不能为空，请填写后再保存',
      tooBig: '最多 128 个字符，请精简后再保存',
    }),
    role: shape.role.unwrap(),
    description: withFieldMessages(z.string(), shape.description.unwrap(), {
      tooBig: '最多 300 个字符，请精简后再保存',
    }),
    model: shape.model.unwrap(),
    systemPrompt: shape.systemPrompt.unwrap(),
    serverIds: shape.serverIds.unwrap(),
    skillIds: shape.skillIds.unwrap(),
    pluginBindings: z.array(z.object({ pluginId: z.string(), allowHooks: z.boolean(), allowMcp: z.boolean() })),
    subAgentIds: shape.subAgentIds.unwrap(),
    runtimeEnvironmentId: shape.runtimeEnvironmentId.unwrap(),
    allowedTools: z.string(),
    disallowedTools: shape.disallowedTools.unwrap(),
    permissionMode: shape.permissionMode.unwrap(),
    uiFormat: shape.uiFormat.unwrap(),
    maxTurns: posNum(shape.maxTurns.unwrap()),
    maxBudgetUsd: posNum(shape.maxBudgetUsd.unwrap()),
    monthlyBudgetUsd: withFieldMessages(z.number({ error: INVALID_NUM }).nullable(), shape.monthlyBudgetUsd.unwrap(), {
      invalidType: INVALID_NUM,
      tooSmall: '至少 0.01 美元，留空表示不限',
    }),
    budgetAlertRatio: withFieldMessages(z.number({ error: INVALID_NUM }), shape.budgetAlertRatio.unwrap(), {
      invalidType: INVALID_NUM,
      tooSmall: '至少 0.1%',
      tooBig: '最多 100%',
    }),
    timeoutMs: posNum(shape.timeoutMs.unwrap()),
    effort: shape.effort,
    enabled: shape.enabled.unwrap(),
    visibility: shape.visibility.unwrap(),
    tags: z.string().superRefine((value, ctx) => {
      const parsed = shape.tags.unwrap().safeParse(tagList(value));
      if (parsed.success) return;
      if (parsed.error.issues.some((i) => i.path.length === 0)) {
        ctx.addIssue({ code: 'custom', message: '最多 10 个标签，请精简后再保存' });
      }
      if (parsed.error.issues.some((i) => i.path.length > 0)) {
        ctx.addIssue({ code: 'custom', message: '单个标签最多 24 个字符，请精简后再保存' });
      }
    }),
  })
  .superRefine((value, ctx) => {
    if (!toolLines(value.allowedTools).every((t) => !/\s/.test(t))) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowedTools'],
        message: '每行只能有一个工具名或模式，不能包含空格。',
      });
    }
  });

export const agentCreateFormSchema = agentFormSchema.safeExtend({
  slug: z
    .string()
    .trim()
    .pipe(z.union([z.literal(''), shape.slug])),
});

export const duplicateFormSchema = agentDuplicateInputSchema.extend({
  slug: withFieldMessages(z.string(), agentDuplicateInputSchema.shape.slug, {
    tooSmall: '不能为空，请填写后再保存',
    tooBig: '最多 64 个字符，请精简后再保存',
    invalidFormat: '格式不正确，请检查后重新填写',
  }),
  name: withFieldMessages(z.string().trim(), agentDuplicateInputSchema.shape.name, {
    tooSmall: '不能为空，请填写后再保存',
    tooBig: '最多 128 个字符，请精简后再保存',
  }),
});

export type SectionId = AgentSection;
export type TabId = AgentTab;

const TAB_PERMS: Record<TabId, readonly PermissionId[] | null> = {
  overview: null,
  config: ['agents.config.read'],
  memory: ['agents.memory.read'],
  instructions: ['agents.rules.read', 'agents.styles.read', 'agents.workflows.read', 'agents.hooks.read'],
  files: ['agents.files.read'],
};
const INST_PERMS: Record<AgentInstruction, PermissionId> = {
  rules: 'agents.rules.read',
  styles: 'agents.styles.read',
  workflows: 'agents.workflows.read',
  hooks: 'agents.hooks.read',
};

export const canOpenTab = (id: TabId, perms: readonly PermissionId[]): boolean =>
  TAB_PERMS[id] === null || TAB_PERMS[id].some((p) => hasAnyGrant(perms, p));
export const asInstruction = (v: unknown): AgentInstruction | undefined =>
  instructionItems.some((i) => i.id === v) ? (v as AgentInstruction) : undefined;
export const normalizeTab = (v: unknown): TabId | undefined =>
  asInstruction(v) ? 'instructions' : tabItems.some((i) => i.id === v) ? (v as TabId) : undefined;

export function activeAgentTab(v: unknown, perms: readonly PermissionId[]): TabId {
  const avail = tabItems.filter((i) => canOpenTab(i.id, perms));
  const req = normalizeTab(v) ?? avail[0]?.id ?? 'overview';
  return avail.some((i) => i.id === req) ? req : (avail[0]?.id ?? 'overview');
}

export const availableInstructions = (perms: readonly PermissionId[], isSubAgent: boolean) =>
  instructionItems.filter(
    (i) => ((i.id !== 'workflows' && i.id !== 'hooks') || !isSubAgent) && hasAnyGrant(perms, INST_PERMS[i.id]),
  );

export function activeInstruction(
  v: unknown,
  perms: readonly PermissionId[],
  isSubAgent = false,
): AgentInstruction | undefined {
  const avail = availableInstructions(perms, isSubAgent);
  const req = asInstruction(v) ?? avail[0]?.id;
  return avail.some((i) => i.id === req) ? req : avail[0]?.id;
}

export const mergeKnowledgeIds = (cur: string[], kbIds: Set<string>, next: string[]): string[] => [
  ...cur.filter((id) => !kbIds.has(id)),
  ...next,
];

export function buildDataDomainBindingOptions(p: {
  canServers: boolean;
  canDataDomains: boolean;
  servers: readonly Server[] | undefined;
  optServers: AgentOptions['servers'];
  dataDomains: readonly DataDomain[] | undefined;
}) {
  const byId = new Map((p.dataDomains ?? []).map((d) => [d.id, d]));
  const bySlug = new Map((p.dataDomains ?? []).map((d) => [`dd-${d.slug}`, d]));
  const srvMap = new Map<string, { id: string; name: string; domainId?: string }>();
  if (p.canServers && p.canDataDomains) {
    for (const s of p.servers ?? []) {
      if (s.kind === 'data_domain') srvMap.set(s.id, { id: s.id, name: s.name, domainId: s.config.dataDomainId });
    }
  }
  for (const s of p.optServers) {
    if (s.kind === 'data_domain' && !srvMap.has(s.id)) srvMap.set(s.id, { id: s.id, name: s.name });
  }
  return [...srvMap.values()].map((s) => {
    const dom = (s.domainId ? byId.get(s.domainId) : undefined) ?? bySlug.get(s.name);
    return {
      id: s.id,
      domainId: dom?.id ?? s.domainId ?? '',
      slug: dom?.slug ?? s.name.replace(/^dd-/, ''),
      label: dom?.name ?? s.name,
      hint: dom ? `${dom.slug} · ${dom.datasource}` : 'data_domain',
      updatedAt: dom?.updatedAt ?? '',
      badge: dom
        ? dom.onlineVersionId
          ? { label: '已上线', tone: 'success' as const }
          : { label: '未上线', tone: 'outline' as const }
        : undefined,
    };
  });
}

export function buildKnowledgeBindingOptions(p: {
  canKnowledge: boolean;
  knowledgeBases: readonly KnowledgeBase[] | undefined;
  optServers: AgentOptions['servers'];
}) {
  return p.canKnowledge
    ? (p.knowledgeBases ?? []).map((b) => ({
        id: b.serverId,
        baseId: b.id,
        label: b.name,
        hint: b.slug,
        disabled: b.status !== 'active',
        updatedAt: b.updatedAt,
      }))
    : p.optServers
        .filter((s) => s.kind === 'knowledge')
        .map((s) => ({ id: s.id, baseId: '', label: s.name, hint: s.name, disabled: false, updatedAt: '' }));
}

export function buildBoundServers(p: {
  canServers: boolean;
  servers: readonly Server[] | undefined;
  kbOpts: ReturnType<typeof buildKnowledgeBindingOptions>;
  ddOpts: ReturnType<typeof buildDataDomainBindingOptions>;
  serverIds: readonly string[];
}): Server[] {
  const kbSrvs: Server[] = p.kbOpts
    .filter((o) => p.serverIds.includes(o.id))
    .map((o) => ({
      id: o.id,
      name: `kb-${o.hint}`,
      description: '',
      kind: 'knowledge',
      config: { knowledgeBaseId: o.baseId },
      createdAt: o.updatedAt,
      updatedAt: o.updatedAt,
    }));
  const ddSrvs: Server[] = p.canServers
    ? []
    : p.ddOpts
        .filter((o) => p.serverIds.includes(o.id))
        .map((o) => ({
          id: o.id,
          name: `dd-${o.slug}`,
          description: '',
          kind: 'data_domain',
          config: { dataDomainId: o.domainId },
          createdAt: o.updatedAt,
          updatedAt: o.updatedAt,
        }));
  return [...(p.canServers ? (p.servers ?? []) : []), ...kbSrvs, ...ddSrvs].filter((s) => p.serverIds.includes(s.id));
}

export function buildBoundSubAgents<TSkill>(p: {
  agents: readonly AgentSummary[] | undefined;
  subDetails: ReadonlyArray<{ data?: Agent | undefined }>;
  subAgentIds: readonly string[];
  skillCat: ReadonlyArray<TSkill & { id: string }>;
}) {
  const subById = new Map(p.subDetails.flatMap((q) => (q.data ? [[q.data.id, q.data] as const] : [])));
  return (p.agents ?? [])
    .filter((a) => a.enabled && p.subAgentIds.includes(a.id))
    .map((a) => {
      const d = subById.get(a.id);
      return {
        slug: d?.slug ?? a.slug ?? a.id,
        name: d?.name ?? a.name,
        description: d?.description ?? a.description,
        model: d?.model ?? agentDefaults.model,
        systemPrompt: d?.systemPrompt ?? '',
        maxTurns: d?.maxTurns ?? agentDefaults.maxTurns,
        timeoutMs: d?.timeoutMs ?? agentDefaults.timeoutMs,
        permissionMode: d?.permissionMode ?? 'default',
        effort: d?.effort ?? null,
        allowedTools: d?.allowedTools ?? [],
        disallowedTools: d?.disallowedTools ?? [],
        skills: p.skillCat.filter((s) => (d?.skillIds ?? a.skillIds ?? []).includes(s.id)),
      };
    });
}

const SECTION_FIELDS: ReadonlyArray<[SectionId, ReadonlyArray<keyof AgentInput>]> = [
  ['identity', ['slug', 'name', 'role', 'description', 'visibility', 'tags']],
  ['behavior', ['model', 'effort', 'systemPrompt']],
  ['capability', ['serverIds', 'skillIds', 'pluginBindings', 'subAgentIds']],
  ['permissions', ['permissionMode', 'allowedTools', 'disallowedTools']],
  [
    'limits',
    [
      'runtimeEnvironmentId',
      'uiFormat',
      'maxTurns',
      'maxBudgetUsd',
      'monthlyBudgetUsd',
      'budgetAlertRatio',
      'timeoutMs',
    ],
  ],
];

export const bindingKeys: Array<keyof AgentInput> = ['serverIds', 'skillIds', 'pluginBindings', 'subAgentIds'];
export const configKeys: Array<keyof AgentInput> = SECTION_FIELDS.flatMap(([s, ks]) =>
  s === 'capability' ? [] : [...ks],
);
export const errorSections = Object.fromEntries(
  SECTION_FIELDS.flatMap(([sec, ks]) => ks.map((k) => [k, sec])),
) as Partial<Record<keyof AgentInput, SectionId>>;

export type FileEntry = { id: string; path: string; group: string; content: string };

export const baseFileEntries: FileEntry[] = [
  { id: '.mcp.json', path: '.mcp.json', group: '根文件', content: '' },
  { id: 'CLAUDE.md', path: 'CLAUDE.md', group: '根文件', content: '' },
  { id: 'preview:agent-md', path: 'agent md', group: '根文件', content: '' },
];

const mkFiles = <T extends { content: string }>(
  items: readonly T[] | undefined,
  group: string,
  rel: (x: T) => string,
): FileEntry[] =>
  (items ?? []).map((x) => {
    const path = rel(x);
    return { id: `.claude/${path}`, path, group, content: x.content };
  });

export const listWorkspaceFiles = (f: AgentFiles): FileEntry[] => [
  { id: '.mcp.json', path: '.mcp.json', group: '根文件', content: f.mcpJson },
  { id: 'CLAUDE.md', path: 'CLAUDE.md', group: '根文件', content: f.claudeMd },
  { id: 'preview:agent-md', path: 'agent md', group: '根文件', content: f.agentMd },
  {
    id: '.claude/settings.json',
    path: '.claude/settings.json',
    group: '根文件',
    content: f.settingsJson,
  },
  ...(f.skills ?? []).flatMap((s) => [
    {
      id: `.claude/skills/${s.slug}/SKILL.md`,
      path: `skills/${s.slug}/SKILL.md`,
      group: '技能',
      content: s.content,
    },
    ...mkFiles(s.files, '技能', (x) => `skills/${s.slug}/${x.path}`),
  ]),
  ...mkFiles(f.subAgents, '子智能体', (a) => `agents/${a.slug}.md`),
  ...mkFiles(f.workflows, '工作流', (w) => `workflows/${w.slug}.js`),
  ...mkFiles(f.rules, '规则', (r) => `rules/${r.slug}.md`),
  ...mkFiles(f.outputStyles, '输出风格', (s) => `output-styles/${s.slug}.md`),
  ...mkFiles(f.hookFiles, 'Hooks', (h) => `hooks/${h.path}`),
  ...(f.plugins ?? []).flatMap((p) => mkFiles(p.files, '插件', (x) => `plugins/${p.slug}/${x.path}`)),
];
