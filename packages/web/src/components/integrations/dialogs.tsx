import {
  type ApiToken,
  apiTokenCreateInputSchema,
  type ApiTokenCreateResult,
  type WebhookEndpoint,
  webhookEndpointCreateInputSchema,
  type WebhookEndpointCreateResult,
} from '@agentport/shared';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';

import { errorMessage } from '../../lib/api.js';
import { applyProblemToForm } from '../../lib/form.js';
import { formatDateTime } from '../../lib/format.js';
import * as q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { FormField, SelectField } from '../form-dialog.js';
import { StatusBadge } from '../status-badge.js';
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
} from '../ui/combobox.js';
import { createDateInputController, DateInput } from '../ui/date-input.js';
import * as F from '../ui/field.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from '../ui/number-input.js';
import {
  CheckboxGroupField,
  DIR_OPTS,
  inUrl,
  SCOPE_OPTS,
  SecretCreateShell,
  SecretField,
  SUBSCRIBE_EVENT_OPTS,
} from './shared.js';

const tokenSchema = z.object({
  name: apiTokenCreateInputSchema.shape.name,
  scopes: apiTokenCreateInputSchema.shape.scopes,
  allowedAgentIds: z.array(z.string().min(1)).max(100, '最多指定 100 个允许访问的专家'),
  maxConcurrentRuns: z
    .number()
    .int('并发上限须为整数')
    .min(1, '并发上限至少为 1')
    .max(100, '并发上限最多为 100')
    .nullable(),
  expiresAt: z.string().refine((v) => !v || !Number.isNaN(Date.parse(v)), '请输入合法的日期时间'),
});

const rotateSchema = z.object({
  gracePeriodHours: z
    .number({ error: '请输入 0 到 168 之间的整数' })
    .int('宽限期须为整数')
    .min(0, '宽限期不能小于 0 小时')
    .max(168, '宽限期最多 168 小时'),
});

export type RotateTarget = { kind: 'token'; item: ApiToken } | { kind: 'webhook'; item: WebhookEndpoint };

type AgentOpt = { id: string; label: string; hint: string | undefined };

