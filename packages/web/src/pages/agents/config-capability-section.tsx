import type { Agent, PermissionId } from '@agentport/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import * as L from 'lucide-react';
import { type ComponentProps, type ReactNode, useState } from 'react';
import { useWatch } from 'react-hook-form';

import * as St from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { buttonVariants } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import * as Cmb from '../../components/ui/combobox.js';
import { can } from '../../lib/access.js';
import { api } from '../../lib/api.js';
import * as Q from '../../lib/queries.js';
import { DraftPreview, previewServerEntry, previewVirtualServer } from './agent-workspace-preview.js';
import { CONFIG_MSG, ConfigSection, type DraftControl } from './config-section-shared.js';
import * as Sh from './shared.js';

type QueryState = { isPending: boolean; isError: boolean; error: unknown; refetch: () => Promise<unknown> };
type PickerOption = {
  id: string;
  label: string;
  hint?: string | undefined;
  tag?: string | undefined;
  badge?: { label: string; tone?: ComponentProps<typeof StatusBadge>['tone'] | undefined } | undefined;
  disabled?: boolean | undefined;
};
type EmptyLink = readonly ['/servers' | '/knowledge' | '/data-domains' | '/skills' | '/plugins' | '/agents', string];
type PickerSpec = {
  key: string;
  icon: L.LucideIcon;
  title: string;
  state: QueryState;
  options: PickerOption[];
  value: string[];
  onChange: (next: string[]) => void;
  noun?: string | undefined;
  chipsLabel?: string | undefined;
  inputLabel?: string | undefined;
  summary?: string | undefined;
  blocked?: string | undefined;
  emptyTitle?: string | undefined;
  emptyDesc?: string | undefined;
  emptyLink?: EmptyLink | undefined;
  onActivate?: (() => void) | undefined;
  extra?: ReactNode;
  after?: ReactNode;
};

function BindingPicker({ spec: s, disabled }: { spec: PickerSpec; disabled: boolean }) {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const noun = s.noun ?? s.title;
  const Icon = s.icon;
  const iconEl = <Icon className="size-4 text-muted-foreground" aria-hidden="true" />;
  const byId = new Map(s.options.map((o) => [o.id, o]));
  const linkCls = buttonVariants({ variant: 'outline', size: 'sm' });

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-medium text-fg">
          {iconEl}
          {s.title}
        </h3>
        <span className="font-mono text-2xs tabular-nums text-muted-foreground">
          {s.summary ?? `已选 ${s.value.length}`}
        </span>
      </div>
      {s.blocked ? (
        <p className="text-sm text-muted-foreground">{s.blocked}</p>
      ) : (
        <>
          {s.state.isPending && <St.LoadingState rows={1} />}
          {s.state.isError && <St.ErrorState error={s.state.error} onRetry={() => void s.state.refetch()} />}
          {s.extra}
          {!s.state.isPending && !s.options.length && (
            <St.EmptyState
              variant="idle"
              scale="inline"
              icon={iconEl}
              title={s.emptyTitle ?? `尚无可绑定的${noun}`}
              description={s.emptyDesc}
              action={
                s.emptyLink && (
                  <Link to={s.emptyLink[0]} className={linkCls}>
                    {s.emptyLink[1]}
                  </Link>
                )
              }
            />
          )}
          {s.options.length > 0 && (
            <>
              <Cmb.Combobox
                disabled={disabled}
                multiple
                value={s.value}
                onValueChange={s.onChange}
                onOpenChange={(open) => open && s.onActivate?.()}
              >
                <Cmb.ComboboxChips aria-label={s.chipsLabel ?? `已选${noun}`} data-disabled={disabled} ref={setAnchor}>
                  {s.value.flatMap((id) => {
                    const o = byId.get(id);
                    return o
                      ? [
                          <Cmb.ComboboxChip key={o.id} value={o.id} aria-label={o.label}>
                            {o.label}
                            <Cmb.ComboboxChipRemove aria-label={`移除 ${o.label}`} />
                          </Cmb.ComboboxChip>,
                        ]
                      : [];
                  })}
                  <Cmb.ComboboxInput aria-label={s.inputLabel ?? s.title} placeholder={`搜索并选择${noun}…`} />
                </Cmb.ComboboxChips>
                <Cmb.ComboboxContent anchor={anchor}>
                  <Cmb.ComboboxEmpty>{`没有匹配的${noun}`}</Cmb.ComboboxEmpty>
                  <Cmb.ComboboxList>
                    {s.options.map((o) => (
                      <Cmb.ComboboxItem
                        key={o.id}
                        value={o.id}
                        label={o.label}
                        keywords={o.hint ? [o.hint] : []}
                        disabled={Boolean(o.disabled && !s.value.includes(o.id))}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{o.label}</span>
                          {o.hint && o.hint !== o.tag && (
                            <span className="block truncate text-xs text-muted-foreground">{o.hint}</span>
                          )}
                        </span>
                        {o.tag && <StatusBadge tone="mono">{o.tag}</StatusBadge>}
                        {o.badge && <StatusBadge tone={o.badge.tone ?? 'default'}>{o.badge.label}</StatusBadge>}
                        {o.disabled && <StatusBadge>已停用</StatusBadge>}
                      </Cmb.ComboboxItem>
                    ))}
                  </Cmb.ComboboxList>
                </Cmb.ComboboxContent>
              </Cmb.Combobox>
              {s.after}
            </>
          )}
        </>
      )}
    </div>
  );
}

