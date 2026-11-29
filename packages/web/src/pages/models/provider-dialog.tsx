import { type ModelProvider, modelProviderCreateSchema } from '@agentport/shared';
import { useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField, NumberField } from '../../components/form-fields.js';
import { FieldGroup } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from '../../components/ui/password-input.js';
import { Switch } from '../../components/ui/switch.js';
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
            <FormField
              label="名称"
              htmlFor="provider-name"
              required
              disabled={pending}
              error={errors.name?.message}
              errorId="provider-name-error"
            >
              <Input
                id="provider-name"
                autoComplete="off"
                disabled={pending}
                aria-invalid={Boolean(errors.name)}
                aria-describedby={errors.name ? 'provider-name-error' : undefined}
                {...register('name')}
              />
            </FormField>

            <FormField
              label="Base URL"
              htmlFor="provider-base-url"
              required
              disabled={pending}
              error={errors.baseUrl?.message}
              errorId="provider-base-url-error"
            >
              <Input
                id="provider-base-url"
                type="url"
                autoComplete="off"
                placeholder="https://api.example.com"
                disabled={pending}
                aria-invalid={Boolean(errors.baseUrl)}
                aria-describedby={errors.baseUrl ? 'provider-base-url-error' : undefined}
                {...register('baseUrl')}
              />
            </FormField>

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

            <FormField
              label="模型"
              htmlFor="provider-models"
              required
              disabled={pending}
              description="用逗号分隔多个模型 ID。"
              descriptionId="provider-models-hint"
              error={errors.models?.message}
              errorId="provider-models-error"
            >
              <Input
                id="provider-models"
                autoComplete="off"
                placeholder="claude-sonnet-4-5, claude-haiku-4-5"
                disabled={pending}
                aria-invalid={Boolean(errors.models)}
                aria-describedby={errors.models ? 'provider-models-error' : 'provider-models-hint'}
                {...register('models')}
              />
            </FormField>

            <div className="grid gap-5 sm:grid-cols-2">
              <FormField
                label="优先级"
                htmlFor="provider-priority"
                disabled={pending}
                error={errors.priority?.message}
                errorId="provider-priority-error"
              >
                <Controller
                  control={control}
                  name="priority"
                  render={({ field }) => (
                    <NumberField
                      id="provider-priority"
                      name={field.name}
                      value={
                        typeof field.value === 'number' && Number.isFinite(field.value)
                          ? field.value
                          : null
                      }
                      onValueChange={(next) => field.onChange(next ?? Number.NaN)}
                      step={1}
                      disabled={pending}
                      inputMode="numeric"
                      controlRef={field.ref}
                      onBlur={field.onBlur}
                      aria-invalid={Boolean(errors.priority)}
                    />
                  )}
                />
              </FormField>
              <FormField
                label="月预算（USD）"
                htmlFor="provider-budget"
                disabled={pending}
                description="留空表示不设预算。"
                descriptionId="provider-budget-hint"
                error={errors.monthlyBudgetUsd?.message}
                errorId="provider-budget-error"
              >
                <Controller
                  control={control}
                  name="monthlyBudgetUsd"
                  render={({ field }) => (
                    <NumberField
                      id="provider-budget"
                      name={field.name}
                      value={field.value ?? null}
                      onValueChange={field.onChange}
                      step={0.01}
                      disabled={pending}
                      inputMode="decimal"
                      controlRef={field.ref}
                      onBlur={field.onBlur}
                      aria-invalid={Boolean(errors.monthlyBudgetUsd)}
                    />
                  )}
                />
              </FormField>
            </div>

            <div className="grid gap-5 sm:grid-cols-2">
              <FormField
                label="告警比例"
                htmlFor="provider-alert-ratio"
                disabled={pending}
                description="达到预算的该比例时告警，例如 0.8 表示 80%。"
                descriptionId="provider-alert-ratio-hint"
                error={errors.alertRatio?.message}
                errorId="provider-alert-ratio-error"
              >
                <Controller
                  control={control}
                  name="alertRatio"
                  render={({ field }) => (
                    <NumberField
                      id="provider-alert-ratio"
                      name={field.name}
                      value={
                        typeof field.value === 'number' && Number.isFinite(field.value)
                          ? field.value
                          : null
                      }
                      onValueChange={(next) => field.onChange(next ?? Number.NaN)}
                      step={0.01}
                      disabled={pending}
                      inputMode="decimal"
                      controlRef={field.ref}
                      onBlur={field.onBlur}
                      aria-invalid={Boolean(errors.alertRatio)}
                    />
                  )}
                />
              </FormField>
              <FormField
                label="启用"
                htmlFor="provider-enabled"
                orientation="horizontal"
                disabled={pending}
                className="items-center gap-3 self-end pb-1"
              >
                <Controller
                  control={control}
                  name="enabled"
                  render={({ field }) => (
                    <Switch
                      id="provider-enabled"
                      ref={field.ref}
                      checked={field.value ?? true}
                      disabled={pending}
                      onCheckedChange={field.onChange}
                      onBlur={field.onBlur}
                    />
                  )}
                />
              </FormField>
            </div>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
