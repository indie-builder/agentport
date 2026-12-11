import { type Agent, type AgentInput, BUILTIN_TOOLS, effortSchema, type PermissionId } from '@agentport/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Bot, Database, Download, FileText, LibraryBig, type LucideIcon, Plug, Puzzle, Sparkles } from 'lucide-react';
import { type ComponentProps, type ReactNode, useState } from 'react';
import { type Control, Controller, useWatch } from 'react-hook-form';

import { toOpts } from '../../components/filter-select.js';
import { FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import * as St from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { buttonVariants } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import * as Cmb from '../../components/ui/combobox.js';
import * as F from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import * as Num from '../../components/ui/number-input.js';
import { Toggle } from '../../components/ui/toggle.js';
import { can } from '../../lib/access.js';
import { api } from '../../lib/api.js';
import { runtimeEnvironmentOptions } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { DraftPreview, previewServerEntry, previewVirtualServer } from './agent-panels.js';
import { CompactSelect, ModelAutocomplete } from './create-agent-dialog.js';
import * as Sh from './shared.js';

const EFFORT_OPTS = [{ value: '', label: '默认' }, ...effortSchema.options.map((v) => ({ value: v, label: v }))];
const PERMISSION_OPTS = toOpts({
  dontAsk: 'dontAsk — 拒绝未预批准',
  plan: 'plan — 只规划不执行',
  default: 'default — 标准权限',
  acceptEdits: 'acceptEdits — 自动接受编辑',
});
const UI_FORMAT_OPTS = toOpts({ markdown: 'Markdown', openui: '生成式 UI' });

type QueryState = { isPending: boolean; isError: boolean; error: unknown; refetch: () => Promise<unknown> };
type PickerOption = {
  id: string;
  label: string;
  hint?: string | undefined;
  tag?: string | undefined;
  badge?: { label: string; tone?: ComponentProps<typeof StatusBadge>['tone'] | undefined } | undefined;
  disabled?: boolean | undefined;
};
type PickerSpec = {
  key: string;
  icon: LucideIcon;
  title: string;
  noun?: string | undefined;
  chipsLabel?: string | undefined;
  inputLabel?: string | undefined;
  summary?: string | undefined;
  state: QueryState;
  blocked?: string | undefined;
  options: PickerOption[];
  value: string[];
  onChange: (next: string[]) => void;
  emptyTitle?: string | undefined;
  emptyDesc?: string | undefined;
  emptyLink?:
    readonly ['/servers' | '/knowledge' | '/data-domains' | '/skills' | '/plugins' | '/agents', string] | undefined;
  extra?: ReactNode;
  after?: ReactNode;
};

function BindingPicker({ spec: s, disabled }: { spec: PickerSpec; disabled: boolean }) {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const noun = s.noun ?? s.title;
  const Icon = s.icon;
  const iconEl = <Icon className="size-4 text-muted-foreground" aria-hidden="true" />;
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
          {!s.state.isPending && s.options.length === 0 && (
            <St.EmptyState
              variant="idle"
              scale="inline"
              icon={iconEl}
              title={s.emptyTitle ?? `尚无可绑定的${noun}`}
              description={s.emptyDesc}
              action={
                s.emptyLink && (
                  <Link to={s.emptyLink[0]} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
                    {s.emptyLink[1]}
                  </Link>
                )
              }
            />
          )}
          {s.options.length > 0 && (
            <>
              <Cmb.Combobox disabled={disabled} multiple value={s.value} onValueChange={s.onChange}>
                <Cmb.ComboboxChips aria-label={s.chipsLabel ?? `已选${noun}`} data-disabled={disabled} ref={setAnchor}>
                  {s.value
                    .map((id) => s.options.find((o) => o.id === id))
                    .filter((o): o is PickerOption => Boolean(o))
                    .map((o) => (
                      <Cmb.ComboboxChip key={o.id} value={o.id} aria-label={o.label}>
                        {o.label}
                        <Cmb.ComboboxChipRemove aria-label={`移除 ${o.label}`} />
                      </Cmb.ComboboxChip>
                    ))}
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

const HSelect = (p: {
  id: string;
  label: string;
  description?: string | undefined;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (next: string) => void;
  disabled: boolean;
  cls?: string;
}) => (
  <F.Field data-disabled={p.disabled} orientation="horizontal" className="gap-3">
    <F.FieldContent>
      <F.FieldLabel htmlFor={p.id}>{p.label}</F.FieldLabel>
      {p.description && <F.FieldDescription id={`${p.id}-hint`}>{p.description}</F.FieldDescription>}
    </F.FieldContent>
    <CompactSelect
      id={p.id}
      value={p.value}
      options={p.options}
      disabled={p.disabled}
      className={p.cls ?? 'w-48'}
      onValueChange={p.onChange}
    />
  </F.Field>
);

const HSelectField = <K extends 'effort' | 'permissionMode' | 'uiFormat'>(p: {
  control: Control<Sh.AgentDraft, unknown, Sh.AgentDraft>;
  name: K;
  id: string;
  label: string;
  description?: string | undefined;
  options: readonly { value: string; label: string }[];
  disabled: boolean;
  cls?: string;
}) => (
  <Controller
    control={p.control}
    name={p.name}
    render={({ field }) => (
      <HSelect
        {...p}
        value={String(field.value ?? '')}
        onChange={(v) => field.onChange(p.name === 'effort' && v === '' ? undefined : (v as AgentInput[K]))}
      />
    )}
  />
);

const NumberRow = ({
  control,
  spec: [name, id, label, step, inputMode, desc, nullable = false, scale = 1],
  disabled,
}: {
  control: Control<Sh.AgentDraft, unknown, Sh.AgentDraft>;
  spec: Sh.LimitSpec;
  disabled: boolean;
}) => (
  <Controller
    control={control}
    name={name}
    render={({ field, fieldState }) => {
      const raw = field.value;
      const shown =
        raw !== null && typeof raw === 'number' && Number.isFinite(raw)
          ? scale === 1
            ? raw
            : Number((raw * scale).toPrecision(12))
          : null;
      return (
        <F.Field
          data-disabled={disabled}
          orientation="horizontal"
          className="gap-3"
          data-invalid={Boolean(fieldState.error)}
        >
          <F.FieldContent>
            <F.FieldLabel htmlFor={id}>{label}</F.FieldLabel>
            {desc && <F.FieldDescription id={`${id}-hint`}>{desc}</F.FieldDescription>}
            <F.FieldError id={`${id}-error`}>{fieldState.error?.message}</F.FieldError>
          </F.FieldContent>
          <Num.NumberInput
            name={field.name}
            value={shown}
            onValueChange={(next, d) => {
              if (d?.reason === 'input-commit') return d.cancel();
              field.onChange(nullable ? next : next === null ? Number.NaN : next / scale);
            }}
            step={step}
            disabled={disabled}
            className="w-40"
          >
            <Num.NumberInputGroup>
              <Num.NumberInputDecrement />
              <Num.NumberInputControl
                ref={field.ref}
                id={id}
                inputMode={inputMode}
                onBlur={field.onBlur}
                aria-invalid={Boolean(fieldState.error)}
              />
              <Num.NumberInputIncrement />
            </Num.NumberInputGroup>
          </Num.NumberInput>
        </F.Field>
      );
    }}
  />
);

const Section = ({ id, title, children }: { id: Sh.SectionId; title: string; children: ReactNode }) => (
  <section id={`agent-${id}`} aria-labelledby={`agent-${id}-heading`} className="scroll-mt-24">
    <h2 id={`agent-${id}-heading`} className="text-md font-semibold tracking-heading text-fg">
      {title}
    </h2>
    <div className="mt-4 flex flex-col gap-4">{children}</div>
  </section>
);

export function AgentConfigSection(p: {
  section: Sh.SectionId;
  full: Agent;
  isSubAgent: boolean;
  control: Control<Sh.AgentDraft, unknown, Sh.AgentDraft>;
  getValues: () => Sh.AgentDraft;
  set: <K extends keyof Sh.AgentDraft>(key: K, value: Sh.AgentDraft[K]) => void;
  configDisabled: boolean;
  bindingsDisabled: boolean;
  canManageBindings: boolean;
}) {
  const { section, full, isSubAgent, control, set, configDisabled, bindingsDisabled } = p;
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
  const options = Q.useAgentOptions(p.canManageBindings);
  const servers = Q.useServers(perms.srv);
  const knowledgeBases = Q.useKnowledgeBases(perms.kb);
  const dataDomains = Q.useDataDomains(perms.dd);
  const skills = Q.useSkills({ enabled: perms.sk });
  const plugins = Q.usePlugins({ enabled: perms.pl });
  const agents = Q.useExperts();
  const runtimeEnvs = Q.useRuntimeEnvironments(perms.rt);
  Q.useDrainPages(skills);
  Q.useDrainPages(plugins);
  Q.useDrainPages(servers);
  Q.useDrainPages(dataDomains);
  Q.useDrainPages(runtimeEnvs);

  const [roleVal, serverIds, skillIds, subAgentIds, pluginBindings, allowedToolsDraft, disallowedTools, runtimeEnvVal] =
    useWatch({
      control,
      name: [
        'role',
        'serverIds',
        'skillIds',
        'subAgentIds',
        'pluginBindings',
        'allowedTools',
        'disallowedTools',
        'runtimeEnvironmentId',
      ],
    });
  const subDetails = useQueries({ queries: subAgentIds.map((id) => Q.agentDetailQuery(id, true)) });
  const cat = Sh.buildCatalog({
    can: perms,
    options: options.data,
    servers: servers.data,
    kbs: knowledgeBases.data,
    dds: dataDomains.data,
    skills: skills.data,
    plugins: plugins.data,
    runtimes: runtimeEnvs.data,
    agents: agents.data,
    subDetails,
    subAgentIds,
  });

  const idSet = new Set(serverIds);
  const previewServers = [
    ...(perms.srv ? (servers.data ?? []).filter((s) => idSet.has(s.id)).map(previewServerEntry) : []),
    ...cat.kbOpts.filter((o) => idSet.has(o.id)).map((o) => previewVirtualServer(`kb-${o.hint}`, o.id)),
    ...(perms.srv
      ? []
      : cat.ddOpts.filter((o) => idSet.has(o.id)).map((o) => previewVirtualServer(`dd-${o.slug}`, o.id))),
  ];
  const boundSkills = cat.skillCat.filter((s) => skillIds.includes(s.id));
  const plainBound = (perms.srv ? (servers.data ?? []) : []).filter(
    (s) => idSet.has(s.id) && s.kind !== 'knowledge' && s.kind !== 'data_domain',
  );
  const generatedIds = plainBound.filter((s) => s.kind === 'generated').map((s) => s.id);
  const toolQueries = useQueries({ queries: generatedIds.map((id) => Q.toolsQuery(id)) });

  if (section === 'identity') {
    const roleItems = Sh.roleOptions.some((o) => o.value === roleVal)
      ? Sh.roleOptions
      : [{ value: roleVal, label: roleVal }, ...Sh.roleOptions];
    return (
      <Section id="identity" title="身份">
        <F.FieldGroup className="grid gap-5 sm:grid-cols-2">
          <FormField control={control} name="name" label="名称" required disabled={configDisabled} />
          <SelectField control={control} name="role" label="角色" options={roleItems} disabled={configDisabled} />
          <FormField
            control={control}
            name="description"
            label="描述"
            placeholder="一句话说明它擅长什么"
            disabled={configDisabled}
            className="sm:col-span-2"
          />
          <SelectField
            control={control}
            name="visibility"
            label="可见范围"
            description="组织可见需发布后对其他成员开放。"
            options={Sh.VISIBILITY_OPTS}
            disabled={configDisabled}
          />
          <FormField
            control={control}
            name="tags"
            label="标签"
            placeholder="客服、写作"
            description="用逗号分隔，最多 10 个。"
            disabled={configDisabled}
          />
          <F.Field className="gap-1.5 sm:col-span-2" data-disabled="true">
            <F.FieldLabel htmlFor="agent-slug">Slug</F.FieldLabel>
            <Input id="agent-slug" value={full.slug} className="font-mono" disabled />
            <F.FieldDescription id="agent-slug-hint">创建后不可修改</F.FieldDescription>
          </F.Field>
        </F.FieldGroup>
      </Section>
    );
  }

  if (section === 'behavior') {
    return (
      <Section id="behavior" title="行为">
        <F.FieldGroup className="gap-5">
          <Controller
            control={control}
            name="model"
            render={({ field, fieldState }) => (
              <F.Field
                data-disabled={configDisabled}
                orientation="horizontal"
                className="gap-3"
                data-invalid={Boolean(fieldState.error)}
              >
                <F.FieldContent>
                  <F.FieldLabel htmlFor="agent-model">模型</F.FieldLabel>
                  <F.FieldError id="agent-model-error">{fieldState.error?.message}</F.FieldError>
                </F.FieldContent>
                <ModelAutocomplete
                  id="agent-model"
                  value={field.value}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                  inputRef={field.ref}
                  disabled={configDisabled}
                  invalid={Boolean(fieldState.error)}
                  className="w-64"
                />
              </F.Field>
            )}
          />
          <HSelectField
            control={control}
            name="effort"
            id="agent-effort"
            label="推理强度"
            options={EFFORT_OPTS}
            disabled={configDisabled}
            cls="w-40"
          />
        </F.FieldGroup>
        <TextareaField
          control={control}
          name="systemPrompt"
          label={roleVal === '数字分身' ? '工作背景与表达方式' : '系统提示词'}
          rows={16}
          mono
          placeholder="描述角色、边界与工作方式"
          disabled={configDisabled}
        />
        <DraftPreview
          title="CLAUDE.md 草稿"
          view="claude"
          control={control}
          servers={previewServers}
          skills={boundSkills}
          subAgents={cat.boundSubAgents}
        />
      </Section>
    );
  }

  if (section === 'capability') {
    const slice = (opts: ReadonlyArray<{ id: string }>) => {
      const ids = new Set(opts.map((o) => o.id));
      return {
        value: serverIds.filter((id) => ids.has(id)),
        onChange: (picked: string[]) => set('serverIds', [...serverIds.filter((id) => !ids.has(id)), ...picked]),
      };
    };
    const plain = slice(cat.serverOpts);
    const serversState = perms.srv ? servers : options;
    const toolCount = toolQueries.reduce((n, q) => n + (q.data?.filter((t) => t.enabled).length ?? 0), 0);
    const unknownServers = plainBound.length - generatedIds.length;
    const serverSummary = !plain.value.length
      ? '将获得 0 个工具'
      : serversState.isError || toolQueries.some((q) => q.isError)
        ? '工具数量未知'
        : serversState.isPending || toolQueries.some((q) => q.isPending)
          ? '工具数量加载中…'
          : `将获得 ${toolCount} 个工具${unknownServers > 0 ? ` · 另 ${unknownServers} 个 server 连接后确定` : ''}`;
    const ddState =
      perms.srv && perms.dd
        ? servers.isPending || servers.isError
          ? servers
          : dataDomains.isPending
            ? dataDomains
            : servers
        : options;
    const togglePluginCap = (pluginId: string, k: 'allowHooks' | 'allowMcp', v: boolean) =>
      set(
        'pluginBindings',
        pluginBindings.map((x) => (x.pluginId === pluginId ? { ...x, [k]: v } : x)),
      );
    const bindingSpecs: PickerSpec[] = [
      {
        key: 'servers',
        icon: Plug,
        title: 'MCP Servers',
        noun: 'server',
        chipsLabel: '已选连接器',
        inputLabel: 'MCP Server',
        emptyTitle: '尚无可绑定的连接器',
        summary: serverSummary,
        state: serversState,
        options: cat.serverOpts,
        ...plain,
        emptyLink: ['/servers', '去连接器创建'],
        extra: toolQueries.map((q, i) =>
          q.isError ? <St.ErrorState key={generatedIds[i]} error={q.error} onRetry={() => void q.refetch()} /> : null,
        ),
      },
      {
        key: 'knowledge',
        icon: LibraryBig,
        title: '知识库',
        state: perms.kb ? knowledgeBases : options,
        options: cat.kbOpts,
        ...slice(cat.kbOpts),
        emptyLink: ['/knowledge', '去知识库创建'],
      },
      {
        key: 'data-domains',
        icon: Database,
        title: '数据域',
        state: ddState,
        options: cat.ddOpts,
        ...slice(cat.ddOpts),
        emptyLink: ['/data-domains', '去数据域创建'],
      },
      {
        key: 'skills',
        icon: Sparkles,
        title: '技能',
        state: perms.sk ? skills : options,
        options: cat.skillCat.map((s) => ({ id: s.id, label: s.name, hint: s.description })),
        value: skillIds,
        onChange: (ids) => set('skillIds', ids),
        emptyLink: ['/skills', '去技能页创建或安装'],
      },
      {
        key: 'plugins',
        icon: Puzzle,
        title: '插件',
        chipsLabel: '已启用插件',
        summary: pluginBindings.length > 0 ? `${pluginBindings.length} 个已启用` : '未启用',
        state: perms.pl ? plugins : options,
        blocked: isSubAgent ? '插件在会话级加载，子智能体不能单独绑定。' : undefined,
        options: cat.pluginCat,
        value: pluginBindings.map((b) => b.pluginId),
        onChange: (ids) => {
          const prev = new Map(pluginBindings.map((b) => [b.pluginId, b]));
          set(
            'pluginBindings',
            ids.map((pluginId) => prev.get(pluginId) ?? { pluginId, allowHooks: false, allowMcp: false }),
          );
        },
        emptyLink: ['/plugins', '导入插件'],
        after: (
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
                              disabled={bindingsDisabled}
                              onCheckedChange={(c) => togglePluginCap(b.pluginId, k, c === true)}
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
            <p className="mt-1.5 text-sm text-muted-foreground">
              hooks 与 MCP 默认关闭：插件启动的进程以沙盒内用户权限运行，不经过平台的审批与审计。
            </p>
          </>
        ),
      },
      {
        key: 'subagents',
        icon: Bot,
        title: '子智能体',
        summary: subAgentIds.length > 0 ? '已启用委派' : '未启用',
        state: agents,
        blocked: isSubAgent ? '它本身已经是子智能体，不能再委派。子智能体只支持一层。' : undefined,
        options: (agents.data ?? [])
          .filter((a) => a.id !== full.id && (a.parentId === null || a.parentId === full.id))
          .map((a) => ({ id: a.id, label: a.name, hint: a.slug })),
        value: subAgentIds,
        onChange: (ids) => set('subAgentIds', ids),
        emptyTitle: agents.data?.length === 0 ? '尚无可委派的专家' : '没有可选的主智能体',
        emptyDesc: agents.data?.length === 0 ? undefined : '只有未设父级的智能体才能被委派。',
        emptyLink: agents.data?.length === 0 ? ['/agents', '新建专家'] : undefined,
      },
    ];
    const savedSubAgents = (agents.data ?? []).filter((a) => a.enabled && full.subAgentIds.includes(a.id));
    return (
      <Section id="capability" title="能力">
        <div className="flex flex-col gap-4">
          {bindingSpecs.map((spec) => (
            <BindingPicker key={spec.key} spec={spec} disabled={bindingsDisabled} />
          ))}
          {savedSubAgents.length > 0 && (
            <div className="flex flex-col gap-2">
              <h3 className="flex items-center gap-1.5 text-sm font-medium text-fg">
                <FileText className="size-4 text-muted-foreground" aria-hidden="true" /> 已保存的子智能体文件
              </h3>
              <div className="flex flex-wrap gap-2">
                {savedSubAgents.map((c) => (
                  <a
                    key={c.id}
                    href={api.subAgentFileUrl(full.id, c.id)}
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  >
                    <Download /> {c.slug}.md
                  </a>
                ))}
              </div>
              <p className="text-sm text-muted-foreground">技能文件与 MCP 连接配置需来自同一工作区。</p>
              {(subAgentIds.length !== full.subAgentIds.length ||
                subAgentIds.some((id) => !full.subAgentIds.includes(id))) && (
                <p className="text-sm text-muted-foreground">绑定未保存 · 下载的是已保存版本。</p>
              )}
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
      </Section>
    );
  }

  if (section === 'permissions') {
    const toggleTool = (tool: string, fileTool: boolean) => {
      if (!fileTool && (tool === 'Agent' || tool === 'TaskStop')) return;
      const cur = p.getValues();
      const on = fileTool ? !cur.disallowedTools.includes(tool) : Sh.builtinOn(cur, tool);
      const lines = Sh.toolLines(cur.allowedTools);
      set('allowedTools', (fileTool || on ? lines.filter((t) => t !== tool) : [...lines, tool]).join('\n'));
      set(
        'disallowedTools',
        on ? [...new Set([...cur.disallowedTools, tool])] : cur.disallowedTools.filter((t) => t !== tool),
      );
    };
    return (
      <Section id="permissions" title="权限">
        <div className="flex flex-col gap-2 rounded-item bg-warning-soft px-3 py-2 text-sm text-warning">
          <p>
            内置工具在会话容器内运行；原生文件工具受细粒度边界限制，Bash 默认启用、可执行任意命令，但同样无法越过 Docker
            挂载边界写入只读目录（如 /workspace）。启用内置工具会扩大攻击面。
          </p>
          <p>
            平台将绑定连接器的全部工具加入 SDK allowedTools
            预批准；工具若将审批策略设为「需要审批」，仍须通过服务端审批，可挂起等待批准。请仅绑定可信连接器。
          </p>
        </div>
        <F.FieldGroup className="gap-5">
          <HSelectField
            control={control}
            name="permissionMode"
            id="agent-perm"
            label="权限模式"
            description="default 支持原生澄清问答，dontAsk 拒绝原生提问；其他未预批准的工具请求会被拒绝。连接器工具仍可能触发服务端审批。"
            options={PERMISSION_OPTS}
            disabled={configDisabled}
            cls="w-64"
          />
          <TextareaField
            control={control}
            name="allowedTools"
            label="自定义允许的工具"
            description="每行一个额外允许的工具名或模式，如 mcp__crm__*；不会限制已绑定连接器的工具。"
            rows={3}
            mono
            placeholder={'mcp__jsonplaceholder__get_user\nmcp__crm__*'}
            disabled={configDisabled}
          />
        </F.FieldGroup>
        <div>
          <h3 className="mb-2 text-sm font-medium text-fg">内置工具</h3>
          <p className="mb-2 max-w-[70ch] text-sm text-muted-foreground">
            {isSubAgent
              ? '子智能体默认读写自身记忆目录内的 Markdown；关闭工具不会关闭 MEMORY.md 自动加载。自定义允许项不扩大文件范围，其他禁用规则仍生效；Bash 可访问同一容器的可写挂载。子级禁用规则带路径时也会禁用整个工具。'
              : '主会话可用原生文件工具读写记忆 Markdown 与本轮成果，并只读附件与技能参考；关闭某个工具不等于 Bash 无法读写文件，Bash 仍受 Docker 挂载边界约束。恢复保留已有规则；文件工具的自定义允许项不扩大平台范围，路径禁用规则由 SDK 判断；平台文件边界始终保留。'}
          </p>
          <div className="flex flex-wrap gap-2">
            {BUILTIN_TOOLS.map((tool) => {
              const m = Sh.toolToggleMeta(
                tool,
                { subAgentIds, allowedTools: allowedToolsDraft, disallowedTools },
                isSubAgent,
              );
              return (
                <Toggle
                  key={tool}
                  variant="outline"
                  size="sm"
                  pressed={m.on}
                  onPressedChange={() => toggleTool(tool, m.fileTool)}
                  disabled={m.fixed || configDisabled}
                  title={m.title}
                  mono
                >
                  {tool}
                  <span className="sr-only">{m.sr}</span>
                </Toggle>
              );
            })}
          </div>
        </div>
      </Section>
    );
  }

  const defaultEnv = cat.runtimeCat.find((e) => e.isDefault);
  const resolvedEnv = runtimeEnvVal === null || runtimeEnvVal === defaultEnv?.id ? 'default' : runtimeEnvVal;
  const runtimeState = perms.rt ? runtimeEnvs : options;

  return (
    <Section id="limits" title="运行限制">
      <F.FieldGroup className="gap-5">
        {!isSubAgent && (
          <>
            <HSelect
              id="agent-runtime-environment"
              label="运行环境"
              value={resolvedEnv}
              options={runtimeEnvironmentOptions(cat.runtimeCat)}
              onChange={(v) => v !== resolvedEnv && set('runtimeEnvironmentId', v === 'default' ? null : v)}
              disabled={configDisabled || runtimeState.isPending || runtimeState.isError}
              cls="w-64"
            />
            {runtimeState.isError && (
              <St.ErrorState error={runtimeState.error} onRetry={() => void runtimeState.refetch()} />
            )}
          </>
        )}
        {Sh.limitSpecsFor(isSubAgent).map((spec) => (
          <NumberRow key={spec[0]} control={control} spec={spec} disabled={configDisabled} />
        ))}
        <HSelectField
          control={control}
          name="uiFormat"
          id="agent-ui-format"
          label="回复格式"
          options={UI_FORMAT_OPTS}
          disabled={configDisabled}
        />
      </F.FieldGroup>
    </Section>
  );
}
