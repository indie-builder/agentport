import { type ModelProvider, modelProviderCreateSchema } from '@agentport/shared';
import { useRef, useState } from 'react';
import { z } from 'zod';
import {
  FormDialog,
  FormField,
  RhfInput,
  RhfNumber,
  RhfSwitch,
} from '../../components/form-fields.js';
import { FieldGroup } from '../../components/ui/field.js';
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from '../../components/ui/password-input.js';
import { errorMessage } from '../../lib/api.js';
import { useCreateModelProvider, useUpdateModelProvider } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const providerFormSchema = modelProviderCreateSchema
  .pick({ name: true, baseUrl: true, priority: true, enabled: true, monthlyBudgetUsd: true })
  .extend({
    models: z.string().min(1, '至少填写一个模型。'),
    credential: z
      .string()
      .max(4096)
      .regex(/^[\x21-\x7E]*$/, '只能包含可见 ASCII 字符'),
    alertRatio: z.number().min(0, '不能小于 0。').max(1, '不能大于 1。'),
  });

export function ProviderDialog({
  provider,
  onClose,
  finalFocus,
}: {
  provider?: ModelProvider;
  onClose: () => void;
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  const create = useCreateModelProvider();
  const update = useUpdateModelProvider();
  const finishRef = useRef<() => void>(onClose);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const form = useZodForm(providerFormSchema, {
    defaultValues: {
      name: provider?.name ?? '',
      baseUrl: provider?.baseUrl ?? '',
      models: provider?.models.join(', ') ?? '',
      credential: '',
      priority: provider?.priority ?? 100,
      enabled: provider?.enabled ?? true,
      monthlyBudgetUsd: provider?.monthlyBudgetUsd ?? null,
      alertRatio: provider?.alertRatio ?? 0.8,
    },
  });
  const { register, control, handleSubmit, setError: setFieldError, formState } = form;
  const { errors, isDirty } = formState;
  const cred = register('credential');
  const pending = (create.isPending || update.isPending) && !saved;

  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      const models = values.models
        .split(/[,，\n]/)
        .map((m) => m.trim())
        .filter(Boolean);
      if (models.length === 0) {
        setFieldError('models', { message: '至少填写一个模型。' });
        return;
      }
      const credential = values.credential.trim();
      if (!provider && !credential) {
        setFieldError('credential', { message: '请填写凭证。' });
        return;
      }
      try {
        const base = {
          name: values.name,
          baseUrl: values.baseUrl,
          models,
          priority: values.priority,
          enabled: values.enabled,
          monthlyBudgetUsd: values.monthlyBudgetUsd,
          alertRatio: values.alertRatio,
        };
        if (provider) {
          await update.mutateAsync({
            id: provider.id,
            input: { ...base, ...(credential ? { credential } : {}) },
          });
          toastSuccess('供应商已更新');
        } else {
          await create.mutateAsync({ ...base, protocol: 'anthropic', credential });
          toastSuccess('供应商已创建');
        }
        setSaved(true);
        finishRef.current();
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    () => setError(null),
  );

  return (
    <FormDialog
      onClose={onClose}
      title={provider ? '编辑供应商' : '新建供应商'}
      description={provider ? '凭证留空时保留现有配置。' : '凭证只保存到服务端，不会回显。'}
      className="max-w-xl sm:max-w-xl"
      isDirty={!saved && isDirty}
      isSubmitting={pending}
      onSubmit={submit}
      submitLabel={provider ? '保存更改' : '创建供应商'}
      submittingLabel="正在保存…"
      error={error}
      {...(finalFocus === undefined ? {} : { finalFocus })}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FieldGroup className="gap-5">
            <RhfInput
              control={control}
              name="name"
              id="provider-name"
              label="名称"
              required
              autoComplete="off"
              disabled={pending}
            />
            <RhfInput
              control={control}
              name="baseUrl"
              id="provider-base-url"
              label="Base URL"
              type="url"
              required
              autoComplete="off"
              placeholder="https://api.example.com"
              disabled={pending}
            />
            <FormField
              label="凭证"
              htmlFor="provider-credential"
              required={!provider}
              disabled={pending}
              description={provider ? '留空保留当前凭证。' : '不会在界面回显。'}
              descriptionId="provider-credential-hint"
              error={errors.credential?.message}
              errorId="provider-credential-error"
            >
              <PasswordInput name={cred.name} autoComplete="new-password" disabled={pending}>
                <PasswordInputControl
                  id="provider-credential"
                  ref={cred.ref}
                  onChange={cred.onChange}
                  onBlur={cred.onBlur}
                  aria-invalid={Boolean(errors.credential)}
                  aria-describedby={
                    errors.credential ? 'provider-credential-error' : 'provider-credential-hint'
                  }
                />
                <PasswordInputToggle />
              </PasswordInput>
            </FormField>
            <RhfInput
              control={control}
              name="models"
              id="provider-models"
              label="模型"
              required
              autoComplete="off"
              placeholder="claude-sonnet-4-5, claude-haiku-4-5"
              description="用逗号分隔多个模型 ID。"
              disabled={pending}
            />
            <div className="grid gap-5 sm:grid-cols-2">
              <RhfNumber
                control={control}
                name="priority"
                id="provider-priority"
                label="优先级"
                step={1}
                inputMode="numeric"
                emptyValue={Number.NaN}
                disabled={pending}
              />
              <RhfNumber
                control={control}
                name="monthlyBudgetUsd"
                id="provider-budget"
                label="月预算（USD）"
                step={0.01}
                inputMode="decimal"
                description="留空表示不设预算。"
                disabled={pending}
              />
            </div>
            <div className="grid gap-5 sm:grid-cols-2">
              <RhfNumber
                control={control}
                name="alertRatio"
                id="provider-alert-ratio"
                label="告警比例"
                step={0.01}
                inputMode="decimal"
                emptyValue={Number.NaN}
                description="达到预算的该比例时告警，例如 0.8 表示 80%。"
                disabled={pending}
              />
              <RhfSwitch
                control={control}
                name="enabled"
                id="provider-enabled"
                label="启用"
                disabled={pending}
                className="self-end pb-1"
              />
            </div>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
