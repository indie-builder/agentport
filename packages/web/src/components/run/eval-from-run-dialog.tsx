import type { ComponentProps } from 'react';
import { z } from 'zod';
import { shortId } from '../../lib/format.js';
import { useCreateEvalCaseFromRun } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import type { DialogShell } from '../dialog-shell.js';
import {
  FormDialog,
  FormField,
  RhfCheckbox,
  RhfInput,
  RhfSelect,
  RhfTextarea,
} from '../form-fields.js';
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

export function EvalFromRunDialog(p: {
  runId: string;
  conversationTitle: string;
  prompt: string;
  feedbackId?: string;
  finalFocus?: ComponentProps<typeof DialogShell>['finalFocus'];
  onClose: () => void;
}) {
  const create = useCreateEvalCaseFromRun();
  const form = useZodForm(evalFromRunSchema, {
    defaultValues: {
      name: (p.conversationTitle.trim() || `运行 ${shortId(p.runId)}`).slice(0, 128),
      expectation: '',
      judgeMode: 'contains',
      confirmed: false,
    },
  });
  const judgeMode = form.watch('judgeMode');
  const pending = create.isPending;
  const formId = `eval-from-run-${p.runId}`;

  const submit = form.handleSubmit((values) => {
    if (pending) return;
    create.mutate(
      {
        runId: p.runId,
        name: values.name,
        expectation: values.expectation,
        judgeMode: values.judgeMode,
        confirmed: true,
        ...(p.feedbackId === undefined ? {} : { feedbackId: p.feedbackId }),
      },
      {
        onSuccess: () => {
          toastSuccess('已创建评估用例');
          form.reset(values);
          p.onClose();
        },
        onError: toastError,
      },
    );
  });

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title="新建评估用例"
      description="输入取自本次运行；期望答案需要人工填写。"
      formId={formId}
      finalFocus={p.finalFocus}
      isDirty={form.formState.isDirty}
      isSubmitting={pending}
      onSubmit={submit}
      submitLabel="创建"
      submittingLabel="创建中…"
      confirmDiscard={{ draft: '这条评估用例的草稿会丢失。' }}
    >
      <RhfInput
        control={form.control}
        name="name"
        id={`${formId}-name`}
        label="名称"
        required
        disabled={pending}
      />
      <FormField label="输入" htmlFor={`${formId}-prompt`}>
        <Textarea
          id={`${formId}-prompt`}
          variant="sunken"
          value={p.prompt}
          readOnly
          rows={3}
          aria-readonly="true"
          className="max-h-40 overflow-y-auto"
        />
      </FormField>
      <RhfSelect
        control={form.control}
        name="judgeMode"
        id={`${formId}-judge-mode`}
        label="判分方式"
        options={judgeOptions}
        disabled={pending}
      />
      <RhfTextarea
        control={form.control}
        name="expectation"
        id={`${formId}-expectation`}
        label={judgeMode === 'llm' ? '评判标准' : '期望答案'}
        required
        disabled={pending}
        rows={5}
        placeholder={
          judgeMode === 'llm'
            ? 'LLM 判定通过的条件，例如：必须说明无法确认并拒绝编造'
            : '输出中应出现的文本（不区分大小写）'
        }
      />
      <RhfCheckbox
        control={form.control}
        name="confirmed"
        id={`${formId}-confirmed`}
        label="我已人工核对期望答案，不使用原回答作为正确答案"
        disabled={pending}
      />
    </FormDialog>
  );
}
