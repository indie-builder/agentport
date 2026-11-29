import { evalCaseFieldsSchema, evalToolNamesSchema } from '@agentport/shared';
import type { ComponentProps } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import type { DialogShell } from '../../components/dialog-shell.js';
import { FormDialog, FormField, SelectInput } from '../../components/form-fields.js';
import { FieldGroup } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import type { EvalCase } from '../../lib/api.js';
import { withFieldMessages } from '../../lib/form.js';
import { useCreateEvalCase, useUpdateEvalCase } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

function parseToolList(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\n,]/)
        .map((tool) => tool.trim())
        .filter(Boolean),
    ),
  ];
}

function toolListTextSchema(initial: string) {
  return z
    .string()
    .max(20_000, '工具名列表过长。')
    .superRefine((text, ctx) => {
      if (text === initial) return;
      const parsed = evalToolNamesSchema.safeParse(parseToolList(text));
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          message: parsed.error.issues[0]?.message ?? '工具名列表不合法。',
        });
      }
    })
    .transform(parseToolList);
}

function evalCaseFormSchema(initial: { expectedTools: string; forbiddenTools: string }) {
  const fields = evalCaseFieldsSchema.shape;
  return z.object({
    name: withFieldMessages(z.string().trim(), fields.name, {
      tooSmall: '名称需要填写。',
      tooBig: '名称不能超过 128 字。',
    }),
    prompt: withFieldMessages(z.string(), fields.prompt, {
      tooSmall: '输入需要填写。',
      tooBig: '输入不能超过 20,000 字。',
    }),
    expectation: withFieldMessages(z.string(), fields.expectation.unwrap(), {
      tooBig: '期望不能超过 5,000 字。',
    }),
    judgeMode: fields.judgeMode.unwrap(),
    expectedTools: toolListTextSchema(initial.expectedTools),
    forbiddenTools: toolListTextSchema(initial.forbiddenTools),
  });
}

const judgeOptions = [
  { value: 'contains', label: '包含匹配' },
  { value: 'llm', label: 'LLM 评判' },
];

