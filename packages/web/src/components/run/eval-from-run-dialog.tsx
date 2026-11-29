import type { ComponentProps } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { shortId } from '../../lib/format.js';
import { useCreateEvalCaseFromRun } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import type { DialogShell } from '../dialog-shell.js';
import { FormDialog, FormField, SelectInput } from '../form-fields.js';
import { Checkbox } from '../ui/checkbox.js';
import { Field, FieldError, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Textarea } from '../ui/textarea.js';

const judgeOptions = [
  { value: 'contains', label: '包含匹配' },
  { value: 'llm', label: 'LLM 评判' },
];

const evalFromRunSchema = z.object({
  name: z.string().trim().min(1, '名称需要填写。').max(128, '名称不能超过 128 字。'),
  expectation: z
    .string()
    .trim()
    .min(1, '期望答案需要人工填写。')
    .max(5_000, '期望答案不能超过 5,000 字。'),
  judgeMode: z.enum(['contains', 'llm']),
  confirmed: z.boolean().refine((value) => value, { message: '请确认已人工核对期望答案。' }),
});

export function EvalFromRunDialog({
  runId,
  conversationTitle,
  prompt,
  feedbackId,
  finalFocus,
  onClose,
}: {
  runId: string;
  conversationTitle: string;
  prompt: string;
  feedbackId?: string;
  finalFocus?: ComponentProps<typeof DialogShell>['finalFocus'];
  onClose: () => void;
}) {
  const create = useCreateEvalCaseFromRun();
  const defaultName = (conversationTitle.trim() || `运行 ${shortId(runId)}`).slice(0, 128);
  const form = useZodForm(evalFromRunSchema, {
    defaultValues: { name: defaultName, expectation: '', judgeMode: 'contains', confirmed: false },
  });
  const { errors } = form.formState;
  const confirmed = form.watch('confirmed');
  const judgeMode = form.watch('judgeMode');
  const pending = create.isPending;
  const formId = `eval-from-run-${runId}`;

  const submit = form.handleSubmit((values) => {
    if (pending) return;
    create.mutate(
      {
        runId,
        name: values.name,
        expectation: values.expectation,
        judgeMode: values.judgeMode,
        confirmed: true,
        ...(feedbackId === undefined ? {} : { feedbackId }),
      },
      {
        onSuccess: () => {
          toastSuccess('已创建评估用例');
          form.reset(values);
          onClose();
        },
        onError: toastError,
      },
    );
  });

  return (
    <FormDialog
      open
      onClose={onClose}
      title="新建评估用例"
      description="输入取自本次运行；期望答案需要人工填写。"
      formId={formId}
      finalFocus={finalFocus}
      isDirty={form.formState.isDirty}
      isSubmitting={pending}
      onSubmit={submit}
      submitLabel="创建"
      submittingLabel="创建中…"
      confirmDiscard={{ draft: '这条评估用例的草稿会丢失。' }}
    >
      <FieldGroup className="gap-4">
        <FormField
          label="名称"
          htmlFor={`${formId}-name`}
          required
          disabled={pending}
          error={errors.name?.message}
          errorId={`${formId}-name-error`}
          className="gap-1.5"
        >
          <Input
            {...form.register('name')}
            id={`${formId}-name`}
            disabled={pending}
            required
            aria-required="true"
            aria-invalid={Boolean(errors.name)}
            aria-describedby={errors.name ? `${formId}-name-error` : undefined}
          />
        </FormField>
        <FormField label="输入" htmlFor={`${formId}-prompt`} className="gap-1.5">
          <Textarea
            id={`${formId}-prompt`}
            variant="sunken"
            value={prompt}
            readOnly
            rows={3}
            aria-readonly="true"
            className="max-h-40 overflow-y-auto"
          />
        </FormField>
        <FormField
          label="判分方式"
          htmlFor={`${formId}-judge-mode`}
          disabled={pending}
          className="gap-1.5"
        >
          <Controller
            control={form.control}
            name="judgeMode"
            render={({ field }) => (
              <SelectInput
                id={`${formId}-judge-mode`}
                value={field.value}
                onValueChange={field.onChange}
                options={judgeOptions}
                disabled={pending}
                triggerRef={field.ref}
                onBlur={field.onBlur}
              />
            )}
          />
        </FormField>
        <FormField
          label={judgeMode === 'llm' ? '评判标准' : '期望答案'}
          htmlFor={`${formId}-expectation`}
          required
          disabled={pending}
          error={errors.expectation?.message}
          errorId={`${formId}-expectation-error`}
          className="gap-1.5"
        >
          <Textarea
            {...form.register('expectation')}
            id={`${formId}-expectation`}
            disabled={pending}
            required
            aria-required="true"
            rows={5}
            aria-invalid={Boolean(errors.expectation)}
            aria-describedby={errors.expectation ? `${formId}-expectation-error` : undefined}
            placeholder={
              judgeMode === 'llm'
                ? 'LLM 判定通过的条件，例如：必须说明无法确认并拒绝编造'
                : '输出中应出现的文本（不区分大小写）'
            }
          />
        </FormField>
        <Field
          orientation="horizontal"
          className="items-start gap-2"
          data-invalid={Boolean(errors.confirmed)}
          data-disabled={pending}
        >
          <Checkbox
            id={`${formId}-confirmed`}
            checked={confirmed}
            disabled={pending}
            aria-invalid={Boolean(errors.confirmed)}
            aria-describedby={errors.confirmed ? `${formId}-confirmed-error` : undefined}
            onCheckedChange={(checked) =>
              form.setValue('confirmed', checked, { shouldDirty: true, shouldValidate: true })
            }
          />
          <div className="flex min-w-0 flex-col gap-1">
            <FieldLabel htmlFor={`${formId}-confirmed`} variant="plain">
              我已人工核对期望答案，不使用原回答作为正确答案
            </FieldLabel>
            <FieldError id={`${formId}-confirmed-error`}>{errors.confirmed?.message}</FieldError>
          </div>
        </Field>
      </FieldGroup>
    </FormDialog>
  );
}
