import type {
  IntegrationScope,
  WebhookDirection,
  WebhookEndpoint,
  WebhookEventType,
} from '@agentport/shared';
import type { ReactNode } from 'react';
import { type Control, Controller, type FieldPath, type FieldValues } from 'react-hook-form';
import { CopyButton } from '../../components/copy-button.js';
import type { StatusMapEntry } from '../../components/list-scaffold.js';
import { RequiredMark } from '../../components/required-mark.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { cn } from '../../lib/cn.js';

export const SCOPE_OPTIONS: readonly { value: IntegrationScope; label: string }[] = [
  { value: 'runs.create', label: '触发运行' },
  { value: 'runs.read', label: '读取运行' },
];

export const DIRECTION_OPTIONS: readonly { value: WebhookDirection; label: string }[] = [
  { value: 'inbound', label: '入站' },
  { value: 'outbound', label: '出站' },
];

export const EVENT_OPTIONS: readonly { value: WebhookEventType; label: string }[] = [
  { value: 'run.completed', label: '运行完成' },
  { value: 'run.failed', label: '运行失败' },
  { value: 'approval.requested', label: '请求审批' },
  { value: 'budget.alert', label: '预算告警' },
];

export const SCOPE_LABEL = Object.fromEntries(
  SCOPE_OPTIONS.map((o) => [o.value, o.label]),
) as Record<IntegrationScope, string>;
export const EVENT_LABEL = Object.fromEntries(
  EVENT_OPTIONS.map((o) => [o.value, o.label]),
) as Record<WebhookEventType, string>;
export const DIRECTION_LABEL = Object.fromEntries(
  DIRECTION_OPTIONS.map((o) => [o.value, o.label]),
) as Record<WebhookDirection, string>;

export const ENABLED_STATUS_MAP: Record<'enabled' | 'disabled', StatusMapEntry> = {
  enabled: { label: '已启用', tone: 'success' },
  disabled: { label: '已停用', tone: 'default' },
};

export function inboundWebhookPath(id: string) {
  return `/api/webhooks/inbound/${id}`;
}

export function inboundWebhookUrl(id: string) {
  const path = inboundWebhookPath(id);
  return typeof window === 'undefined' ? path : `${window.location.origin}${path}`;
}

export function endpointEventsLabel(endpoint: WebhookEndpoint) {
  return endpoint.direction === 'inbound'
    ? '触发运行'
    : endpoint.events.map((e) => EVENT_LABEL[e]).join('、') || '—';
}

