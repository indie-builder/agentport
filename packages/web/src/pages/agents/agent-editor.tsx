import {
  type Agent,
  type AgentInput,
  type AgentPatch,
  type AgentSummary,
  DEFAULT_DISALLOWED_TOOLS,
  type PermissionId,
  type Server,
} from '@agentport/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import {
  Bot,
  Check,
  Copy,
  Download,
  EllipsisVertical,
  History,
  LibraryBig,
  Play,
  Plug,
  PowerOff,
  Puzzle,
  Rocket,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { type Path, type PathValue, useWatch } from 'react-hook-form';
import { AgentOverview } from '../../components/agent/agent-overview.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { DetailInspector } from '../../components/detail-inspector.js';
import { MemoryPanel } from '../../components/memory/memory-panel.js';
import { PageBody, PageTopbar } from '../../components/page.js';
import { ErrorState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { defined } from '../../components/ui/part-class.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.js';
import { Switch } from '../../components/ui/switch.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { can, hasAnyGrant } from '../../lib/access.js';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { cn } from '../../lib/cn.js';
import {
  type AgentInstruction,
  type MemoryView,
  agentSections as sectionItems,
  agentTabs as tabItems,
} from '../../lib/detail-tabs.js';
import { applyProblemToForm, useFormBlocker } from '../../lib/form.js';
import {
  agentDetailQuery,
  meQuery,
  toolsQuery,
  useAgentOptions,
  useDrainPages,
  useExperts,
  useKnowledgeBases,
  useOfflineAgent,
  usePlugins,
  usePublishAgent,
  useRuntimeEnvironments,
  useServers,
  useSkills,
  useUpdateAgent,
} from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { AgentConfigSection, type PickerOption, type PickerSpec } from './agent-config-sections.js';
import { AgentInstructions, WorkspaceFilesBrowser } from './agent-panels.js';
import { DuplicateAgentDialog, TrialAgentDialog } from './create-agent-dialog.js';
import {
  type AgentDraft,
  activeInstruction,
  agentDefaults,
  agentFormSchema,
  asInstruction,
  bindingKeys,
  canOpenTab,
  configKeys,
  draftFromInput,
  emptyInput,
  errorSections,
  inputFromDraft,
  mergeKnowledgeIds,
  normalizeTab,
  roleOptions,
  type SectionId,
  type TabId,
  toInput,
  toolLines,
} from './shared.js';
import { VersionHistory } from './version-history.js';

type Overlay =
  | null
  | 'reload'
  | 'cancel'
  | 'history'
  | 'duplicate'
  | 'publish'
  | 'offline'
  | 'trial';

export function AgentEditor({
  agentId,
  summary,
  full,
  permissions,
  canViewRuns = false,
  externalPending = false,
  onPendingChange,
  onDeleteRequest,
  settleNavigationRef,
}: {
  agentId: string;
  summary: Pick<AgentSummary, 'name' | 'description' | 'enabled' | 'parentId'> & {
    updatedAt?: string | undefined;
  };
  full: Agent | null;
  permissions: readonly PermissionId[];
  canViewRuns?: boolean;
  externalPending?: boolean;
  onPendingChange: (pending: boolean) => void;
  onDeleteRequest: () => void;
  settleNavigationRef: RefObject<(() => void) | null>;
}) {
  const allow = (id: PermissionId) => hasAnyGrant(permissions, id);
  const availableTabs = tabItems.filter(
    (i) => (full !== null || i.id !== 'config') && canOpenTab(i.id, permissions),
  );
  const me = useQuery(meQuery);
  const [canServers, canSkills, canPlugins, canKnowledge, canRuntimeEnvs] = [
    Boolean(full) && can(me.data, 'servers.read'),
    Boolean(full) && can(me.data, 'skills.read'),
    Boolean(full) && can(me.data, 'plugins.read'),
    can(me.data, 'knowledge.read'),
    Boolean(full) && can(me.data, 'runtime_environments.read'),
  ];
  const update = useUpdateAgent();
  const publish = usePublishAgent();
  const offline = useOfflineAgent();
  const options = useAgentOptions(Boolean(full) && allow('agents.bindings.manage'));
  const servers = useServers(canServers);
  const knowledgeBases = useKnowledgeBases(Boolean(full) && canKnowledge);
  const skills = useSkills({ enabled: canSkills });
  const plugins = usePlugins({ enabled: canPlugins });
  const agents = useExperts();
  const runtimeEnvs = useRuntimeEnvironments(canRuntimeEnvs);
  useDrainPages(skills);
  useDrainPages(plugins);
  useDrainPages(servers);
  useDrainPages(runtimeEnvs);

  const navigate = useNavigate({ from: '/agents/$agentId' });
  const search = useSearch({ from: '/_shell/agents/$agentId' });
  const [baseline, setBaseline] = useState(full);
  const [conflict, setConflict] = useState(false);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [publishNote, setPublishNote] = useState('');
  const [childDirty, setChildDirty] = useState(false);
  const [childPending, setChildPending] = useState(false);
  const dupTriggerRef = useRef<HTMLButtonElement>(null);

  const permittedTab = (v: unknown): TabId => {
    const req = normalizeTab(v);
    return availableTabs.some((i) => i.id === req)
      ? (req as TabId)
      : (availableTabs[0]?.id ?? 'overview');
  };
  const tab = permittedTab(search.tab);
  const isSubAgent = (full?.parentId ?? summary.parentId ?? null) !== null;
  const instruction = activeInstruction(
    asInstruction(search.tab) ?? search.instruction,
    permissions,
    isSubAgent,
  );
  const [activeSection, setActiveSectionState] = useState<SectionId>(search.section ?? 'identity');
  useEffect(() => setActiveSectionState(search.section ?? 'identity'), [search.section]);
  useEffect(() => {
    const legacy = asInstruction(search.tab);
    if (legacy) {
      void navigate({
        to: '/agents/$agentId',
        params: { agentId },
        search: (c) => ({ ...c, tab: 'instructions', instruction: legacy }),
        replace: true,
      });
    }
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
      search: (c) => ({ ...c, ...next }),
      replace: true,
    });

  const [optimisticTab, commitTab, resetTab] = useOptimisticValue(tab);
  const setTab = (next: TabId) => commitTab(next, () => navigateSearch({ tab: next }));

  const rhf = useZodForm(agentFormSchema, {
    defaultValues: draftFromInput(full ? toInput(full) : emptyInput),
  });
  const { control } = rhf;
  const dirty = Boolean(full) && rhf.formState.isDirty;
  const pending =
    update.isPending ||
    reloading ||
    rollingBack ||
    externalPending ||
    publish.isPending ||
    offline.isPending;
  const guarded = dirty || childDirty;
  const locked = pending || childPending;
  const configDisabled = pending || !allow('agents.config.update');
  const bindingsDisabled = pending || !allow('agents.bindings.manage');

  const [
    roleVal,
    enabledVal,
    serverIds,
    skillIds,
    subAgentIds,
    pluginBindings,
    allowedToolsDraft,
    disallowedToolsDraft,
    runtimeEnvVal,
  ] = useWatch({
    control,
    name: [
      'role',
      'enabled',
      'serverIds',
      'skillIds',
      'subAgentIds',
      'pluginBindings',
      'allowedTools',
      'disallowedTools',
      'runtimeEnvironmentId',
    ],
  });

  const set = <K extends keyof AgentDraft>(key: K, value: AgentDraft[K]) => {
    rhf.setValue(key as Path<AgentDraft>, value as PathValue<AgentDraft, Path<AgentDraft>>, {
      shouldDirty: true,
    });
    rhf.clearErrors(key);
  };
  const loadDraft = (next: Agent) => {
    setBaseline(next);
    rhf.reset(draftFromInput(toInput(next)));
    setConflict(false);
  };

  const confirmedSwitch = useRef<{
    instruction?: AgentInstruction | undefined;
    view?: MemoryView | undefined;
  } | null>(null);
  const blocker = useFormBlocker(guarded, locked, {
    allowNavigation: ({ current, next }) => {
      if (current.pathname !== next.pathname) return false;
      const ct = permittedTab('tab' in current.search ? current.search.tab : undefined);
      const nt = permittedTab('tab' in next.search ? next.search.tab : undefined);
      if (ct === nt) {
        const ci = 'instruction' in current.search ? current.search.instruction : undefined;
        const ni = 'instruction' in next.search ? next.search.instruction : undefined;
        const cv = 'view' in current.search ? current.search.view : undefined;
        const nv = 'view' in next.search ? next.search.view : undefined;
        if (ci === ni && cv === nv) return true;
        if (confirmedSwitch.current?.instruction === ni && confirmedSwitch.current?.view === nv)
          return true;
      }
      return full !== null && !(childDirty || locked);
    },
  });
  const prevChildView = useRef({ instruction, view: search.view });
  if (
    prevChildView.current.instruction !== instruction ||
    prevChildView.current.view !== search.view
  ) {
    prevChildView.current = { instruction, view: search.view };
    confirmedSwitch.current = null;
  }
  useEffect(() => {
    settleNavigationRef.current = () => blocker.reset?.();
  }, [blocker, settleNavigationRef]);
  useEffect(() => {
    if (blocker.status === 'blocked') resetTab();
  }, [blocker.status, resetTab]);
  useEffect(() => {
    onPendingChange(locked);
    return () => onPendingChange(false);
  }, [locked, onPendingChange]);
  useEffect(() => {
    if (tab === 'files')
      document.getElementById('agent-files-detail')?.scrollIntoView({ block: 'start' });
  }, [tab]);

  const optServers = options.data?.servers ?? [];
  const serverOpts: PickerOption[] = (
    canServers
      ? (servers.data ?? []).map((s) => ({ id: s.id, name: s.name, kind: s.kind as string }))
      : optServers.filter((s) => s.kind !== 'knowledge')
  ).map((s) => ({ id: s.id, label: s.name, hint: s.kind, tag: s.kind }));
  const skillCat = useMemo(
    () =>
      canSkills
        ? (skills.data ?? [])
            .filter((s) => s.status === 'published')
            .map((s) => ({
              id: s.id,
              slug: s.slug,
              name: s.name,
              description: s.description,
              body: s.body,
            }))
        : (options.data?.skills ?? []).map((s) => ({
            id: s.id,
            slug: s.slug,
            name: s.name,
            description: s.description,
            body: '',
          })),
    [canSkills, skills.data, options.data],
  );
  const pluginCat = canPlugins
    ? (plugins.data ?? []).map((p) => ({ id: p.id, label: p.name, hint: p.runtimeName }))
    : (options.data?.plugins ?? []).map((p) => ({ id: p.id, label: p.name, hint: p.slug }));
  const pluginCaps = new Map((plugins.data ?? []).map((p) => [p.id, p.capabilities]));
  const runtimeCat = canRuntimeEnvs
    ? (runtimeEnvs.data ?? []).map((e) => ({ id: e.id, name: e.name, isDefault: e.isDefault }))
    : (options.data?.runtimeEnvironments ?? []).map((e) => ({
        id: e.id,
        name: e.name,
        isDefault: false,
      }));
  const kbOpts = useMemo(
    () =>
      canKnowledge
        ? (knowledgeBases.data ?? []).map((b) => ({
            id: b.serverId,
            baseId: b.id,
            label: b.name,
            hint: b.slug,
            disabled: b.status !== 'active',
            updatedAt: b.updatedAt,
          }))
        : optServers
            .filter((s) => s.kind === 'knowledge')
            .map((s) => ({
              id: s.id,
              baseId: '',
              label: s.name,
              hint: s.name,
              disabled: false,
              updatedAt: '',
            })),
    [canKnowledge, knowledgeBases.data, optServers],
  );
  const kbIds = useMemo(() => new Set(kbOpts.map((o) => o.id)), [kbOpts]);
  const boundServers = useMemo<Server[]>(() => {
    const kbSrvs: Server[] = kbOpts
      .filter((o) => serverIds.includes(o.id))
      .map((o) => ({
        id: o.id,
        name: `kb-${o.hint}`,
        description: '',
        kind: 'knowledge',
        config: { knowledgeBaseId: o.baseId },
        createdAt: o.updatedAt,
        updatedAt: o.updatedAt,
      }));
    return [...(canServers ? (servers.data ?? []) : []), ...kbSrvs].filter((s) =>
      serverIds.includes(s.id),
    );
  }, [canServers, servers.data, kbOpts, serverIds]);
  const boundSkills = useMemo(
    () => skillCat.filter((s) => skillIds.includes(s.id)),
    [skillCat, skillIds],
  );
  const subDetails = useQueries({
    queries: full ? subAgentIds.map((id) => agentDetailQuery(id, true)) : [],
  });
  const subById = new Map(
    subDetails.flatMap((q) => (q.data ? [[q.data.id, q.data] as const] : [])),
  );
  const boundSubAgents = useMemo(
    () =>
      (agents.data ?? [])
        .filter((a) => a.enabled && subAgentIds.includes(a.id))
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
            skills: skillCat.filter((s) => (d?.skillIds ?? a.skillIds ?? []).includes(s.id)),
          };
        }),
    [agents.data, subAgentIds, skillCat, subById],
  );

  const generatedIds = boundServers.filter((s) => s.kind === 'generated').map((s) => s.id);
  const toolQueries = useQueries({ queries: full ? generatedIds.map((id) => toolsQuery(id)) : [] });
  const serversState = canServers ? servers : options;
  const toolCount = toolQueries.reduce(
    (n, q) => n + (q.data?.filter((t) => t.enabled).length ?? 0),
    0,
  );
  const unknownServers = boundServers.length - generatedIds.length;
  const serverSummary =
    serverIds.length === 0
      ? '将获得 0 个工具'
      : serversState.isError || toolQueries.some((q) => q.isError)
        ? '工具数量未知'
        : serversState.isPending || toolQueries.some((q) => q.isPending)
          ? '工具数量加载中…'
          : `将获得 ${toolCount} 个工具${unknownServers > 0 ? ` · 另 ${unknownServers} 个 server 连接后确定` : ''}`;

  const builtinOn = (
    d: Pick<AgentDraft, 'subAgentIds' | 'allowedTools' | 'disallowedTools'>,
    tool: string,
  ) =>
    (tool === 'Agent' || tool === 'TaskStop') && d.subAgentIds.length > 0
      ? true
      : d.disallowedTools.includes(tool)
        ? false
        : !DEFAULT_DISALLOWED_TOOLS.includes(tool) || toolLines(d.allowedTools).includes(tool);

  const toggleTool = (tool: string, fileTool: boolean) => {
    if (!fileTool && (tool === 'Agent' || tool === 'TaskStop')) return;
    const cur = rhf.getValues() as AgentDraft;
    const on = fileTool ? !cur.disallowedTools.includes(tool) : builtinOn(cur, tool);
    const lines = toolLines(cur.allowedTools);
    set(
      'allowedTools',
      (fileTool || on ? lines.filter((t) => t !== tool) : [...lines, tool]).join('\n'),
    );
    set(
      'disallowedTools',
      on
        ? [...new Set([...cur.disallowedTools, tool])]
        : cur.disallowedTools.filter((t) => t !== tool),
    );
  };

  const focusSection = (section: SectionId, fieldId?: string) => {
    if (tab !== 'config') setTab('config');
    if (activeSection !== section) {
      setActiveSectionState(section);
      void navigateSearch({ section });
    }
    requestAnimationFrame(() => {
      const target = fieldId
        ? document.getElementById(fieldId)
        : (document
            .getElementById(`agent-${section}`)
            ?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
          document.getElementById(`agent-${section}`));
      target?.scrollIntoView({ block: fieldId ? 'center' : 'start' });
      if (fieldId) (target as HTMLElement | null)?.focus();
    });
  };

  const dirtyKeys = Object.keys(rhf.formState.dirtyFields) as Array<keyof AgentDraft>;
  const canSave =
    (allow('agents.config.update') || allow('agents.enable') || allow('agents.bindings.manage')) &&
    !(dirtyKeys.some((k) => configKeys.includes(k)) && !allow('agents.config.update')) &&
    !(dirtyKeys.some((k) => bindingKeys.includes(k)) && !allow('agents.bindings.manage')) &&
    !(dirtyKeys.includes('enabled') && !allow('agents.enable'));

  const save = rhf.handleSubmit(
    (draft) => {
      if (pending || !canSave || !baseline) return;
      const parsed = inputFromDraft(draft);
      const input: AgentPatch = {};
      for (const k of dirtyKeys) {
        if (k === 'effort') input.effort = parsed.effort ?? null;
        else (input as Record<keyof AgentPatch, unknown>)[k] = parsed[k];
      }
      if (!allow('agents.config.update'))
        for (const k of configKeys) delete input[k as keyof AgentPatch];
      if (!allow('agents.bindings.manage'))
        for (const k of bindingKeys) delete input[k as keyof AgentPatch];
      if (!allow('agents.enable')) delete input.enabled;
      update.mutate(
        { id: baseline.id, input, expectedUpdatedAt: baseline.updatedAt },
        {
          onSuccess: (saved) => {
            if (saved.kind === 'detail') loadDraft(saved.agent);
            toastSuccess('草稿已保存');
          },
          onError: (e) => {
            applyProblemToForm(rhf, e);
            if (e instanceof ApiError && e.status === 409) {
              setConflict(true);
              toastError(new Error('配置已被修改；当前草稿已保留，请加载最新配置后重新编辑。'));
            } else toastError(e);
          },
        },
      );
    },
    (invalid) => {
      const sec = (Object.keys(invalid) as Array<keyof AgentInput>)
        .map((k) => errorSections[k])
        .find(Boolean);
      if (sec) focusSection(sec);
    },
  );

  if (availableTabs.length === 0) return null;

  const changeTab = (next: TabId, d?: { cancel: () => void }) =>
    next === optimisticTab || locked ? d?.cancel() : setTab(next);
  const blockedTab =
    blocker.status === 'blocked' && blocker.current?.pathname === blocker.next?.pathname;
  const allowedInvalid = Boolean(rhf.formState.errors.allowedTools);
  const defaultEnv = runtimeCat.find((e) => e.isDefault);
  const resolvedEnv =
    runtimeEnvVal === null || runtimeEnvVal === defaultEnv?.id ? 'default' : runtimeEnvVal;
  const roleItems = roleOptions.some((o) => o.value === roleVal)
    ? roleOptions
    : [{ value: roleVal, label: roleVal }, ...roleOptions];
  const savedSubAgents = (agents.data ?? []).filter(
    (a) => a.enabled && (full?.subAgentIds ?? []).includes(a.id),
  );

  const bindingSpecs: PickerSpec[] = full
    ? [
        {
          key: 'servers',
          icon: <Plug className="size-4 text-muted-foreground" aria-hidden="true" />,
          title: 'MCP Servers',
          noun: 'server',
          chipsLabel: '已选连接器',
          inputLabel: 'MCP Server',
          emptyTitle: '尚无可绑定的连接器',
          summary: serverSummary,
          state: serversState,
          options: serverOpts,
          value: serverIds.filter((id) => serverOpts.some((o) => o.id === id)),
          onChange: (picked) =>
            set('serverIds', [
              ...serverIds.filter((id) => !serverOpts.some((o) => o.id === id)),
              ...picked,
            ]),
          emptyLink: { to: '/servers', label: '去连接器创建' },
          extra: toolQueries.map((q, i) =>
            q.isError ? (
              <ErrorState key={generatedIds[i]} error={q.error} onRetry={() => void q.refetch()} />
            ) : null,
          ),
        },
        {
          key: 'knowledge',
          icon: <LibraryBig className="size-4 text-muted-foreground" aria-hidden="true" />,
          title: '知识库',
          noun: '知识库',
          summary: `已选 ${serverIds.filter((id) => kbIds.has(id)).length}`,
          state: canKnowledge ? knowledgeBases : options,
          options: kbOpts,
          value: serverIds.filter((id) => kbIds.has(id)),
          onChange: (ids) => set('serverIds', mergeKnowledgeIds(serverIds, kbIds, ids)),
          emptyLink: { to: '/knowledge', label: '去知识库创建' },
        },
        {
          key: 'skills',
          icon: <Sparkles className="size-4 text-muted-foreground" aria-hidden="true" />,
          title: '技能',
          noun: '技能',
          summary: `已选 ${skillIds.length}`,
          state: canSkills ? skills : options,
          options: skillCat.map((s) => ({ id: s.id, label: s.name, hint: s.description })),
          value: skillIds,
          onChange: (ids) => set('skillIds', ids),
          emptyLink: { to: '/skills', label: '去技能页创建或安装' },
        },
        {
          key: 'plugins',
          icon: <Puzzle className="size-4 text-muted-foreground" aria-hidden="true" />,
          title: '插件',
          noun: '插件',
          chipsLabel: '已启用插件',
          summary: pluginBindings.length > 0 ? `${pluginBindings.length} 个已启用` : '未启用',
          state: canPlugins ? plugins : options,
          blocked: isSubAgent ? '插件在会话级加载，子智能体不能单独绑定。' : undefined,
          options: pluginCat,
          value: pluginBindings.map((b) => b.pluginId),
          onChange: (ids) => {
            const prev = new Map(pluginBindings.map((b) => [b.pluginId, b]));
            set(
              'pluginBindings',
              ids.map(
                (pluginId) =>
                  prev.get(pluginId) ?? { pluginId, allowHooks: false, allowMcp: false },
              ),
            );
          },
          emptyLink: { to: '/plugins', label: '导入插件' },
          after: (
            <>
              {pluginBindings.length > 0 && (
                <ul className="mt-2 flex flex-col gap-1.5">
                  {pluginBindings.map((b) => {
                    const p = pluginCat.find((x) => x.id === b.pluginId);
                    const caps = canPlugins ? pluginCaps.get(b.pluginId) : undefined;
                    if (!p) return null;
                    const toggle = (k: 'allowHooks' | 'allowMcp', v: boolean) =>
                      set(
                        'pluginBindings',
                        pluginBindings.map((x) =>
                          x.pluginId === b.pluginId ? { ...x, [k]: v } : x,
                        ),
                      );
                    return (
                      <li
                        key={b.pluginId}
                        className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground"
                      >
                        <span className="font-medium text-fg">{p.label}</span>
                        {caps?.hasHooks && (
                          <span className="flex items-center gap-1.5">
                            <Checkbox
                              id={`plugin-${b.pluginId}-hooks`}
                              checked={b.allowHooks}
                              disabled={bindingsDisabled}
                              onCheckedChange={(c) => toggle('allowHooks', c === true)}
                            />
                            <label htmlFor={`plugin-${b.pluginId}-hooks`}>允许 hooks</label>
                          </span>
                        )}
                        {caps && caps.mcpServers.length > 0 && (
                          <span className="flex items-center gap-1.5">
                            <Checkbox
                              id={`plugin-${b.pluginId}-mcp`}
                              checked={b.allowMcp}
                              disabled={bindingsDisabled}
                              onCheckedChange={(c) => toggle('allowMcp', c === true)}
                            />
                            <label htmlFor={`plugin-${b.pluginId}-mcp`}>允许 MCP</label>
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              <p className="mt-1.5 text-sm text-muted-foreground">
                hooks 与 MCP 默认关闭：插件启动的进程以沙盒内用户权限运行，不经过平台的审批与审计。
              </p>
            </>
          ),
        },
        {
          key: 'subagents',
          icon: <Bot className="size-4 text-muted-foreground" aria-hidden="true" />,
          title: '子智能体',
          noun: '子智能体',
          summary: subAgentIds.length > 0 ? '已启用委派' : '未启用',
          state: agents,
          blocked: isSubAgent
            ? '它本身已经是子智能体，不能再委派。子智能体只支持一层。'
            : undefined,
          options: (agents.data ?? [])
            .filter((a) => a.id !== agentId && (a.parentId === null || a.parentId === agentId))
            .map((a) => ({ id: a.id, label: a.name, hint: a.slug })),
          value: subAgentIds,
          onChange: (ids) => set('subAgentIds', ids),
          emptyTitle: agents.data?.length === 0 ? '尚无可委派的专家' : '没有可选的主智能体',
          emptyDesc: agents.data?.length === 0 ? undefined : '只有未设父级的智能体才能被委派。',
          emptyLink: agents.data?.length === 0 ? { to: '/agents', label: '新建专家' } : undefined,
        },
      ]
    : [];

  const confirmKind =
    blocker.status === 'blocked'
      ? 'blocker'
      : overlay === 'reload' ||
          overlay === 'cancel' ||
          overlay === 'publish' ||
          overlay === 'offline'
        ? overlay
        : null;
  const confirmSpec = (() => {
    if (confirmKind === 'reload') {
      return {
        title: '放弃草稿并加载最新配置？',
        desc: '当前未保存的更改会丢失。加载失败时会保留当前草稿。',
        label: '放弃并加载',
        disabled: pending,
        onClose: () => {
          if (!pending) {
            setOverlay(null);
            setReloadError(null);
          }
        },
        onConfirm: async () => {
          if (pending || !baseline) return;
          setReloading(true);
          try {
            loadDraft(await api.agent(baseline.id));
            setOverlay(null);
            setReloadError(null);
          } finally {
            setReloading(false);
          }
        },
        onError: (e: unknown) => setReloadError(errorMessage(e)),
        extra: reloadError ? <FieldError>{reloadError}</FieldError> : null,
      };
    }
    if (confirmKind === 'cancel') {
      return {
        title: '放弃未保存的修改？',
        desc: '当前未保存的更改会丢失，配置将恢复到上次保存的状态。',
        label: '放弃修改',
        disabled: pending,
        onClose: () => !pending && setOverlay(null),
        onConfirm: async () => {
          if (!pending && baseline) loadDraft(baseline);
          setOverlay(null);
        },
      };
    }
    if (confirmKind === 'publish' && full) {
      return {
        title: `发布专家「${full.name}」`,
        desc: full.hasDraft
          ? '当前草稿会生成新的线上版本并启用该专家；已保存的配置会原样发布。'
          : '当前配置会生成新的线上版本并启用该专家。',
        label: '发布',
        tone: 'default' as const,
        disabled: publish.isPending,
        onClose: () => !publish.isPending && setOverlay(null),
        onConfirm: async () => {
          if (publish.isPending) return;
          const saved = await publish.mutateAsync({
            id: full.id,
            ...(publishNote.trim() ? { note: publishNote.trim() } : {}),
          });
          if (saved.kind === 'detail') loadDraft(saved.agent);
          const v = saved.kind === 'detail' ? saved.agent.publishedVersion : null;
          toastSuccess(v ? `已发布 v${v}` : '已发布');
          setOverlay(null);
        },
        extra: (
          <Field className="gap-1.5" data-disabled={pending || publish.isPending}>
            <FieldLabel htmlFor="agent-publish-note">发布说明（可选）</FieldLabel>
            <Input
              id="agent-publish-note"
              disabled={pending || publish.isPending}
              value={publishNote}
              maxLength={200}
              onChange={(e) => setPublishNote(e.target.value)}
              placeholder="例如：调整系统提示词、绑定新技能"
            />
          </Field>
        ),
      };
    }
    if (confirmKind === 'offline' && full) {
      return {
        title: `下线专家「${full.name}」`,
        desc: '下线后线上不再接受新的对话、频道与定时任务；已发布版本会保留，再次发布即可恢复。',
        label: '下线',
        tone: 'default' as const,
        disabled: offline.isPending,
        onClose: () => !offline.isPending && setOverlay(null),
        onConfirm: async () => {
          if (offline.isPending) return;
          const saved = await offline.mutateAsync(full.id);
          if (saved.kind === 'detail') loadDraft(saved.agent);
          toastSuccess('专家已下线，再次发布即可恢复');
          setOverlay(null);
        },
      };
    }
    if (confirmKind === 'blocker') {
      return {
        title: locked
          ? '当前操作尚未完成'
          : blockedTab
            ? childDirty
              ? '放弃未保存的修改并切换？'
              : '当前操作尚未完成'
            : '放弃未保存的更改？',
        desc: blockedTab
          ? childDirty
            ? `当前记忆、规则或输出风格还有未保存的内容，切换任务后会丢失。${full ? '配置草稿会保留。' : ''}`
            : '当前请求还在进行，请等待完成后再切换任务。'
          : full
            ? `「${full.name}」还有未保存的修改，离开后会丢失。可以先取消、保存后再离开。`
            : '当前专家的记忆、规则或输出风格还有未保存的修改，离开后会丢失。',
        label: blockedTab && childDirty ? '放弃并切换' : '放弃并离开',
        disabled: locked,
        onClose: () => blocker.reset?.(),
        onConfirm: async () => {
          if (!locked) blocker.proceed();
        },
      };
    }
    return null;
  })();

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-5">
      {conflict && (
        <div role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm">
          <p>配置已被修改，当前草稿已保留。加载最新配置会放弃此草稿。</p>
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => {
              setOverlay('reload');
              setReloadError(null);
            }}
          >
            加载最新配置
          </Button>
        </div>
      )}

      <PageTopbar>
        <div className={cn('flex min-w-0 flex-wrap items-center gap-3', full && 'border-b pb-3')}>
          <Tabs
            value={optimisticTab}
            onValueChange={(n, d) => changeTab(n as TabId, d)}
            className={full ? 'hidden min-w-0 md:flex' : undefined}
          >
            <TabsList variant="line" aria-label={full ? '配置任务' : '专家任务'}>
              {availableTabs.map((i) => (
                <TabsTrigger key={i.id} value={i.id} disabled={locked}>
                  {i.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {full && (
            <Select
              value={optimisticTab}
              disabled={locked}
              items={availableTabs.map((i) => ({ value: i.id, label: i.label }))}
              onValueChange={(n, d) => (n === null ? d.cancel() : changeTab(n as TabId, d))}
            >
              <SelectTrigger className="w-full md:hidden" aria-label="配置任务">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {availableTabs.map((i) => (
                    <SelectItem key={i.id} value={i.id}>
                      {i.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          )}
          {full && tab === 'config' && (
            <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
              <label
                data-disabled={pending}
                htmlFor="agent-enabled"
                className="-ml-1 inline-flex items-center gap-2 rounded-item p-1 text-sm text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg"
              >
                <Switch
                  disabled={pending || !allow('agents.enable')}
                  id="agent-enabled"
                  checked={enabledVal}
                  onCheckedChange={(v) => set('enabled', v)}
                  aria-label="启用专家"
                  title={enabledVal ? '已启用，点击停用' : '已停用，点击启用'}
                />
                {enabledVal ? '已启用' : '已停用'}
              </label>
              <div className="flex min-w-0 flex-wrap items-center gap-2 [&>:last-child[data-variant=ghost][data-size=icon]]:-mr-2">
                {dirty && (
                  <span className="mr-1 inline-flex items-center gap-1.5 text-xs text-warning">
                    <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" /> 未保存
                  </span>
                )}
                {allowedInvalid && (
                  <span className="mr-1 flex items-center gap-1.5 text-sm text-danger">
                    <span id="agent-save-hint" role="alert">
                      「权限」里的自定义工具格式无效
                    </span>
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      onClick={() => focusSection('permissions', 'agent-allowed-tools')}
                    >
                      去修正
                    </Button>
                  </span>
                )}
                {dirty && (
                  <Button variant="outline" disabled={pending} onClick={() => setOverlay('cancel')}>
                    取消
                  </Button>
                )}
                <Button
                  disabled={!dirty || pending || allowedInvalid || !canSave}
                  aria-busy={pending}
                  aria-describedby={allowedInvalid ? 'agent-save-hint' : undefined}
                  onClick={save}
                >
                  {pending ? (
                    '保存中…'
                  ) : dirty ? (
                    '保存草稿'
                  ) : (
                    <>
                      <Check data-icon="inline-start" /> 已保存
                    </>
                  )}
                </Button>
                {allow('agents.config.update') && allow('agents.use') && (
                  <Button variant="outline" disabled={pending} onClick={() => setOverlay('trial')}>
                    <Play /> 试跑
                  </Button>
                )}
                {allow('agents.publish') && (
                  <Button
                    disabled={pending || guarded}
                    title={guarded ? '先保存草稿再发布' : undefined}
                    onClick={() => {
                      setPublishNote('');
                      setOverlay('publish');
                    }}
                  >
                    <Rocket /> 发布
                  </Button>
                )}
                {allow('agents.versions.read') && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="版本历史"
                    title="配置版本历史"
                    disabled={pending}
                    onClick={() => setOverlay('history')}
                  >
                    <History />
                  </Button>
                )}
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        ref={dupTriggerRef}
                        variant="ghost"
                        size="icon"
                        aria-label="更多操作"
                        disabled={pending}
                      >
                        <EllipsisVertical />
                      </Button>
                    }
                  />
                  <DropdownMenuContent align="end" sideOffset={4} className="w-40">
                    <DropdownMenuGroup>
                      {allow('agents.clone') && (
                        <DropdownMenuItem
                          disabled={pending || dirty}
                          onSelect={() => setOverlay('duplicate')}
                        >
                          <Copy className="size-4" /> 克隆专家
                        </DropdownMenuItem>
                      )}
                      {allow('agents.export') && (
                        <DropdownMenuItem
                          disabled={exporting}
                          onSelect={async () => {
                            setExporting(true);
                            try {
                              downloadBlob(
                                await api.exportAgent(full.id, undefined, (ws) => {
                                  for (const w of ws) toast.warning(w);
                                }),
                                `${full.slug}.zip`,
                              );
                            } catch (e) {
                              toastError(e);
                            } finally {
                              setExporting(false);
                            }
                          }}
                        >
                          <Download className="size-4" /> {exporting ? '导出中…' : '导出 ZIP'}
                        </DropdownMenuItem>
                      )}
                      {allow('agents.enable') && full.enabled && (
                        <DropdownMenuItem
                          disabled={pending || guarded}
                          onSelect={() => setOverlay('offline')}
                        >
                          <PowerOff className="size-4" /> 下线专家
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuGroup>
                    {allow('agents.delete') && (
                      <DropdownMenuItem
                        variant="destructive"
                        disabled={pending}
                        onSelect={onDeleteRequest}
                      >
                        <Trash2 className="size-4" /> 删除专家
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          )}
        </div>
      </PageTopbar>

      <PageBody className="-mx-4 gap-5 px-4 pt-2">
        {tab === 'overview' && (
          <AgentOverview
            agentId={agentId}
            agent={summary}
            config={full}
            permissions={permissions}
            canReadKnowledge={canKnowledge}
            canViewRuns={canViewRuns}
            usageDays={search.usageDays ?? 30}
            onNavigate={navigateSearch}
          />
        )}
        {full && tab === 'config' && (
          <div className="grid items-start gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
            <nav aria-label="配置分区" className="min-w-0">
              <ul className="flex flex-wrap gap-1 md:-mx-2 md:flex-col md:flex-nowrap md:gap-0.5">
                {sectionItems.map((i) => (
                  <li key={i.id} className="min-w-0">
                    <ButtonPrimitive
                      aria-current={activeSection === i.id ? 'true' : undefined}
                      onClick={() => focusSection(i.id)}
                      className={cn(
                        'flex w-full items-center rounded-icon px-2 py-1.5 text-sm transition-colors duration-150 ease-out-soft md:text-left',
                        activeSection === i.id
                          ? 'bg-selected font-medium text-selected-foreground'
                          : 'text-muted-foreground hover:bg-hover',
                      )}
                    >
                      {i.label}
                    </ButtonPrimitive>
                  </li>
                ))}
              </ul>
            </nav>
            <div className="min-w-0">
              <form
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  if (dirty && !pending) void save();
                }}
              >
                <div className="cds-card-surface rounded-card bg-surface px-6 py-5">
                  <AgentConfigSection
                    section={activeSection}
                    full={full}
                    isSubAgent={isSubAgent}
                    control={control}
                    configDisabled={configDisabled}
                    bindingsDisabled={bindingsDisabled}
                    roleVal={roleVal}
                    roleItems={roleItems}
                    bindingSpecs={bindingSpecs}
                    boundServers={boundServers}
                    boundSkills={boundSkills}
                    boundSubAgents={boundSubAgents}
                    savedSubAgents={savedSubAgents}
                    subAgentIds={subAgentIds}
                    disallowedTools={disallowedToolsDraft}
                    builtinEnabled={(t) =>
                      builtinOn(
                        {
                          subAgentIds,
                          allowedTools: allowedToolsDraft,
                          disallowedTools: disallowedToolsDraft,
                        },
                        t,
                      )
                    }
                    onToggleTool={toggleTool}
                    runtimeCatalog={runtimeCat}
                    resolvedEnv={resolvedEnv}
                    runtimeState={canRuntimeEnvs ? runtimeEnvs : options}
                    onRuntimeEnvChange={(v) =>
                      v !== resolvedEnv && set('runtimeEnvironmentId', v === 'default' ? null : v)
                    }
                  />
                </div>
              </form>
            </div>
          </div>
        )}
        {tab === 'files' && (
          <WorkspaceFilesBrowser
            id="agent-files-detail"
            agentId={agentId}
            activeFile={search.file}
            onFileChange={(file) => void navigateSearch({ file })}
            dirty={dirty}
            headerAction={
              full && allow('agents.versions.read') ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => setOverlay('history')}
                >
                  <History data-icon="inline-start" /> 版本历史
                </Button>
              ) : null
            }
          />
        )}
        {tab === 'memory' && (
          <div className="min-w-0 cds-card-surface rounded-card bg-surface px-6 py-5">
            <MemoryPanel
              agentId={agentId}
              canWrite={allow('agents.memory.write')}
              view={search.view ?? 'overview'}
              onViewChange={(view) => {
                confirmedSwitch.current = { instruction: search.instruction, view };
                void navigateSearch({ view });
              }}
              onDirtyChange={setChildDirty}
              onPendingChange={setChildPending}
            />
          </div>
        )}
        {tab === 'instructions' && instruction && (
          <AgentInstructions
            agentId={agentId}
            permissions={permissions}
            instruction={instruction}
            isSubAgent={isSubAgent}
            onInstructionChange={(next) => {
              confirmedSwitch.current = { instruction: next, view: search.view };
              void navigateSearch({ instruction: next });
            }}
            onDirtyChange={setChildDirty}
            onPendingChange={setChildPending}
          />
        )}
      </PageBody>

      <ConfirmDialog
        open={confirmSpec !== null}
        onClose={() => confirmSpec?.onClose()}
        title={confirmSpec?.title ?? ''}
        description={confirmSpec?.desc ?? ''}
        {...defined({
          confirmLabel: confirmSpec?.label,
          tone: confirmSpec?.tone,
          confirmDisabled: confirmSpec?.disabled,
          onError: confirmSpec?.onError,
        })}
        onConfirm={async () => {
          await confirmSpec?.onConfirm();
        }}
      >
        {confirmSpec?.extra}
      </ConfirmDialog>

      {full && overlay === 'trial' && (
        <TrialAgentDialog agentId={full.id} disabled={pending} onClose={() => setOverlay(null)} />
      )}
      {full && (
        <DetailInspector
          item={overlay === 'history' ? full : null}
          onClose={() => !pending && setOverlay(null)}
          title="版本历史"
          description="每次保存生成一份快照。回滚会恢复完整定义、生成新版本并设为线上。"
          closeDisabled={pending}
        >
          {(cur) => (
            <VersionHistory
              agentId={cur.id}
              current={cur}
              active={overlay === 'history'}
              saving={pending}
              dirty={dirty}
              canRestore={allow('agents.versions.restore') && allow('agents.publish')}
              canEvaluate={allow('eval.execute')}
              onPendingChange={setRollingBack}
              onRolledBack={(next) => {
                loadDraft(next);
                setOverlay(null);
              }}
            />
          )}
        </DetailInspector>
      )}
      {full && overlay === 'duplicate' && (
        <DuplicateAgentDialog
          agent={full}
          onClose={() => setOverlay(null)}
          getReturnFocus={() => (dupTriggerRef.current?.isConnected ? dupTriggerRef.current : null)}
        />
      )}
    </div>
  );
}
