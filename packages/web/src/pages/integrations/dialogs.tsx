import {
  type ApiTokenCreateResult,
  apiTokenCreateInputSchema,
  type IntegrationScope,
  type WebhookDirection,
  type WebhookEndpoint,
  type WebhookEndpointCreateResult,
  type WebhookEventType,
  webhookEndpointCreateInputSchema,
} from '@agentport/shared';
import { type ReactNode, useState } from 'react';
import { type Control, Controller, type FieldPath, type FieldValues } from 'react-hook-form';
import { z } from 'zod';
import { CopyButton } from '../../components/copy-button.js';
import {
  FormDialog,
  FormField,
  RhfInput,
  RhfSelect,
  SelectInput,
} from '../../components/form-fields.js';
import type { StatusMapEntry } from '../../components/list-scaffold.js';
import { PageToolbar } from '../../components/page.js';
import { RequiredMark } from '../../components/required-mark.js';
import { SearchInput } from '../../components/search-input.js';
import { ActiveFilterChips, type EmptyFilterChip } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { createDateInputController, DateInput } from '../../components/ui/date-input.js';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { useAgents, useCreateApiToken, useCreateWebhookEndpoint } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const SCOPE_OPTIONS: readonly { value: IntegrationScope; label: string }[] = [
  { value: 'runs.create', label: '触发运行' },
  { value: 'runs.read', label: '读取运行' },
];
const DIRECTION_OPTIONS: readonly { value: WebhookDirection; label: string }[] = [
  { value: 'inbound', label: '入站' },
  { value: 'outbound', label: '出站' },
];
const EVENT_OPTIONS: readonly { value: WebhookEventType; label: string }[] = [
  { value: 'run.completed', label: '运行完成' },
  { value: 'run.failed', label: '运行失败' },
  { value: 'approval.requested', label: '请求审批' },
  { value: 'budget.alert', label: '预算告警' },
];

const toMap = <K extends string>(opts: readonly { value: K; label: string }[]) =>
  Object.fromEntries(opts.map((o) => [o.value, o.label])) as Record<K, string>;

export const SCOPE_LABEL = toMap(SCOPE_OPTIONS);
export const DIRECTION_LABEL = toMap(DIRECTION_OPTIONS);
export const EVENT_LABEL = toMap(EVENT_OPTIONS);
export const ENABLED_STATUS_MAP: Record<'enabled' | 'disabled', StatusMapEntry> = {
  enabled: { label: '已启用', tone: 'success' },
  disabled: { label: '已停用', tone: 'default' },
};

export const inboundWebhookPath = (id: string) => `/api/webhooks/inbound/${id}`;
export const inboundWebhookUrl = (id: string) =>
  typeof window === 'undefined'
    ? inboundWebhookPath(id)
    : `${window.location.origin}${inboundWebhookPath(id)}`;
export const endpointEventsLabel = (e: WebhookEndpoint) =>
  e.direction === 'inbound' ? '触发运行' : e.events.map((ev) => EVENT_LABEL[ev]).join('、') || '—';

export function CopyableValue({ value, copyLabel }: { value: string; copyLabel: string }) {
  return (
    <span className="inline-flex min-w-0 items-center justify-end gap-1.5">
      <span className="min-w-0 [overflow-wrap:anywhere] font-mono text-fg">{value}</span>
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
  const isEnd = align === 'end';
  const inbound = endpoint.direction === 'inbound';
  const copyValue = inbound ? inboundWebhookUrl(endpoint.id) : endpoint.url;
  if (!copyValue) return <>{'—'}</>;
  return (
    <div
      className={cn(
        'flex min-w-0',
        inbound && isEnd ? 'flex-col items-end gap-1' : 'items-center gap-1.5',
        !inbound && isEnd && 'justify-end',
      )}
    >
      {inbound ? (
        <span
          className={cn(isEnd ? 'break-words' : 'truncate text-fg')}
          title={endpoint.agentName ?? endpoint.agentId ?? undefined}
        >
          {endpoint.agentName ?? endpoint.agentId ?? '—'}
        </span>
      ) : null}
      <span className="inline-flex min-w-0 max-w-full items-center gap-1">
        <code
          className={cn(
            'min-w-0 truncate font-mono text-xs',
            !inbound && isEnd ? 'text-fg' : 'text-muted-foreground',
          )}
          title={copyValue}
        >
          {inbound ? `${isEnd ? '' : 'POST '}${inboundWebhookPath(endpoint.id)}` : copyValue}
        </code>
        <CopyButton
          value={copyValue}
          label={`复制${inbound ? '入站' : '目标'} URL ${endpoint.name}`}
          className={cn('shrink-0', isEnd && '-my-1 -mr-1.5')}
        />
      </span>
    </div>
  );
}

export function SectionToolbar({
  searchLabel,
  searchPlaceholder,
  query,
  onQueryChange,
  filters,
  isPending,
  isError,
  isFiltered,
  isFilteredEmpty,
  filteredCount,
  totalCount,
  fullyLoaded,
  unit,
  view,
  onChangeView,
  activeFilters,
  onClearFilters,
}: {
  searchLabel: string;
  searchPlaceholder: string;
  query: string;
  onQueryChange: (next: string) => void;
  filters: ReactNode;
  isPending: boolean;
  isError: boolean;
  isFiltered: boolean;
  isFilteredEmpty: boolean;
  filteredCount: number;
  totalCount: number;
  fullyLoaded: boolean;
  unit: string;
  view: ListView;
  onChangeView: (next: ListView) => void;
  activeFilters: EmptyFilterChip[];
  onClearFilters: () => void;
}) {
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-3">
      <PageToolbar>
        <SearchInput
          label={searchLabel}
          placeholder={searchPlaceholder}
          value={query}
          onChange={onQueryChange}
          className="w-56 min-w-0"
        />
        {filters}
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
          <span role="status" className="text-xs text-muted-foreground">
            {isPending
              ? '加载中…'
              : isError
                ? '数量不可用'
                : isFiltered
                  ? `显示 ${filteredCount} / ${totalCount}${fullyLoaded ? '' : '+'} ${unit}`
                  : `${fullyLoaded ? '共' : '已加载'} ${totalCount} ${unit}`}
          </span>
          <ViewToggle value={view} onChange={onChangeView} />
        </div>
      </PageToolbar>
      {!isFilteredEmpty && activeFilters.length > 0 ? (
        <ActiveFilterChips filters={activeFilters} onClearAll={onClearFilters} />
      ) : null}
    </div>
  );
}

