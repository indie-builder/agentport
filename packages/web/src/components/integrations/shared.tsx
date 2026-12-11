import type {
  ApiToken,
  IntegrationScope,
  WebhookDirection,
  WebhookEndpoint,
  WebhookEventType,
} from '@agentport/shared';
import type { ReactNode } from 'react';
import { type Control, Controller, type FieldPath, type FieldValues } from 'react-hook-form';

import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { formatDateTime } from '../../lib/format.js';
import { CopyButton } from '../copy-button.js';
import { DialogShell } from '../dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../draft-guard.js';
import type { RecordRow } from '../record-rows.js';
import { RequiredMark } from '../required-mark.js';
import type { EmptyFilterChip } from '../states.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Dialog } from '../ui/dialog.js';
import * as F from '../ui/field.js';
import { Input } from '../ui/input.js';

export const SCOPE_OPTS: readonly { value: IntegrationScope; label: string }[] = [
  { value: 'agents.read', label: '读取专家' },
  { value: 'runs.create', label: '触发运行' },
  { value: 'runs.read', label: '读取运行' },
  { value: 'runs.cancel', label: '取消运行' },
  { value: 'mcp.invoke', label: '调用 MCP' },
];

export const DIR_OPTS: readonly { value: WebhookDirection; label: string }[] = [
  { value: 'inbound', label: '入站' },
  { value: 'outbound', label: '出站' },
];

const EVENT_OPTS: readonly { value: WebhookEventType; label: string }[] = [
  { value: 'run.completed', label: '运行完成' },
  { value: 'run.failed', label: '运行失败' },
  { value: 'run.cancelled', label: '运行取消' },
  { value: 'run.timeout', label: '运行超时' },
  { value: 'approval.requested', label: '请求审批' },
  { value: 'budget.alert', label: '预算告警' },
  { value: 'webhook.test', label: '测试事件' },
];

export const SUBSCRIBE_EVENT_OPTS = EVENT_OPTS.filter((o) => o.value !== 'webhook.test');

export const SCOPE_LABEL = Object.fromEntries(SCOPE_OPTS.map((o) => [o.value, o.label])) as Record<
  IntegrationScope,
  string
>;
export const EVENT_LABEL = Object.fromEntries(EVENT_OPTS.map((o) => [o.value, o.label])) as Record<
  WebhookEventType,
  string
>;
export const DIR_LABEL = Object.fromEntries(DIR_OPTS.map((o) => [o.value, o.label])) as Record<
  WebhookDirection,
  string
>;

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

export const rowsOf = (xs: Array<[string, ReactNode, boolean?]>): RecordRow[] =>
  xs.map(([label, value, mono]) => ({ label, value, ...(mono ? { mono } : {}) }));

export const trunc = (text: string, cls = '') => (
  <span className={`block truncate ${cls}`} title={text}>
    {text}
  </span>
);

export const mkChip = (key: string, label: string, value: string | false, onRemove: () => void): EmptyFilterChip[] =>
  value ? [{ key, label, value, onRemove }] : [];

export function CheckboxGroupField<T extends FieldValues, V extends string>(p: {
  control: Control<T>;
  name: FieldPath<T>;
  label: string;
  options: readonly { value: V; label: string }[];
  disabled: boolean;
  error?: string | undefined;
  prefix: string;
}) {
  return (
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
}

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

export function SecretCreateShell(p: {
  onClose: () => void;
  title: string;
  description: string;
  doneTitle: string;
  doneDescription: string;
  submitLabel: string;
  pendingLabel?: string;
  done: boolean;
  dirty: boolean;
  pending: boolean;
  error: string | null;
  onSubmit: () => void;
  doneBody: ReactNode;
  children: ReactNode;
}) {
  const dialog = useDialogClose(p.onClose);
  const guard = useDraftGuard(!p.done && p.dirty, p.pending, dialog.close);
  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(p.pending, guard.close)}
    >
      <DialogShell
        title={p.done ? p.doneTitle : p.title}
        description={p.done ? p.doneDescription : p.description}
        className="max-w-lg sm:max-w-lg"
        closeDisabled={p.pending}
      >
        {p.done ? (
          <F.FieldGroup className="gap-4">
            {p.doneBody}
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
                p.onSubmit();
              }}
            >
              <F.FieldGroup className="gap-4">
                {p.children}
                <F.FieldError>{p.error ?? undefined}</F.FieldError>
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="outline" disabled={p.pending} onClick={guard.close}>
                    取消
                  </Button>
                  <Button type="submit" disabled={p.pending} aria-busy={p.pending}>
                    {p.pending ? (p.pendingLabel ?? '正在创建…') : p.submitLabel}
                  </Button>
                </div>
              </F.FieldGroup>
            </form>
            <DraftGuardDialogs guard={guard} draft="填写的内容会丢失。" pending={p.pending} />
          </>
        )}
      </DialogShell>
    </Dialog>
  );
}
