import {
  type Agent,
  type AgentInput,
  BUILTIN_TOOLS,
  DEFAULT_DISALLOWED_TOOLS,
  effortSchema,
  permissionModeSchema,
} from '@agentport/shared';
import type { ReactNode } from 'react';
import { type Control, type UseFormReturn, useController, useWatch } from 'react-hook-form';
import {
  FormField,
  NumberField,
  RhfInput,
  RhfNumber,
  RhfSelect,
  RhfTextarea,
  SelectInput,
} from '../../../components/form-fields.js';
import { ErrorState } from '../../../components/states.js';
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteItemText,
  AutocompleteList,
} from '../../../components/ui/autocomplete.js';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import { Toggle } from '../../../components/ui/toggle.js';
import {
  type AgentDraft,
  isFileTool,
  models,
  roleOptions,
  type SectionId,
  toolLines,
} from '../shared.js';
import { type AgentCatalogs, DraftPreview } from './catalog-preview.js';

export const VISIBILITY_OPTIONS = [
  { value: 'private', label: '私有' },
  { value: 'organization', label: '组织可见' },
] as const;

const EFFORT_OPTIONS = [
  { value: '', label: '默认' },
  ...effortSchema.options.map((value) => ({ value, label: value })),
];

const PERMISSION_LABELS: Record<(typeof permissionModeSchema.options)[number], string> = {
  dontAsk: 'dontAsk — 拒绝未预批准',
  plan: 'plan — 只规划不执行',
  default: 'default — 标准权限',
  acceptEdits: 'acceptEdits — 自动接受编辑',
};
const PERMISSION_ORDER = Object.keys(PERMISSION_LABELS);
const PERMISSION_OPTIONS = permissionModeSchema.options
  .toSorted((a, b) => PERMISSION_ORDER.indexOf(a) - PERMISSION_ORDER.indexOf(b))
  .map((value) => ({ value, label: PERMISSION_LABELS[value] }));

const UI_FORMAT_OPTIONS = [
  { value: 'markdown', label: 'Markdown' },
  { value: 'openui', label: '生成式 UI' },
] as const;

export function EditorSection({
  id,
  title,
  children,
}: {
  id: SectionId;
  title: string;
  children: ReactNode;
}) {
  const headingId = `agent-${id}-heading`;
  return (
    <section id={`agent-${id}`} aria-labelledby={headingId} className="scroll-mt-24">
      <h2 id={headingId} className="text-md font-semibold tracking-heading text-fg">
        {title}
      </h2>
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </section>
  );
}

export function ModelAutocompleteField({
  control,
  id,
  disabled,
  orientation,
  inputClassName,
  className,
}: {
  control: Control<AgentDraft, unknown, AgentDraft>;
  id: string;
  disabled: boolean;
  orientation?: 'horizontal' | undefined;
  inputClassName?: string | undefined;
  className?: string | undefined;
}) {
  const { field, fieldState } = useController({ control, name: 'model' });
  const error = fieldState.error?.message;
  return (
    <Field
      data-disabled={disabled}
      orientation={orientation}
      className={className}
      data-invalid={Boolean(error)}
    >
      <FieldContent>
        <FieldLabel htmlFor={id}>模型</FieldLabel>
        <FieldError id={`${id}-error`}>{error}</FieldError>
      </FieldContent>
      <Autocomplete
        disabled={disabled}
        value={field.value}
        onValueChange={field.onChange}
        openOnFocus
        filter={(item, query) => {
          const needle = query.trim().toLowerCase();
          return !needle || models.includes(query) || item.label.toLowerCase().includes(needle);
        }}
      >
        <AutocompleteInput
          ref={field.ref}
          id={id}
          onBlur={field.onBlur}
          aria-invalid={Boolean(error)}
          mono
          {...(inputClassName ? { className: inputClassName } : {})}
        />
        <AutocompleteContent>
          <AutocompleteEmpty>无匹配预设，可直接保留输入</AutocompleteEmpty>
          <AutocompleteList>
            {models.map((m) => (
              <AutocompleteItem key={m} value={m}>
                <AutocompleteItemText mono />
              </AutocompleteItem>
            ))}
          </AutocompleteList>
        </AutocompleteContent>
      </Autocomplete>
    </Field>
  );
}

type RhfAgentForm = UseFormReturn<AgentDraft, unknown, AgentDraft>;