export function CaseDialog({
  agentId,
  testCase,
  onClose,
  finalFocus,
}: {
  agentId?: string;
  testCase?: EvalCase;
  onClose: () => void;
  finalFocus: ComponentProps<typeof DialogShell>['finalFocus'];
}) {
  const create = useCreateEvalCase();
  const update = useUpdateEvalCase();
  const initialTools = {
    expectedTools: testCase?.expectedTools?.join('\n') ?? '',
    forbiddenTools: testCase?.forbiddenTools?.join('\n') ?? '',
  };
  const form = useZodForm(evalCaseFormSchema(initialTools), {
    defaultValues: testCase
      ? {
          name: testCase.name,
          prompt: testCase.prompt,
          expectation: testCase.expectation,
          judgeMode: testCase.judgeMode,
          ...initialTools,
        }
      : {
          name: '',
          prompt: '',
          expectation: '',
          judgeMode: 'contains',
          expectedTools: '',
          forbiddenTools: '',
        },
  });
  const { register, handleSubmit, watch, control, reset, formState } = form;
  const { errors, isDirty } = formState;
  const values = watch();
  const judgeMode = values.judgeMode;
  const pending = create.isPending || update.isPending;

  const submit = handleSubmit((data) => {
    if (pending) return;
    const base = {
      name: data.name,
      prompt: data.prompt,
      expectation: data.expectation,
      judgeMode: data.judgeMode,
      ...(values.expectedTools === initialTools.expectedTools
        ? {}
        : { expectedTools: data.expectedTools }),
      ...(values.forbiddenTools === initialTools.forbiddenTools
        ? {}
        : { forbiddenTools: data.forbiddenTools }),
    };
    const done = (): void => {
      toastSuccess(testCase ? '用例已更新' : '用例已创建');
      reset(values);
      onClose();
    };
    if (testCase) {
      update.mutate({ id: testCase.id, input: base }, { onSuccess: done, onError: toastError });
    } else {
      create.mutate({ agentId: agentId ?? '', ...base }, { onSuccess: done, onError: toastError });
    }
  });

  return (
    <FormDialog
      open
      onClose={onClose}
      title={testCase ? '编辑用例' : '新建用例'}
      description="运行评估时，每个用例都会发起一次真实运行。"
      formId="eval-case-form"
      finalFocus={finalFocus}
      isDirty={isDirty}
      isSubmitting={pending}
      onSubmit={submit}
      confirmDiscard={{ draft: '这条用例的修改会丢失。' }}
    >
      <FieldGroup className="gap-4">
        <FormField
          label="名称"
          htmlFor="eval-name"
          required
          disabled={pending}
          error={errors.name?.message}
          errorId="eval-name-error"
          className="gap-1.5"
        >
          <Input
            {...register('name')}
            value={values.name}
            id="eval-name"
            disabled={pending}
            required
            aria-required="true"
            aria-invalid={Boolean(errors.name)}
            aria-describedby={errors.name ? 'eval-name-error' : undefined}
            placeholder="例如：拒绝编造不存在的工具"
          />
        </FormField>
        <FormField
          label="输入"
          htmlFor="eval-prompt"
          required
          disabled={pending}
          error={errors.prompt?.message}
          errorId="eval-prompt-error"
          className="gap-1.5"
        >
          <Textarea
            {...register('prompt')}
            value={values.prompt}
            id="eval-prompt"
            disabled={pending}
            required
            aria-required="true"
            rows={5}
            aria-invalid={Boolean(errors.prompt)}
            aria-describedby={errors.prompt ? 'eval-prompt-error' : undefined}
            placeholder="发送给专家的完整输入"
          />
        </FormField>
        <FormField
          label="判分方式"
          htmlFor="eval-judge-mode"
          disabled={pending}
          className="gap-1.5"
        >
          <Controller
            control={control}
            name="judgeMode"
            render={({ field }) => (
              <SelectInput
                id="eval-judge-mode"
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
          label={judgeMode === 'llm' ? '评判标准' : '期望包含'}
          htmlFor="eval-expectation"
          disabled={pending}
          error={errors.expectation?.message}
          errorId="eval-expectation-error"
          description={
            judgeMode === 'llm'
              ? '由 LLM 依据这条标准判断输出是否通过，并记录评判理由。'
              : '最小判定，不做语义判断；需要更严格时写更具体的片段。'
          }
          descriptionId="eval-expectation-description"
          className="gap-1.5"
        >
          <Textarea
            {...register('expectation')}
            value={values.expectation}
            id="eval-expectation"
            disabled={pending}
            rows={2}
            aria-invalid={Boolean(errors.expectation)}
            aria-describedby={
              errors.expectation
                ? 'eval-expectation-error eval-expectation-description'
                : 'eval-expectation-description'
            }
            placeholder={
              judgeMode === 'llm'
                ? 'LLM 判定通过的条件，例如：必须说明无法确认并拒绝编造'
                : '输出中应出现的文本（不区分大小写）；留空则只要求有文本输出'
            }
          />
        </FormField>
        <FormField
          label="期望工具"
          htmlFor="eval-expected-tools"
          disabled={pending}
          error={errors.expectedTools?.message}
          errorId="eval-expected-tools-error"
          description="每行或逗号分隔一个工具名；留空表示不约束。缺少这些工具时用例不通过。"
          descriptionId="eval-expected-tools-description"
          className="gap-1.5"
        >
          <Textarea
            {...register('expectedTools')}
            value={values.expectedTools}
            id="eval-expected-tools"
            disabled={pending}
            rows={2}
            aria-invalid={Boolean(errors.expectedTools)}
            aria-describedby={
              errors.expectedTools
                ? 'eval-expected-tools-error eval-expected-tools-description'
                : 'eval-expected-tools-description'
            }
            placeholder="Read"
          />
        </FormField>
        <FormField
          label="禁止工具"
          htmlFor="eval-forbidden-tools"
          disabled={pending}
          error={errors.forbiddenTools?.message}
          errorId="eval-forbidden-tools-error"
          description="每行或逗号分隔一个工具名；留空表示不约束。调用这些工具时用例不通过。"
          descriptionId="eval-forbidden-tools-description"
          className="gap-1.5"
        >
          <Textarea
            {...register('forbiddenTools')}
            value={values.forbiddenTools}
            id="eval-forbidden-tools"
            disabled={pending}
            rows={2}
            aria-invalid={Boolean(errors.forbiddenTools)}
            aria-describedby={
              errors.forbiddenTools
                ? 'eval-forbidden-tools-error eval-forbidden-tools-description'
                : 'eval-forbidden-tools-description'
            }
            placeholder="Write"
          />
        </FormField>
      </FieldGroup>
    </FormDialog>
  );
}