function AgentMultiSelect(p: {
  id: string;
  value: string[];
  onChange: (next: string[]) => void;
  onBlur: () => void;
  options: readonly AgentOpt[];
  loading: boolean;
  disabled: boolean;
  invalid: boolean;
  describedBy: string | undefined;
}) {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  return (
    <Combobox disabled={p.disabled} multiple value={p.value} onValueChange={p.onChange}>
      <ComboboxChips aria-label="已选专家" data-disabled={p.disabled} ref={setAnchor}>
        {p.value
          .map((aid) => p.options.find((o) => o.id === aid))
          .filter((o): o is AgentOpt => Boolean(o))
          .map((o) => (
            <ComboboxChip key={o.id} value={o.id} aria-label={o.label}>
              {o.label}
              <ComboboxChipRemove aria-label={`移除 ${o.label}`} />
            </ComboboxChip>
          ))}
        <ComboboxInput
          id={p.id}
          placeholder={p.loading ? '加载专家中…' : '搜索并选择专家（留空不限）…'}
          onBlur={p.onBlur}
          aria-invalid={p.invalid}
          aria-describedby={p.describedBy}
        />
      </ComboboxChips>
      <ComboboxContent anchor={anchor}>
        <ComboboxEmpty>{p.loading ? '加载中…' : '没有匹配的专家'}</ComboboxEmpty>
        <ComboboxList>
          {p.options.map((o) => (
            <ComboboxItem key={o.id} value={o.id} label={o.label} keywords={o.hint ? [o.hint] : []}>
              <span className="min-w-0 flex-1 truncate">{o.label}</span>
              {o.hint && <StatusBadge tone="mono">{o.hint}</StatusBadge>}
            </ComboboxItem>
          ))}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

export function ApiTokenDialog({ onClose }: { onClose: () => void }) {
  const create = q.useCreateApiToken();
  const agents = q.useAgents();
  const form = useZodForm(tokenSchema, {
    defaultValues: {
      name: '',
      scopes: [],
      allowedAgentIds: [],
      maxConcurrentRuns: null,
      expiresAt: '',
    },
  });
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ApiTokenCreateResult | null>(null);
  const [dateCtrl] = useState(createDateInputController);
  const dateRootRef = useRef<HTMLDivElement | null>(null);
  const [dateDraft, setDateDraft] = useState(false);
  const pending = create.isPending && !created;
  const agentOpts = (agents.data ?? []).map((a) => ({ id: a.id, label: a.name, hint: a.slug }));
  const hasPartialDate = () =>
    !form.getValues('expiresAt') && Boolean(dateRootRef.current?.querySelector('input[data-type]:not([data-empty])'));
  const syncDateDraft = () => {
    const partial = hasPartialDate();
    setDateDraft(partial);
    if (!partial) {
      form.clearErrors('expiresAt');
    } else if (form.formState.isSubmitted) {
      form.setError('expiresAt', { type: 'manual', message: '请填写完整的过期时间，或清空全部日期时间段' });
    }
  };

  const submit = form.handleSubmit(
    async (v) => {
      if (pending) return;
      if (hasPartialDate()) {
        form.setError('expiresAt', { type: 'manual', message: '请填写完整的过期时间，或清空全部日期时间段' });
        return;
      }
      setError(null);
      try {
        setCreated(
          await create.mutateAsync({
            name: v.name,
            scopes: v.scopes,
            allowedAgentIds: v.allowedAgentIds.length > 0 ? v.allowedAgentIds : null,
            maxConcurrentRuns: v.maxConcurrentRuns,
            ...(v.expiresAt ? { expiresAt: new Date(v.expiresAt).toISOString() } : {}),
          }),
        );
        create.reset();
        toastSuccess('令牌已创建');
      } catch (e) {
        if (!applyProblemToForm(form, e)) setError(errorMessage(e));
      }
    },
    () => {
      setError(null);
      if (hasPartialDate()) {
        form.setError('expiresAt', { type: 'manual', message: '请填写完整的过期时间，或清空全部日期时间段' });
      }
    },
  );

  return (
    <SecretCreateShell
      onClose={onClose}
      title="新建令牌"
      description="令牌用于外部系统调用开放 API。"
      doneTitle="复制令牌"
      doneDescription="令牌只显示一次，关闭后无法再次查看。"
      submitLabel="新建令牌"
      done={created !== null}
      dirty={form.formState.isDirty || dateDraft}
      pending={pending}
      error={error}
      onSubmit={() => void submit()}
      doneBody={
        created && <SecretField id="api-token-value" label="令牌" value={created.token} copyLabel="复制令牌" secret />
      }
    >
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
            <AgentMultiSelect
              id={id}
              value={field.value}
              onChange={field.onChange}
              onBlur={field.onBlur}
              options={agentOpts}
              loading={agents.isPending}
              disabled={pending}
              invalid={invalid}
              describedBy={describedBy}
            />
            {agents.isError && <F.FieldError>{errorMessage(agents.error)}</F.FieldError>}
          </>
        )}
      </FormField>
      <FormField
        control={form.control}
        name="maxConcurrentRuns"
        label="并发运行上限"
        description="可选，1 到 100；留空表示不限制。"
        disabled={pending}
      >
        {(field, { id, invalid, describedBy }) => (
          <NumberInput
            name={field.name}
            min={1}
            max={100}
            step={1}
            value={field.value !== null && Number.isFinite(field.value) ? field.value : null}
            onValueChange={(next, d) => {
              if (d?.reason === 'input-commit') return d.cancel();
              field.onChange(next);
            }}
            disabled={pending}
          >
            <NumberInputGroup>
              <NumberInputDecrement />
              <NumberInputControl
                id={id}
                ref={field.ref}
                inputMode="numeric"
                placeholder="不限"
                onBlur={field.onBlur}
                aria-invalid={invalid}
                aria-describedby={describedBy}
              />
              <NumberInputIncrement />
            </NumberInputGroup>
          </NumberInput>
        )}
      </FormField>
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
    </SecretCreateShell>
  );
}

export function WebhookDialog({ onClose }: { onClose: () => void }) {
  const create = q.useCreateWebhookEndpoint();
  const agents = q.useAgents();
  const form = useZodForm(webhookEndpointCreateInputSchema, {
    defaultValues: {
      name: '',
      direction: 'inbound',
      agentId: undefined,
      url: undefined,
      events: [],
    },
  });
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<WebhookEndpointCreateResult | null>(null);
  const pending = create.isPending && !created;
  const direction = form.watch('direction');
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

  const submit = form.handleSubmit(
    async (v) => {
      if (pending) return;
      setError(null);
      try {
        setCreated(
          await create.mutateAsync(
            v.direction === 'inbound'
              ? { name: v.name, direction: 'inbound', ...(v.agentId ? { agentId: v.agentId } : {}) }
              : {
                  name: v.name,
                  direction: 'outbound',
                  ...(v.url ? { url: v.url } : {}),
                  events: v.events ?? [],
                },
          ),
        );
        create.reset();
        toastSuccess('端点已创建');
      } catch (e) {
        if (!applyProblemToForm(form, e)) setError(errorMessage(e));
      }
    },
    () => setError(null),
  );

  return (
    <SecretCreateShell
      onClose={onClose}
      title="新建 Webhook"
      description="入站端点接收外部触发，出站端点推送运行事件。"
      doneTitle="复制签名密钥"
      doneDescription="密钥只显示一次，关闭后无法再次查看。"
      submitLabel="新建 Webhook"
      done={created !== null}
      dirty={form.formState.isDirty}
      pending={pending}
      error={error}
      onSubmit={() => void submit()}
      doneBody={
        created && (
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
        )
      }
    >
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
    </SecretCreateShell>
  );
}

