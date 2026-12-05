import {
  type Agent,
  type AgentInput,
  BUILTIN_TOOLS,
  effortSchema,
  type Server,
} from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { Download, FileText } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { type Control, Controller } from 'react-hook-form';
import { FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { buttonVariants } from '../../components/ui/button.js';
import {
  Combobox,
  ComboboxChip,
  ComboboxChipRemove,
  ComboboxChips,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '../../components/ui/combobox.js';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from '../../components/ui/number-input.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.js';
import { Textarea } from '../../components/ui/textarea.js';
import { Toggle } from '../../components/ui/toggle.js';
import { api } from '../../lib/api.js';
import { runtimeEnvironmentOptions } from '../../lib/format.js';
import { DraftPreview, type PreviewSkill, type PreviewSubAgent } from './agent-panels.js';
import { ModelAutocomplete } from './create-agent-dialog.js';
import { type AgentDraft, isFileTool, type SectionId } from './shared.js';

const VISIBILITY_OPTS = [
  { value: 'private', label: '私有' },
  { value: 'organization', label: '组织可见' },
];
const EFFORT_OPTS = [
  { value: '', label: '默认' },
  ...effortSchema.options.map((v) => ({ value: v, label: v })),
];
const PERMISSION_OPTS = [
  { value: 'dontAsk', label: 'dontAsk — 拒绝未预批准' },
  { value: 'plan', label: 'plan — 只规划不执行' },
  { value: 'default', label: 'default — 标准权限' },
  { value: 'acceptEdits', label: 'acceptEdits — 自动接受编辑' },
];
const UI_FORMAT_OPTS = [
  { value: 'markdown', label: 'Markdown' },
  { value: 'openui', label: '生成式 UI' },
];

export type PickerOption = {
  id: string;
  label: string;
  hint?: string | undefined;
  tag?: string | undefined;
  disabled?: boolean | undefined;
};

export type PickerSpec = {
  key: string;
  icon: ReactNode;
  title: string;
  noun: string;
  chipsLabel?: string | undefined;
  inputLabel?: string | undefined;
  summary: string;
  state: { isPending: boolean; isError: boolean; error: unknown; refetch: () => Promise<unknown> };
  blocked?: string | undefined;
  options: PickerOption[];
  value: string[];
  onChange: (next: string[]) => void;
  emptyTitle?: string | undefined;
  emptyDesc?: string | undefined;
  emptyLink?:
    | { to: '/servers' | '/knowledge' | '/skills' | '/plugins' | '/agents'; label: string }
    | undefined;
  extra?: ReactNode;
  after?: ReactNode;
};

function BindingPicker({ spec: s, disabled }: { spec: PickerSpec; disabled: boolean }) {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-medium text-fg">
          {s.icon}
          {s.title}
        </h3>
        <span className="font-mono text-2xs tabular-nums text-muted-foreground">{s.summary}</span>
      </div>
      {s.blocked ? (
        <p className="text-sm text-muted-foreground">{s.blocked}</p>
      ) : (
        <>
          {s.state.isPending && <LoadingState rows={1} />}
          {s.state.isError && (
            <ErrorState error={s.state.error} onRetry={() => void s.state.refetch()} />
          )}
          {s.extra}
          {!s.state.isPending && s.options.length === 0 && (
            <EmptyState
              variant="idle"
              scale="inline"
              icon={s.icon}
              title={s.emptyTitle ?? `尚无可绑定的${s.noun}`}
              description={s.emptyDesc}
              action={
                s.emptyLink && (
                  <Link
                    to={s.emptyLink.to}
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  >
                    {s.emptyLink.label}
                  </Link>
                )
              }
            />
          )}
          {s.options.length > 0 && (
            <>
              <Combobox disabled={disabled} multiple value={s.value} onValueChange={s.onChange}>
                <ComboboxChips
                  aria-label={s.chipsLabel ?? `已选${s.noun}`}
                  data-disabled={disabled}
                  ref={setAnchor}
                >
                  {s.value
                    .map((id) => s.options.find((o) => o.id === id))
                    .filter((o): o is PickerOption => Boolean(o))
                    .map((o) => (
                      <ComboboxChip key={o.id} value={o.id} aria-label={o.label}>
                        {o.label}
                        <ComboboxChipRemove aria-label={`移除 ${o.label}`} />
                      </ComboboxChip>
                    ))}
                  <ComboboxInput
                    aria-label={s.inputLabel ?? s.title}
                    placeholder={`搜索并选择${s.noun}…`}
                  />
                </ComboboxChips>
                <ComboboxContent anchor={anchor}>
                  <ComboboxEmpty>{`没有匹配的${s.noun}`}</ComboboxEmpty>
                  <ComboboxList>
                    {s.options.map((o) => (
                      <ComboboxItem
                        key={o.id}
                        value={o.id}
                        label={o.label}
                        keywords={o.hint ? [o.hint] : []}
                        disabled={Boolean(o.disabled && !s.value.includes(o.id))}
                      >
                        {o.tag || o.disabled ? (
                          <>
                            <span className="min-w-0 flex-1 truncate">{o.label}</span>
                            {o.tag && <StatusBadge tone="mono">{o.tag}</StatusBadge>}
                            {o.disabled && <StatusBadge>已停用</StatusBadge>}
                          </>
                        ) : (
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{o.label}</span>
                            {o.hint && (
                              <span className="block truncate text-xs text-muted-foreground">
                                {o.hint}
                              </span>
                            )}
                          </span>
                        )}
                      </ComboboxItem>
                    ))}
                  </ComboboxList>
                </ComboboxContent>
              </Combobox>
              {s.after}
            </>
          )}
        </>
      )}
    </div>
  );
}

function HSelect({
  id,
  label,
  description,
  value,
  options,
  onChange,
  disabled,
  cls = 'w-48',
}: {
  id: string;
  label: string;
  description?: string | undefined;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (next: string) => void;
  disabled: boolean;
  cls?: string;
}) {
  return (
    <Field data-disabled={disabled} orientation="horizontal" className="gap-3">
      <FieldContent>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {description && <FieldDescription id={`${id}-hint`}>{description}</FieldDescription>}
      </FieldContent>
      <Select
        disabled={disabled}
        value={value}
        items={[...options]}
        onValueChange={(v) => v !== null && onChange(v)}
      >
        <SelectTrigger id={id} className={cls}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {options.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </Field>
  );
}

type LimitSpec = [
  name: 'maxTurns' | 'maxBudgetUsd' | 'monthlyBudgetUsd' | 'budgetAlertRatio' | 'timeoutMs',
  id: string,
  label: string,
  step: number,
  mode: 'numeric' | 'decimal',
  desc?: string | undefined,
  nullable?: boolean | undefined,
  scale?: number | undefined,
];

function NumberRow({
  control,
  spec,
  disabled,
}: {
  control: Control<AgentDraft, unknown, AgentDraft>;
  spec: LimitSpec;
  disabled: boolean;
}) {
  const [name, id, label, step, inputMode, desc, nullable = false, scale = 1] = spec;
  return (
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
          <Field
            data-disabled={disabled}
            orientation="horizontal"
            className="gap-3"
            data-invalid={Boolean(fieldState.error)}
          >
            <FieldContent>
              <FieldLabel htmlFor={id}>{label}</FieldLabel>
              {desc && <FieldDescription id={`${id}-hint`}>{desc}</FieldDescription>}
              <FieldError id={`${id}-error`}>{fieldState.error?.message}</FieldError>
            </FieldContent>
            <NumberInput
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
              <NumberInputGroup>
                <NumberInputDecrement />
                <NumberInputControl
                  ref={field.ref}
                  id={id}
                  inputMode={inputMode}
                  onBlur={field.onBlur}
                  aria-invalid={Boolean(fieldState.error)}
                />
                <NumberInputIncrement />
              </NumberInputGroup>
            </NumberInput>
          </Field>
        );
      }}
    />
  );
}