export function IdentitySection({
  agentSlug,
  rhf,
  disabled,
}: {
  agentSlug: string;
  rhf: RhfAgentForm;
  disabled: boolean;
}) {
  const errors = rhf.formState.errors;
  const roleValue = useWatch({ control: rhf.control, name: 'role' });
  const resolvedRoles = roleOptions.some((o) => o.value === roleValue)
    ? roleOptions
    : [{ value: roleValue, label: roleValue, disabled: true }, ...roleOptions];

  return (
    <EditorSection id="identity" title="身份">
      <FieldGroup className="grid gap-5 sm:grid-cols-2">
        <RhfInput
          control={rhf.control}
          name="name"
          id="agent-name"
          label="名称"
          required
          disabled={disabled}
          className="gap-1.5"
        />
        <RhfSelect
          control={rhf.control}
          name="role"
          id="agent-role"
          label="角色"
          options={resolvedRoles}
          disabled={disabled}
          className="gap-1.5"
        />
        <RhfInput
          control={rhf.control}
          name="description"
          id="agent-desc"
          label="描述"
          placeholder="一句话说明它擅长什么"
          disabled={disabled}
          className="gap-1.5 sm:col-span-2"
        />
        <RhfSelect
          control={rhf.control}
          name="visibility"
          id="agent-visibility"
          label="可见范围"
          options={VISIBILITY_OPTIONS}
          description="组织可见需发布后对其他成员开放。"
          disabled={disabled}
          className="gap-1.5"
        />
        <RhfInput
          control={rhf.control}
          name="tags"
          id="agent-tags"
          label="标签"
          placeholder="客服、写作"
          description={errors.tags ? undefined : '用逗号分隔，最多 10 个。'}
          disabled={disabled}
          className="gap-1.5"
        />
        <FormField
          label="Slug"
          htmlFor="agent-slug"
          disabled
          description="创建后不可修改"
          className="gap-1.5 sm:col-span-2"
        >
          <Input id="agent-slug" value={agentSlug} className="font-mono" disabled />
        </FormField>
      </FieldGroup>
    </EditorSection>
  );
}

export function BehaviorSection({
  rhf,
  disabled,
  catalogs,
}: {
  rhf: RhfAgentForm;
  disabled: boolean;
  catalogs: AgentCatalogs;
}) {
  const effortField = useController({ control: rhf.control, name: 'effort' }).field;
  const role = useWatch({ control: rhf.control, name: 'role' });

  return (
    <EditorSection id="behavior" title="行为">
      <FieldGroup className="gap-5">
        <ModelAutocompleteField
          control={rhf.control}
          id="agent-model"
          disabled={disabled}
          orientation="horizontal"
          inputClassName="w-64"
          className="gap-3"
        />
        <FormField
          label="推理强度"
          htmlFor="agent-effort"
          disabled={disabled}
          orientation="horizontal"
          className="gap-3"
        >
          <SelectInput
            id="agent-effort"
            disabled={disabled}
            value={effortField.value ?? ''}
            options={EFFORT_OPTIONS}
            triggerClassName="w-40"
            onValueChange={(value) =>
              effortField.onChange(value === '' ? undefined : (value as AgentInput['effort']))
            }
          />
        </FormField>
      </FieldGroup>
      <RhfTextarea
        control={rhf.control}
        name="systemPrompt"
        id="agent-prompt"
        label={role === '数字分身' ? '工作背景与表达方式' : '系统提示词'}
        rows={16}
        inputClassName="font-mono leading-relaxed"
        placeholder="描述角色、边界与工作方式"
        disabled={disabled}
        className="gap-1.5"
      />
      <DraftPreview
        title="CLAUDE.md 草稿"
        view="claude"
        control={rhf.control}
        servers={catalogs.boundServers}
        skills={catalogs.boundSkills}
        subAgents={catalogs.boundSubAgents}
      />
    </EditorSection>
  );
}

function builtinEnabled(
  subAgentIds: readonly string[],
  allowedTools: string,
  disallowedTools: readonly string[],
  tool: string,
): boolean {
  if ((tool === 'Agent' || tool === 'TaskStop') && subAgentIds.length > 0) return true;
  if (disallowedTools.includes(tool)) return false;
  return !DEFAULT_DISALLOWED_TOOLS.includes(tool) || toolLines(allowedTools).includes(tool);
}

