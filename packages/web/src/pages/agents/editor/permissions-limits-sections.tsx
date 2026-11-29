import { type Agent, type AgentInput, permissionModeSchema } from '@agentport/shared';
import type { ReactNode } from 'react';
import { type Control, type UseFormReturn, useController } from 'react-hook-form';
import { FormField, NumberField, SelectInput } from '../../../components/form-fields.js';
import { ErrorState } from '../../../components/states.js';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '../../../components/ui/field.js';
import { Textarea } from '../../../components/ui/textarea.js';
import type { AgentDraft } from '../shared.js';
import { BuiltinToolsPicker } from './builtin-tools-picker.js';
import { EditorSection } from './identity-behavior-sections.js';
import type { AgentCatalogs } from './use-agent-catalogs.js';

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

function HorizontalField({
  id,
  label,
  description,
  error,
  disabled,
  children,
}: {
  id: string;
  label: string;
  description?: string | undefined;
  error?: string | undefined;
  disabled: boolean;
  children: ReactNode;
}) {
  return (
    <Field
      data-disabled={disabled}
      orientation="horizontal"
      className="gap-3"
      data-invalid={Boolean(error)}
    >
      <FieldContent>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {description ? <FieldDescription id={`${id}-hint`}>{description}</FieldDescription> : null}
        <FieldError id={`${id}-error`}>{error}</FieldError>
      </FieldContent>
      {children}
    </Field>
  );
}

function LimitNumberRow({
  control,
  name,
  id,
  label,
  description,
  step,
  inputMode,
  disabled,
  error,
  nullable = false,
  scale = 1,
}: {
  control: Control<AgentDraft, unknown, AgentDraft>;
  name: 'maxTurns' | 'maxBudgetUsd' | 'monthlyBudgetUsd' | 'budgetAlertRatio' | 'timeoutMs';
  id: string;
  label: string;
  description?: string | undefined;
  step: number;
  inputMode: 'numeric' | 'decimal';
  disabled: boolean;
  error?: string | undefined;
  nullable?: boolean;
  scale?: number;
}) {
  const { field } = useController({ control, name });
  const raw = field.value;
  const displayValue =
    raw !== null && Number.isFinite(raw)
      ? scale === 1
        ? raw
        : Number((raw * scale).toPrecision(12))
      : null;

  return (
    <HorizontalField
      id={id}
      label={label}
      description={description}
      error={error}
      disabled={disabled}
    >
      <NumberField
        name={field.name}
        id={id}
        controlRef={field.ref}
        value={displayValue}
        onValueChange={(next) => {
          if (nullable) field.onChange(next);
          else field.onChange(next === null ? Number.NaN : next / scale);
        }}
        step={step}
        inputMode={inputMode}
        onBlur={field.onBlur}
        disabled={disabled}
        aria-invalid={Boolean(error)}
        className="w-40"
      />
    </HorizontalField>
  );
}

