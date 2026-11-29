import { type ComponentProps, type FormEvent, type ReactNode, type Ref, useId } from 'react';
import { cn } from '../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../lib/dialog-guard.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { DialogShell } from './dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from './draft-guard.js';
import { RequiredMark } from './required-mark.js';
import { Button } from './ui/button.js';
import { Dialog } from './ui/dialog.js';
import { Field, FieldDescription, FieldError, FieldLabel } from './ui/field.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from './ui/number-input.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './ui/select.js';

function defined<T extends Record<string, unknown>>(
  obj: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export interface FormFieldProps {
  label: ReactNode;
  htmlFor?: string | undefined;
  required?: boolean | undefined;
  description?: ReactNode | undefined;
  error?: string | null | undefined;
  disabled?: boolean | undefined;
  orientation?: 'vertical' | 'horizontal' | 'responsive' | undefined;
  className?: string | undefined;
  descriptionId?: string | undefined;
  errorId?: string | undefined;
  children: ReactNode;
}

export function FormField({
  label,
  htmlFor,
  required = false,
  description,
  error,
  disabled = false,
  orientation,
  className,
  descriptionId,
  errorId,
  children,
}: FormFieldProps) {
  const hintId = descriptionId ?? (htmlFor ? `${htmlFor}-hint` : undefined);
  const errId = errorId ?? (htmlFor ? `${htmlFor}-error` : undefined);
  return (
    <Field
      data-invalid={error ? true : undefined}
      data-disabled={disabled ? true : undefined}
      {...defined({ orientation })}
      {...defined({ className })}
    >
      <FieldLabel {...defined({ htmlFor })}>
        {label}
        {required ? <RequiredMark /> : null}
      </FieldLabel>
      {children}
      {description ? (
        <FieldDescription {...defined({ id: hintId })}>{description}</FieldDescription>
      ) : null}
      {error ? <FieldError {...defined({ id: errId })}>{error}</FieldError> : null}
    </Field>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean | undefined;
}

export interface SelectInputProps {
  value: string | undefined;
  onValueChange: (value: string) => void;
  options: readonly SelectOption[];
  placeholder?: string | undefined;
  id?: string | undefined;
  disabled?: boolean | undefined;
  'aria-label'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
  'aria-describedby'?: string | undefined;
  triggerClassName?: string | undefined;
  emptyLabel?: string | undefined;
  onBlur?: (() => void) | undefined;
  triggerRef?: Ref<HTMLButtonElement> | undefined;
}

export function SelectInput({
  value,
  onValueChange,
  options,
  placeholder,
  id,
  disabled = false,
  'aria-label': ariaLabel,
  'aria-invalid': ariaInvalid,
  'aria-describedby': ariaDescribedBy,
  triggerClassName,
  emptyLabel = '暂无可选项',
  onBlur,
  triggerRef,
}: SelectInputProps) {
  return (
    <Select
      value={value ?? ''}
      items={options.map((option) => ({ value: option.value, label: option.label }))}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next);
      }}
    >
      <SelectTrigger
        {...defined({
          id,
          ref: triggerRef,
          onBlur,
          'aria-label': ariaLabel,
          'aria-invalid': ariaInvalid,
          'aria-describedby': ariaDescribedBy,
        })}
        className={cn('w-full min-w-0', triggerClassName)}
      >
        <SelectValue {...defined({ placeholder })} />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {options.length === 0 ? (
            <SelectItem value="__empty" disabled>
              {emptyLabel}
            </SelectItem>
          ) : (
            options.map((option) => (
              <SelectItem
                key={option.value}
                value={option.value}
                {...defined({ disabled: option.disabled })}
              >
                {option.label}
              </SelectItem>
            ))
          )}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

export interface NumberFieldProps {
  value: number | null;
  onValueChange: (value: number | null) => void;
  min?: number | undefined;
  max?: number | undefined;
  step?: number | undefined;
  name?: string | undefined;
  id?: string | undefined;
  disabled?: boolean | undefined;
  readOnly?: boolean | undefined;
  required?: boolean | undefined;
  placeholder?: string | undefined;
  inputMode?: ComponentProps<typeof NumberInputControl>['inputMode'] | undefined;
  mono?: boolean | undefined;
  className?: string | undefined;
  controlRef?: Ref<HTMLInputElement> | undefined;
  onBlur?: ComponentProps<typeof NumberInputControl>['onBlur'] | undefined;
  'aria-label'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
  'aria-describedby'?: string | undefined;
}

export function NumberField({
  value,
  onValueChange,
  min,
  max,
  step = 1,
  name,
  id,
  disabled = false,
  readOnly = false,
  required = false,
  placeholder,
  inputMode,
  mono = false,
  className,
  controlRef,
  onBlur,
  'aria-label': ariaLabel,
  'aria-invalid': ariaInvalid,
  'aria-describedby': ariaDescribedBy,
}: NumberFieldProps) {
  return (
    <NumberInput
      {...defined({ name, min, max, className })}
      value={value !== null && Number.isFinite(value) ? value : null}
      onValueChange={(next, details) => {
        if (details?.reason === 'input-commit') {
          details.cancel();
          return;
        }
        onValueChange(next);
      }}
      step={step}
      disabled={disabled}
      readOnly={readOnly}
      required={required}
    >
      <NumberInputGroup>
        <NumberInputDecrement />
        <NumberInputControl
          {...defined({
            id,
            ref: controlRef,
            placeholder,
            inputMode,
            onBlur,
            'aria-label': ariaLabel,
            'aria-invalid': ariaInvalid,
            'aria-describedby': ariaDescribedBy,
          })}
          mono={mono}
        />
        <NumberInputIncrement />
      </NumberInputGroup>
    </NumberInput>
  );
}

const DIALOG_SIZE_CLASS = {
  sm: 'max-w-md sm:max-w-md',
  md: 'max-w-lg sm:max-w-lg',
  lg: 'max-w-140 sm:max-w-140',
  xl: 'max-w-215 sm:max-w-215',
} as const;

export interface FormDialogControls {
  close: () => void;
  finish: () => void;
}

export interface FormDialogProps {
  open?: boolean | undefined;
  onClose: () => void;
  title: string;
  description?: string | undefined;
  size?: keyof typeof DIALOG_SIZE_CLASS | undefined;
  className?: ComponentProps<typeof DialogShell>['className'] | undefined;
  formClassName?: string | undefined;
  formId?: string | undefined;
  finalFocus?: ComponentProps<typeof DialogShell>['finalFocus'] | undefined;
  isDirty?: boolean | undefined;
  isSubmitting?: boolean | undefined;
  onSubmit?: ((event: FormEvent<HTMLFormElement>) => void | Promise<void>) | undefined;
  submitLabel?: string | undefined;
  submittingLabel?: string | undefined;
  cancelLabel?: string | undefined;
  submitDisabled?: boolean | undefined;
  readOnly?: boolean | undefined;
  error?: string | null | undefined;
  confirmDiscard?:
    | {
        title?: string | undefined;
        description?: string | undefined;
        draft?: string | undefined;
        closeDraft?: string | undefined;
      }
    | undefined;
  footer?: ReactNode | ((controls: FormDialogControls) => ReactNode) | undefined;
  children: ReactNode | ((controls: FormDialogControls) => ReactNode);
}

export function FormDialog({
  open = true,
  onClose,
  title,
  description,
  size = 'lg',
  className,
  formClassName,
  formId: providedFormId,
  finalFocus,
  isDirty = false,
  isSubmitting = false,
  onSubmit,
  submitLabel = '保存',
  submittingLabel = '保存中…',
  cancelLabel = '取消',
  submitDisabled = false,
  readOnly = false,
  error,
  confirmDiscard,
  footer,
  children,
}: FormDialogProps) {
  const generatedFormId = useId();
  const formId = providedFormId ?? generatedFormId;
  const dialog = useDialogClose(onClose, open);
  const guard = useDraftGuard(isDirty, isSubmitting, dialog.close);
  const controls: FormDialogControls = { close: guard.close, finish: guard.finish };

  const renderedBody = typeof children === 'function' ? children(controls) : children;
  const renderedFooter =
    footer === null ? null : typeof footer === 'function' ? (
      footer(controls)
    ) : footer !== undefined ? (
      footer
    ) : (
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" onClick={guard.close} disabled={isSubmitting}>
          {readOnly ? '关闭' : cancelLabel}
        </Button>
        {readOnly ? null : (
          <Button
            type="submit"
            form={formId}
            disabled={isSubmitting || submitDisabled}
            aria-busy={isSubmitting}
          >
            {isSubmitting ? submittingLabel : submitLabel}
          </Button>
        )}
      </div>
    );

  const draftText = confirmDiscard?.description ?? confirmDiscard?.draft ?? '填写的内容会丢失。';
  const discardTitle = confirmDiscard?.title;

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(isSubmitting, guard.close)}
    >
      <DialogShell
        title={title}
        {...defined({ description, finalFocus })}
        closeDisabled={isSubmitting}
        className={(state) =>
          cn(
            DIALOG_SIZE_CLASS[size],
            typeof className === 'function' ? className(state) : className,
          )
        }
        {...(renderedFooter === null ? {} : { footer: renderedFooter })}
      >
        {onSubmit ? (
          <form
            id={formId}
            aria-label={title}
            noValidate
            className={cn('flex flex-col gap-4', formClassName)}
            onSubmit={(event) => {
              event.preventDefault();
              if (!readOnly && !isSubmitting) void onSubmit(event);
            }}
          >
            {renderedBody}
            {error ? <FieldError>{error}</FieldError> : null}
          </form>
        ) : (
          <div className={cn('flex flex-col gap-4', formClassName)}>
            {renderedBody}
            {error ? <FieldError>{error}</FieldError> : null}
          </div>
        )}
        {discardTitle ? (
          [
            {
              key: 'close',
              open: guard.confirmDiscard,
              onClose: () => guard.setConfirmDiscard(false),
              desc: confirmDiscard?.closeDraft ?? draftText,
              confirmLabel: '放弃并关闭',
              onConfirm: async () => {
                if (!isSubmitting) guard.finish();
              },
            },
            {
              key: 'leave',
              open: guard.blocker.status === 'blocked',
              onClose: () => guard.blocker.reset?.(),
              desc: isSubmitting ? '正在保存，请等待请求完成。' : draftText,
              confirmLabel: '放弃并离开',
              onConfirm: async () => guard.blocker.proceed(),
            },
          ].map((item) => (
            <ConfirmDialog
              key={item.key}
              open={item.open}
              onClose={item.onClose}
              title={discardTitle}
              description={item.desc}
              confirmLabel={item.confirmLabel}
              confirmDisabled={isSubmitting}
              onConfirm={item.onConfirm}
            />
          ))
        ) : (
          <DraftGuardDialogs
            guard={guard}
            draft={draftText}
            {...defined({ closeDraft: confirmDiscard?.closeDraft })}
            pending={isSubmitting}
          />
        )}
      </DialogShell>
    </Dialog>
  );
}