export function PermissionsSection({
  isSubAgent,
  rhf,
  disabled,
  onUpdateTools,
}: {
  isSubAgent: boolean;
  rhf: RhfAgentForm;
  disabled: boolean;
  onUpdateTools: (allowedTools: string, disallowedTools: string[]) => void;
}) {
  const [subAgentIds, allowedTools, disallowedTools] = useWatch({
    control: rhf.control,
    name: ['subAgentIds', 'allowedTools', 'disallowedTools'],
  });

  const toggleTool = (tool: string, fileTool: boolean): void => {
    if (!fileTool && (tool === 'Agent' || tool === 'TaskStop')) return;
    const enabled = fileTool
      ? !disallowedTools.includes(tool)
      : builtinEnabled(subAgentIds, allowedTools, disallowedTools, tool);
    const lines = toolLines(allowedTools);
    const nextAllowed = fileTool
      ? lines.filter((r) => r !== tool)
      : enabled
        ? lines.filter((r) => r !== tool)
        : [...lines, tool];
    const nextDisallowed = enabled
      ? [...new Set([...disallowedTools, tool])]
      : disallowedTools.filter((r) => r !== tool);
    onUpdateTools(nextAllowed.join('\n'), nextDisallowed);
  };

  const fileLabels = isSubAgent
    ? { on: '默认启用（仅自身记忆）', off: '已显式禁用', restore: '默认记忆范围' }
    : { on: '已启用（受路径限制）', off: '已禁用', restore: '默认文件范围' };

  return (
    <EditorSection id="permissions" title="权限">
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
        <RhfSelect
          control={rhf.control}
          name="permissionMode"
          id="agent-perm"
          label="权限模式"
          orientation="horizontal"
          description="default 支持原生澄清问答，dontAsk 拒绝原生提问；其他未预批准的工具请求会被拒绝。连接器工具仍可能触发服务端审批。"
          options={PERMISSION_OPTIONS}
          triggerClassName="w-64"
          disabled={disabled}
          className="gap-3"
        />
        <RhfTextarea
          control={rhf.control}
          name="allowedTools"
          id="agent-allowed-tools"
          label="自定义允许的工具"
          rows={3}
          inputClassName="font-mono leading-relaxed"
          placeholder={'mcp__jsonplaceholder__get_user\nmcp__crm__*'}
          description={
            rhf.formState.errors.allowedTools
              ? undefined
              : '每行一个额外允许的工具名或模式，如 mcp__crm__*；不会限制已绑定连接器的工具。'
          }
          disabled={disabled}
          className="gap-1.5"
        />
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
            const enabled = fileTool
              ? !disallowedTools.includes(tool)
              : builtinEnabled(subAgentIds, allowedTools, disallowedTools, tool);
            const fixed = tool === 'Agent' || tool === 'TaskStop';
            const title = fixed
              ? enabled
                ? '由子智能体绑定放行；解绑子智能体后自动禁用'
                : '绑定子智能体后自动放行'
              : fileTool
                ? `${enabled ? fileLabels.on : fileLabels.off}：点击${enabled ? '禁用' : `恢复${fileLabels.restore}`}`
                : enabled
                  ? '已放行：点击禁用'
                  : '已禁用：点击放行';
            return (
              <Toggle
                key={tool}
                variant="outline"
                size="sm"
                pressed={enabled}
                onPressedChange={() => toggleTool(tool, fileTool)}
                disabled={fixed || disabled}
                title={title}
                mono
              >
                {tool}
                <span className="sr-only">
                  ：
                  {fileTool
                    ? enabled
                      ? fileLabels.on
                      : fileLabels.off
                    : enabled
                      ? '已启用'
                      : '已禁用'}
                  {fixed ? '，由子智能体绑定决定' : ''}
                </span>
              </Toggle>
            );
          })}
        </div>
      </div>
    </EditorSection>
  );
}

