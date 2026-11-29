import type { KnowledgeSourceInput } from '@agentport/shared';
import { Button as PrimitiveButton } from '@ui-sdk/react/button';
import { useMemo, useRef, useState } from 'react';
import { Controller, useWatch } from 'react-hook-form';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { FormDialog, FormField, SelectInput } from '../../../components/form-fields.js';
import { sourceStatusLabel } from '../../../components/knowledge/knowledge-shared.js';
import { Button } from '../../../components/ui/button.js';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from '../../../components/ui/password-input.js';
import { Switch } from '../../../components/ui/switch.js';
import type { KnowledgeSource } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { useCreateKnowledgeSource, useUpdateKnowledgeSource } from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import {
  authModeOptions,
  buildSourceConfig,
  emptySourceFields,
  getSourceProvider,
  isAuthMode,
  type RangeKind,
  resolveCredential,
  SOURCE_ADAPTERS,
  SOURCE_TYPES,
  type SourceFieldSpec,
  type SourceFormValues,
  type SourceType,
  sourceFieldId,
  sourceFieldRequired,
  toRangeInput,
  visibleAdapterFields,
} from './source-adapters.js';
import { createInitialSourceValues, createSourceFormSchema } from './source-form.js';
import { newRangeDraft, SourceRangesField } from './source-ranges.js';

