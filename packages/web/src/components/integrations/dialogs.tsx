import {
  type ApiToken,
  apiTokenCreateInputSchema,
  type WebhookEndpoint,
  webhookEndpointCreateInputSchema,
} from '@agentport/shared';
import { useEffect, useRef, useState } from 'react';
import { type Control, type FieldPath, type FieldValues, type UseFormReturn, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { errorMessage } from '../../lib/api.js';
import { formatDateTime } from '../../lib/format.js';
import * as q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { FormField, SelectField } from '../form-dialog.js';
import { StatusBadge } from '../status-badge.js';
import * as CB from '../ui/combobox.js';
import { createDateInputController, DateInput } from '../ui/date-input.js';
import * as F from '../ui/field.js';
import * as NI from '../ui/number-input.js';
import {
  CheckboxGroupField,
  DIR_OPTS,
  inUrl,
  SCOPE_OPTS,
  SecretField,
  SecretFormDialog,
  SUBSCRIBE_EVENT_OPTS,
} from './shared.js';

const tokenSchema = z.object({
  name: apiTokenCreateInputSchema.shape.name,
  scopes: apiTokenCreateInputSchema.shape.scopes,
  allowedAgentIds: z.array(z.string().min(1)).max(100),
  allowedKnowledgeBaseIds: z.array(z.string().min(1)).max(100),
  maxConcurrentRuns: z.number().int().min(1).max(100).nullable(),
  expiresAt: z.string().refine((v) => !v || !Number.isNaN(Date.parse(v)), '请输入合法的日期时间'),
});
const rotateSchema = z.object({ gracePeriodHours: z.number().int().min(0).max(168) });

export type RotateTarget = { kind: 'token'; item: ApiToken } | { kind: 'webhook'; item: WebhookEndpoint };
type AgentOpt = { id: string; label: string; hint: string | undefined };

const NumberStepperField = <T extends FieldValues>(p: {
  control: Control<T>;
  name: FieldPath<T>;
  label: string;
  description?: string;
  required?: boolean;
  disabled: boolean;
  min: number;
  max: number;
  nullable?: boolean;
  placeholder?: string;
}) => (
  <FormField
    control={p.control}
    name={p.name}
    label={p.label}
    description={p.description}
    required={p.required}
    disabled={p.disabled}
  >
    {(field, { id, invalid, describedBy }) => (
      <NI.NumberInput
        name={field.name}
        min={p.min}
        max={p.max}
        step={1}
        value={typeof field.value === 'number' && Number.isFinite(field.value) ? field.value : null}
        onValueChange={(next) => field.onChange(p.nullable ? next : (next ?? Number.NaN))}
        disabled={p.disabled}
      >
        <NI.NumberInputGroup>
          <NI.NumberInputDecrement />
          <NI.NumberInputControl
            id={id}
            ref={field.ref}
            inputMode="numeric"
            placeholder={p.placeholder}
            onBlur={field.onBlur}
            aria-invalid={invalid}
            aria-describedby={describedBy}
          />
          <NI.NumberInputIncrement />
        </NI.NumberInputGroup>
      </NI.NumberInput>
    )}
  </FormField>
);

function ResourceMultiSelect(p: {
  id: string;
  value: string[];
  onChange: (next: string[]) => void;
  onBlur: () => void;
  options: readonly AgentOpt[];
  loading: boolean;
  disabled: boolean;
  invalid: boolean;
  describedBy: string | undefined;
  ariaLabel: string;
  placeholder: string;
  emptyText: string;
}) {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  return (
    <CB.Combobox disabled={p.disabled} multiple value={p.value} onValueChange={p.onChange}>
      <CB.ComboboxChips aria-label={p.ariaLabel} data-disabled={p.disabled} ref={setAnchor}>
        {p.value
          .map((aid) => p.options.find((o) => o.id === aid))
          .filter((o): o is AgentOpt => Boolean(o))
          .map((o) => (
            <CB.ComboboxChip key={o.id} value={o.id} aria-label={o.label}>
              {o.label}
              <CB.ComboboxChipRemove aria-label={`移除 ${o.label}`} />
            </CB.ComboboxChip>
          ))}
        <CB.ComboboxInput
          id={p.id}
          placeholder={p.loading ? '加载中…' : p.placeholder}
          onBlur={p.onBlur}
          aria-invalid={p.invalid}
          aria-describedby={p.describedBy}
        />
      </CB.ComboboxChips>
      <CB.ComboboxContent anchor={anchor}>
        <CB.ComboboxEmpty>{p.loading ? '加载中…' : p.emptyText}</CB.ComboboxEmpty>
        <CB.ComboboxList>
          {p.options.map((o) => (
            <CB.ComboboxItem key={o.id} value={o.id} label={o.label} keywords={o.hint ? [o.hint] : []}>
              <span className="min-w-0 flex-1 truncate">{o.label}</span>
              {o.hint && <StatusBadge tone="mono">{o.hint}</StatusBadge>}
            </CB.ComboboxItem>
          ))}
        </CB.ComboboxList>
      </CB.ComboboxContent>
    </CB.Combobox>
  );
}

export function ApiTokenDialog({ onClose }: { onClose: () => void }) {
  const create = q.useCreateApiToken();
  const agents = q.useAgents();
  const kbs = q.useKnowledgeBases();
  const [dateCtrl] = useState(createDateInputController);
  const dateRootRef = useRef<HTMLDivElement | null>(null);
  const [dateDraft, setDateDraft] = useState(false);
  const agentOpts = (agents.data ?? []).map((a) => ({ id: a.id, label: a.name, hint: a.slug }));
  const kbOpts = (kbs.data ?? []).map((kb) => ({ id: kb.id, label: kb.name, hint: kb.slug }));
  const isPartial = (expiresAt: string) =>
    !expiresAt && Boolean(dateRootRef.current?.querySelector('input[data-type]:not([data-empty])'));
  const partialMsg = '请填写完整的过期时间，或清空全部日期时间段';

  return (
    <SecretFormDialog
      onClose={onClose}
      title="新建令牌"
      description="令牌用于外部系统调用开放 API。"
      doneTitle="复制令牌"
      doneDescription="令牌只显示一次，关闭后无法再次查看。"
      submitLabel="新建令牌"
      schema={tokenSchema}
      defaultValues={{
        name: '',
        scopes: [],
        allowedAgentIds: [],
        allowedKnowledgeBaseIds: [],
        maxConcurrentRuns: null,
        expiresAt: '',
      }}
      extraDirty={dateDraft}
      beforeSubmit={(form) => {
        if (!isPartial(form.getValues('expiresAt'))) return true;
        form.setError('expiresAt', { type: 'manual', message: partialMsg });
        return false;
      }}
      onInvalid={(form) => {
        if (isPartial(form.getValues('expiresAt'))) form.setError('expiresAt', { type: 'manual', message: partialMsg });
      }}
      onSubmit={async (v) => {
        const res = await create.mutateAsync({
          name: v.name,
          scopes: v.scopes,
          allowedAgentIds: v.allowedAgentIds.length > 0 ? v.allowedAgentIds : null,
          allowedKnowledgeBaseIds: v.allowedKnowledgeBaseIds.length > 0 ? v.allowedKnowledgeBaseIds : null,
          maxConcurrentRuns: v.maxConcurrentRuns,
          ...(v.expiresAt ? { expiresAt: new Date(v.expiresAt).toISOString() } : {}),
        });
        create.reset();
        toastSuccess('令牌已创建');
        return res;
      }}
      renderDone={(res) => (
        <SecretField id="api-token-value" label="令牌" value={res.token} copyLabel="复制令牌" secret />
      )}
    >
      {(form, pending) => {
        const syncDateDraft = () => {
          const partial = isPartial(form.getValues('expiresAt'));
          setDateDraft(partial);
          if (!partial) form.clearErrors('expiresAt');
          else if (form.formState.isSubmitted) form.setError('expiresAt', { type: 'manual', message: partialMsg });
        };
        return (
          <>
            <FormField control={form.control} name="name" label="名称" required disabled={pending} />
            <CheckboxGroupField
              control={form.control}
              name="scopes"
              label="权限范围"
              options={SCOPE_OPTS}
              disabled={pending}
              error={form.formState.errors.scopes?.message}
              prefix="api-token-scope"
            />
            <FormField
              control={form.control}
              name="allowedAgentIds"
              label="限定可调用专家"
              description="留空表示允许调用全部有权专家。"
              disabled={pending}
            >
              {(field, { id, invalid, describedBy }) => (
                <>
                  <ResourceMultiSelect
                    id={id}
                    value={field.value}
                    onChange={field.onChange}
                    onBlur={field.onBlur}
                    options={agentOpts}
                    loading={agents.isPending}
                    disabled={pending}
                    invalid={invalid}
                    describedBy={describedBy}
                    ariaLabel="已选专家"
                    placeholder="搜索并选择专家（留空不限）…"
                    emptyText="没有匹配的专家"
                  />
                  {agents.isError && <F.FieldError>{errorMessage(agents.error)}</F.FieldError>}
                </>
              )}
            </FormField>
            <FormField
              control={form.control}
              name="allowedKnowledgeBaseIds"
              label="限定可访问知识库"
              description="留空表示允许访问全部有权知识库（仅在授予知识库权限时生效）。"
              disabled={pending}
            >
              {(field, { id, invalid, describedBy }) => (
                <>
                  <ResourceMultiSelect
                    id={id}
                    value={field.value}
                    onChange={field.onChange}
                    onBlur={field.onBlur}
                    options={kbOpts}
                    loading={kbs.isPending}
                    disabled={pending}
                    invalid={invalid}
                    describedBy={describedBy}
                    ariaLabel="已选知识库"
                    placeholder="搜索并选择知识库（留空不限）…"
                    emptyText="没有匹配的知识库"
                  />
                  {kbs.isError && <F.FieldError>{errorMessage(kbs.error)}</F.FieldError>}
                </>
              )}
            </FormField>
            <NumberStepperField
              control={form.control}
              name="maxConcurrentRuns"
              label="并发运行上限"
              description="可选，1 到 100；留空表示不限制。"
              disabled={pending}
              min={1}
              max={100}
              nullable
              placeholder="不限"
            />
            <FormField
              control={form.control}
              name="expiresAt"
              label="过期时间"
              description="留空表示永不过期。"
              disabled={pending}
            >
              {(field, { id, invalid, describedBy }) => (
                <DateInput
                  controller={dateCtrl}
                  ref={(n) => {
                    dateRootRef.current = n;
                    field.ref(n ? { focus: () => dateCtrl.focus() } : null);
                  }}
                  id={id}
                  granularity="minute"
                  hourCycle={24}
                  value={field.value || null}
                  onValueChange={(next) => {
                    field.onChange(next ?? '');
                    queueMicrotask(syncDateDraft);
                  }}
                  onInputCapture={() => queueMicrotask(syncDateDraft)}
                  onKeyUpCapture={() => queueMicrotask(syncDateDraft)}
                  onBlur={(e) => {
                    if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) {
                      field.onBlur();
                      queueMicrotask(syncDateDraft);
                    }
                  }}
                  disabled={pending}
                  aria-invalid={invalid}
                  aria-describedby={describedBy}
                />
              )}
            </FormField>
          </>
        );
      }}
    </SecretFormDialog>
  );
}

