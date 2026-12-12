import {
  type Agent,
  AGENT_ROLES,
  type AgentInput,
  agentInputSchema,
  type AgentOptions,
  type AgentSummary,
  type DataDomain,
  DEFAULT_DISALLOWED_TOOLS,
  type KnowledgeBase,
  type PermissionId,
  type Plugin,
  type RuntimeEnvironment,
  type Server,
  type Skill,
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

export const models = ['group/flash', 'auto/deepseek-v4.1-flash', 'workbuddy/kimi-k3-2'];
export const roleOptions = AGENT_ROLES.map((role) => ({ value: role, label: role }));
export const VISIBILITY_OPTS = [
  { value: 'private', label: '私有' },
  { value: 'organization', label: '组织可见' },
];
const agentDefaults = agentInputSchema.parse({ slug: 'default', name: 'default' });
export const emptyInput: AgentInput = { ...agentDefaults, slug: '', name: '' };

export const toInput = (a: Agent): AgentInput => ({
  slug: a.slug,
  name: a.name,
  role: a.role?.trim() || '通用助手',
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

const FILE_TOOLS = new Set(['Read', 'Write', 'Edit']);
const isFileTool = (tool: string) => FILE_TOOLS.has(tool);
const splitClean = (text: string, sep: string | RegExp) =>
  text
    .split(sep)
    .map((x) => x.trim())
    .filter(Boolean);
export const toolLines = (text: string) => splitClean(text, '\n');
const tagList = (text: string) => splitClean(text, /[,，、]/);

export type AgentDraft = Omit<AgentInput, 'allowedTools' | 'tags'> & { allowedTools: string; tags: string };
export const draftFromInput = (i: AgentInput): AgentDraft => ({
  ...i,
  allowedTools: i.allowedTools.join('\n'),
  tags: i.tags.join('、'),
});
export const inputFromDraft = (d: AgentDraft): AgentInput => ({
  ...d,
  allowedTools: toolLines(d.allowedTools),
  tags: tagList(d.tags),
});

const s = agentInputSchema.shape;
export const agentFormSchema = z.object({
  slug: s.slug,
  name: z.string().trim().pipe(s.name),
  role: s.role.unwrap(),
  description: s.description.unwrap(),
  model: s.model.unwrap(),
  systemPrompt: s.systemPrompt.unwrap(),
  serverIds: s.serverIds.unwrap(),
  skillIds: s.skillIds.unwrap(),
  pluginBindings: z.array(z.object({ pluginId: z.string(), allowHooks: z.boolean(), allowMcp: z.boolean() })),
  subAgentIds: s.subAgentIds.unwrap(),
  runtimeEnvironmentId: s.runtimeEnvironmentId.unwrap(),
  allowedTools: z
    .string()
    .refine((v) => toolLines(v).every((t) => !/\s/.test(t)), '每行只能有一个工具名或模式，不能包含空格。'),
  disallowedTools: s.disallowedTools.unwrap(),
  permissionMode: s.permissionMode.unwrap(),
  uiFormat: s.uiFormat.unwrap(),
  maxTurns: s.maxTurns.unwrap(),
  maxBudgetUsd: s.maxBudgetUsd.unwrap(),
  monthlyBudgetUsd: s.monthlyBudgetUsd.unwrap(),
  budgetAlertRatio: z.number().min(0.001, '至少 0.1%').max(1, '最多 100%'),
  timeoutMs: s.timeoutMs.unwrap(),
  effort: s.effort,
  enabled: s.enabled.unwrap(),
  visibility: s.visibility.unwrap(),
  tags: z
    .string()
    .refine((v) => tagList(v).length <= 10, '最多 10 个标签，请精简后再保存')
    .refine((v) => tagList(v).every((t) => t.length <= 24), '单个标签最多 24 个字符，请精简后再保存'),
});
export const agentCreateFormSchema = agentFormSchema.safeExtend({
  slug: z
    .string()
    .trim()
    .pipe(z.union([z.literal(''), s.slug])),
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

export const canOpenTab = (id: TabId, perms: readonly PermissionId[]) =>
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
export function activeInstruction(v: unknown, perms: readonly PermissionId[], isSubAgent = false) {
  const avail = availableInstructions(perms, isSubAgent);
  const req = asInstruction(v) ?? avail[0]?.id;
  return avail.some((i) => i.id === req) ? req : avail[0]?.id;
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
export const configKeys: Array<keyof AgentInput> = SECTION_FIELDS.flatMap(([sec, ks]) =>
  sec === 'capability' ? [] : [...ks],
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
const mkFiles = <T extends { content: string }>(xs: readonly T[] | undefined, group: string, rel: (x: T) => string) =>
  (xs ?? []).map((x) => {
    const path = rel(x);
    return { id: `.claude/${path}`, path, group, content: x.content };
  });
export const listWorkspaceFiles = (f: AgentFiles): FileEntry[] => [
  { id: '.mcp.json', path: '.mcp.json', group: '根文件', content: f.mcpJson },
  { id: 'CLAUDE.md', path: 'CLAUDE.md', group: '根文件', content: f.claudeMd },
  { id: 'preview:agent-md', path: 'agent md', group: '根文件', content: f.agentMd },
  { id: '.claude/settings.json', path: '.claude/settings.json', group: '根文件', content: f.settingsJson },
  ...(f.skills ?? []).flatMap((sk) => [
    {
      id: `.claude/skills/${sk.slug}/SKILL.md`,
      path: `skills/${sk.slug}/SKILL.md`,
      group: '技能',
      content: sk.content,
    },
    ...mkFiles(sk.files, '技能', (x) => `skills/${sk.slug}/${x.path}`),
  ]),
  ...mkFiles(f.subAgents, '子智能体', (a) => `agents/${a.slug}.md`),
  ...mkFiles(f.workflows, '工作流', (w) => `workflows/${w.slug}.js`),
  ...mkFiles(f.rules, '规则', (r) => `rules/${r.slug}.md`),
  ...mkFiles(f.outputStyles, '输出风格', (st) => `output-styles/${st.slug}.md`),
  ...mkFiles(f.hookFiles, 'Hooks', (h) => `hooks/${h.path}`),
  ...(f.plugins ?? []).flatMap((p) => mkFiles(p.files, '插件', (x) => `plugins/${p.slug}/${x.path}`)),
];

export function buildCatalog(p: {
  can: Record<'srv' | 'kb' | 'dd' | 'sk' | 'pl' | 'rt', boolean>;
  options: AgentOptions | undefined;
  servers: readonly Server[] | undefined;
  kbs: readonly KnowledgeBase[] | undefined;
  dds: readonly DataDomain[] | undefined;
  skills: readonly Skill[] | undefined;
  plugins: readonly Plugin[] | undefined;
  runtimes: readonly RuntimeEnvironment[] | undefined;
  agents: readonly AgentSummary[] | undefined;
  subDetails: ReadonlyArray<{ data?: Agent | undefined }>;
  subAgentIds: readonly string[];
}) {
  const optSrvs = p.options?.servers ?? [];
  const serverOpts = (p.can.srv ? (p.servers ?? []) : optSrvs)
    .filter((x) => x.kind !== 'knowledge' && x.kind !== 'data_domain')
    .map((x) => ({ id: x.id, label: x.name, hint: x.kind, tag: x.kind }));
  const kbOpts = p.can.kb
    ? (p.kbs ?? []).map((b) => ({ id: b.serverId, label: b.name, hint: b.slug, disabled: b.status !== 'active' }))
    : optSrvs
        .filter((x) => x.kind === 'knowledge')
        .map((x) => ({ id: x.id, label: x.name, hint: x.name, disabled: false }));
  const byId = new Map((p.dds ?? []).map((d) => [d.id, d]));
  const bySlug = new Map((p.dds ?? []).map((d) => [`dd-${d.slug}`, d]));
  const ddMap = new Map<string, { id: string; name: string; domainId?: string }>();
  if (p.can.srv && p.can.dd) {
    for (const x of p.servers ?? [])
      if (x.kind === 'data_domain') ddMap.set(x.id, { id: x.id, name: x.name, domainId: x.config.dataDomainId });
  }
  for (const x of optSrvs)
    if (x.kind === 'data_domain' && !ddMap.has(x.id)) ddMap.set(x.id, { id: x.id, name: x.name });
  const ddOpts = [...ddMap.values()].map((x) => {
    const dom = (x.domainId ? byId.get(x.domainId) : undefined) ?? bySlug.get(x.name);
    return {
      id: x.id,
      slug: dom?.slug ?? x.name.replace(/^dd-/, ''),
      label: dom?.name ?? x.name,
      hint: dom ? `${dom.slug} · ${dom.datasource}` : 'data_domain',
      badge: dom
        ? dom.onlineVersionId
          ? { label: '已上线', tone: 'success' as const }
          : { label: '未上线', tone: 'outline' as const }
        : undefined,
    };
  });
  const skillCat = p.can.sk
    ? (p.skills ?? [])
        .filter((x) => x.status === 'published')
        .map(({ id, slug, name, description, body }) => ({ id, slug, name, description, body }))
    : (p.options?.skills ?? []).map(({ id, slug, name, description }) => ({ id, slug, name, description, body: '' }));
  const pluginCat = p.can.pl
    ? (p.plugins ?? []).map((pl) => ({ id: pl.id, label: pl.name, hint: pl.runtimeName }))
    : (p.options?.plugins ?? []).map((pl) => ({ id: pl.id, label: pl.name, hint: pl.slug }));
  const pluginCaps = new Map((p.plugins ?? []).map((pl) => [pl.id, pl.capabilities]));
  const runtimeCat = p.can.rt
    ? (p.runtimes ?? []).map(({ id, name, isDefault }) => ({ id, name, isDefault }))
    : (p.options?.runtimeEnvironments ?? []).map(({ id, name }) => ({ id, name, isDefault: false }));
  const subById = new Map(p.subDetails.flatMap((q) => (q.data ? [[q.data.id, q.data] as const] : [])));
  const boundSubAgents = (p.agents ?? [])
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
        skills: skillCat.filter((sk) => (d?.skillIds ?? a.skillIds ?? []).includes(sk.id)),
      };
    });
  return { serverOpts, kbOpts, ddOpts, skillCat, pluginCat, pluginCaps, runtimeCat, boundSubAgents };
}

const hasMissingId = (ids: readonly string[], loaded: readonly { id: string }[] | undefined) => {
  if (!ids.length) return false;
  const seen = new Set((loaded ?? []).map((x) => x.id));
  return ids.some((id) => !seen.has(id));
};

function hasMissingDataDomain(p: {
  canSrv: boolean;
  idSet: ReadonlySet<string>;
  servers: readonly Server[] | undefined;
  options: AgentOptions | undefined;
  dds: readonly DataDomain[] | undefined;
}): boolean {
  const dds = p.dds ?? [];
  const hasMatch = (name: string, domainId?: string) =>
    dds.some((d) => (domainId && d.id === domainId) || `dd-${d.slug}` === name);
  if (p.canSrv) {
    return (p.servers ?? []).some(
      (s) => s.kind === 'data_domain' && p.idSet.has(s.id) && !hasMatch(s.name, s.config.dataDomainId),
    );
  }
  return (p.options?.servers ?? []).some((s) => s.kind === 'data_domain' && p.idSet.has(s.id) && !hasMatch(s.name));
}

export function configDrainFlags(p: {
  needCap: boolean;
  needCapOrPreview: boolean;
  isSubAgent: boolean;
  perms: Record<'srv' | 'dd' | 'sk' | 'pl' | 'rt', boolean>;
  need: Record<'srv' | 'dd' | 'sk' | 'pl' | 'rt', boolean>;
  activated: ReadonlySet<string>;
  serverIds: readonly string[];
  skillIds: readonly string[];
  subAgentIds: readonly string[];
  pluginIds: readonly string[];
  servers: readonly Server[] | undefined;
  kbs: readonly KnowledgeBase[] | undefined;
  dds: readonly DataDomain[] | undefined;
  skills: readonly Skill[] | undefined;
  plugins: readonly Plugin[] | undefined;
  options: AgentOptions | undefined;
  agents: readonly AgentSummary[] | undefined;
  subDetails: ReadonlyArray<{ data?: Agent | undefined }>;
  cat: { serverOpts: readonly unknown[]; ddOpts: readonly unknown[]; skillCat: readonly unknown[] };
}) {
  const idSet = new Set(p.serverIds);
  const kbServerIds = new Set((p.kbs ?? []).map((b) => b.serverId));
  const nonKbServerIds = p.serverIds.filter((id) => !kbServerIds.has(id));
  const subSkillIds =
    p.needCapOrPreview && !p.isSubAgent
      ? [
          ...p.subDetails.flatMap((q) => q.data?.skillIds ?? []),
          ...(p.agents ?? []).flatMap((a) => (a.enabled && p.subAgentIds.includes(a.id) ? (a.skillIds ?? []) : [])),
        ]
      : [];
  const needMoreServers =
    p.needCap &&
    p.servers !== undefined &&
    (p.cat.serverOpts.length === 0 || (p.perms.dd && p.cat.ddOpts.length === 0));
  return {
    skills:
      p.need.sk &&
      (p.activated.has('skills') ||
        (p.needCap && p.skills !== undefined && p.cat.skillCat.length === 0) ||
        hasMissingId([...p.skillIds, ...subSkillIds], p.skills)),
    plugins: p.need.pl && (p.activated.has('plugins') || hasMissingId(p.pluginIds, p.plugins)),
    servers:
      p.need.srv &&
      (p.activated.has('servers') ||
        p.activated.has('data-domains') ||
        needMoreServers ||
        hasMissingId(nonKbServerIds, p.servers)),
    dataDomains:
      p.need.dd &&
      (p.activated.has('data-domains') ||
        hasMissingDataDomain({ canSrv: p.perms.srv, idSet, servers: p.servers, options: p.options, dds: p.dds })),
    runtimeEnvs: p.need.rt,
  };
}

export const builtinOn = (d: Pick<AgentDraft, 'subAgentIds' | 'allowedTools' | 'disallowedTools'>, tool: string) =>
  (tool === 'Agent' || tool === 'TaskStop') && d.subAgentIds.length > 0
    ? true
    : d.disallowedTools.includes(tool)
      ? false
      : !DEFAULT_DISALLOWED_TOOLS.includes(tool) || toolLines(d.allowedTools).includes(tool);

export function toolToggleMeta(
  tool: string,
  d: Pick<AgentDraft, 'subAgentIds' | 'allowedTools' | 'disallowedTools'>,
  isSubAgent: boolean,
) {
  const fileTool = isFileTool(tool);
  const fixed = tool === 'Agent' || tool === 'TaskStop';
  const on = fileTool ? !d.disallowedTools.includes(tool) : builtinOn(d, tool);
  const [onLbl, offLbl, restoreLbl] =
    fileTool && isSubAgent
      ? ['默认启用（仅自身记忆）', '已显式禁用', '默认记忆范围']
      : ['已启用（受路径限制）', '已禁用', '默认文件范围'];
  const stateLbl = fileTool ? (on ? onLbl : offLbl) : on ? '已启用' : '已禁用';
  const title = fixed
    ? on
      ? '由子智能体绑定放行；解绑子智能体后自动禁用'
      : '绑定子智能体后自动放行'
    : fileTool
      ? `${stateLbl}：点击${on ? '禁用' : `恢复${restoreLbl}`}`
      : on
        ? '已放行：点击禁用'
        : '已禁用：点击放行';
  return { fileTool, fixed, on, title, sr: `：${stateLbl}${fixed ? '，由子智能体绑定决定' : ''}` };
}

export type LimitSpec = [
  'maxTurns' | 'maxBudgetUsd' | 'monthlyBudgetUsd' | 'budgetAlertRatio' | 'timeoutMs',
  string,
  string,
  number,
  'numeric' | 'decimal',
  (string | undefined)?,
  (boolean | undefined)?,
  (number | undefined)?,
];

export const limitSpecsFor = (isSubAgent: boolean): LimitSpec[] => [
  ['maxTurns', 'agent-turns', '最大轮次', 1, 'numeric'],
  ['maxBudgetUsd', 'agent-budget', '单次运行预算上限 (USD)', 0.01, 'decimal'],
  ...(isSubAgent
    ? []
    : ([
        ['monthlyBudgetUsd', 'agent-monthly-budget', '月度预算上限 (USD)', 0.01, 'decimal', '留空表示不限。', true],
        [
          'budgetAlertRatio',
          'agent-budget-alert',
          '预算告警阈值 (%)',
          0.1,
          'decimal',
          '达到上限的该百分比时提醒（0.1–100）。',
          false,
          100,
        ],
      ] as LimitSpec[])),
  [
    'timeoutMs',
    'agent-timeout',
    '独立运行超时 (毫秒)',
    1000,
    'numeric',
    isSubAgent ? '被委派时使用主运行总超时。' : undefined,
  ],
];
