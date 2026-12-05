import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Plus, Trash2 } from 'lucide-react';
import { type ComponentProps, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import {
  Controller,
  type DefaultValues,
  type FieldPath,
  type FieldValues,
  type UseFormReturn,
} from 'react-hook-form';
import type { z } from 'zod';
import { cn } from '../lib/cn.js';
import { applyProblemToForm } from '../lib/form.js';
import { toastError, toastSuccess } from '../lib/toast.js';
import { useEditStateNotify } from '../lib/use-edit-state-notify.js';
import { useZodForm } from '../lib/use-zod-form.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { SourceEditor } from './source-editor.js';
import { EmptyState, ErrorState, LoadingState } from './states.js';
import { Button } from './ui/button.js';
import { Field, FieldError, FieldGroup, FieldLabel } from './ui/field.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './ui/select.js';

export type MarkdownFileItem = {
  id?: string | undefined;
  key: string;
  label?: string | undefined;
  badge?: string | undefined;
};
type GuardAction<T> = { type: 'open'; item: T } | { type: 'create' } | { type: 'delete'; item: T };

export type MarkdownFileCrudPanelProps<
  TItem extends MarkdownFileItem,
  TValues extends FieldValues,
> = {
  items: readonly TItem[] | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
  canWrite?: boolean | undefined;
  preferredKey?: string | undefined;
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  onPendingChange?: ((pending: boolean) => void) | undefined;
  entityLabel: string;
  createLabel: string;
  saveLabel: string;
  contentLabel?: string | undefined;
  contentField: FieldPath<TValues>;
  schema: z.ZodType<TValues, TValues>;
  emptyValues: DefaultValues<TValues>;
  toFormValues: (item: TItem) => DefaultValues<TValues>;
  onSave: (values: TValues, ctx: { creating: boolean; current: TItem | null }) => Promise<TItem>;
  onDelete?: ((item: TItem) => Promise<unknown>) | undefined;
  deleteConfirm?: ((item: TItem) => { title: string; description: string }) | undefined;
  canDelete?: ((item: TItem) => boolean) | undefined;
  renderFields?: (
    form: UseFormReturn<TValues, unknown, TValues>,
    ctx: { creating: boolean; disabled: boolean; current: TItem | null },
  ) => ReactNode;
  headerActions?: ((item: TItem, disabled: boolean) => ReactNode) | undefined;
  emptyState: ComponentProps<typeof EmptyState>;
  extraPending?: boolean | undefined;
};

const NAV_BTN =
  'flex w-full max-w-full items-center gap-1.5 truncate rounded-item px-2 py-1.5 text-left text-sm transition-colors duration-150 ease-out-soft';

export function MarkdownFileCrudPanel<TItem extends MarkdownFileItem, TValues extends FieldValues>(
  p: MarkdownFileCrudPanelProps<TItem, TValues>,
) {
  const canWrite = p.canWrite ?? true;
  const contentId = useId();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmAction, setConfirmAction] = useState<GuardAction<TItem> | null>(null);
  const autoSelected = useRef(false);

  const form = useZodForm(p.schema, { defaultValues: p.emptyValues });
  const dirty = form.formState.isDirty;
  const pending = saving || deleting || Boolean(p.extraPending);
  const disabled = pending || !canWrite;
  const current = p.items?.find((it) => it.key === selectedKey) ?? null;

  useEditStateNotify(dirty, pending, p.onDirtyChange, p.onPendingChange);

  useEffect(() => {
    if (autoSelected.current || p.items === undefined) return;
    autoSelected.current = true;
    if (selectedKey !== null || creating) return;
    const first =
      (p.preferredKey ? p.items.find((it) => it.key === p.preferredKey) : undefined) ?? p.items[0];
    if (!first) return;
    setSelectedKey(first.key);
    form.reset(p.toFormValues(first));
  }, [p.items, selectedKey, creating, p.preferredKey, form, p.toFormValues]);

  const applyAction = async (action: GuardAction<TItem>) => {
    if (action.type === 'open') {
      setSelectedKey(action.item.key);
      setCreating(false);
      form.reset(p.toFormValues(action.item));
      return;
    }
    if (!canWrite) return;
    if (action.type === 'create') {
      setCreating(true);
      setSelectedKey(null);
      form.reset(p.emptyValues);
      return;
    }
    if (!p.onDelete) return;
    setDeleting(true);
    try {
      await p.onDelete(action.item);
      toastSuccess(`${p.entityLabel}已删除`);
      setSelectedKey(null);
      setCreating(false);
      form.reset(p.emptyValues);
    } finally {
      setDeleting(false);
    }
  };

  const request = (action: GuardAction<TItem>) => {
    if (pending || (action.type !== 'open' && !canWrite)) return;
    if (dirty || action.type === 'delete') setConfirmAction(action);
    else void applyAction(action);
  };

  const submit = form.handleSubmit(async (values) => {
    if (disabled) return;
    setSaving(true);
    try {
      const saved = await p.onSave(values, { creating, current });
      setSelectedKey(saved.key);
      setCreating(false);
      form.reset(p.toFormValues(saved));
      toastSuccess(`${p.entityLabel}已保存`);
    } catch (err) {
      if (!applyProblemToForm(form, err)) toastError(err);
    } finally {
      setSaving(false);
    }
  });

  if (p.isPending) return <LoadingState rows={2} />;
  if (p.items === undefined) return <ErrorState error={p.error} onRetry={p.onRetry} />;

  const delMeta =
    confirmAction?.type === 'delete'
      ? (p.deleteConfirm?.(confirmAction.item) ?? {
          title: `删除${p.entityLabel}`,
          description: `确认删除「${confirmAction.item.label ?? confirmAction.item.key}」？`,
        })
      : null;

  return (
    <div className="grid min-w-0 items-start gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-col gap-2">
        <Button variant="outline" disabled={disabled} onClick={() => request({ type: 'create' })}>
          <Plus data-icon="inline-start" /> {p.createLabel}
        </Button>
        <ul className="hidden flex-col gap-0.5 md:flex">
          {p.items.map((item) => (
            <li key={item.id ?? item.key} className="min-w-0 max-w-full">
              <ButtonPrimitive
                disabled={pending}
                onClick={() => request({ type: 'open', item })}
                className={cn(
                  NAV_BTN,
                  selectedKey === item.key
                    ? 'bg-selected text-selected-foreground'
                    : 'hover:bg-hover',
                )}
              >
                <span className="truncate">{item.label ?? item.key}</span>
                {item.badge && (
                  <span className="ml-auto shrink-0 text-2xs text-muted-foreground">
                    {item.badge}
                  </span>
                )}
              </ButtonPrimitive>
            </li>
          ))}
        </ul>
        <Select
          value={selectedKey}
          disabled={pending}
          items={p.items.map((it) => ({ value: it.key, label: it.label ?? it.key }))}
          onValueChange={(next) => {
            const found = p.items?.find((it) => it.key === next);
            if (found) request({ type: 'open', item: found });
          }}
        >
          <SelectTrigger className="w-full min-w-0 md:hidden" aria-label={p.entityLabel}>
            <SelectValue className="truncate" placeholder={`选择${p.entityLabel}`} />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {p.items.map((it) => (
                <SelectItem key={it.id ?? it.key} value={it.key}>
                  {it.label ?? it.key}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
      <div className="flex min-w-0 flex-col gap-3">
        {p.isError && <ErrorState error={p.error} onRetry={p.onRetry} />}
        {creating || current ? (
          <form className="flex min-w-0 flex-col gap-3" noValidate onSubmit={submit}>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="min-w-0 truncate font-mono text-md font-semibold text-fg">
                {creating ? p.createLabel : (current?.label ?? current?.key)}
              </h2>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {current && p.headerActions?.(current, disabled)}
                {current && p.onDelete && (p.canDelete?.(current) ?? true) && (
                  <Button
                    type="button"
                    variant="destructive"
                    size="icon"
                    aria-label={`删除${p.entityLabel} ${current.label ?? current.key}`}
                    title={`删除${p.entityLabel} ${current.label ?? current.key}`}
                    disabled={disabled}
                    onClick={() => request({ type: 'delete', item: current })}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                )}
                <Button type="submit" disabled={disabled || !dirty} aria-busy={saving}>
                  {saving ? '保存中…' : p.saveLabel}
                </Button>
              </div>
            </div>
            <FieldGroup>
              {p.renderFields?.(form, { creating, disabled, current })}
              <Controller
                control={form.control}
                name={p.contentField}
                render={({ field, fieldState }) => (
                  <Field
                    className="gap-1.5"
                    data-disabled={disabled}
                    data-invalid={Boolean(fieldState.error)}
                  >
                    <FieldLabel htmlFor={contentId}>{p.contentLabel ?? '正文'}</FieldLabel>
                    <SourceEditor
                      id={contentId}
                      language="markdown"
                      value={String(field.value ?? '')}
                      onChange={field.onChange}
                      onBlur={field.onBlur}
                      disabled={disabled}
                      aria-invalid={Boolean(fieldState.error)}
                      aria-describedby={fieldState.error ? `${contentId}-error` : undefined}
                      className="min-h-64"
                    />
                    <FieldError id={`${contentId}-error`}>{fieldState.error?.message}</FieldError>
                  </Field>
                )}
              />
            </FieldGroup>
          </form>
        ) : (
          <EmptyState {...p.emptyState} />
        )}
      </div>
      <ConfirmDialog
        open={confirmAction !== null}
        onClose={() => {
          if (!pending) setConfirmAction(null);
        }}
        title={delMeta?.title ?? '放弃未保存的更改？'}
        description={delMeta?.description ?? '当前内容尚未保存，继续操作将丢失未保存的改动。'}
        confirmLabel={delMeta ? '删除' : '放弃并继续'}
        confirmDisabled={pending}
        onConfirm={async () => {
          if (!confirmAction) return;
          const next = confirmAction;
          setConfirmAction(null);
          await applyAction(next);
        }}
      />
    </div>
  );
}