type WebhookFormValues = z.input<typeof webhookEndpointCreateInputSchema>;
type WebhookFormOutput = z.output<typeof webhookEndpointCreateInputSchema>;

function WebhookFields({
  form,
  pending,
  agents,
}: {
  form: UseFormReturn<WebhookFormValues, unknown, WebhookFormOutput>;
  pending: boolean;
  agents: ReturnType<typeof q.useAgents>;
}) {
  const direction = useWatch({ control: form.control, name: 'direction' });
  const prevDir = useRef(direction);
  useEffect(() => {
    if (prevDir.current === direction) return;
    prevDir.current = direction;
    form.reset(
      { ...form.getValues(), agentId: undefined, url: undefined, events: [] },
      { keepDefaultValues: true, keepFieldsRef: true, keepTouched: true },
    );
  }, [direction, form]);
  const agentOpts = (agents.data ?? []).map((a) => ({ value: a.id, label: a.name }));
  return (
    <>
      <FormField control={form.control} name="name" label="名称" required disabled={pending} />
      <SelectField control={form.control} name="direction" label="方向" options={DIR_OPTS} disabled={pending} />
      {direction === 'inbound' ? (
        <>
          <SelectField
            control={form.control}
            name="agentId"
            label="专家"
            required
            options={
              agentOpts.length > 0
                ? agentOpts
                : [{ value: '__empty', label: agents.isPending ? '加载中…' : '没有可选专家' }]
            }
            placeholder={agents.isPending ? '加载中…' : '选择专家'}
            disabled={pending || agents.isPending || agentOpts.length === 0}
          />
          {agents.isError && <F.FieldError>{errorMessage(agents.error)}</F.FieldError>}
        </>
      ) : (
        <>
          <FormField
            control={form.control}
            name="url"
            label="目标 URL"
            type="url"
            placeholder="https://example.com/hooks/runs"
            required
            disabled={pending}
          />
          <CheckboxGroupField
            control={form.control}
            name="events"
            label="订阅事件"
            options={SUBSCRIBE_EVENT_OPTS}
            disabled={pending}
            error={form.formState.errors.events?.message}
            prefix="webhook-event"
          />
        </>
      )}
    </>
  );
}