export function CapabilitySection(p: {
  full: Agent;
  isSubAgent: boolean;
  control: DraftControl;
  set: <K extends keyof Sh.AgentDraft>(key: K, value: Sh.AgentDraft[K]) => void;
  bindingsDisabled: boolean;
  canManageBindings: boolean;
}) {
  const { full, isSubAgent, control, set, bindingsDisabled: bDis } = p;
  const [activatedPickers, setActivatedPickers] = useState<ReadonlySet<string>>(() => new Set());
  const activatePicker = (key: string) =>
    setActivatedPickers((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));

  const me = useQuery(Q.meQuery);
  const perm = (id: PermissionId) => can(me.data, id);
  const perms = {
    srv: perm('servers.read'),
    kb: perm('knowledge.read'),
    dd: perm('data_domains.read'),
    sk: perm('skills.read'),
    pl: perm('plugins.read'),
    rt: perm('runtime_environments.read'),
  };
  const needPlugins = !isSubAgent && perms.pl;
  const needOptions =
    p.canManageBindings && (!perms.srv || !perms.kb || !perms.dd || !perms.sk || (!isSubAgent && !perms.pl));

  const options = Q.useAgentOptions(needOptions);
  const servers = Q.useServers(perms.srv);
  const knowledgeBases = Q.useKnowledgeBases(perms.kb);
  const dataDomains = Q.useDataDomains(perms.dd);
  const skills = Q.useSkills({ status: 'published', enabled: perms.sk });
  const plugins = Q.usePlugins({ enabled: needPlugins });
  const agents = Q.useExperts();

  const [serverIds, skillIds, subAgentIds, pluginBindings] = useWatch({
    control,
    name: ['serverIds', 'skillIds', 'subAgentIds', 'pluginBindings'],
  });
  const subDetails = useQueries({
    queries: !isSubAgent ? subAgentIds.map((id) => Q.agentDetailQuery(id, true)) : [],
  });

  const cat = Sh.buildCatalog({
    can: perms,
    options: options.data,
    servers: servers.data,
    kbs: knowledgeBases.data,
    dds: dataDomains.data,
    skills: skills.data,
    plugins: plugins.data,
    runtimes: undefined,
    agents: agents.data,
    subDetails,
    subAgentIds,
  });

  const idSet = new Set(serverIds);
  const drain = Sh.configDrainFlags({
    needCap: true,
    needCapOrPreview: true,
    isSubAgent,
    perms,
    need: { srv: perms.srv, dd: perms.dd, sk: perms.sk, pl: needPlugins, rt: false },
    activated: activatedPickers,
    serverIds,
    skillIds,
    subAgentIds,
    pluginIds: pluginBindings.map((b) => b.pluginId),
    servers: servers.data,
    kbs: knowledgeBases.data,
    dds: dataDomains.data,
    skills: skills.data,
    plugins: plugins.data,
    options: options.data,
    agents: agents.data,
    subDetails,
    cat,
  });
  Q.useDrainPages(skills, drain.skills);
  Q.useDrainPages(plugins, drain.plugins);
  Q.useDrainPages(servers, drain.servers);
  Q.useDrainPages(dataDomains, drain.dataDomains);

  const previewServers = [
    ...(perms.srv ? (servers.data ?? []).filter((s) => idSet.has(s.id)).map(previewServerEntry) : []),
    ...cat.kbOpts.filter((o) => idSet.has(o.id)).map((o) => previewVirtualServer(`kb-${o.hint}`, o.id, 'knowledge')),
    ...(perms.srv
      ? []
      : cat.ddOpts.filter((o) => idSet.has(o.id)).map((o) => previewVirtualServer(o.serverName, o.id, 'data_domain'))),
  ];
  const boundSkills = cat.skillCat.filter((s) => skillIds.includes(s.id));
  const plainBound = (perms.srv ? (servers.data ?? []) : []).filter(
    (s) => idSet.has(s.id) && s.kind !== 'knowledge' && s.kind !== 'data_domain',
  );
  const generatedIds = plainBound.filter((s) => s.kind === 'generated').map((s) => s.id);
  const toolQueries = useQueries({ queries: generatedIds.map((id) => Q.toolsQuery(id)) });

  const slice = (opts: ReadonlyArray<{ id: string }>) => {
    const ids = new Set(opts.map((o) => o.id));
    return {
      value: serverIds.filter((id) => ids.has(id)),
      onChange: (picked: string[]) => set('serverIds', [...serverIds.filter((id) => !ids.has(id)), ...picked]),
    };
  };
  const plain = slice(cat.serverOpts);
  const srvState = perms.srv ? servers : options;
  const toolCount = toolQueries.reduce((n, q) => n + (q.data?.filter((t) => t.enabled).length ?? 0), 0);
  const unknownSrv = plainBound.length - generatedIds.length;
  const srvSummary = !plain.value.length
    ? '将获得 0 个工具'
    : srvState.isError || toolQueries.some((q) => q.isError)
      ? '工具数量未知'
      : srvState.isPending || toolQueries.some((q) => q.isPending)
        ? '工具数量加载中…'
        : `将获得 ${toolCount} 个工具${unknownSrv > 0 ? ` · 另 ${unknownSrv} 个 server 连接后确定` : ''}`;
  const ddState =
    perms.srv && perms.dd
      ? servers.isPending || servers.isError || !dataDomains.isPending
        ? servers
        : dataDomains
      : options;
  const togglePlugin = (id: string, k: 'allowHooks' | 'allowMcp', v: boolean) =>
    set(
      'pluginBindings',
      pluginBindings.map((x) => (x.pluginId === id ? { ...x, [k]: v } : x)),
    );
  const noAgents = agents.data?.length === 0;
  const pluginAfter = (
    <>
      {pluginBindings.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1.5">
          {pluginBindings.map((b) => {
            const pl = cat.pluginCat.find((x) => x.id === b.pluginId);
            const caps = perms.pl ? cat.pluginCaps.get(b.pluginId) : undefined;
            if (!pl) return null;
            return (
              <li
                key={b.pluginId}
                className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground"
              >
                <span className="font-medium text-fg">{pl.label}</span>
                {(
                  [
                    ['allowHooks', 'hooks', '允许 hooks', caps?.hasHooks],
                    ['allowMcp', 'mcp', '允许 MCP', Boolean(caps?.mcpServers.length)],
                  ] as const
                ).map(([k, suf, lbl, show]) =>
                  show ? (
                    <span key={k} className="flex items-center gap-1.5">
                      <Checkbox
                        id={`plugin-${b.pluginId}-${suf}`}
                        checked={b[k]}
                        disabled={bDis}
                        onCheckedChange={(c) => togglePlugin(b.pluginId, k, c === true)}
                      />
                      <label htmlFor={`plugin-${b.pluginId}-${suf}`}>{lbl}</label>
                    </span>
                  ) : null,
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="mt-1.5 text-sm text-muted-foreground">{CONFIG_MSG.pluginNote}</p>
    </>
  );
  const mk = (
    key: string,
    icon: L.LucideIcon,
    title: string,
    state: QueryState,
    opts: PickerOption[],
    bind: { value: string[]; onChange: (n: string[]) => void },
    extra?: Partial<PickerSpec>,
  ): PickerSpec => ({
    key,
    icon,
    title,
    state,
    options: opts,
    onActivate: () => activatePicker(key),
    ...bind,
    ...extra,
  });
  const subOpts = (agents.data ?? [])
    .filter((a) => a.id !== full.id && (a.parentId === null || a.parentId === full.id))
    .map((a) => ({ id: a.id, label: a.name, hint: a.slug }));
  const bindingSpecs: PickerSpec[] = [
    mk('servers', L.Plug, 'MCP Servers', srvState, cat.serverOpts, plain, {
      noun: 'server',
      chipsLabel: '已选连接器',
      inputLabel: 'MCP Server',
      emptyTitle: '尚无可绑定的连接器',
      summary: srvSummary,
      emptyLink: ['/servers', '去连接器创建'],
      extra: toolQueries.map((q, i) =>
        q.isError ? <St.ErrorState key={generatedIds[i]} error={q.error} onRetry={() => void q.refetch()} /> : null,
      ),
    }),
    mk('knowledge', L.LibraryBig, '知识库', perms.kb ? knowledgeBases : options, cat.kbOpts, slice(cat.kbOpts), {
      emptyLink: ['/knowledge', '去知识库创建'],
    }),
    mk('data-domains', L.Database, '数据域', ddState, cat.ddOpts, slice(cat.ddOpts), {
      emptyLink: ['/data-domains', '去数据域创建'],
    }),
    mk(
      'skills',
      L.Sparkles,
      '技能',
      perms.sk ? skills : options,
      cat.skillCat.map((s) => ({ id: s.id, label: s.name, hint: s.description })),
      { value: skillIds, onChange: (ids) => set('skillIds', ids) },
      { emptyLink: ['/skills', '去技能页创建或安装'] },
    ),
    mk(
      'plugins',
      L.Puzzle,
      '插件',
      perms.pl ? plugins : options,
      cat.pluginCat,
      {
        value: pluginBindings.map((b) => b.pluginId),
        onChange: (ids) => {
          const prev = new Map(pluginBindings.map((b) => [b.pluginId, b]));
          set(
            'pluginBindings',
            ids.map((pluginId) => prev.get(pluginId) ?? { pluginId, allowHooks: false, allowMcp: false }),
          );
        },
      },
      {
        chipsLabel: '已启用插件',
        summary: pluginBindings.length > 0 ? `${pluginBindings.length} 个已启用` : '未启用',
        blocked: isSubAgent ? '插件在会话级加载，子智能体不能单独绑定。' : undefined,
        emptyLink: ['/plugins', '导入插件'],
        after: pluginAfter,
      },
    ),
    mk(
      'subagents',
      L.Bot,
      '子智能体',
      agents,
      subOpts,
      { value: subAgentIds, onChange: (ids) => set('subAgentIds', ids) },
      {
        summary: subAgentIds.length > 0 ? '已启用委派' : '未启用',
        blocked: isSubAgent ? '它本身已经是子智能体，不能再委派。子智能体只支持一层。' : undefined,
        emptyTitle: noAgents ? '尚无可委派的专家' : '没有可选的主智能体',
        emptyDesc: noAgents ? undefined : '只有未设父级的智能体才能被委派。',
        emptyLink: noAgents ? ['/agents', '新建专家'] : undefined,
      },
    ),
  ];
  const savedSubs = (agents.data ?? []).filter((a) => a.enabled && full.subAgentIds.includes(a.id));
  const subUnsaved =
    subAgentIds.length !== full.subAgentIds.length || subAgentIds.some((id) => !full.subAgentIds.includes(id));

  return (
    <ConfigSection id="capability" title="能力">
      <div className="flex flex-col gap-4">
        {bindingSpecs.map((spec) => (
          <BindingPicker key={spec.key} spec={spec} disabled={bDis} />
        ))}
        {savedSubs.length > 0 && (
          <div className="flex flex-col gap-2">
            <h3 className="flex items-center gap-1.5 text-sm font-medium text-fg">
              <L.FileText className="size-4 text-muted-foreground" aria-hidden="true" /> 已保存的子智能体文件
            </h3>
            <div className="flex flex-wrap gap-2">
              {savedSubs.map((c) => (
                <a
                  key={c.id}
                  href={api.subAgentFileUrl(full.id, c.id)}
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                >
                  <L.Download /> {c.slug}.md
                </a>
              ))}
            </div>
            <p className="text-sm text-muted-foreground">技能文件与 MCP 连接配置需来自同一工作区。</p>
            {subUnsaved && <p className="text-sm text-muted-foreground">绑定未保存 · 下载的是已保存版本。</p>}
          </div>
        )}
      </div>
      <DraftPreview
        title=".mcp.json 与 frontmatter 草稿"
        view="files"
        control={control}
        servers={previewServers}
        skills={boundSkills}
        subAgents={cat.boundSubAgents}
      />
    </ConfigSection>
  );
}