export function PermissionsSection({
  isSubAgent,
  rhf,
  disabled,
  onUpdateTools,
}: {
  isSubAgent: boolean;
  rhf: UseFormReturn<AgentDraft, unknown, AgentDraft>;
  disabled: boolean;
  onUpdateTools: (allowedTools: string, disallowedTools: string[]) => void;
}) {
  const errors = rhf.formState.errors;
  const permissionModeField = useController({ control: rhf.control, name: 'permissionMode' }).field;
  const allowedInvalid = Boolean(errors.allowedTools);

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
        <HorizontalField
          id="agent-perm"
          label="权限模式"
          description="default 支持原生澄清问答，dontAsk 拒绝原生提问；其他未预批准的工具请求会被拒绝。连接器工具仍可能触发服务端审批。"
          disabled={disabled}
        >
          <SelectInput
            id="agent-perm"
            disabled={disabled}
            value={permissionModeField.value}
            options={PERMISSION_OPTIONS}
            triggerClassName="w-64"
            onValueChange={(next) =>
              permissionModeField.onChange(next as AgentInput['permissionMode'])
            }
          />
        </HorizontalField>
        <FormField
          label="自定义允许的工具"
          htmlFor="agent-allowed-tools"
          disabled={disabled}
          error={errors.allowedTools?.message}
          description={
            allowedInvalid
              ? undefined
              : '每行一个额外允许的工具名或模式，如 mcp__crm__*；不会限制已绑定连接器的工具。'
          }
          className="gap-1.5"
        >
          <Textarea
            {...rhf.register('allowedTools')}
            disabled={disabled}
            id="agent-allowed-tools"
            rows={3}
            className="font-mono leading-relaxed"
            placeholder={'mcp__jsonplaceholder__get_user\nmcp__crm__*'}
            aria-invalid={allowedInvalid}
          />
        </FormField>
      </FieldGroup>

      <BuiltinToolsPicker
        control={rhf.control}
        isSubAgent={isSubAgent}
        disabled={disabled}
        onUpdateTools={onUpdateTools}
      />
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
  rhf: UseFormReturn<AgentDraft, unknown, AgentDraft>;
  disabled: boolean;
  pending: boolean;
  canUpdateConfig: boolean;
  catalogs: AgentCatalogs;
}) {
  const errors = rhf.formState.errors;
  const runtimeEnvironmentField = useController({
    control: rhf.control,
    name: 'runtimeEnvironmentId',
  }).field;
  const uiFormatField = useController({ control: rhf.control, name: 'uiFormat' }).field;
  const isMainAgent = agent.parentId === null;
  const defaultEnvironment = catalogs.runtimeCatalog.find((env) => env.isDefault);
  const runtimeEnvironmentValue =
    runtimeEnvironmentField.value === null ||
    runtimeEnvironmentField.value === defaultEnvironment?.id
      ? 'default'
      : runtimeEnvironmentField.value;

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
              value={runtimeEnvironmentValue}
              options={catalogs.runtimeEnvironmentItems}
              triggerClassName="w-64"
              onValueChange={(next) => {
                if (next !== runtimeEnvironmentValue)
                  runtimeEnvironmentField.onChange(next === 'default' ? null : next);
              }}
            />
          </Field>
        ) : null}
        {isMainAgent && catalogs.runtimeState.isError ? (
          <ErrorState
            error={catalogs.runtimeState.error}
            onRetry={() => void catalogs.runtimeState.refetch()}
          />
        ) : null}
        <LimitNumberRow
          control={rhf.control}
          name="maxTurns"
          id="agent-turns"
          label="最大轮次"
          step={1}
          inputMode="numeric"
          disabled={disabled}
          error={errors.maxTurns?.message}
        />
        <LimitNumberRow
          control={rhf.control}
          name="maxBudgetUsd"
          id="agent-budget"
          label="单次运行预算上限 (USD)"
          step={0.01}
          inputMode="decimal"
          disabled={disabled}
          error={errors.maxBudgetUsd?.message}
        />
        {isMainAgent ? (
          <>
            <LimitNumberRow
              control={rhf.control}
              name="monthlyBudgetUsd"
              id="agent-monthly-budget"
              label="月度预算上限 (USD)"
              description="留空表示不限。"
              step={0.01}
              inputMode="decimal"
              nullable
              disabled={disabled}
              error={errors.monthlyBudgetUsd?.message}
            />
            <LimitNumberRow
              control={rhf.control}
              name="budgetAlertRatio"
              id="agent-budget-alert"
              label="预算告警阈值 (%)"
              description="达到上限的该百分比时提醒（0.1–100）。"
              step={0.1}
              inputMode="decimal"
              scale={100}
              disabled={disabled}
              error={errors.budgetAlertRatio?.message}
            />
          </>
        ) : null}
        <LimitNumberRow
          control={rhf.control}
          name="timeoutMs"
          id="agent-timeout"
          label="独立运行超时 (毫秒)"
          description={isMainAgent ? undefined : '被委派时使用主运行总超时。'}
          step={1000}
          inputMode="numeric"
          disabled={disabled}
          error={errors.timeoutMs?.message}
        />
        <FormField
          label="回复格式"
          htmlFor="agent-ui-format"
          disabled={disabled}
          orientation="horizontal"
          className="gap-3"
        >
          <SelectInput
            id="agent-ui-format"
            disabled={disabled}
            value={uiFormatField.value}
            options={UI_FORMAT_OPTIONS}
            triggerClassName="w-48"
            onValueChange={(value) => uiFormatField.onChange(value as AgentInput['uiFormat'])}
          />
        </FormField>
      </FieldGroup>
    </EditorSection>
  );
}