export function WebhookDialog({ onClose }: { onClose: () => void }) {
  const create = q.useCreateWebhookEndpoint();
  const agents = q.useAgents();
  return (
    <SecretFormDialog
      onClose={onClose}
      title="新建 Webhook"
      description="入站端点接收外部触发，出站端点推送运行事件。"
      doneTitle="复制签名密钥"
      doneDescription="密钥只显示一次，关闭后无法再次查看。"
      submitLabel="新建 Webhook"
      schema={webhookEndpointCreateInputSchema}
      defaultValues={{ name: '', direction: 'inbound', agentId: undefined, url: undefined, events: [] }}
      onSubmit={async (v) => {
        const res = await create.mutateAsync(
          v.direction === 'inbound'
            ? { name: v.name, direction: 'inbound', ...(v.agentId ? { agentId: v.agentId } : {}) }
            : { name: v.name, direction: 'outbound', ...(v.url ? { url: v.url } : {}), events: v.events ?? [] },
        );
        create.reset();
        toastSuccess('端点已创建');
        return res;
      }}
      renderDone={(created) => (
        <>
          {created.direction === 'inbound' && (
            <SecretField id="webhook-inbound-url" label="入站 URL" value={inUrl(created.id)} copyLabel="复制 URL" />
          )}
          <SecretField
            id="webhook-secret-value"
            label="签名密钥"
            value={created.secret}
            copyLabel="复制密钥"
            secret
            desc="入站验签与出站签名都使用这把密钥。"
          />
        </>
      )}
    >
      {(form, pending) => <WebhookFields form={form} pending={pending} agents={agents} />}
    </SecretFormDialog>
  );
}