export function RotateSecretDialog({ target, onClose }: { target: RotateTarget; onClose: () => void }) {
  const rotateToken = q.useRotateApiToken();
  const rotateSecret = q.useRotateWebhookSecret();
  const form = useZodForm(rotateSchema, { defaultValues: { gracePeriodHours: 24 } });
  const [error, setError] = useState<string | null>(null);
  const [rotated, setRotated] = useState<{ value: string; graceUntil: string | null } | null>(null);
  const pending = (rotateToken.isPending || rotateSecret.isPending) && !rotated;
  const isToken = target.kind === 'token';

  const submit = form.handleSubmit(
    async (v) => {
      if (pending) return;
      setError(null);
      try {
        if (target.kind === 'token') {
          const res = await rotateToken.mutateAsync({
            id: target.item.id,
            input: { gracePeriodHours: v.gracePeriodHours },
          });
          setRotated({ value: res.token, graceUntil: res.previousTokenExpiresAt });
          rotateToken.reset();
          toastSuccess('令牌已轮换');
        } else {
          const res = await rotateSecret.mutateAsync({
            id: target.item.id,
            input: { gracePeriodHours: v.gracePeriodHours },
          });
          setRotated({ value: res.secret, graceUntil: res.previousSecretExpiresAt });
          rotateSecret.reset();
          toastSuccess('签名密钥已轮换');
        }
      } catch (e) {
        if (!applyProblemToForm(form, e)) setError(errorMessage(e));
      }
    },
    () => setError(null),
  );

  return (
    <SecretCreateShell
      onClose={onClose}
      title={isToken ? '轮换令牌' : '轮换签名密钥'}
      description={
        isToken
          ? `为「${target.item.name}」签发新令牌，可在宽限期内平滑切换外部调用方。`
          : `为「${target.item.name}」签发新密钥，宽限期内新旧密钥均有效。`
      }
      doneTitle={isToken ? '复制新令牌' : '复制新签名密钥'}
      doneDescription={isToken ? '新令牌只显示一次，关闭后无法再次查看。' : '新密钥只显示一次，关闭后无法再次查看。'}
      submitLabel="确认轮换"
      pendingLabel="正在轮换…"
      done={rotated !== null}
      dirty={form.formState.isDirty}
      pending={pending}
      error={error}
      onSubmit={() => void submit()}
      doneBody={
        rotated && (
          <SecretField
            id={isToken ? 'rotated-token-value' : 'rotated-webhook-secret'}
            label={isToken ? '新令牌' : '新签名密钥'}
            value={rotated.value}
            copyLabel={isToken ? '复制新令牌' : '复制新密钥'}
            secret
            desc={
              rotated.graceUntil
                ? `旧${isToken ? '令牌' : '密钥'}将保留至 ${formatDateTime(rotated.graceUntil)}。`
                : `旧${isToken ? '令牌' : '密钥'}已立即失效。`
            }
          />
        )
      }
    >
      <FormField
        control={form.control}
        name="gracePeriodHours"
        label="旧密钥宽限期（小时）"
        required
        description="0 到 168 小时，默认 24 小时；填 0 表示立即作废旧密钥。"
        disabled={pending}
      >
        {(field, { id, invalid, describedBy }) => (
          <NumberInput
            name={field.name}
            min={0}
            max={168}
            step={1}
            value={Number.isFinite(field.value) ? field.value : null}
            onValueChange={(next, d) => {
              if (d?.reason === 'input-commit') return d.cancel();
              field.onChange(next ?? Number.NaN);
            }}
            disabled={pending}
          >
            <NumberInputGroup>
              <NumberInputDecrement />
              <NumberInputControl
                id={id}
                ref={field.ref}
                inputMode="numeric"
                onBlur={field.onBlur}
                aria-invalid={invalid}
                aria-describedby={describedBy}
              />
              <NumberInputIncrement />
            </NumberInputGroup>
          </NumberInput>
        )}
      </FormField>
    </SecretCreateShell>
  );
}
