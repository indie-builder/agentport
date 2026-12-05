import type { ComponentProps, ReactNode, RefObject } from 'react';
import type { DefaultValues, FieldPath, FieldValues, UseFormReturn } from 'react-hook-form';
import type { z } from 'zod';
import { FormDialog, FormField } from '../../components/form-dialog.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { PageNote } from '../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import * as NI from '../../components/ui/number-input.js';
import { defined } from '../../components/ui/part-class.js';

export const RetryNote = (p: {
  title: string;
  desc: string;
  onRetry: () => unknown;
  disabled?: boolean;
}) => (
  <PageNote
    tone="danger"
    title={p.title}
    description={p.desc}
    action={
      <Button
        variant="outline"
        size="sm"
        disabled={Boolean(p.disabled)}
        onClick={() => void p.onRetry()}
      >
        重试
      </Button>
    }
  />
);

export const idleEmpty = (
  icon: ReactNode,
  title: string,
  description?: string,
  action?: ReactNode,
  scale: 'inline' | 'section' = 'section',
) => (
  <EmptyState
    variant="idle"
    scale={scale}
    icon={icon}
    title={title}
    {...defined({ description, action })}
  />
);

export type NumSpec<T extends FieldValues> = readonly [
  FieldPath<T>,
  string,
  number,
  'numeric' | 'decimal',
  string?,
];

export function SettingsNumDialog<
  TData,
  TValues extends FieldValues,
  TOutput extends FieldValues = TValues,
>(p: {
  open?: boolean;
  onClose: () => void;
  title: string;
  desc: string;
  query: { data: TData | undefined; isPending: boolean; error: unknown; refetch: () => unknown };
  errorTitle?: string;
  schema: z.ZodType<TOutput, TValues>;
  toDefaults: (data: TData) => DefaultValues<TValues>;
  onSubmit: (values: TOutput) => Promise<void>;
  draft: string;
  fields: readonly NumSpec<TValues>[];
  stepper?: boolean;
  inputCls?: string;
  submitLabel?: string;
  pendingLabel?: string;
  readOnly?: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null> | undefined;
  finalFocus?: ComponentProps<typeof InspectorSheet>['finalFocus'];
  before?: (form: UseFormReturn<TValues, unknown, TOutput>, off: boolean) => ReactNode;
  after?: (data: TData) => ReactNode;
}) {
  const s = p.query.data;
  if (!s) {
    const err = (
      <ErrorState
        error={p.query.error}
        onRetry={() => void p.query.refetch()}
        {...defined({ title: p.errorTitle })}
      />
    );
    return (
      <InspectorSheet
        size="sm"
        open={p.open ?? true}
        onOpenChange={(n) => !n && p.onClose()}
        title={p.title}
        description={p.desc}
        {...defined({ finalFocus: p.finalFocus })}
      >
        {p.query.isPending ? <LoadingState rows={3} /> : err}
      </InspectorSheet>
    );
  }
  const opts = defined({
    submitLabel: p.submitLabel,
    pendingLabel: p.pendingLabel,
    triggerRef: p.triggerRef,
    finalFocus: p.finalFocus,
  });
  return (
    <FormDialog
      open={p.open ?? true}
      onClose={p.onClose}
      title={p.title}
      description={p.desc}
      schema={p.schema}
      defaultValues={p.toDefaults(s)}
      draft={p.draft}
      submitDisabled={Boolean(p.readOnly)}
      onSubmit={p.onSubmit}
      {...opts}
    >
      {(form, { pending }) => {
        const off = pending || Boolean(p.readOnly);
        return (
          <>
            {p.before?.(form, off)}
            {p.fields.map(([name, label, step, mode, description]) => (
              <FormField
                key={name}
                control={form.control}
                name={name}
                label={label}
                disabled={off}
                {...defined({ description })}
              >
                {(f, m) => (
                  <NI.NumberInput
                    name={f.name}
                    value={Number.isFinite(f.value) ? (f.value as number) : null}
                    onValueChange={(n, d) =>
                      d?.reason === 'input-commit' ? d.cancel() : f.onChange(n ?? Number.NaN)
                    }
                    step={step}
                    disabled={off}
                    {...defined({ className: p.inputCls })}
                  >
                    <NI.NumberInputGroup>
                      {p.stepper && <NI.NumberInputDecrement />}
                      <NI.NumberInputControl
                        ref={f.ref}
                        id={m.id}
                        inputMode={mode}
                        onBlur={f.onBlur}
                        aria-invalid={m.invalid}
                        aria-describedby={m.describedBy}
                      />
                      {p.stepper && <NI.NumberInputIncrement />}
                    </NI.NumberInputGroup>
                  </NI.NumberInput>
                )}
              </FormField>
            ))}
            {p.after?.(s)}
          </>
        );
      }}
    </FormDialog>
  );
}
