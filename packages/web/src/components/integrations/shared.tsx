import type {
  ApiToken,
  IntegrationScope,
  WebhookDirection,
  WebhookEndpoint,
  WebhookEventType,
} from '@agentport/shared';
import { type ReactNode, useState } from 'react';
import {
  type Control,
  Controller,
  type DefaultValues,
  type FieldPath,
  type FieldValues,
  type UseFormReturn,
} from 'react-hook-form';
import type { z } from 'zod';

import { errorMessage } from '../../lib/api.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { applyProblemToForm } from '../../lib/form.js';
import { formatDateTime } from '../../lib/format.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { CopyButton } from '../copy-button.js';
import { toOpts } from '../crud-collection.js';
import { DialogShell } from '../dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../draft-guard.js';
import type { RecordRow } from '../record-rows.js';
import { RequiredMark } from '../required-mark.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Dialog } from '../ui/dialog.js';
import * as F from '../ui/field.js';
import { Input } from '../ui/input.js';

export const SCOPE_LABEL: Record<IntegrationScope, string> = {
  'agents.read': '读取专家',
  'runs.create': '触发运行',
  'runs.read': '读取运行',
  'runs.cancel': '取消运行',
  'mcp.invoke': '调用 MCP',
  'knowledge.read': '读取知识库',
  'knowledge.write': '写入知识库',
};
export const DIR_LABEL: Record<WebhookDirection, string> = { inbound: '入站', outbound: '出站' };
export const EVENT_LABEL: Record<WebhookEventType, string> = {
  'run.completed': '运行完成',
  'run.failed': '运行失败',
  'run.cancelled': '运行取消',
  'run.timeout': '运行超时',
  'approval.requested': '请求审批',
  'budget.alert': '预算告警',
  'webhook.test': '测试事件',
};
export const SCOPE_OPTS = toOpts(SCOPE_LABEL) as { value: IntegrationScope; label: string }[];
export const DIR_OPTS = toOpts(DIR_LABEL) as { value: WebhookDirection; label: string }[];
export const SUBSCRIBE_EVENT_OPTS = (toOpts(EVENT_LABEL) as { value: WebhookEventType; label: string }[]).filter(
  (o) => o.value !== 'webhook.test',
);

export const tokenState = (t: ApiToken): { label: string; tone: 'success' | 'warn' | 'danger'; rank: number } =>
  t.revokedAt
    ? { label: '已撤销', tone: 'danger', rank: 2 }
    : t.expiresAt && Date.parse(t.expiresAt) <= Date.now()
      ? { label: '已过期', tone: 'warn', rank: 1 }
      : { label: '有效', tone: 'success', rank: 0 };

export const isGraceActive = (expiresAt: string | null) => expiresAt !== null && Date.parse(expiresAt) > Date.now();
export const fmtExpiry = (v: string | null) => (v ? formatDateTime(v) : '永不过期');
export const inPath = (id: string) => `/api/webhooks/inbound/${id}`;
export const inUrl = (id: string) =>
  typeof window === 'undefined' ? inPath(id) : `${window.location.origin}${inPath(id)}`;
export const hookEvents = (e: WebhookEndpoint) =>
  e.direction === 'inbound' ? '触发运行' : e.events.map((ev) => EVENT_LABEL[ev]).join('、') || '—';

export const copyInline = (v: string, label: string) => (
  <span className="inline-flex max-w-full items-start justify-end gap-1.5">
    <span className="min-w-0 [overflow-wrap:anywhere]">{v}</span>
    <CopyButton value={v} label={label} className="-my-1 -mr-1.5 shrink-0" />
  </span>
);

type RowSpec = readonly [string, ReactNode, boolean?] | '' | false | null | undefined;
export const rowsOf = (xs: readonly RowSpec[]): RecordRow[] =>
  xs
    .filter((x): x is readonly [string, ReactNode, boolean?] => Boolean(x))
    .map(([label, value, mono]) => ({
      label,
      value,
      ...(mono ? { mono } : {}),
    }));

export const trunc = (text: string, cls = '') => (
  <span className={`block truncate ${cls}`} title={text}>
    {text}
  </span>
);

