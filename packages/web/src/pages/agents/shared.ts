import {
  AGENT_ROLES,
  type Agent,
  type AgentInput,
  agentDuplicateInputSchema,
  agentInputSchema,
  type PermissionId,
} from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { hasAnyGrant } from '../../lib/access.js';
import type { AgentFiles } from '../../lib/api.js';
import {
  type AgentInstruction,
  type AgentSection,
  type AgentTab,
  agentInstructions as instructionItems,
  type MemoryView,
  agentTabs as tabItems,
} from '../../lib/detail-tabs.js';
import { useFormBlocker, withFieldMessages } from '../../lib/form.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';

/**
 * 模型名由部署的网关决定，不是平台常量：直连 Anthropic 时是 claude-*，
 * 用自建网关时是网关 /v1/models 里的 id。这里给的是当前部署的默认值，
 * 创建后仍可手改，所以不要把它当成白名单。
 */
export const models = ['group/flash', 'auto/deepseek-v4.1-flash', 'workbuddy/kimi-k3-2'];
export const roleOptions = AGENT_ROLES.map((role) => ({ value: role, label: role }));
export const agentDefaults = agentInputSchema.parse({ slug: 'default', name: 'default' });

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

export function toInput(agent: Agent): AgentInput {
  return {
    slug: agent.slug,
    name: agent.name,
    role: agent.role?.trim() ? agent.role : '通用助手',
    description: agent.description,
    model: agent.model,
    systemPrompt: agent.systemPrompt,
    serverIds: agent.serverIds,
    skillIds: agent.skillIds,
    pluginBindings: agent.pluginBindings,
    subAgentIds: agent.subAgentIds,
    allowedTools: agent.allowedTools,
    disallowedTools: agent.disallowedTools,
    permissionMode: agent.permissionMode,
    uiFormat: agent.uiFormat,
    maxTurns: agent.maxTurns,
    maxBudgetUsd: agent.maxBudgetUsd,
    monthlyBudgetUsd: agent.monthlyBudgetUsd,
    budgetAlertRatio: agent.budgetAlertRatio,
    timeoutMs: agent.timeoutMs,
    enabled: agent.enabled,
    visibility: agent.visibility ?? 'private',
    tags: agent.tags ?? [],
    runtimeEnvironmentId: agent.runtimeEnvironmentId,
    // 显式保留 undefined 键，避免 reset 后 useController 写回触发误判 dirty
    effort: agent.effort,
  };
}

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

const s = agentInputSchema.shape;
const invalidNum = '请填写有效内容';
const posNum = (
  schema: z.ZodType,
  msg = { tooSmall: '必须大于 0，请调整后再保存' } as { tooSmall?: string; tooBig?: string },
) =>
  withFieldMessages(z.number({ error: invalidNum }), schema, { invalidType: invalidNum, ...msg });