export function LimitsSection({
  agent,
  rhf,
  disabled,
  pending,
  canUpdateConfig,
  catalogs,
}: {
  agent: Agent;
  rhf: RhfAgentForm;
  disabled: boolean;
  pending: boolean;
  canUpdateConfig: boolean;
  catalogs: AgentCatalogs;
}) {
  const runtimeField = useController({ control: rhf.control, name: 'runtimeEnvironmentId' }).field;
  const alertField = useController({ control: rhf.control, name: 'budgetAlertRatio' });
  const isMainAgent = agent.parentId === null;
  const defaultEnv = catalogs.runtimeCatalog.find((env) => env.isDefault);
  const runtimeVal =
    runtimeField.value === null || runtimeField.value === defaultEnv?.id
      ? 'default'
      : runtimeField.value;
  const alertError = alertField.fieldState.error?.message;
  const alertRaw = alertField.field.value;

  const numField = (
    name: 'maxTurns' | 'maxBudgetUsd' | 'monthlyBudgetUsd' | 'timeoutMs',
    id: string,
    label: string,
    step: number,
    inputMode: 'numeric' | 'decimal',
    description?: string,
    emptyValue?: number,
  ) => (
    <RhfNumber
      key={name}
      control={rhf.control}
      name={name}
      id={id}
      label={label}
      description={description}
      step={step}
      inputMode={inputMode}
      orientation="horizontal"
      emptyValue={emptyValue}
      disabled={disabled}
      inputClassName="w-40"
      className="gap-3"
    />
  );

  return (
    <EditorSection id="limits" title="运行限制">
      <FieldGroup className="gap-5">
        {isMainAgent ? (
          <Field data-disabled={pending} orientation="horizontal" className="gap-3">
            <FieldContent>
              <FieldLabel htmlFor="agent-runtime-environment">运行环境</FieldLabel>
            </FieldContent>
            <SelectInput
              id="agent-runtime-environment"
              disabled={
                pending ||
                !canUpdateConfig ||
                catalogs.runtimeState.isPending ||
                catalogs.runtimeState.isError
              }
              value={runtimeVal}
              options={catalogs.runtimeEnvironmentItems}
              triggerClassName="w-64"
              onValueChange={(next) =>
                next !== runtimeVal && runtimeField.onChange(next === 'default' ? null : next)
              }
            />
          </Field>
        ) : null}
        {isMainAgent && catalogs.runtimeState.isError ? (
          <ErrorState
            error={catalogs.runtimeState.error}
            onRetry={() => void catalogs.runtimeState.refetch()}
          />
        ) : null}
        {numField('maxTurns', 'agent-turns', '最大轮次', 1, 'numeric', undefined, Number.NaN)}
        {numField(
          'maxBudgetUsd',
          'agent-budget',
          '单次运行预算上限 (USD)',
          0.01,
          'decimal',
          undefined,
          Number.NaN,
        )}
        {isMainAgent ? (
          <>
            {numField(
              'monthlyBudgetUsd',
              'agent-monthly-budget',
              '月度预算上限 (USD)',
              0.01,
              'decimal',
              '留空表示不限。',
            )}
            <Field
              data-disabled={disabled}
              orientation="horizontal"
              className="gap-3"
              data-invalid={Boolean(alertError)}
            >
              <FieldContent>
                <FieldLabel htmlFor="agent-budget-alert">预算告警阈值 (%)</FieldLabel>
                <FieldDescription id="agent-budget-alert-hint">
                  达到上限的该百分比时提醒（0.1–100）。
                </FieldDescription>
                <FieldError id="agent-budget-alert-error">{alertError}</FieldError>
              </FieldContent>
              <NumberField
                name={alertField.field.name}
                id="agent-budget-alert"
                controlRef={alertField.field.ref}
                value={
                  alertRaw !== null && Number.isFinite(alertRaw)
                    ? Number((alertRaw * 100).toPrecision(12))
                    : null
                }
                onValueChange={(next) =>
                  alertField.field.onChange(next === null ? Number.NaN : next / 100)
                }
                step={0.1}
                inputMode="decimal"
                onBlur={alertField.field.onBlur}
                disabled={disabled}
                aria-invalid={Boolean(alertError)}
                className="w-40"
              />
            </Field>
          </>
        ) : null}
        {numField(
          'timeoutMs',
          'agent-timeout',
          '独立运行超时 (毫秒)',
          1000,
          'numeric',
          isMainAgent ? undefined : '被委派时使用主运行总超时。',
          Number.NaN,
        )}
        <RhfSelect
          control={rhf.control}
          name="uiFormat"
          id="agent-ui-format"
          label="回复格式"
          orientation="horizontal"
          options={UI_FORMAT_OPTIONS}
          triggerClassName="w-48"
          disabled={disabled}
          className="gap-3"
        />
      </FieldGroup>
    </EditorSection>
  );
}
