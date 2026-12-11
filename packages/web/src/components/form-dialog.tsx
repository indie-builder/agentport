import { Plus, Trash2 } from 'lucide-react';
import { type ComponentProps, type ReactNode, type RefObject, useId, useState } from 'react';
import {
  type ArrayPath,
  type Control,
  Controller,
  type ControllerRenderProps,
  type DefaultValues,
  type FieldArray,
  type FieldArrayWithId,
  type FieldPath,
  type FieldValues,
  useFieldArray,
  type UseFieldArrayReturn,
  type UseFormReturn,
} from 'react-hook-form';
import type { z } from 'zod';

import { errorMessage } from '../lib/api.js';
import { cn } from '../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../lib/dialog-guard.js';
import { applyProblemToForm } from '../lib/form.js';
import { useZodForm } from '../lib/use-zod-form.js';
import { DialogShell } from './dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from './draft-guard.js';
import { RequiredMark } from './required-mark.js';
import { Button } from './ui/button.js';
import { Dialog } from './ui/dialog.js';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from './ui/field.js';
import { Input } from './ui/input.js';
import { defined } from './ui/part-class.js';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from './ui/select.js';
import { Switch } from './ui/switch.js';
import { Textarea } from './ui/textarea.js';

export type FormDialogProps<TValues extends FieldValues, TOutput extends FieldValues = TValues> = {
  open?: boolean | undefined;
  onClose: () => void;
  title: string;
  description?: string | undefined;
  className?: string | undefined;
  finalFocus?: ComponentProps<typeof DialogShell>['finalFocus'];
  triggerRef?: RefObject<HTMLElement | null> | undefined;
  schema: z.ZodType<TOutput, TValues>;
  defaultValues: DefaultValues<TValues>;
  onSubmit: (values: TOutput, form: UseFormReturn<TValues, unknown, TOutput>) => Promise<void>;
  draft?: string | undefined;
  submitLabel?: string | undefined;
  pendingLabel?: string | undefined;
  cancelLabel?: string | undefined;
  submitDisabled?: boolean | undefined;
  pending?: boolean | undefined;
  children: (form: UseFormReturn<TValues, unknown, TOutput>, state: { pending: boolean; dirty: boolean }) => ReactNode;
};

export function FormDialog<TValues extends FieldValues, TOutput extends FieldValues = TValues>(
  p: FormDialogProps<TValues, TOutput>,
) {
  const formId = useId();
  const dialog = useDialogClose(p.onClose, p.open ?? true);
  const form = useZodForm(p.schema, { defaultValues: p.defaultValues });
  const [submitting, setSubmitting] = useState(false);
  const [saved, setSaved] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const pending = (submitting || Boolean(p.pending)) && !saved;
  const dirty = !saved && form.formState.isDirty;
  const guard = useDraftGuard(dirty, pending, dialog.close);
  const finalFocus =
    p.finalFocus ??
    (p.triggerRef ? () => (p.triggerRef?.current?.isConnected ? p.triggerRef.current : null) : undefined);

  const submit = form.handleSubmit(
    async (values) => {
      if (pending) return;
      setSubmitError(null);
      setSubmitting(true);
      try {
        await p.onSubmit(values, form);
        setSaved(true);
        guard.finish();
      } catch (err) {
        if (!applyProblemToForm(form, err)) setSubmitError(errorMessage(err));
      } finally {
        setSubmitting(false);
      }
    },
    () => setSubmitError(null),
  );

  const footer = (
    <div className="flex justify-end gap-2">
      <Button type="button" variant="ghost" disabled={pending} onClick={guard.close}>
        {p.cancelLabel ?? '取消'}
      </Button>
      <Button type="submit" form={formId} disabled={pending || Boolean(p.submitDisabled)} aria-busy={pending}>
        {pending ? (p.pendingLabel ?? '保存中…') : (p.submitLabel ?? '保存')}
      </Button>
    </div>
  );

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(pending, guard.close)}
      >
        <DialogShell
          title={p.title}
          closeDisabled={pending}
          footer={footer}
          {...defined({ description: p.description, className: p.className, finalFocus })}
        >
          <form
            id={formId}
            aria-label={p.title}
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <FieldGroup className="gap-4">
              {p.children(form, { pending, dirty })}
              {submitError && (
                <p role="alert" className="text-sm text-destructive">
                  {submitError}
                </p>
              )}
            </FieldGroup>
          </form>
        </DialogShell>
      </Dialog>
      <DraftGuardDialogs guard={guard} draft={p.draft ?? '未保存的内容将会丢失。'} pending={pending} />
    </>
  );
}

type BaseFieldProps<T extends FieldValues, N extends FieldPath<T>, TOutput extends FieldValues = T> = {
  control: Control<T, unknown, TOutput>;
  name: N;
  label: string;
  required?: boolean | undefined;
  description?: ReactNode | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
};