function CopyInputField({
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

function CheckboxGroupField<TForm extends FieldValues, TOption extends string>({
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

const tokenFormSchema = z.object({
  name: apiTokenCreateInputSchema.shape.name,
  scopes: apiTokenCreateInputSchema.shape.scopes,
  expiresAt: z
    .string()
    .optional()
    .refine((v) => !v || !Number.isNaN(Date.parse(v)), '请输入合法的日期时间'),
});

export function ApiTokenDialog({ onClose }: { onClose: () => void }) {
  const create = useCreateApiToken();
  const { control, handleSubmit, formState } = useZodForm(tokenFormSchema, {
    defaultValues: { name: '', scopes: [], expiresAt: '' },
  });
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ApiTokenCreateResult | null>(null);
  const [expiresController] = useState(createDateInputController);
  const pending = create.isPending && !created;

  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      try {
        setCreated(
          await create.mutateAsync({
            name: values.name,
            scopes: values.scopes,
            ...(values.expiresAt ? { expiresAt: new Date(values.expiresAt).toISOString() } : {}),
          }),
        );
        create.reset();
        toastSuccess('令牌已创建');
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    () => setError(null),
  );

  return (
    <FormDialog
      onClose={onClose}
      title={created ? '复制令牌' : '新建令牌'}
      description={
        created ? '令牌只显示一次，关闭后无法再次查看。' : '令牌用于外部系统调用开放 API。'
      }
      size="md"
      isDirty={!created && formState.isDirty}
      isSubmitting={pending}
      {...(created
        ? {
            footer: (c) => (
              <div className="flex justify-end">
                <Button onClick={c.finish}>完成</Button>
              </div>
            ),
          }
        : { onSubmit: submit })}
      submitLabel="新建令牌"
      submittingLabel="正在创建…"
      error={error}
    >
      <FieldGroup className="gap-5">
        {created ? (
          <CopyInputField
            id="api-token-value"
            label="令牌"
            value={created.token}
            copyLabel="复制令牌"
            secret
          />
        ) : (
          <>
            <RhfInput
              control={control}
              name="name"
              id="api-token-name"
              label="名称"
              required
              autoComplete="off"
              disabled={pending}
            />
            <CheckboxGroupField
              control={control}
              name="scopes"
              idPrefix="api-token-scope"
              legend="权限范围"
              options={SCOPE_OPTIONS}
              disabled={pending}
              error={formState.errors.scopes?.message}
              errorId="api-token-scopes-error"
            />
            <FormField
              label="过期时间"
              htmlFor="api-token-expires"
              disabled={pending}
              description="留空表示永不过期。"
              error={formState.errors.expiresAt?.message}
              errorId="api-token-expires-error"
            >
              <Controller
                control={control}
                name="expiresAt"
                render={({ field }) => (
                  <DateInput
                    controller={expiresController}
                    ref={(node) =>
                      field.ref(node ? { focus: () => expiresController.focus() } : null)
                    }
                    id="api-token-expires"
                    granularity="minute"
                    hourCycle={24}
                    value={field.value || null}
                    onValueChange={(next) => field.onChange(next ?? '')}
                    onBlur={(e) => {
                      if (
                        !(
                          e.relatedTarget instanceof Node &&
                          e.currentTarget.contains(e.relatedTarget)
                        )
                      )
                        field.onBlur();
                    }}
                    disabled={pending}
                    aria-invalid={Boolean(formState.errors.expiresAt)}
                    aria-describedby={
                      formState.errors.expiresAt ? 'api-token-expires-error' : undefined
                    }
                  />
                )}
              />
            </FormField>
          </>
        )}
      </FieldGroup>
    </FormDialog>
  );
}

export function WebhookDialog({ onClose }: { onClose: () => void }) {
  const create = useCreateWebhookEndpoint();
  const agents = useAgents();
  const { control, handleSubmit, setValue, watch, formState } = useZodForm(
    webhookEndpointCreateInputSchema,
    {
      defaultValues: {
        name: '',
        direction: 'inbound',
        agentId: undefined,
        url: undefined,
        events: [],
      },
    },
  );
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<WebhookEndpointCreateResult | null>(null);
  const pending = create.isPending && !created;
  const direction = watch('direction');

  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      try {
        setCreated(
          await create.mutateAsync(
            values.direction === 'inbound'
              ? {
                  name: values.name,
                  direction: 'inbound',
                  ...(values.agentId ? { agentId: values.agentId } : {}),
                }
              : {
                  name: values.name,
                  direction: 'outbound',
                  ...(values.url ? { url: values.url } : {}),
                  events: values.events ?? [],
                },
          ),
        );
        create.reset();
        toastSuccess('端点已创建');
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    () => setError(null),
  );

  return (
    <FormDialog
      onClose={onClose}
      title={created ? '复制签名密钥' : '新建 Webhook'}
      description={
        created
          ? '密钥只显示一次，关闭后无法再次查看。'
          : '入站端点接收外部触发，出站端点推送运行事件。'
      }
      size="md"
      isDirty={!created && formState.isDirty}
      isSubmitting={pending}
      {...(created
        ? {
            footer: (c) => (
              <div className="flex justify-end">
                <Button onClick={c.finish}>完成</Button>
              </div>
            ),
          }
        : { onSubmit: submit })}
      submitLabel="新建 Webhook"
      submittingLabel="正在创建…"
      error={error}
    >
      <FieldGroup className="gap-5">
        {created ? (
          <>
            {created.direction === 'inbound' ? (
              <CopyInputField
                id="webhook-inbound-url"
                label="入站 URL"
                value={inboundWebhookUrl(created.id)}
                copyLabel="复制 URL"
              />
            ) : null}
            <CopyInputField
              id="webhook-secret-value"
              label="签名密钥"
              value={created.secret}
              copyLabel="复制密钥"
              description="入站验签与出站签名都使用这把密钥。"
              secret
            />
          </>
        ) : (
          <>
            <RhfInput
              control={control}
              name="name"
              id="webhook-name"
              label="名称"
              required
              autoComplete="off"
              disabled={pending}
            />
            <FormField label="方向" htmlFor="webhook-direction" disabled={pending}>
              <Controller
                control={control}
                name="direction"
                render={({ field }) => (
                  <SelectInput
                    id="webhook-direction"
                    value={field.value}
                    options={DIRECTION_OPTIONS}
                    disabled={pending}
                    triggerRef={field.ref}
                    onBlur={field.onBlur}
                    onValueChange={(next) => {
                      if (next !== 'inbound' && next !== 'outbound') return;
                      field.onChange(next);
                      setValue('agentId', undefined, { shouldDirty: true });
                      setValue('url', undefined, { shouldDirty: true });
                      setValue('events', [], { shouldDirty: true });
                    }}
                  />
                )}
              />
            </FormField>
            {direction === 'inbound' ? (
              <div className="flex flex-col gap-1">
                <RhfSelect
                  control={control}
                  name="agentId"
                  id="webhook-agent"
                  label="专家"
                  required
                  options={(agents.data ?? []).map((a) => ({ value: a.id, label: a.name }))}
                  placeholder={agents.isPending ? '加载中…' : '选择专家'}
                  emptyLabel={agents.isPending ? '加载中…' : '没有可选专家'}
                  disabled={pending || agents.isPending}
                />
                {agents.isError ? <FieldError>{errorMessage(agents.error)}</FieldError> : null}
              </div>
            ) : (
              <>
                <RhfInput
                  control={control}
                  name="url"
                  id="webhook-url"
                  label="目标 URL"
                  type="url"
                  required
                  placeholder="https://example.com/hooks/runs"
                  autoComplete="off"
                  disabled={pending}
                />
                <CheckboxGroupField
                  control={control}
                  name="events"
                  idPrefix="webhook-event"
                  legend="订阅事件"
                  options={EVENT_OPTIONS}
                  disabled={pending}
                  error={formState.errors.events?.message}
                  errorId="webhook-events-error"
                />
              </>
            )}
          </>
        )}
      </FieldGroup>
    </FormDialog>
  );
}