export function DetailList({
  rows,
  labelWidth = '88px',
}: {
  rows: readonly { label: string; value: ReactNode; className?: string }[];
  labelWidth?: '88px' | '148px' | '152px';
}) {
  const gridCls =
    labelWidth === '152px'
      ? 'grid-cols-[152px_minmax(0,1fr)]'
      : labelWidth === '148px'
        ? 'grid-cols-[148px_minmax(0,1fr)]'
        : 'grid-cols-[88px_minmax(0,1fr)]';
  return (
    <dl className={`grid ${gridCls} items-baseline gap-x-4 gap-y-2.5 text-xs`}>
      {rows.map((row) => (
        <div key={row.label} className="contents">
          <dt
            className={
              row.className ? `text-muted-foreground ${row.className}` : 'text-muted-foreground'
            }
          >
            {row.label}
          </dt>
          <dd className="min-w-0 text-fg">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function CopyInputField({
  id,
  label,
  value,
  copyLabel,
  description,
  secret = false,
}: {
  id: string;
  label: string;
  value: string;
  copyLabel: string;
  description?: string;
  secret?: boolean;
}) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          readOnly
          autoComplete="off"
          {...(secret ? { 'data-agent-secret': '' } : {})}
          className="font-mono"
          value={value}
          onFocus={(e) => e.currentTarget.select()}
        />
        <CopyButton value={value} label={copyLabel} showLabel />
      </div>
      {description ? <FieldDescription>{description}</FieldDescription> : null}
    </Field>
  );
}

export function CheckboxGroupField<TForm extends FieldValues, TOption extends string>({
  control,
  name,
  idPrefix,
  legend,
  options,
  disabled,
  error,
  errorId,
}: {
  control: Control<TForm>;
  name: FieldPath<TForm>;
  idPrefix: string;
  legend: string;
  options: readonly { value: TOption; label: string }[];
  disabled: boolean;
  error?: string | undefined;
  errorId: string;
}) {
  return (
    <FieldSet className="gap-2" disabled={disabled}>
      <FieldLegend variant="label" inline tone={error ? 'danger' : 'default'} className="mb-2">
        {legend} <RequiredMark />
      </FieldLegend>
      <Controller
        control={control}
        name={name}
        render={({ field }) => {
          const selected = (field.value as readonly TOption[] | undefined) ?? [];
          return (
            <div className="flex flex-col gap-2">
              {options.map((option, index) => (
                <label
                  key={option.value}
                  htmlFor={`${idPrefix}-${option.value}`}
                  className="flex items-center gap-2 text-sm text-fg"
                >
                  <Checkbox
                    id={`${idPrefix}-${option.value}`}
                    ref={index === 0 ? field.ref : undefined}
                    checked={selected.includes(option.value)}
                    disabled={disabled}
                    onBlur={field.onBlur}
                    aria-invalid={Boolean(error)}
                    aria-describedby={error ? errorId : undefined}
                    onCheckedChange={(checked) =>
                      field.onChange(
                        checked
                          ? [...selected, option.value]
                          : selected.filter((v) => v !== option.value),
                      )
                    }
                  />
                  {option.label}
                  <span className="font-mono text-xs text-muted-foreground">{option.value}</span>
                </label>
              ))}
            </div>
          );
        }}
      />
      <FieldError id={errorId}>{error}</FieldError>
    </FieldSet>
  );
}

export function CopyableValue({
  value,
  copyLabel,
  className,
}: {
  value: string;
  copyLabel: string;
  className?: string;
}) {
  return (
    <span className="flex min-w-0 items-start justify-between gap-2">
      <span className={cn('min-w-0 [overflow-wrap:anywhere] font-mono text-fg', className)}>
        {value}
      </span>
      <CopyButton value={value} label={copyLabel} className="-my-1 -mr-1.5 shrink-0" />
    </span>
  );
}

export function WebhookTargetView({
  endpoint,
  align = 'start',
}: {
  endpoint: WebhookEndpoint;
  align?: 'start' | 'end';
}) {
  const inboundUrl = endpoint.direction === 'inbound' ? inboundWebhookUrl(endpoint.id) : null;
  if (inboundUrl) {
    const agentLabel = endpoint.agentName ?? endpoint.agentId ?? '—';
    return (
      <div
        className={cn(
          'flex min-w-0',
          align === 'end' ? 'flex-col items-end gap-1' : 'items-center gap-1.5',
        )}
      >
        {align === 'end' ? (
          <>
            <span className="break-words">{agentLabel}</span>
            <span className="inline-flex max-w-full items-center gap-1">
              <code
                className="min-w-0 truncate font-mono text-xs text-muted-foreground"
                title={inboundUrl}
              >
                {inboundWebhookPath(endpoint.id)}
              </code>
              <CopyButton
                value={inboundUrl}
                label={`复制入站 URL ${endpoint.name}`}
                className="-my-1 -mr-1.5 shrink-0"
              />
            </span>
          </>
        ) : (
          <>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="block truncate text-fg" title={agentLabel}>
                {agentLabel}
              </span>
              <code
                className="block truncate font-mono text-xs text-muted-foreground"
                title={inboundUrl}
              >
                POST {inboundWebhookPath(endpoint.id)}
              </code>
            </div>
            <CopyButton
              value={inboundUrl}
              label={`复制入站 URL ${endpoint.name}`}
              className="shrink-0"
            />
          </>
        )}
      </div>
    );
  }
  if (!endpoint.url) return <>{'—'}</>;
  return (
    <span
      className={cn(
        'inline-flex max-w-full items-center gap-1',
        align === 'end' ? 'justify-end' : 'min-w-0',
      )}
    >
      <code
        className={cn(
          'min-w-0 truncate font-mono text-xs',
          align === 'end' ? 'text-fg' : 'flex-1 text-muted-foreground',
        )}
        title={endpoint.url}
      >
        {endpoint.url}
      </code>
      <CopyButton
        value={endpoint.url}
        label={`复制目标 URL ${endpoint.name}`}
        className={cn('shrink-0', align === 'end' && '-my-1 -mr-1.5')}
      />
    </span>
  );
}