export function FormField<T extends FieldValues, N extends FieldPath<T>, TOutput extends FieldValues = T>(
  p: BaseFieldProps<T, N, TOutput> & {
    placeholder?: string | undefined;
    type?: ComponentProps<typeof Input>['type'];
    mono?: boolean | undefined;
    children?: (
      field: ControllerRenderProps<T, N>,
      meta: { id: string; invalid: boolean; describedBy: string | undefined },
    ) => ReactNode;
  },
) {
  const id = useId();
  return (
    <Controller
      control={p.control}
      name={p.name}
      render={({ field, fieldState }) => {
        const invalid = Boolean(fieldState.error);
        const errId = `${id}-err`;
        const descId = `${id}-desc`;
        const describedBy =
          [p.description ? descId : null, invalid ? errId : null].filter(Boolean).join(' ') || undefined;
        return (
          <Field data-invalid={invalid} data-disabled={p.disabled} className={p.className}>
            <FieldLabel htmlFor={id}>
              {p.label}
              {p.required && <RequiredMark />}
            </FieldLabel>
            {p.children ? (
              p.children(field, { id, invalid, describedBy })
            ) : (
              <Input
                {...field}
                id={id}
                value={field.value ?? ''}
                className={cn(p.mono && 'font-mono')}
                aria-invalid={invalid}
                aria-describedby={describedBy}
                {...defined({ type: p.type, placeholder: p.placeholder, disabled: p.disabled })}
              />
            )}
            {p.description && <FieldDescription id={descId}>{p.description}</FieldDescription>}
            <FieldError id={errId}>{fieldState.error?.message}</FieldError>
          </Field>
        );
      }}
    />
  );
}

export const TextareaField = <T extends FieldValues, N extends FieldPath<T>, TOutput extends FieldValues = T>({
  placeholder,
  rows = 3,
  mono,
  ...rest
}: BaseFieldProps<T, N, TOutput> & {
  placeholder?: string | undefined;
  rows?: number | undefined;
  mono?: boolean | undefined;
}) => (
  <FormField {...rest}>
    {(field, { id, invalid, describedBy }) => (
      <Textarea
        {...field}
        id={id}
        rows={rows}
        value={field.value ?? ''}
        className={cn(mono && 'font-mono')}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        {...defined({ placeholder, disabled: rest.disabled })}
      />
    )}
  </FormField>
);

export const SelectField = <T extends FieldValues, N extends FieldPath<T>, TOutput extends FieldValues = T>({
  placeholder,
  options,
  ...rest
}: BaseFieldProps<T, N, TOutput> & {
  placeholder?: string | undefined;
  options: readonly { value: string; label: string }[];
}) => (
  <FormField {...rest}>
    {(field, { id, invalid, describedBy }) => (
      <Select
        value={field.value ?? null}
        onValueChange={(v) => {
          if (v !== null) field.onChange(v);
        }}
        items={[...options]}
        {...defined({ disabled: rest.disabled })}
      >
        <SelectTrigger id={id} className="w-full" aria-invalid={invalid} aria-describedby={describedBy}>
          <SelectValue {...defined({ placeholder })} />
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
    )}
  </FormField>
);

export function SwitchField<T extends FieldValues, N extends FieldPath<T>, TOutput extends FieldValues = T>(
  p: Omit<BaseFieldProps<T, N, TOutput>, 'required'>,
) {
  const id = useId();
  return (
    <Controller
      control={p.control}
      name={p.name}
      render={({ field }) => (
        <Field orientation="horizontal" data-disabled={p.disabled} className={p.className}>
          <div className="min-w-0 flex-1">
            <FieldLabel htmlFor={id}>{p.label}</FieldLabel>
            {p.description && <FieldDescription>{p.description}</FieldDescription>}
          </div>
          <Switch
            id={id}
            checked={Boolean(field.value)}
            onCheckedChange={field.onChange}
            {...defined({ disabled: p.disabled })}
          />
        </Field>
      )}
    />
  );
}

export function FormFieldArray<T extends FieldValues, N extends ArrayPath<T>, TOutput extends FieldValues = T>(p: {
  control: Control<T, unknown, TOutput>;
  name: N;
  label: string;
  description?: ReactNode | undefined;
  addLabel?: string | undefined;
  emptyLabel?: string | undefined;
  defaultItem: FieldArray<T, N> | (() => FieldArray<T, N>);
  disabled?: boolean | undefined;
  maxItems?: number | undefined;
  error?: string | undefined;
  className?: string | undefined;
  renderRow: (
    item: FieldArrayWithId<T, N, 'id'>,
    index: number,
    api: Pick<UseFieldArrayReturn<T, N, 'id'>, 'remove' | 'move' | 'append'> & { disabled: boolean },
  ) => ReactNode;
}) {
  const arr = useFieldArray({ control: p.control, name: p.name });
  const disabled = Boolean(p.disabled);
  const canAdd = !disabled && (p.maxItems === undefined || arr.fields.length < p.maxItems);
  const addItem = () =>
    arr.append(typeof p.defaultItem === 'function' ? (p.defaultItem as () => FieldArray<T, N>)() : p.defaultItem);
  return (
    <Field data-disabled={disabled} data-invalid={Boolean(p.error)} className={p.className}>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <FieldLabel>{p.label}</FieldLabel>
          {p.description && <FieldDescription>{p.description}</FieldDescription>}
        </div>
        <Button type="button" variant="outline" size="sm" disabled={!canAdd} onClick={addItem}>
          <Plus data-icon="inline-start" />
          {p.addLabel ?? '添加'}
        </Button>
      </div>
      {arr.fields.length === 0 ? (
        p.emptyLabel && <p className="text-xs text-muted-foreground">{p.emptyLabel}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {arr.fields.map((item, idx) => (
            <div key={item.id} className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                {p.renderRow(item, idx, { remove: arr.remove, move: arr.move, append: arr.append, disabled })}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`移除第 ${idx + 1} 项`}
                disabled={disabled}
                onClick={() => arr.remove(idx)}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </div>
          ))}
        </div>
      )}
      {p.error && <FieldError>{p.error}</FieldError>}
    </Field>
  );
}
