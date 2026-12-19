import { type ModelProvider, modelProviderCreateSchema } from '@agentport/shared';
import type { RefObject } from 'react';
import type { Control, FieldPath, FieldValues } from 'react-hook-form';
import { z } from 'zod';

import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { FormDialog, FormField, SwitchField } from '../form-dialog.js';
import * as NI from '../ui/number-input.js';
import { defined } from '../ui/part-class.js';
import * as PW from '../ui/password-input.js';

const splitModels = (v: string) =>
  v
    .split(/[,，\n]/)
    .map((m) => m.trim())
    .filter(Boolean);

const providerSchema = (isEdit: boolean) =>
  modelProviderCreateSchema
    .pick({ name: true, baseUrl: true, priority: true, enabled: true, monthlyBudgetUsd: true })
    .extend({
      models: z.string().refine((v) => splitModels(v).length > 0, '至少填写一个模型。'),
      credential: z
        .string()
        .max(4096)
        .regex(/^[\x21-\x7E]*$/, '只能包含可见 ASCII 字符')
        .refine((v) => isEdit || v.trim().length > 0, '请填写凭证。'),
      alertRatio: z.number().min(0).max(1),
    });

const NumField = <T extends FieldValues, N extends FieldPath<T>>(p: {
  control: Control<T>;
  name: N;
  label: string;
  step: number;
  nullable?: boolean;
  description?: string;
  disabled?: boolean;
}) => (
  <FormField
    control={p.control}
    name={p.name}
    label={p.label}
    {...defined({ description: p.description, disabled: p.disabled })}
  >
    {(f, m) => (
      <NI.NumberInput
        name={f.name}
        value={f.value !== null && Number.isFinite(f.value) ? f.value : null}
        onValueChange={(next) => f.onChange(p.nullable ? next : (next ?? Number.NaN))}
        step={p.step}
        {...defined({ disabled: p.disabled })}
      >
        <NI.NumberInputGroup>
          <NI.NumberInputDecrement />
          <NI.NumberInputControl
            id={m.id}
            ref={f.ref}
            inputMode={p.step < 1 ? 'decimal' : 'numeric'}
            onBlur={f.onBlur}
            aria-invalid={m.invalid}
            aria-describedby={m.describedBy}
          />
          <NI.NumberInputIncrement />
        </NI.NumberInputGroup>
      </NI.NumberInput>
    )}
  </FormField>
);

export function ProviderDialog({
  provider,
  onClose,
  triggerRef,
}: {
  provider?: ModelProvider;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
}) {
  const [create, update] = [Q.useCreateModelProvider(), Q.useUpdateModelProvider()];
  return (
    <FormDialog
      onClose={onClose}
      triggerRef={triggerRef}
      title={provider ? '编辑供应商' : '新建供应商'}
      description={provider ? '凭证留空时保留现有配置。' : '凭证只保存到服务端，不会回显。'}
      className="max-w-xl sm:max-w-xl"
      schema={providerSchema(Boolean(provider))}
      submitLabel={provider ? '保存更改' : '创建供应商'}
      pendingLabel="正在保存…"
      draft="填写的内容会丢失。"
      defaultValues={{
        name: provider?.name ?? '',
        baseUrl: provider?.baseUrl ?? '',
        models: provider?.models.join(', ') ?? '',
        credential: '',
        priority: provider?.priority ?? 100,
        enabled: provider?.enabled ?? true,
        monthlyBudgetUsd: provider?.monthlyBudgetUsd ?? null,
        alertRatio: provider?.alertRatio ?? 0.8,
      }}
      onSubmit={async ({ credential: raw, models, ...rest }) => {
        const base = { ...rest, models: splitModels(models) };
        const credential = raw.trim();
        await (provider
          ? update.mutateAsync({ id: provider.id, input: { ...base, ...(credential ? { credential } : {}) } })
          : create.mutateAsync({ ...base, protocol: 'anthropic', credential }));
        toastSuccess(provider ? '供应商已更新' : '供应商已创建');
      }}
    >
      {({ control }, { pending }) => {
        const fp = { control, disabled: pending };
        return (
          <>
            <FormField {...fp} name="name" label="名称" required />
            <FormField
              {...fp}
              name="baseUrl"
              label="Base URL"
              type="url"
              required
              placeholder="https://api.example.com"
            />
            <FormField
              {...fp}
              name="credential"
              label="凭证"
              required={!provider}
              description={provider ? '留空保留当前凭证。' : '不会在界面回显。'}
            >
              {(f, m) => (
                <PW.PasswordInput name={f.name} autoComplete="new-password" disabled={pending}>
                  <PW.PasswordInputControl
                    id={m.id}
                    ref={f.ref}
                    onChange={f.onChange}
                    onBlur={f.onBlur}
                    aria-invalid={m.invalid}
                    aria-describedby={m.describedBy}
                  />
                  <PW.PasswordInputToggle />
                </PW.PasswordInput>
              )}
            </FormField>
            <FormField
              {...fp}
              name="models"
              label="模型"
              required
              placeholder="claude-sonnet-4-5, claude-haiku-4-5"
              description="用逗号分隔多个模型 ID。"
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <NumField {...fp} name="priority" label="优先级" step={1} />
              <NumField
                {...fp}
                name="monthlyBudgetUsd"
                label="月预算（USD）"
                step={0.01}
                nullable
                description="留空表示不设预算。"
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <NumField
                {...fp}
                name="alertRatio"
                label="告警比例"
                step={0.01}
                description="达到预算的该比例时告警，例如 0.8 表示 80%。"
              />
              <SwitchField {...fp} name="enabled" label="启用" className="self-end pb-1" />
            </div>
          </>
        );
      }}
    </FormDialog>
  );
}