export function SourceDialog({
  baseId,
  source,
  onClose,
}: {
  baseId: string;
  source?: KnowledgeSource;
  onClose: () => void;
}) {
  const editing = source !== undefined;
  const hasExistingSecret = source?.hasSecret ?? false;
  const create = useCreateKnowledgeSource(baseId);
  const update = useUpdateKnowledgeSource(baseId);
  const pending = create.isPending || update.isPending;
  const [step, setStep] = useState<'choose' | 'configure'>(editing ? 'configure' : 'choose');
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const finishRef = useRef<() => void>(onClose);

  const schema = useMemo(
    () => createSourceFormSchema(editing, hasExistingSecret),
    [editing, hasExistingSecret],
  );
  const defaultValues = useMemo(() => createInitialSourceValues(source), [source]);
  const { register, control, handleSubmit, reset, getValues, setValue, clearErrors, formState } =
    useZodForm<SourceFormValues>(schema, { defaultValues });
  const { isDirty, errors } = formState;
  const secretReg = register('secret');

  const [type, authMode] = useWatch({ control, name: ['type', 'authMode'] });
  const adapter = SOURCE_ADAPTERS[type];
  const provider = getSourceProvider(type);
  const ProviderIcon = provider.icon;
  const credential = resolveCredential(type, authMode);
  const secretRequired = credential !== null && !(editing && hasExistingSecret);
  const dirty = step === 'configure' && isDirty;
  const specs = visibleAdapterFields(type, authMode);

  const chooseType = (next: SourceType): void => {
    reset({
      ...getValues(),
      type: next,
      secret: '',
      fields: { ...emptySourceFields },
      authMode: 'cloud_basic',
      ranges: [newRangeDraft(SOURCE_ADAPTERS[next].rangeKinds[0] as RangeKind)],
    });
    setStep('configure');
  };

  const submit = handleSubmit((values) => {
    if (pending) return;
    const normalized = values.ranges.map(toRangeInput);
    const syncCron = values.cron.trim() === '' ? null : values.cron.trim();
    const activeCred = resolveCredential(values.type, values.authMode);
    const config = buildSourceConfig(values, normalized);
    if (source) {
      const patchStatus =
        values.status === 'auth_error'
          ? values.secret !== ''
            ? 'active'
            : undefined
          : values.status === source.status
            ? undefined
            : values.status;
      update.mutate(
        {
          sourceId: source.id,
          patch: {
            name: values.name.trim(),
            ...(patchStatus === undefined ? {} : { status: patchStatus }),
            syncCron,
            ranges: normalized,
            ...(values.type === 'feed' ? {} : { config }),
            ...(activeCred && values.secret !== ''
              ? { secrets: { [activeCred.key]: values.secret } }
              : {}),
          },
        },
        {
          onSuccess: (result) => {
            const revoked = result.disabledDocumentIds?.length ?? 0;
            toastSuccess(revoked > 0 ? `来源已更新，${revoked} 个文档立即撤权` : '来源已更新');
            finishRef.current();
          },
          onError: toastError,
        },
      );
      return;
    }
    create.mutate(
      {
        name: values.name.trim(),
        syncCron,
        ranges: normalized,
        type: values.type,
        config,
        secrets: activeCred ? { [activeCred.key]: values.secret } : {},
      } as KnowledgeSourceInput,
      {
        onSuccess: () => {
          toastSuccess('来源已创建');
          finishRef.current();
        },
        onError: toastError,
      },
    );
  });

  const renderField = (spec: SourceFieldSpec) => {
    const error = errors.fields?.[spec.key]?.message;
    const id = sourceFieldId(spec.key);
    const required = sourceFieldRequired(spec, authMode);
    return (
      <FormField
        key={spec.key}
        label={spec.label}
        htmlFor={id}
        required={required}
        error={error}
        className={cn('gap-1.5', spec.colSpan2 && 'sm:col-span-2')}
      >
        <Input
          id={id}
          {...register(`fields.${spec.key}`)}
          disabled={pending || (editing && spec.identity === true)}
          aria-required={required ? 'true' : undefined}
          aria-invalid={Boolean(error)}
          placeholder={spec.placeholder}
          className="font-mono"
        />
      </FormField>
    );
  };

  return (
    <FormDialog
      onClose={onClose}
      title={editing ? '编辑来源' : '新建来源'}
      className="max-w-190 sm:max-w-190"
      isDirty={dirty}
      isSubmitting={pending}
      onSubmit={submit}
      submitLabel={editing ? '保存' : '创建'}
      submittingLabel={editing ? '保存中…' : '创建中…'}
      confirmDiscard={{ draft: '来源配置草稿会丢失。' }}
      footer={
        step === 'choose'
          ? (controls) => (
              <div className="flex justify-end">
                <Button variant="outline" onClick={controls.close} disabled={pending}>
                  取消
                </Button>
              </div>
            )
          : undefined
      }
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return step === 'choose' ? (
          <div className="flex flex-col">
            {SOURCE_TYPES.map((itemType) => {
              const option = SOURCE_ADAPTERS[itemType];
              const OptionIcon = option.icon;
              return (
                <PrimitiveButton
                  key={itemType}
                  type="button"
                  disabled={pending}
                  onClick={() => chooseType(itemType)}
                  className="flex items-center gap-3 border-b border-line px-2 py-3 text-left transition-colors duration-150 ease-out-soft last:border-b-0 hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-item border border-line text-muted-foreground">
                    <OptionIcon className="size-4" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-fg">{option.label}</span>
                    <span className="block text-xs text-muted-foreground">
                      {option.description}
                    </span>
                  </span>
                </PrimitiveButton>
              );
            })}
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-item border border-line text-muted-foreground">
                <ProviderIcon className="size-3.5" aria-hidden="true" />
              </span>
              <span className="text-xs font-medium text-fg">{provider.label}</span>
              {editing ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="ml-auto"
                  disabled={pending}
                  onClick={() => (dirty ? setConfirmSwitch(true) : setStep('choose'))}
                >
                  更换来源
                </Button>
              )}
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-fg">连接</span>
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                <FormField
                  label="名称"
                  htmlFor="source-name"
                  required
                  error={errors.name?.message}
                  className={cn('gap-1.5', !editing && 'sm:col-span-2')}
                >
                  <Input
                    id="source-name"
                    {...register('name')}
                    maxLength={120}
                    disabled={pending}
                    aria-required="true"
                    aria-invalid={Boolean(errors.name)}
                  />
                </FormField>
                {editing ? (
                  <FormField label="状态" htmlFor="knowledge-source-status" className="gap-1.5">
                    <Controller
                      control={control}
                      name="status"
                      render={({ field }) => (
                        <SelectInput
                          id="knowledge-source-status"
                          value={field.value}
                          disabled={pending}
                          onValueChange={(next) => {
                            if (next === 'active' || next === 'paused' || next === 'disabled') {
                              field.onChange(next);
                            }
                          }}
                          options={[
                            ...(field.value === 'auth_error'
                              ? [{ value: 'auth_error', label: sourceStatusLabel.auth_error }]
                              : []),
                            { value: 'active', label: sourceStatusLabel.active },
                            { value: 'paused', label: sourceStatusLabel.paused },
                            { value: 'disabled', label: sourceStatusLabel.disabled },
                          ]}
                        />
                      )}
                    />
                  </FormField>
                ) : null}
                {adapter.hasAuthMode ? (
                  <FormField
                    label="认证模式"
                    htmlFor="source-confluence-auth"
                    className="gap-1.5 sm:col-span-2"
                  >
                    <Controller
                      control={control}
                      name="authMode"
                      render={({ field }) => (
                        <SelectInput
                          id="source-confluence-auth"
                          value={field.value}
                          disabled={pending || editing}
                          onValueChange={(next) => {
                            if (!isAuthMode(next)) return;
                            field.onChange(next);
                            setValue('secret', '', { shouldDirty: true });
                            clearErrors(['secret', 'fields.email', 'fields.cloudId']);
                          }}
                          options={authModeOptions}
                        />
                      )}
                    />
                  </FormField>
                ) : null}
                {specs.filter((s) => !s.afterSecret).map(renderField)}
                {credential ? (
                  <FormField
                    label={credential.label}
                    htmlFor="knowledge-source-secret"
                    required={secretRequired}
                    error={errors.secret?.message}
                    description={credential.description}
                    className="gap-1.5"
                  >
                    <PasswordInput name={secretReg.name} autoComplete="off" disabled={pending}>
                      <PasswordInputControl
                        id="knowledge-source-secret"
                        ref={secretReg.ref}
                        onChange={secretReg.onChange}
                        onBlur={secretReg.onBlur}
                        aria-required={secretRequired ? 'true' : undefined}
                        aria-invalid={Boolean(errors.secret)}
                        placeholder={
                          editing ? (hasExistingSecret ? '留空保持原凭证' : '填写凭证') : '填写凭据'
                        }
                      />
                      <PasswordInputToggle />
                    </PasswordInput>
                  </FormField>
                ) : null}
                {specs.filter((s) => s.afterSecret).map(renderField)}
                {adapter.note ? (
                  <FieldDescription className="sm:col-span-2">{adapter.note}</FieldDescription>
                ) : null}
              </FieldGroup>
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-fg">同步范围</span>
              <SourceRangesField
                control={control}
                type={type}
                kinds={adapter.rangeKinds}
                disabled={pending}
                errors={errors}
                clearErrors={clearErrors}
              />
              <FormField
                label="同步 cron（UTC）"
                htmlFor="knowledge-source-cron"
                className="gap-1.5"
              >
                <Input
                  id="knowledge-source-cron"
                  {...register('cron')}
                  disabled={pending}
                  placeholder="留空不自动同步"
                  className="font-mono"
                />
              </FormField>
              {adapter.syncDeletions === false ? (
                <FieldDescription>
                  Feed 只暴露最近窗口，不会把条目滚出窗口当作删除；因此不提供删除传播开关。
                </FieldDescription>
              ) : (
                <Field orientation="horizontal" className="items-center gap-2">
                  <Controller
                    control={control}
                    name="syncDeletions"
                    render={({ field }) => (
                      <Switch
                        id="knowledge-source-sync-deletions"
                        checked={field.value}
                        disabled={pending}
                        onCheckedChange={field.onChange}
                      />
                    )}
                  />
                  <FieldLabel htmlFor="knowledge-source-sync-deletions">
                    远端删除时停用文档
                  </FieldLabel>
                </Field>
              )}
            </div>
            <ConfirmDialog
              open={confirmSwitch}
              title="放弃未保存的更改？"
              description="切换来源类型会清空当前连接与范围草稿。"
              confirmLabel="放弃并切换"
              confirmDisabled={pending}
              onClose={() => setConfirmSwitch(false)}
              onConfirm={async () => {
                setConfirmSwitch(false);
                setStep('choose');
              }}
            />
          </>
        );
      }}
    </FormDialog>
  );
}