export const CheckboxGroupField = <T extends FieldValues, V extends string>(p: {
  control: Control<T>;
  name: FieldPath<T>;
  label: string;
  options: readonly { value: V; label: string }[];
  disabled: boolean;
  error?: string | undefined;
  prefix: string;
}) => (
  <F.FieldSet className="gap-2" disabled={p.disabled}>
    <F.FieldLegend variant="label" inline tone={p.error ? 'danger' : 'default'} className="mb-2">
      {p.label} <RequiredMark />
    </F.FieldLegend>
    <Controller
      control={p.control}
      name={p.name}
      render={({ field }) => {
        const sel: V[] = field.value ?? [];
        return (
          <div className="flex flex-col gap-2">
            {p.options.map((o, i) => (
              <label
                key={o.value}
                htmlFor={`${p.prefix}-${o.value}`}
                className="flex items-center gap-2 text-sm text-fg"
              >
                <Checkbox
                  id={`${p.prefix}-${o.value}`}
                  ref={i === 0 ? field.ref : undefined}
                  checked={sel.includes(o.value)}
                  disabled={p.disabled}
                  onBlur={field.onBlur}
                  aria-invalid={Boolean(p.error)}
                  onCheckedChange={(c) => field.onChange(c ? [...sel, o.value] : sel.filter((v) => v !== o.value))}
                />
                {o.label}
                <span className="font-mono text-xs text-muted-foreground">{o.value}</span>
              </label>
            ))}
          </div>
        );
      }}
    />
    <F.FieldError>{p.error}</F.FieldError>
  </F.FieldSet>
);

export const SecretField = (p: {
  id: string;
  label: string;
  value: string;
  copyLabel: string;
  secret?: boolean;
  desc?: string;
}) => (
  <F.Field>
    <F.FieldLabel htmlFor={p.id}>{p.label}</F.FieldLabel>
    <div className="flex items-center gap-2">
      <Input
        id={p.id}
        readOnly
        autoComplete="off"
        {...(p.secret ? { 'data-agent-secret': '' } : {})}
        className="font-mono"
        value={p.value}
        onFocus={(e) => e.currentTarget.select()}
      />
      <CopyButton value={p.value} label={p.copyLabel} showLabel />
    </div>
    {p.desc && <F.FieldDescription>{p.desc}</F.FieldDescription>}
  </F.Field>
);

export function SecretFormDialog<TValues extends FieldValues, TOutput extends FieldValues, TResult>(p: {
  onClose: () => void;
  title: string;
  description: string;
  doneTitle: string;
  doneDescription: string;
  submitLabel: string;
  pendingLabel?: string;
  schema: z.ZodType<TOutput, TValues>;
  defaultValues: DefaultValues<TValues>;
  extraDirty?: boolean;
  beforeSubmit?: (form: UseFormReturn<TValues, unknown, TOutput>) => boolean;
  onInvalid?: (form: UseFormReturn<TValues, unknown, TOutput>) => void;
  onSubmit: (values: TOutput) => Promise<TResult>;
  renderDone: (result: TResult) => ReactNode;
  children: (form: UseFormReturn<TValues, unknown, TOutput>, pending: boolean) => ReactNode;
}) {
  const form = useZodForm(p.schema, { defaultValues: p.defaultValues });
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TResult | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const pending = submitting && result === null;
  const dialog = useDialogClose(p.onClose);
  const guard = useDraftGuard(
    result === null && (form.formState.isDirty || Boolean(p.extraDirty)),
    pending,
    dialog.close,
  );

  const submit = form.handleSubmit(
    async (v) => {
      if (pending || p.beforeSubmit?.(form) === false) return;
      setError(null);
      setSubmitting(true);
      try {
        setResult(await p.onSubmit(v));
      } catch (e) {
        if (!applyProblemToForm(form, e)) setError(errorMessage(e));
      } finally {
        setSubmitting(false);
      }
    },
    () => {
      setError(null);
      p.onInvalid?.(form);
    },
  );

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(pending, guard.close)}
    >
      <DialogShell
        title={result !== null ? p.doneTitle : p.title}
        description={result !== null ? p.doneDescription : p.description}
        className="max-w-lg sm:max-w-lg"
        closeDisabled={pending}
      >
        {result !== null ? (
          <F.FieldGroup className="gap-4">
            {p.renderDone(result)}
            <div className="flex justify-end">
              <Button onClick={guard.finish}>完成</Button>
            </div>
          </F.FieldGroup>
        ) : (
          <>
            <form
              aria-label={p.title}
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              <F.FieldGroup className="gap-4">
                {p.children(form, pending)}
                <F.FieldError>{error ?? undefined}</F.FieldError>
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="outline" disabled={pending} onClick={guard.close}>
                    取消
                  </Button>
                  <Button type="submit" disabled={pending} aria-busy={pending}>
                    {pending ? (p.pendingLabel ?? '正在创建…') : p.submitLabel}
                  </Button>
                </div>
              </F.FieldGroup>
            </form>
            <DraftGuardDialogs guard={guard} draft="填写的内容会丢失。" pending={pending} />
          </>
        )}
      </DialogShell>
    </Dialog>
  );
}
