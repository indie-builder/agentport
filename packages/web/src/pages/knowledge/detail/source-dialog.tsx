import type { KnowledgeSourceInput } from '@agentport/shared';
import { Button as PrimitiveButton } from '@ui-sdk/react/button';
import { Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useController, useWatch } from 'react-hook-form';
import {
  FormField,
  RhfInput,
  RhfSelect,
  RhfSwitch,
  SelectInput,
} from '../../../components/form-fields.js';
import {
  KbFormDialog,
  RhfSecret,
  sourceStatusLabel,
  splitCsv,
  useDialogControl,
} from '../../../components/knowledge/knowledge-shared.js';
import { ActionConfirm, useActionConfirm } from '../../../components/list-scaffold.js';
import { Button } from '../../../components/ui/button.js';
import { FieldDescription, FieldError, FieldGroup } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import { Switch } from '../../../components/ui/switch.js';
import type { KnowledgeSource } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import * as Q from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import {
  authModeOptions,
  buildSourceConfig,
  createInitialSourceValues,
  createSourceFormSchema,
  emptySourceFields,
  getSourceProvider,
  isAuthMode,
  newRangeDraft,
  RANGE_META,
  type RangeDraft,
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
  const create = Q.useCreateKnowledgeSource(baseId);
  const update = Q.useUpdateKnowledgeSource(baseId);
  const pending = create.isPending || update.isPending;
  const [step, setStep] = useState<'choose' | 'configure'>(editing ? 'configure' : 'choose');
  const switchConfirm = useActionConfirm<true>(async () => setStep('choose'));
  const { finishRef, done } = useDialogControl(onClose);

  const schema = useMemo(
    () => createSourceFormSchema(editing, hasExistingSecret),
    [editing, hasExistingSecret],
  );
  const defaultValues = useMemo(() => createInitialSourceValues(source), [source]);
  const { control, handleSubmit, reset, getValues, setValue, clearErrors, formState } =
    useZodForm<SourceFormValues>(schema, { defaultValues });
  const { isDirty, errors } = formState;
  const authModeField = useController({ control, name: 'authMode' }).field;
  const rangesField = useController({ control, name: 'ranges' }).field;
  const [type, authMode, statusValue] = useWatch({ control, name: ['type', 'authMode', 'status'] });
  const adapter = SOURCE_ADAPTERS[type];
  const provider = getSourceProvider(type);
  const ProviderIcon = provider.icon;
  const credential = resolveCredential(type, authMode);
  const secretRequired = credential !== null && !(editing && hasExistingSecret);
  const specs = visibleAdapterFields(type, authMode);
  const fp = { control, disabled: pending, className: 'gap-1.5' };
  const ranges = rangesField.value;
  const bannerError =
    (ranges.length === 0
      ? '至少需要一个范围'
      : !ranges.some((r) => r.enabled)
        ? '至少需要一个启用的范围'
        : null) ??
    errors.ranges?.root?.message ??
    null;

  const chooseType = (next: SourceType) => {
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

  const patchRange = (idx: number, next: Partial<RangeDraft>) => {
    if (errors.ranges) clearErrors('ranges');
    rangesField.onChange(ranges.map((r, i) => (i === idx ? { ...r, ...next } : r)));
  };

  const submit = handleSubmit((values) => {
    if (pending) return;
    const normalized = values.ranges.map(toRangeInput);
    const syncCron = values.cron.trim() === '' ? null : values.cron.trim();
    const cred = resolveCredential(values.type, values.authMode);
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
            ...(cred && values.secret !== '' ? { secrets: { [cred.key]: values.secret } } : {}),
          },
        },
        {
          onSuccess: (r) => {
            const revoked = r.disabledDocumentIds?.length ?? 0;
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
        secrets: cred ? { [cred.key]: values.secret } : {},
      } as KnowledgeSourceInput,
      done('来源已创建'),
    );
  });

  const renderField = (s: SourceFieldSpec) => (
    <RhfInput
      key={s.key}
      control={control}
      name={`fields.${s.key}`}
      id={sourceFieldId(s.key)}
      label={s.label}
      required={sourceFieldRequired(s, authMode)}
      disabled={pending || (editing && s.identity === true)}
      placeholder={s.placeholder}
      inputClassName="font-mono"
      className={cn('gap-1.5', s.colSpan2 && 'sm:col-span-2')}
    />
  );

  const rangeInput = (
    id: string,
    label: string,
    value: string,
    onChange: (val: string) => void,
    opts?: {
      required?: boolean;
      error?: string | undefined;
      description?: string;
      placeholder?: string | undefined;
      span2?: boolean;
    },
  ) => (
    <FormField
      label={label}
      htmlFor={id}
      required={opts?.required}
      error={opts?.error}
      description={opts?.description}
      className={cn('gap-1.5', opts?.span2 && 'sm:col-span-2')}
    >
      <Input
        id={id}
        value={value}
        disabled={pending}
        aria-invalid={Boolean(opts?.error)}
        placeholder={opts?.placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="font-mono"
      />
    </FormField>
  );

  const statusOpts = [
    ...(statusValue === 'auth_error'
      ? [{ value: 'auth_error', label: sourceStatusLabel.auth_error }]
      : []),
    { value: 'active', label: sourceStatusLabel.active },
    { value: 'paused', label: sourceStatusLabel.paused },
    { value: 'disabled', label: sourceStatusLabel.disabled },
  ];

  return (
    <KbFormDialog
      onClose={onClose}
      title={editing ? '编辑来源' : '新建来源'}
      className="max-w-190 sm:max-w-190"
      isDirty={step === 'configure' && isDirty}
      isSubmitting={pending}
      onSubmit={submit}
      submitLabel={editing ? '保存' : '创建'}
      submittingLabel={editing ? '保存中…' : '创建中…'}
      draft="来源配置草稿会丢失。"
      finishRef={finishRef}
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
      {step === 'choose' ? (
        <div className="flex flex-col">
          {SOURCE_TYPES.map((itemType) => {
            const opt = SOURCE_ADAPTERS[itemType];
            const Icon = opt.icon;
            return (
              <PrimitiveButton
                key={itemType}
                type="button"
                disabled={pending}
                onClick={() => chooseType(itemType)}
                className="flex items-center gap-3 border-b border-line px-2 py-3 text-left transition-colors duration-150 ease-out-soft last:border-b-0 hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-item border border-line text-muted-foreground">
                  <Icon className="size-4" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-fg">{opt.label}</span>
                  <span className="block text-xs text-muted-foreground">{opt.description}</span>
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
                onClick={() => (isDirty ? switchConfirm.ask(true) : setStep('choose'))}
              >
                更换来源
              </Button>
            )}
          </div>
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-fg">连接</span>
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <RhfInput
                {...fp}
                name="name"
                id="source-name"
                label="名称"
                required
                className={cn('gap-1.5', !editing && 'sm:col-span-2')}
              />
              {editing ? (
                <RhfSelect
                  {...fp}
                  name="status"
                  id="knowledge-source-status"
                  label="状态"
                  options={statusOpts}
                />
              ) : null}
              {adapter.hasAuthMode ? (
                <FormField
                  label="认证模式"
                  htmlFor="source-confluence-auth"
                  className="gap-1.5 sm:col-span-2"
                >
                  <SelectInput
                    id="source-confluence-auth"
                    value={authModeField.value}
                    disabled={pending || editing}
                    onValueChange={(next) => {
                      if (!isAuthMode(next)) return;
                      authModeField.onChange(next);
                      setValue('secret', '', { shouldDirty: true });
                      clearErrors(['secret', 'fields.email', 'fields.cloudId']);
                    }}
                    options={authModeOptions}
                  />
                </FormField>
              ) : null}
              {specs.filter((s) => !s.afterSecret).map(renderField)}
              {credential ? (
                <RhfSecret
                  control={control}
                  name="secret"
                  id="knowledge-source-secret"
                  label={credential.label}
                  required={secretRequired}
                  disabled={pending}
                  description={credential.description}
                  placeholder={
                    editing ? (hasExistingSecret ? '留空保持原凭证' : '填写凭证') : '填写凭据'
                  }
                />
              ) : null}
              {specs.filter((s) => s.afterSecret).map(renderField)}
              {adapter.note ? (
                <FieldDescription className="sm:col-span-2">{adapter.note}</FieldDescription>
              ) : null}
            </FieldGroup>
          </div>
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-fg">同步范围</span>
            <div className="flex flex-col gap-2">
              {ranges.map((range, index) => {
                const err = errors.ranges?.[index];
                return (
                  <div
                    key={range.clientId}
                    className="flex flex-col gap-2 rounded-item border border-line p-2.5"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-muted-foreground">范围 {index + 1}</span>
                      <Switch
                        id={`source-range-${index}-enabled`}
                        size="sm"
                        checked={range.enabled}
                        disabled={pending}
                        aria-label={`启用范围 ${index + 1}`}
                        onCheckedChange={(enabled) => patchRange(index, { enabled })}
                      />
                      <span className="text-xs text-muted-foreground">
                        {range.enabled ? '启用' : '停用'}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="ml-auto"
                        aria-label={`删除范围 ${index + 1}`}
                        disabled={pending}
                        onClick={() => {
                          if (errors.ranges) clearErrors('ranges');
                          rangesField.onChange(ranges.filter((_, i) => i !== index));
                        }}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {adapter.rangeKinds.length > 1 ? (
                        <FormField
                          label="类型"
                          htmlFor={`source-range-${index}-kind`}
                          className="gap-1.5"
                        >
                          <SelectInput
                            id={`source-range-${index}-kind`}
                            value={range.kind}
                            disabled={pending}
                            onValueChange={(n) => patchRange(index, { kind: n as RangeKind })}
                            options={adapter.rangeKinds.map((k) => ({
                              value: k,
                              label: RANGE_META[k].label,
                            }))}
                          />
                        </FormField>
                      ) : null}
                      {rangeInput(
                        `source-range-${index}-external`,
                        RANGE_META[range.kind].external,
                        range.externalId,
                        (externalId) => patchRange(index, { externalId }),
                        {
                          required: true,
                          error: err?.externalId?.message,
                          placeholder:
                            range.kind === 'github_repo'
                              ? 'owner/repo'
                              : range.kind === 'nextcloud_path'
                                ? '/培训资料'
                                : undefined,
                        },
                      )}
                      {type === 'github' || type === 'gitlab' ? (
                        <>
                          {rangeInput(
                            `source-range-${index}-ref`,
                            'Ref',
                            range.ref ?? '',
                            (v) => patchRange(index, { ref: v.trim() || null }),
                            {
                              required: type === 'gitlab',
                              error: err?.ref?.message,
                              placeholder: type === 'github' ? '留空使用默认分支' : '例如 main',
                            },
                          )}
                          {rangeInput(
                            `source-range-${index}-paths`,
                            'Paths',
                            range.paths.join(', '),
                            (v) => patchRange(index, { paths: splitCsv(v) }),
                            {
                              description: `目录或文件前缀；留空读取${type === 'gitlab' ? '整个项目' : '整个仓库'}；仅同步文本文件。`,
                              placeholder:
                                type === 'github'
                                  ? '用逗号分隔，留空表示仓库全部路径'
                                  : '用逗号分隔，留空表示项目全部路径',
                              span2: true,
                            },
                          )}
                        </>
                      ) : null}
                      {type === 'seafile'
                        ? rangeInput(
                            `source-range-${index}-paths`,
                            '目录根',
                            range.paths.join(', '),
                            (v) => patchRange(index, { paths: v.split(',').map((p) => p.trim()) }),
                            {
                              description:
                                '/ 表示整个库；子目录按库内相对路径填写，例如 /Documents。',
                              error: err?.paths?.message,
                              placeholder: '/ 表示整个库，或用逗号分隔多个库内相对目录',
                              span2: true,
                            },
                          )
                        : null}
                    </div>
                  </div>
                );
              })}
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    if (errors.ranges) clearErrors('ranges');
                    rangesField.onChange([
                      ...ranges,
                      newRangeDraft(adapter.rangeKinds[0] as RangeKind),
                    ]);
                  }}
                >
                  <Plus data-icon="inline-start" aria-hidden="true" /> 添加范围
                </Button>
              </div>
            </div>
            {bannerError ? (
              <FieldError id="knowledge-source-ranges-error">{bannerError}</FieldError>
            ) : null}
            <RhfInput
              {...fp}
              name="cron"
              id="knowledge-source-cron"
              label="同步 cron（UTC）"
              placeholder="留空不自动同步"
              inputClassName="font-mono"
            />
            {adapter.syncDeletions === false ? (
              <FieldDescription>
                Feed 只暴露最近窗口，不会把条目滚出窗口当作删除；因此不提供删除传播开关。
              </FieldDescription>
            ) : (
              <RhfSwitch
                control={control}
                name="syncDeletions"
                id="knowledge-source-sync-deletions"
                label="远端删除时停用文档"
                disabled={pending}
              />
            )}
          </div>
          <ActionConfirm
            state={switchConfirm}
            title="放弃未保存的更改？"
            description="切换来源类型会清空当前连接与范围草稿。"
            confirmLabel="放弃并切换"
            tone="default"
          />
        </>
      )}
    </KbFormDialog>
  );
}
