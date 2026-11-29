import { type ContentPolicy, contentPolicyCreateSchema } from '@agentport/shared';
import { useRef, useState } from 'react';
import { Controller, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField, NumberField, SelectInput } from '../../components/form-fields.js';
import { Field, FieldGroup, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Switch } from '../../components/ui/switch.js';
import { Textarea } from '../../components/ui/textarea.js';
import { errorMessage } from '../../lib/api.js';
import { useCreateSecurityPolicy, useUpdateSecurityPolicy } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  ACTION_OPTIONS,
  DIRECTION_OPTIONS,
  MATCH_OPTIONS,
  OUTBOUND_ACTION_OPTIONS,
} from './shared.js';

const policyFormSchema = contentPolicyCreateSchema
  .pick({
    name: true,
    description: true,
    direction: true,
    action: true,
    matchType: true,
    pattern: true,
    priority: true,
    enabled: true,
  })
  .extend({ caseSensitive: z.boolean(), agentId: z.string().max(160) });

type PolicyFormValues = z.infer<typeof policyFormSchema>;

export function PolicyDialog({ policy, onClose }: { policy?: ContentPolicy; onClose: () => void }) {
  const create = useCreateSecurityPolicy();
  const update = useUpdateSecurityPolicy();
  const finishRef = useRef<(() => void) | null>(null);
  const { register, control, getValues, setValue, handleSubmit, formState } = useZodForm(
    policyFormSchema,
    {
      defaultValues: {
        name: policy?.name ?? '',
        description: policy?.description ?? '',
        direction: policy?.direction ?? 'inbound',
        action:
          policy?.direction === 'outbound' && policy.action === 'require_approval'
            ? 'block'
            : (policy?.action ?? 'block'),
        matchType: policy?.matchType ?? 'keyword',
        pattern: policy?.pattern ?? '',
        caseSensitive: policy?.caseSensitive ?? false,
        agentId: policy?.agentId ?? '',
        priority: policy?.priority ?? 100,
        enabled: policy?.enabled ?? true,
      },
    },
  );
  const direction = useWatch({ control, name: 'direction' });
  const actionOptions = direction === 'outbound' ? OUTBOUND_ACTION_OPTIONS : ACTION_OPTIONS;
  const { errors, isDirty } = formState;
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = (create.isPending || update.isPending) && !saved;

  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      const input = { ...values, agentId: values.agentId.trim() || null };
      try {
        await (policy ? update.mutateAsync({ id: policy.id, input }) : create.mutateAsync(input));
        toastSuccess(policy ? '策略已更新' : '策略已创建');
        setSaved(true);
        finishRef.current?.();
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    () => setError(null),
  );

  const textInput = (
    name: 'name' | 'pattern' | 'agentId',
    id: string,
    hint?: string,
    placeholder?: string,
  ) => (
    <Input
      id={id}
      autoComplete="off"
      placeholder={placeholder}
      disabled={pending}
      aria-invalid={Boolean(errors[name])}
      aria-describedby={errors[name] ? `${id}-error` : hint ? `${id}-hint` : undefined}
      {...register(name)}
    />
  );

  return (
    <FormDialog
      title={policy ? '编辑策略' : '新建策略'}
      description="策略按优先级从高到低匹配，命中后执行所选动作。"
      size="lg"
      className="max-w-xl sm:max-w-xl"
      isDirty={!saved && isDirty}
      isSubmitting={pending}
      submitLabel={policy ? '保存更改' : '创建策略'}
      submittingLabel="正在保存…"
      error={error}
      onClose={onClose}
      onSubmit={() => submit()}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FieldGroup className="gap-5">
            <div className="grid gap-5 sm:grid-cols-2">
              <FormField
                label="名称"
                htmlFor="policy-name"
                required
                error={errors.name?.message}
                disabled={pending}
              >
                {textInput('name', 'policy-name')}
              </FormField>
              <FormField
                label="优先级"
                htmlFor="policy-priority"
                error={errors.priority?.message}
                disabled={pending}
              >
                <Controller
                  control={control}
                  name="priority"
                  render={({ field }) => (
                    <NumberField
                      id="policy-priority"
                      name={field.name}
                      value={
                        typeof field.value === 'number' && Number.isFinite(field.value)
                          ? field.value
                          : null
                      }
                      onValueChange={(next) => field.onChange(next ?? Number.NaN)}
                      onBlur={field.onBlur}
                      controlRef={field.ref}
                      inputMode="numeric"
                      disabled={pending}
                      aria-invalid={Boolean(errors.priority)}
                    />
                  )}
                />
              </FormField>
            </div>

            <FormField
              label="描述"
              htmlFor="policy-description"
              error={errors.description?.message}
              disabled={pending}
            >
              <Textarea
                id="policy-description"
                rows={2}
                disabled={pending}
                aria-invalid={Boolean(errors.description)}
                aria-describedby={errors.description ? 'policy-description-error' : undefined}
                {...register('description')}
              />
            </FormField>

            <div className="grid gap-5 sm:grid-cols-3">
              {(
                [
                  ['direction', 'policy-direction', '方向', DIRECTION_OPTIONS],
                  ['action', 'policy-action', '动作', actionOptions],
                  ['matchType', 'policy-match-type', '匹配类型', MATCH_OPTIONS],
                ] as const
              ).map(([name, id, label, options]) => (
                <FormField
                  key={name}
                  label={label}
                  htmlFor={id}
                  error={errors[name]?.message}
                  disabled={pending}
                >
                  <Controller
                    control={control}
                    name={name}
                    render={({ field }) => (
                      <SelectInput
                        id={id}
                        value={field.value}
                        options={options}
                        disabled={pending}
                        triggerRef={field.ref}
                        onBlur={field.onBlur}
                        onValueChange={(next) => {
                          field.onChange(next as PolicyFormValues[typeof name]);
                          if (
                            name === 'direction' &&
                            next === 'outbound' &&
                            getValues('action') === 'require_approval'
                          ) {
                            setValue('action', 'block', {
                              shouldDirty: true,
                              shouldValidate: true,
                            });
                          }
                        }}
                      />
                    )}
                  />
                </FormField>
              ))}
            </div>

            <FormField
              label="匹配规则"
              htmlFor="policy-pattern"
              required
              description="关键词用原文，正则或密钥按所选匹配类型填写。"
              error={errors.pattern?.message}
              disabled={pending}
            >
              {textInput('pattern', 'policy-pattern', '1')}
            </FormField>

            <div className="grid gap-5 sm:grid-cols-2">
              <FormField
                label="专家范围"
                htmlFor="policy-agent"
                description="填写专家 ID 时只作用于该专家，留空表示全部专家。"
                error={errors.agentId?.message}
                disabled={pending}
              >
                {textInput('agentId', 'policy-agent', '1', '全部专家')}
              </FormField>
              <div className="flex flex-col gap-5">
                {(
                  [
                    ['caseSensitive', 'policy-case-sensitive', '区分大小写', false],
                    ['enabled', 'policy-enabled', '启用', true],
                  ] as const
                ).map(([name, id, label, fallback]) => (
                  <Field
                    key={name}
                    orientation="horizontal"
                    className="items-center gap-3"
                    data-disabled={pending}
                  >
                    <FieldLabel htmlFor={id}>{label}</FieldLabel>
                    <Controller
                      control={control}
                      name={name}
                      render={({ field }) => (
                        <Switch
                          id={id}
                          ref={field.ref}
                          checked={field.value ?? fallback}
                          disabled={pending}
                          onCheckedChange={field.onChange}
                          onBlur={field.onBlur}
                        />
                      )}
                    />
                  </Field>
                ))}
              </div>
            </div>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
