import {
  type ResourceGrant,
  type ResourceGrantInput,
  type ResourceKind,
  resourceGrantInputSchema,
} from '@agentport/shared';
import { useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { FieldError, FieldGroup, FieldLegend, FieldSet } from '../../components/ui/field.js';
import { errorMessage } from '../../lib/api.js';
import { useUpsertResourceGrant } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { AccountCombobox } from './account-combobox.js';

export const RESOURCE_KIND_LABEL: Record<ResourceKind, string> = {
  knowledge_base: '知识库',
  data_domain: '数据域',
  skill: '技能',
  server: '连接器',
  plugin: '插件',
  runtime_environment: '运行环境',
};

const grantFormSchema = z
  .object({
    businessId: resourceGrantInputSchema.shape.businessId,
    canUse: resourceGrantInputSchema.shape.canUse,
    canManage: resourceGrantInputSchema.shape.canManage,
  })
  .refine((v) => v.canUse || v.canManage, {
    message: '至少选择「可使用」或「可管理」。',
    path: ['canUse'],
  });

export function GrantDialog({
  resourceKind,
  resourceId,
  resourceName,
  existing,
  onClose,
}: {
  resourceKind: ResourceKind;
  resourceId: string;
  resourceName: string;
  existing: ResourceGrant[];
  onClose: () => void;
}) {
  const upsert = useUpsertResourceGrant();
  const finishRef = useRef<(() => void) | null>(null);
  const { control, handleSubmit, formState } = useZodForm(grantFormSchema, {
    defaultValues: { businessId: '', canUse: true, canManage: false },
  });
  const { errors } = formState;
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = upsert.isPending && !saved;

  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      try {
        const input: ResourceGrantInput = {
          resourceKind,
          resourceId,
          businessId: values.businessId,
          canUse: values.canUse,
          canManage: values.canManage,
        };
        await upsert.mutateAsync(input);
        setSaved(true);
        toastSuccess('授权已保存');
        finishRef.current?.();
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    () => setError(null),
  );

  return (
    <FormDialog
      title="新增资源授权"
      description={`${RESOURCE_KIND_LABEL[resourceKind]} · ${resourceName}`}
      size="md"
      isDirty={!saved && formState.isDirty}
      isSubmitting={pending}
      submitLabel="保存授权"
      submittingLabel="正在保存…"
      error={error}
      onClose={onClose}
      onSubmit={() => submit()}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FieldGroup className="gap-5">
            <FormField
              label="账户"
              htmlFor="grant-account"
              required
              error={errors.businessId?.message}
              errorId="grant-account-error"
              disabled={pending}
            >
              <Controller
                control={control}
                name="businessId"
                render={({ field }) => (
                  <AccountCombobox
                    id="grant-account"
                    label="账户"
                    value={field.value}
                    onChange={field.onChange}
                    disabled={pending}
                    excludeBusinessIds={existing.map((g) => g.businessId)}
                    inputRef={field.ref}
                    onBlur={field.onBlur}
                    invalid={Boolean(errors.businessId)}
                    describedBy={errors.businessId ? 'grant-account-error' : undefined}
                  />
                )}
              />
            </FormField>
            <FieldSet className="gap-2">
              <FieldLegend variant="label" className="mb-2">
                权限
              </FieldLegend>
              <div className="flex flex-col gap-2">
                {(
                  [
                    ['canUse', 'grant-can-use', '可使用', '读取与执行'],
                    ['canManage', 'grant-can-manage', '可管理', '包含全部管理操作'],
                  ] as const
                ).map(([name, id, label, hint]) => (
                  <Controller
                    key={name}
                    control={control}
                    name={name}
                    render={({ field }) => (
                      <label htmlFor={id} className="flex items-center gap-2 text-sm text-fg">
                        <Checkbox
                          id={id}
                          checked={field.value}
                          disabled={pending}
                          aria-invalid={Boolean(errors.canUse)}
                          aria-describedby={errors.canUse ? 'grant-permissions-error' : undefined}
                          onCheckedChange={field.onChange}
                        />
                        {label}
                        <span className="text-xs text-muted-foreground">{hint}</span>
                      </label>
                    )}
                  />
                ))}
              </div>
              <FieldError id="grant-permissions-error">{errors.canUse?.message}</FieldError>
            </FieldSet>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