const Section = ({
  id,
  title,
  children,
}: {
  id: SectionId;
  title: string;
  children: ReactNode;
}) => (
  <section id={`agent-${id}`} aria-labelledby={`agent-${id}-heading`} className="scroll-mt-24">
    <h2 id={`agent-${id}-heading`} className="text-md font-semibold tracking-heading text-fg">
      {title}
    </h2>
    <div className="mt-4 flex flex-col gap-4">{children}</div>
  </section>
);

export function AgentConfigSection({
  section,
  full,
  isSubAgent,
  control,
  configDisabled,
  bindingsDisabled,
  roleVal,
  roleItems,
  bindingSpecs,
  boundServers,
  boundSkills,
  boundSubAgents,
  savedSubAgents,
  subAgentIds,
  disallowedTools,
  builtinEnabled,
  onToggleTool,
  runtimeCatalog,
  resolvedEnv,
  runtimeState,
  onRuntimeEnvChange,
}: {
  section: SectionId;
  full: Agent;
  isSubAgent: boolean;
  control: Control<AgentDraft, unknown, AgentDraft>;
  configDisabled: boolean;
  bindingsDisabled: boolean;
  roleVal: string;
  roleItems: Array<{ value: string; label: string }>;
  bindingSpecs: PickerSpec[];
  boundServers: Server[];
  boundSkills: PreviewSkill[];
  boundSubAgents: PreviewSubAgent[];
  savedSubAgents: Array<{ id: string; slug?: string | undefined }>;
  subAgentIds: string[];
  disallowedTools: string[];
  builtinEnabled: (tool: string) => boolean;
  onToggleTool: (tool: string, fileTool: boolean) => void;
  runtimeCatalog: Array<{ id: string; name: string; isDefault: boolean }>;
  resolvedEnv: string;
  runtimeState: {
    isPending: boolean;
    isError: boolean;
    error: unknown;
    refetch: () => Promise<unknown>;
  };
  onRuntimeEnvChange: (next: string) => void;
}) {
  if (section === 'identity') {
    return (
      <Section id="identity" title="身份">
        <FieldGroup className="grid gap-5 sm:grid-cols-2">
          <FormField
            control={control}
            name="name"
            label="名称"
            required
            disabled={configDisabled}
          />
          <SelectField
            control={control}
            name="role"
            label="角色"
            options={roleItems}
            disabled={configDisabled}
          />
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
            options={VISIBILITY_OPTS}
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
          <Field className="gap-1.5 sm:col-span-2" data-disabled="true">
            <FieldLabel htmlFor="agent-slug">Slug</FieldLabel>
            <Input id="agent-slug" value={full.slug} className="font-mono" disabled />
            <FieldDescription id="agent-slug-hint">创建后不可修改</FieldDescription>
          </Field>
        </FieldGroup>
      </Section>
    );
  }

  if (section === 'behavior') {
    return (
      <Section id="behavior" title="行为">
        <FieldGroup className="gap-5">
          <Controller
            control={control}
            name="model"
            render={({ field, fieldState }) => (
              <Field
                data-disabled={configDisabled}
                orientation="horizontal"
                className="gap-3"
                data-invalid={Boolean(fieldState.error)}
              >
                <FieldContent>
                  <FieldLabel htmlFor="agent-model">模型</FieldLabel>
                  <FieldError id="agent-model-error">{fieldState.error?.message}</FieldError>
                </FieldContent>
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
              </Field>
            )}
          />
          <Controller
            control={control}
            name="effort"
            render={({ field }) => (
              <HSelect
                id="agent-effort"
                label="推理强度"
                value={field.value ?? ''}
                options={EFFORT_OPTS}
                onChange={(v) => field.onChange(v === '' ? undefined : (v as AgentInput['effort']))}
                disabled={configDisabled}
                cls="w-40"
              />
            )}
          />
        </FieldGroup>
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
          servers={boundServers}
          skills={boundSkills}
          subAgents={boundSubAgents}
        />
      </Section>
    );
  }

  if (section === 'capability') {
    return (
      <Section id="capability" title="能力">
        <div className="flex flex-col gap-4">
          {bindingSpecs.map((spec) => (
            <BindingPicker key={spec.key} spec={spec} disabled={bindingsDisabled} />
          ))}
          {savedSubAgents.length > 0 && (
            <div className="flex flex-col gap-2">
              <h3 className="flex items-center gap-1.5 text-sm font-medium text-fg">
                <FileText className="size-4 text-muted-foreground" aria-hidden="true" />{' '}
                已保存的子智能体文件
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
              <p className="text-sm text-muted-foreground">
                技能文件与 MCP 连接配置需来自同一工作区。
              </p>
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
          servers={boundServers}
          skills={boundSkills}
          subAgents={boundSubAgents}
        />
      </Section>
    );
  }

  if (section === 'permissions') {
    return (
      <Section id="permissions" title="权限">
        <div className="flex flex-col gap-2 rounded-item bg-warning-soft px-3 py-2 text-sm text-warning">
          <p>
            内置工具在会话容器内运行；原生文件工具受细粒度边界限制，Bash
            默认启用、可执行任意命令，但同样无法越过 Docker 挂载边界写入只读目录（如
            /workspace）。启用内置工具会扩大攻击面。
          </p>
          <p>
            平台将绑定连接器的全部工具加入 SDK allowedTools
            预批准；工具若将审批策略设为「需要审批」，仍须通过服务端审批，可挂起等待批准。请仅绑定可信连接器。
          </p>
        </div>
        <FieldGroup className="gap-5">
          <Controller
            control={control}
            name="permissionMode"
            render={({ field }) => (
              <HSelect
                id="agent-perm"
                label="权限模式"
                description="default 支持原生澄清问答，dontAsk 拒绝原生提问；其他未预批准的工具请求会被拒绝。连接器工具仍可能触发服务端审批。"
                value={field.value}
                options={PERMISSION_OPTS}
                onChange={(v) => field.onChange(v as AgentInput['permissionMode'])}
                disabled={configDisabled}
                cls="w-64"
              />
            )}
          />
          <FormField
            control={control}
            name="allowedTools"
            label="自定义允许的工具"
            description="每行一个额外允许的工具名或模式，如 mcp__crm__*；不会限制已绑定连接器的工具。"
            disabled={configDisabled}
          >
            {(field, { invalid, describedBy }) => (
              <Textarea
                {...field}
                id="agent-allowed-tools"
                rows={3}
                disabled={configDisabled}
                className="font-mono leading-relaxed"
                placeholder={'mcp__jsonplaceholder__get_user\nmcp__crm__*'}
                aria-invalid={invalid}
                aria-describedby={describedBy}
              />
            )}
          </FormField>
        </FieldGroup>
        <div>
          <h3 className="mb-2 text-sm font-medium text-fg">内置工具</h3>
          <p className="mb-2 max-w-[70ch] text-sm text-muted-foreground">
            {isSubAgent
              ? '子智能体默认读写自身记忆目录内的 Markdown；关闭工具不会关闭 MEMORY.md 自动加载。自定义允许项不扩大文件范围，其他禁用规则仍生效；Bash 可访问同一容器的可写挂载。子级禁用规则带路径时也会禁用整个工具。'
              : '主会话可用原生文件工具读写记忆 Markdown 与本轮成果，并只读附件与技能参考；关闭某个工具不等于 Bash 无法读写文件，Bash 仍受 Docker 挂载边界约束。恢复保留已有规则；文件工具的自定义允许项不扩大平台范围，路径禁用规则由 SDK 判断；平台文件边界始终保留。'}
          </p>
          <div className="flex flex-wrap gap-2">
            {BUILTIN_TOOLS.map((tool) => {
              const fileTool = isFileTool(tool);
              const labels =
                fileTool && isSubAgent
                  ? { on: '默认启用（仅自身记忆）', off: '已显式禁用', restore: '默认记忆范围' }
                  : { on: '已启用（受路径限制）', off: '已禁用', restore: '默认文件范围' };
              const on = fileTool ? !disallowedTools.includes(tool) : builtinEnabled(tool);
              const fixed = tool === 'Agent' || tool === 'TaskStop';
              return (
                <Toggle
                  key={tool}
                  variant="outline"
                  size="sm"
                  pressed={on}
                  onPressedChange={() => onToggleTool(tool, fileTool)}
                  disabled={fixed || configDisabled}
                  title={
                    fixed
                      ? on
                        ? '由子智能体绑定放行；解绑子智能体后自动禁用'
                        : '绑定子智能体后自动放行'
                      : fileTool
                        ? `${on ? labels.on : labels.off}：点击${on ? '禁用' : `恢复${labels.restore}`}`
                        : on
                          ? '已放行：点击禁用'
                          : '已禁用：点击放行'
                  }
                  mono
                >
                  {tool}
                  <span className="sr-only">
                    {fileTool ? `：${on ? labels.on : labels.off}` : on ? '：已启用' : '：已禁用'}
                    {fixed ? '，由子智能体绑定决定' : ''}
                  </span>
                </Toggle>
              );
            })}
          </div>
        </div>
      </Section>
    );
  }

  const limitSpecs: LimitSpec[] = [
    ['maxTurns', 'agent-turns', '最大轮次', 1, 'numeric'],
    ['maxBudgetUsd', 'agent-budget', '单次运行预算上限 (USD)', 0.01, 'decimal'],
    ...(!isSubAgent
      ? ([
          [
            'monthlyBudgetUsd',
            'agent-monthly-budget',
            '月度预算上限 (USD)',
            0.01,
            'decimal',
            '留空表示不限。',
            true,
          ],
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
        ] as LimitSpec[])
      : []),
    [
      'timeoutMs',
      'agent-timeout',
      '独立运行超时 (毫秒)',
      1000,
      'numeric',
      isSubAgent ? '被委派时使用主运行总超时。' : undefined,
    ],
  ];

  return (
    <Section id="limits" title="运行限制">
      <FieldGroup className="gap-5">
        {!isSubAgent && (
          <>
            <HSelect
              id="agent-runtime-environment"
              label="运行环境"
              value={resolvedEnv}
              options={runtimeEnvironmentOptions(runtimeCatalog)}
              onChange={onRuntimeEnvChange}
              disabled={configDisabled || runtimeState.isPending || runtimeState.isError}
              cls="w-64"
            />
            {runtimeState.isError && (
              <ErrorState error={runtimeState.error} onRetry={() => void runtimeState.refetch()} />
            )}
          </>
        )}
        {limitSpecs.map((spec) => (
          <NumberRow key={spec[0]} control={control} spec={spec} disabled={configDisabled} />
        ))}
        <Controller
          control={control}
          name="uiFormat"
          render={({ field }) => (
            <HSelect
              id="agent-ui-format"
              label="回复格式"
              value={field.value}
              options={UI_FORMAT_OPTS}
              onChange={(v) => field.onChange(v as AgentInput['uiFormat'])}
              disabled={configDisabled}
            />
          )}
        />
      </FieldGroup>
    </Section>
  );
}