export const agentFormSchema = z
  .object({
    slug: s.slug,
    name: withFieldMessages(z.string().trim(), s.name, {
      tooSmall: '不能为空，请填写后再保存',
      tooBig: '最多 128 个字符，请精简后再保存',
    }),
    role: s.role.unwrap(),
    description: withFieldMessages(z.string(), s.description.unwrap(), {
      tooBig: '最多 300 个字符，请精简后再保存',
    }),
    model: s.model.unwrap(),
    systemPrompt: s.systemPrompt.unwrap(),
    serverIds: s.serverIds.unwrap(),
    skillIds: s.skillIds.unwrap(),
    pluginBindings: z.array(
      z.object({ pluginId: z.string(), allowHooks: z.boolean(), allowMcp: z.boolean() }),
    ),
    subAgentIds: s.subAgentIds.unwrap(),
    runtimeEnvironmentId: s.runtimeEnvironmentId.unwrap(),
    allowedTools: z.string(),
    disallowedTools: s.disallowedTools.unwrap(),
    permissionMode: s.permissionMode.unwrap(),
    uiFormat: s.uiFormat.unwrap(),
    maxTurns: posNum(s.maxTurns.unwrap()),
    maxBudgetUsd: posNum(s.maxBudgetUsd.unwrap()),
    monthlyBudgetUsd: withFieldMessages(
      z.number({ error: invalidNum }).nullable(),
      s.monthlyBudgetUsd.unwrap(),
      {
        invalidType: invalidNum,
        tooSmall: '至少 0.01 美元，留空表示不限',
      },
    ),
    budgetAlertRatio: posNum(s.budgetAlertRatio.unwrap(), {
      tooSmall: '至少 0.1%',
      tooBig: '最多 100%',
    }),
    timeoutMs: posNum(s.timeoutMs.unwrap()),
    effort: s.effort,
    enabled: s.enabled.unwrap(),
    visibility: s.visibility.unwrap(),
    tags: z.string().superRefine((value, ctx) => {
      const parsed = s.tags.unwrap().safeParse(tagList(value));
      if (parsed.success) return;
      if (parsed.error.issues.some((i) => i.path.length === 0))
        ctx.addIssue({ code: 'custom', message: '最多 10 个标签，请精简后再保存' });
      if (parsed.error.issues.some((i) => i.path.length > 0))
        ctx.addIssue({ code: 'custom', message: '单个标签最多 24 个字符，请精简后再保存' });
    }),
  })
  .superRefine((value, ctx) => {
    if (!toolLines(value.allowedTools).every((tool) => !/\s/.test(tool))) {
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
    .pipe(z.union([z.literal(''), s.slug])),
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

const TAB_PERMISSIONS: Record<TabId, readonly PermissionId[] | null> = {
  overview: null,
  config: ['agents.config.read'],
  memory: ['agents.memory.read'],
  instructions: [
    'agents.rules.read',
    'agents.styles.read',
    'agents.workflows.read',
    'agents.hooks.read',
  ],
  files: ['agents.files.read'],
};

const INSTRUCTION_PERMISSIONS: Record<AgentInstruction, PermissionId> = {
  rules: 'agents.rules.read',
  styles: 'agents.styles.read',
  workflows: 'agents.workflows.read',
  hooks: 'agents.hooks.read',
};

export const canOpenTab = (id: TabId, permissions: readonly PermissionId[]): boolean =>
  TAB_PERMISSIONS[id] === null || TAB_PERMISSIONS[id].some((p) => hasAnyGrant(permissions, p));

export const asInstruction = (value: unknown): AgentInstruction | undefined =>
  instructionItems.some((item) => item.id === value) ? (value as AgentInstruction) : undefined;

export const normalizeTab = (value: unknown): TabId | undefined =>
  asInstruction(value)
    ? 'instructions'
    : tabItems.some((i) => i.id === value)
      ? (value as TabId)
      : undefined;

export function activeAgentTab(value: unknown, permissions: readonly PermissionId[]): TabId {
  const available = tabItems.filter((item) => canOpenTab(item.id, permissions));
  const requested = normalizeTab(value) ?? available[0]?.id ?? 'overview';
  return available.some((item) => item.id === requested)
    ? requested
    : (available[0]?.id ?? 'overview');
}

export const availableInstructions = (permissions: readonly PermissionId[], isSubAgent: boolean) =>
  instructionItems.filter(
    (item) =>
      ((item.id !== 'workflows' && item.id !== 'hooks') || !isSubAgent) &&
      hasAnyGrant(permissions, INSTRUCTION_PERMISSIONS[item.id]),
  );

export function activeInstruction(
  value: unknown,
  permissions: readonly PermissionId[],
  isSubAgent = false,
): AgentInstruction | undefined {
  const available = availableInstructions(permissions, isSubAgent);
  const requested = asInstruction(value) ?? available[0]?.id;
  return available.some((item) => item.id === requested) ? requested : available[0]?.id;
}

export const mergeKnowledgeIds = (
  current: string[],
  knowledgeIds: Set<string>,
  next: string[],
): string[] => [...current.filter((id) => !knowledgeIds.has(id)), ...next];

const SECTION_FIELDS: Record<SectionId, readonly (keyof AgentInput)[]> = {
  identity: ['slug', 'name', 'role', 'description', 'visibility', 'tags'],
  behavior: ['model', 'effort', 'systemPrompt'],
  capability: ['serverIds', 'skillIds', 'pluginBindings', 'subAgentIds'],
  permissions: ['permissionMode', 'allowedTools', 'disallowedTools'],
  limits: [
    'runtimeEnvironmentId',
    'uiFormat',
    'maxTurns',
    'maxBudgetUsd',
    'monthlyBudgetUsd',
    'budgetAlertRatio',
    'timeoutMs',
  ],
};

export const bindingKeys: readonly (keyof AgentInput)[] = SECTION_FIELDS.capability;
export const configKeys: readonly (keyof AgentInput)[] = (
  Object.entries(SECTION_FIELDS) as [SectionId, readonly (keyof AgentInput)[]][]
)
  .filter(([section]) => section !== 'capability')
  .flatMap(([, keys]) => keys);

export const errorSections = Object.fromEntries(
  (Object.entries(SECTION_FIELDS) as [SectionId, readonly (keyof AgentInput)[]][]).flatMap(
    ([section, keys]) => keys.map((key) => [key, section] as const),
  ),
) as Partial<Record<keyof AgentInput, SectionId>>;

export type FileEntry = { id: string; path: string; group: string; content: string };

export const baseFileEntries: FileEntry[] = [
  { id: '.mcp.json', path: '.mcp.json', group: '根文件', content: '' },
  { id: 'CLAUDE.md', path: 'CLAUDE.md', group: '根文件', content: '' },
  { id: 'preview:agent-md', path: 'agent md', group: '根文件', content: '' },
];

const claudeEntry = (rel: string, group: string, content: string): FileEntry => ({
  id: `.claude/${rel}`,
  path: rel,
  group,
  content,
});

export function listWorkspaceFiles(files: AgentFiles): FileEntry[] {
  return [
    { id: '.mcp.json', path: '.mcp.json', group: '根文件', content: files.mcpJson },
    { id: 'CLAUDE.md', path: 'CLAUDE.md', group: '根文件', content: files.claudeMd },
    { id: 'preview:agent-md', path: 'agent md', group: '根文件', content: files.agentMd },
    {
      id: '.claude/settings.json',
      path: '.claude/settings.json',
      group: '根文件',
      content: files.settingsJson,
    },
    ...(files.skills ?? []).flatMap((sk) => [
      claudeEntry(`skills/${sk.slug}/SKILL.md`, '技能', sk.content),
      ...(sk.files ?? []).map((f) => claudeEntry(`skills/${sk.slug}/${f.path}`, '技能', f.content)),
    ]),
    ...(files.subAgents ?? []).map((sub) =>
      claudeEntry(`agents/${sub.slug}.md`, '子智能体', sub.content),
    ),
    ...(files.workflows ?? []).map((wf) =>
      claudeEntry(`workflows/${wf.slug}.js`, '工作流', wf.content),
    ),
    ...(files.rules ?? []).map((rule) =>
      claudeEntry(`rules/${rule.slug}.md`, '规则', rule.content),
    ),
    ...(files.outputStyles ?? []).map((st) =>
      claudeEntry(`output-styles/${st.slug}.md`, '输出风格', st.content),
    ),
    ...(files.hookFiles ?? []).map((file) =>
      claudeEntry(`hooks/${file.path}`, 'Hooks', file.content),
    ),
    ...(files.plugins ?? []).flatMap((p) =>
      p.files.map((f) => claudeEntry(`plugins/${p.slug}/${f.path}`, '插件', f.content)),
    ),
  ];
}

export function useAgentTabNavigation({
  agentId,
  resolveTab,
  resolveInstruction,
  guarded,
  locked,
  childDirty,
  defaultTab,
}: {
  agentId: string;
  resolveTab: (raw: unknown) => TabId;
  resolveInstruction: (rawTab: unknown, rawInst: unknown) => AgentInstruction | undefined;
  guarded: boolean;
  locked: boolean;
  childDirty: boolean;
  defaultTab: TabId;
}) {
  const navigate = useNavigate({ from: '/agents/$agentId' });
  const search = useSearch({ from: '/_shell/agents/$agentId' });
  const tab = resolveTab(search.tab);
  const instruction = resolveInstruction(search.tab, search.instruction);
  const confirmedChildSwitch = useRef<{
    instruction: AgentInstruction | undefined;
    view: MemoryView | undefined;
  } | null>(null);

  useEffect(() => {
    const legacy = asInstruction(search.tab);
    if (!legacy) return;
    void navigate({
      to: '/agents/$agentId',
      params: { agentId },
      search: (current) => ({ ...current, tab: 'instructions', instruction: legacy }),
      replace: true,
    });
  }, [search.tab, navigate, agentId]);

  const navigateSearch = (next: {
    tab?: TabId | undefined;
    instruction?: AgentInstruction | undefined;
    section?: SectionId | undefined;
    view?: MemoryView | undefined;
    file?: string | undefined;
    usageDays?: 7 | 30 | 90 | undefined;
  }) =>
    navigate({
      to: '/agents/$agentId',
      params: { agentId },
      search: (cur) => ({ ...cur, ...next }),
      replace: true,
    });

  const [optimisticTab, commitTab, resetTab] = useOptimisticValue(tab);

  const blocker = useFormBlocker(guarded, locked, {
    allowNavigation: ({ current, next }) => {
      if (current.pathname !== next.pathname) return false;
      const curTab = resolveTab('tab' in current.search ? current.search.tab : defaultTab);
      const nxtTab = resolveTab('tab' in next.search ? next.search.tab : defaultTab);
      if (curTab === nxtTab) {
        const ci = 'instruction' in current.search ? current.search.instruction : undefined;
        const ni = 'instruction' in next.search ? next.search.instruction : undefined;
        const cv = 'view' in current.search ? current.search.view : undefined;
        const nv = 'view' in next.search ? next.search.view : undefined;
        if (ci === ni && cv === nv) return true;
        const confirmed = confirmedChildSwitch.current;
        if (confirmed && confirmed.instruction === ni && confirmed.view === nv) return true;
      }
      return !(childDirty || locked);
    },
  });

  const prevChildView = useRef({ instruction, view: search.view });
  if (
    prevChildView.current.instruction !== instruction ||
    prevChildView.current.view !== search.view
  ) {
    prevChildView.current = { instruction, view: search.view };
    confirmedChildSwitch.current = null;
  }

  useEffect(() => {
    if (blocker.status === 'blocked') resetTab();
  }, [blocker.status, resetTab]);

  return {
    search,
    tab,
    instruction,
    optimisticTab,
    setTab: (next: TabId) => commitTab(next, () => navigateSearch({ tab: next })),
    navigateSearch,
    blocker,
    blockedTabSwitch:
      blocker.status === 'blocked' && blocker.current?.pathname === blocker.next?.pathname,
    confirmChildSwitch: (next: {
      instruction?: AgentInstruction | undefined;
      view?: MemoryView | undefined;
    }) => {
      confirmedChildSwitch.current = {
        instruction: next.instruction ?? search.instruction,
        view: next.view ?? search.view,
      };
      void navigateSearch(next);
    },
  };
}