export function RotateSecretDialog({ target, onClose }: { target: RotateTarget; onClose: () => void }) {
  const rotateToken = q.useRotateApiToken();
  const rotateSecret = q.useRotateWebhookSecret();
  const isToken = target.kind === 'token';
  const noun = isToken ? '令牌' : '密钥';
  return (
    <SecretFormDialog
      onClose={onClose}
      title={isToken ? '轮换令牌' : '轮换签名密钥'}
      description={
        isToken
          ? `为「${target.item.name}」签发新令牌，可在宽限期内平滑切换外部调用方。`
          : `为「${target.item.name}」签发新密钥，宽限期内新旧密钥均有效。`
      }
      doneTitle={`复制新${isToken ? '令牌' : '签名密钥'}`}
      doneDescription={`新${noun}只显示一次，关闭后无法再次查看。`}
      submitLabel="确认轮换"
      pendingLabel="正在轮换…"
      schema={rotateSchema}
      defaultValues={{ gracePeriodHours: 24 }}
      onSubmit={async (v) => {
        if (target.kind === 'token') {
          const res = await rotateToken.mutateAsync({ id: target.item.id, input: v });
          rotateToken.reset();
          toastSuccess('令牌已轮换');
          return { value: res.token, graceUntil: res.previousTokenExpiresAt };
        }
        const res = await rotateSecret.mutateAsync({ id: target.item.id, input: v });
        rotateSecret.reset();
        toastSuccess('签名密钥已轮换');
        return { value: res.secret, graceUntil: res.previousSecretExpiresAt };
      }}
      renderDone={(res) => (
        <SecretField
          id={isToken ? 'rotated-token-value' : 'rotated-webhook-secret'}
          label={`新${isToken ? '令牌' : '签名密钥'}`}
          value={res.value}
          copyLabel={`复制新${noun}`}
          secret
          desc={res.graceUntil ? `旧${noun}将保留至 ${formatDateTime(res.graceUntil)}。` : `旧${noun}已立即失效。`}
        />
      )}
    >
      {(form, pending) => (
        <NumberStepperField
          control={form.control}
          name="gracePeriodHours"
          label="旧密钥宽限期（小时）"
          required
          description="0 到 168 小时，默认 24 小时；填 0 表示立即作废旧密钥。"
          disabled={pending}
          min={0}
          max={168}
        />
      )}
    </SecretFormDialog>
  );
}
