import type { KnowledgeSourceInput } from '@agentport/shared';
import { FolderTree, PencilLine, Trash2 } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Controller, type FieldPath, type UseFormReturn, useWatch } from 'react-hook-form';

import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { DialogShell } from '../../../components/dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../../../components/draft-guard.js';
import { FormField, FormFieldArray, SelectField, SwitchField } from '../../../components/form-dialog.js';
import { sourceStatusLabel } from '../../../components/knowledge/knowledge-common.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { FieldDescription, FieldError, FieldGroup } from '../../../components/ui/field.js';
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '../../../components/ui/password-input.js';
import { Switch } from '../../../components/ui/switch.js';
import { SegmentedToggle } from '../../../components/view-toggle.js';
import { errorMessage, type KnowledgeSource } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../../../lib/dialog-guard.js';
import { applyProblemToForm } from '../../../lib/form.js';
import { useCreateKnowledgeSource, useUpdateKnowledgeSource } from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import {
  buildConfig,
  buildConnectionConfig,
  credOf,
  type FieldKey,
  isReq,
  makeSourceSchema,
  newRange,
  provOf,
  RANGE_META,
  type RangeKind,
  type RangeRow,
  type SourceForm,
  type SourceType,
  toRangeInput,
  visFields,
} from './source-connectors.js';
import {
  type PickedSourceResource,
  SourcePickerDialog,
  SourceResourcePicker,
  SourceStepNav,
  SourceSummaryCard,
  supportsRemoteResourceTree,
} from './source-resource-picker.js';

const AUTH_OPTS = [
  { value: 'cloud_basic', label: 'Cloud Basic' },
  { value: 'cloud_scoped', label: 'Cloud Scoped' },
  { value: 'dc_pat', label: 'Data Center PAT' },
] as const;

const RANGE_MODES = [
  { value: 'tree', label: '远端目录树勾选', icon: FolderTree },
  { value: 'manual', label: '手动填写 ID', icon: PencilLine },
] as const;

const CRON_PRESETS = [
  { label: '不自动同步', value: '' },
  { label: '每小时', value: '0 * * * *' },
  { label: '每天 02:00', value: '0 2 * * *' },
  { label: '每周一 02:00', value: '0 2 * * 1' },
] as const;

export function SourceDialog({
  baseId,
  source,
  onClose,
}: {
  baseId: string;
  source?: KnowledgeSource;
  onClose: () => void;
}) {
  const [pickedType, setPickedType] = useState<SourceType | null>(null);
  const type = source?.type ?? pickedType;
  if (!type) return <SourcePickerDialog onPick={setPickedType} onClose={onClose} />;
  return (
    <SourceConfigDialog
      key={source?.id ?? type}
      baseId={baseId}
      type={type}
      {...(source ? { source } : { onChangeType: () => setPickedType(null) })}
      onClose={onClose}
    />
  );
}

function SourceConfigDialog({
  baseId,
  type,
  source,
  onChangeType,
  onClose,
}: {
  baseId: string;
  type: SourceType;
  source?: KnowledgeSource;
  onChangeType?: () => void;
  onClose: () => void;
}) {
  const formId = useId();
  const editing = source !== undefined;
  const create = useCreateKnowledgeSource(baseId);
  const update = useUpdateKnowledgeSource(baseId);
  const dialog = useDialogClose(onClose);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [rangeMode, setRangeMode] = useState<'tree' | 'manual'>(() =>
    supportsRemoteResourceTree(type) ? 'tree' : 'manual',
  );
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [saved, setSaved] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const schema = useMemo(
    () => makeSourceSchema(type, editing, source?.hasSecret ?? false),
    [type, editing, source?.hasSecret],
  );
  const defaultValues = useMemo<SourceForm>(() => {
    const s = (k: FieldKey) => (typeof source?.config[k] === 'string' ? source.config[k] : '');
    const am = source?.config.authMode;
    return {
      name: source?.name ?? '',
      secret: '',
      fields: {
        appId: s('appId'),
        baseUrl: s('baseUrl'),
        email: s('email'),
        cloudId: s('cloudId'),
        username: s('username'),
        operatorUnionId: s('operatorUnionId'),
        clientId: s('clientId'),
        corpId: s('corpId'),
      },
      authMode: am === 'cloud_basic' || am === 'cloud_scoped' || am === 'dc_pat' ? am : 'cloud_basic',
      cron: source?.syncCron ?? '',
      syncDeletions: source?.config.syncDeletions === true,
      status: source?.status ?? 'active',
      ranges: source
        ? source.ranges.map((r) => ({
            kind: r.kind,
            externalId: r.externalId,
            ref: r.ref ?? '',
            pathsText: r.kind === 'seafile_repo' && !r.paths.length ? '/' : r.paths.join(', '),
            enabled: r.enabled,
          }))
        : supportsRemoteResourceTree(type)
          ? []
          : [newRange(provOf(type).ranges[0] as RangeKind)],
    };
  }, [source, type]);

  const form = useZodForm(schema, { defaultValues });
  const pending = (submitting || create.isPending || update.isPending) && !saved;
  const dirty = !saved && form.formState.isDirty;
  const guard = useDraftGuard(dirty, pending, dialog.close);

  const validateStep1 = async (): Promise<boolean> => {
    const v = form.getValues();
    const fieldsToCheck: FieldPath<SourceForm>[] = ['name'];
    const cred = credOf(type, v.authMode);
    if (cred && !(editing && source?.hasSecret)) fieldsToCheck.push('secret');
    for (const sp of visFields(type, v.authMode)) {
      if (isReq(sp, v.authMode)) fieldsToCheck.push(`fields.${sp.key}`);
    }
    const ok = await form.trigger(fieldsToCheck);
    if (!ok) return false;
    // Manual check for superRefine step 1 errors
    let hasStep1Err = false;
    if (cred && !(editing && source?.hasSecret) && !v.secret) {
      form.setError('secret', { message: `请填写 ${cred.label}` });
      hasStep1Err = true;
    }
    for (const sp of visFields(type, v.authMode)) {
      if (isReq(sp, v.authMode) && !v.fields[sp.key].trim()) {
        form.setError(`fields.${sp.key}`, { message: `请填写 ${sp.label}` });
        hasStep1Err = true;
      }
    }
    return !hasStep1Err;
  };

  const validateStep2 = async (): Promise<boolean> => {
    const ok = await form.trigger('ranges');
    const v = form.getValues();
    if (!v.ranges.length) {
      form.setError('ranges', { message: '至少需要选择一个同步范围' });
      return false;
    }
    if (!v.ranges.some((r) => r.enabled)) {
      form.setError('ranges', { message: '至少需要一个启用的范围' });
      return false;
    }
    if (v.ranges.some((r) => !r.externalId.trim())) {
      form.setError('ranges', { message: '每个范围都需要外部 ID' });
      return false;
    }
    if (type === 'gitlab' && v.ranges.some((r) => !r.ref.trim())) {
      form.setError('ranges', { message: '每个 GitLab 范围都需要填写 Ref（例如 main）' });
      return false;
    }
    return ok;
  };

  const goNext = async () => {
    setSubmitError(null);
    if (step === 1) {
      if (await validateStep1()) setStep(2);
    } else if (step === 2) {
      if (await validateStep2()) setStep(3);
    }
  };

  const handleSubmit = form.handleSubmit(
    async (v) => {
      if (pending) return;
      setSubmitError(null);
      setSubmitting(true);
      try {
        const norm = v.ranges.map(toRangeInput);
        const syncCron = v.cron.trim() || null;
        const c = credOf(type, v.authMode);
        if (source) {
          const st =
            v.status === 'auth_error'
              ? v.secret
                ? 'active'
                : undefined
              : v.status === source.status
                ? undefined
                : v.status;
          const r = await update.mutateAsync({
            sourceId: source.id,
            patch: {
              name: v.name,
              ...(st ? { status: st } : {}),
              syncCron,
              ranges: norm,
              ...(type === 'feed' ? {} : { config: buildConfig(type, v, norm) }),
              ...(c && v.secret ? { secrets: { [c.key]: v.secret } } : {}),
            },
          });
          const n = r.disabledDocumentIds?.length ?? 0;
          toastSuccess(n > 0 ? `来源已更新，${n} 个文档立即撤权` : '来源已更新');
        } else {
          await create.mutateAsync({
            name: v.name,
            syncCron,
            ranges: norm,
            type,
            config: buildConfig(type, v, norm),
            secrets: c ? { [c.key]: v.secret } : {},
          } as KnowledgeSourceInput);
          toastSuccess('来源已创建');
        }
        setSaved(true);
        guard.finish();
      } catch (err) {
        if (!applyProblemToForm(form, err)) setSubmitError(errorMessage(err));
      } finally {
        setSubmitting(false);
      }
    },
    (errs) => {
      setSubmitError(null);
      if (errs.name || errs.secret || errs.fields) setStep(1);
      else if (errs.ranges) setStep(2);
    },
  );

  const provider = provOf(type);
  const footer = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        {step > 1 && (
          <Button type="button" variant="outline" disabled={pending} onClick={() => setStep((s) => (s === 3 ? 2 : 1))}>
            上一步
          </Button>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Button type="button" variant="ghost" disabled={pending} onClick={guard.close}>
          取消
        </Button>
        {step < 3 ? (
          <Button type="button" disabled={pending} onClick={() => void goNext()}>
            {step === 1 ? '下一步：选择同步范围' : '下一步：定时与策略'}
          </Button>
        ) : (
          <Button type="submit" form={formId} disabled={pending} aria-busy={pending}>
            {pending ? (editing ? '保存中…' : '创建中…') : editing ? '保存修改' : '创建来源'}
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(pending, guard.close)}
      >
        <DialogShell
          title={editing ? `编辑来源 · ${provider.label}` : `新建来源 · ${provider.label}`}
          className="max-w-215 sm:max-w-215"
          closeDisabled={pending}
          footer={footer}
        >
          <div className="flex flex-col gap-4">
            <SourceStepNav step={step} editing={editing} pending={pending} onSelect={setStep} />

            <form
              id={formId}
              aria-label={editing ? '编辑来源' : '新建来源'}
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                if (step < 3) void goNext();
                else void handleSubmit();
              }}
            >
              <SourceWizardBody
                form={form}
                baseId={baseId}
                type={type}
                source={source}
                step={step}
                rangeMode={rangeMode}
                onRangeModeChange={setRangeMode}
                pending={pending}
                onSwitchType={
                  onChangeType ? () => (!pending && dirty ? setConfirmSwitch(true) : onChangeType()) : undefined
                }
              />
              {submitError && (
                <p role="alert" className="mt-3 text-sm text-destructive">
                  {submitError}
                </p>
              )}
            </form>
          </div>
        </DialogShell>
      </Dialog>
      <DraftGuardDialogs guard={guard} draft="来源配置草稿会丢失。" pending={pending} />
      {onChangeType && (
        <ConfirmDialog
          open={confirmSwitch}
          title="放弃未保存的更改？"
          description="切换来源类型会清空当前连接与范围草稿。"
          confirmLabel="放弃并切换"
          confirmDisabled={pending}
          onClose={() => setConfirmSwitch(false)}
          onConfirm={async () => {
            setConfirmSwitch(false);
            onChangeType();
          }}
        />
      )}
    </>
  );
}

function SourceWizardBody({
  form,
  baseId,
  type,
  source,
  step,
  rangeMode,
  onRangeModeChange,
  pending,
  onSwitchType,
}: {
  form: UseFormReturn<SourceForm>;
  baseId: string;
  type: SourceType;
  source?: KnowledgeSource | undefined;
  step: 1 | 2 | 3;
  rangeMode: 'tree' | 'manual';
  onRangeModeChange: (m: 'tree' | 'manual') => void;
  pending: boolean;
  onSwitchType?: (() => void) | undefined;
}) {
  const editing = source !== undefined;
  const hasSecret = source?.hasSecret ?? false;
  const ctl = form.control;
  const [name, authMode, status, fields, secret, ranges, cron, syncDeletions] = useWatch({
    control: ctl,
    name: ['name', 'authMode', 'status', 'fields', 'secret', 'ranges', 'cron', 'syncDeletions'],
  });

  const prevAuth = useRef(authMode);
  useEffect(() => {
    if (prevAuth.current === authMode) return;
    prevAuth.current = authMode;
    form.setValue('secret', '', { shouldDirty: true });
    form.clearErrors(['secret', 'fields.email', 'fields.cloudId']);
  }, [authMode, form]);

  const provider = provOf(type);
  const cred = credOf(type, authMode);
  const kinds = provider.ranges;
  const kindOpts = kinds.map((k) => ({ value: k, label: RANGE_META[k][0] }));
  const statusOpts = (
    [...(status === 'auth_error' ? (['auth_error'] as const) : []), 'active', 'paused', 'disabled'] as const
  ).map((v) => ({ value: v, label: sourceStatusLabel[v] }));
  const base = { control: ctl, disabled: pending };
  const isGit = type === 'github' || type === 'gitlab';
  const canTree = supportsRemoteResourceTree(type);

  const browseConfigJson = JSON.stringify(buildConnectionConfig(type, authMode, fields, syncDeletions));
  const browseConfig = useMemo<Record<string, unknown>>(
    () => JSON.parse(browseConfigJson) as Record<string, unknown>,
    [browseConfigJson],
  );
  const browseSecrets = useMemo<Record<string, string> | undefined>(() => {
    if (!cred || !secret) return undefined;
    return { [cred.key]: secret };
  }, [cred, secret]);

  const selectedKeys = useMemo(
    () => new Set(ranges.filter((r) => r.externalId.trim()).map((r) => `${r.kind}:${r.externalId.trim()}`)),
    [ranges],
  );

  const handleToggleResource = (res: PickedSourceResource, checked: boolean) => {
    const cur = form.getValues('ranges');
    const nonEmpty = cur.filter((r) => r.externalId.trim().length > 0);
    if (checked) {
      if (nonEmpty.some((r) => r.kind === res.kind && r.externalId.trim() === res.externalId)) return;
      const added: RangeRow = {
        kind: res.kind,
        externalId: res.externalId,
        ref: type === 'gitlab' ? 'main' : '',
        pathsText: res.kind === 'seafile_repo' ? '/' : '',
        enabled: true,
        label: res.label,
      };
      form.setValue('ranges', [...nonEmpty, added], { shouldDirty: true, shouldValidate: true });
    } else {
      const next = nonEmpty.filter((r) => !(r.kind === res.kind && r.externalId.trim() === res.externalId));
      form.setValue('ranges', next, { shouldDirty: true, shouldValidate: true });
    }
    form.clearErrors('ranges');
  };

  const removeRangeAt = (idx: number) => {
    const cur = form.getValues('ranges');
    form.setValue(
      'ranges',
      cur.filter((_, i) => i !== idx),
      { shouldDirty: true, shouldValidate: true },
    );
  };

  const rangesErr = form.formState.errors.ranges?.root?.message ?? form.formState.errors.ranges?.message ?? undefined;

  const pathsMeta =
    type === 'seafile'
      ? {
          label: '目录根',
          description: '/ 表示整个库；子目录按库内相对路径填写，例如 /Documents。',
          placeholder: '/ 表示整个库，或用逗号分隔多个库内相对目录',
        }
      : isGit
        ? {
            label: 'Paths',
            description: `目录或文件前缀；留空读取${type === 'gitlab' ? '整个项目' : '整个仓库'}；仅同步文本文件。`,
            placeholder: `用逗号分隔，留空表示${type === 'github' ? '仓库' : '项目'}全部路径`,
          }
        : null;

  if (step === 1) {
    return (
      <FieldGroup className="gap-4">
        <div className="flex items-center gap-2 rounded-item border border-line bg-sunken/40 px-3 py-2">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-item border border-line bg-surface text-muted-foreground">
            <provider.icon className="size-3.5" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <span className="block text-xs font-medium text-fg">{provider.label}</span>
            <span className="block truncate text-2xs text-muted-foreground">{provider.description}</span>
          </div>
          {canTree && <StatusBadge tone="outline">支持远端目录树</StatusBadge>}
          {onSwitchType && (
            <Button type="button" variant="ghost" size="xs" disabled={pending} onClick={onSwitchType}>
              更换来源
            </Button>
          )}
        </div>

        <FieldGroup className="grid gap-3 sm:grid-cols-2">
          <FormField {...base} name="name" label="来源名称" required className={cn(!editing && 'sm:col-span-2')} />
          {editing && <SelectField {...base} name="status" label="状态" options={statusOpts} />}
          {type === 'confluence' && (
            <SelectField
              {...base}
              name="authMode"
              label="认证模式"
              options={AUTH_OPTS}
              disabled={pending || editing}
              className="sm:col-span-2"
            />
          )}
          {visFields(type, authMode).map((sp) => (
            <FormField
              key={sp.key}
              control={ctl}
              name={`fields.${sp.key}`}
              label={sp.label}
              required={isReq(sp, authMode)}
              mono
              placeholder={sp.placeholder}
              disabled={pending || (editing && sp.identity === true)}
              className={cn(sp.colSpan2 && 'sm:col-span-2')}
            />
          ))}
          {cred && (
            <FormField
              {...base}
              name="secret"
              label={cred.label}
              required={!(editing && hasSecret)}
              description={cred.desc}
              className="sm:col-span-2"
            >
              {(field, { id, invalid, describedBy }) => (
                <PasswordInput
                  name={field.name}
                  value={field.value}
                  onValueChange={field.onChange}
                  autoComplete="off"
                  disabled={pending}
                >
                  <PasswordInputControl
                    id={id}
                    ref={field.ref}
                    onBlur={field.onBlur}
                    aria-invalid={invalid}
                    aria-describedby={describedBy}
                    placeholder={editing ? (hasSecret ? '留空保持原凭证' : '填写凭证') : '填写凭据'}
                  />
                  <PasswordInputToggle />
                </PasswordInput>
              )}
            </FormField>
          )}
          {provider.note && <FieldDescription className="sm:col-span-2">{provider.note}</FieldDescription>}
        </FieldGroup>
      </FieldGroup>
    );
  }

  if (step === 2) {
    return (
      <FieldGroup className="gap-4">
        {canTree && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedToggle
              label="同步范围选择方式"
              value={rangeMode}
              options={RANGE_MODES}
              onChange={(m) => {
                onRangeModeChange(m);
                if (m === 'manual' && form.getValues('ranges').length === 0) {
                  form.setValue('ranges', [newRange(kinds[0] as RangeKind)], { shouldDirty: true });
                }
              }}
            />
            <span className="text-xs text-muted-foreground">
              已选 {ranges.filter((r) => r.externalId.trim()).length} 个范围
            </span>
          </div>
        )}

        {canTree && rangeMode === 'tree' ? (
          <>
            <SourceResourcePicker
              baseId={baseId}
              type={type}
              config={browseConfig}
              secrets={browseSecrets}
              connectionId={source?.id}
              selectedKeys={selectedKeys}
              disabled={pending}
              onToggle={handleToggleResource}
              onSwitchToManual={() => {
                onRangeModeChange('manual');
                if (form.getValues('ranges').length === 0) {
                  form.setValue('ranges', [newRange(kinds[0] as RangeKind)], { shouldDirty: true });
                }
              }}
            />

            {ranges.filter((r) => r.externalId.trim()).length > 0 && (
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-fg">
                  已选同步范围（{ranges.filter((r) => r.externalId.trim()).length}）
                </span>
                <ul className="flex max-h-52 flex-col gap-2 overflow-y-auto">
                  {ranges.map((r, i) => {
                    if (!r.externalId.trim()) return null;
                    const rb = { control: ctl, disabled: pending };
                    return (
                      <li
                        key={`${r.kind}:${r.externalId}:${r.ref}:${r.pathsText}`}
                        className="flex flex-col gap-2 rounded-item border border-line bg-sunken/30 p-2.5"
                      >
                        <div className="flex items-center gap-2">
                          <StatusBadge tone="outline">{RANGE_META[r.kind as RangeKind]?.[0] ?? r.kind}</StatusBadge>
                          <span
                            className="min-w-0 flex-1 truncate text-xs font-medium text-fg"
                            title={r.label ?? r.externalId}
                          >
                            {r.label ?? r.externalId}
                          </span>
                          {r.label && (
                            <span className="hidden max-w-36 truncate font-mono text-2xs text-muted-foreground sm:inline">
                              {r.externalId}
                            </span>
                          )}
                          <Controller
                            control={ctl}
                            name={`ranges.${i}.enabled`}
                            render={({ field }) => (
                              <Switch
                                size="sm"
                                checked={field.value}
                                disabled={pending}
                                aria-label={`启用范围 ${r.label ?? r.externalId}`}
                                onCheckedChange={field.onChange}
                              />
                            )}
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            disabled={pending}
                            aria-label={`移除范围 ${r.label ?? r.externalId}`}
                            onClick={() => removeRangeAt(i)}
                          >
                            <Trash2 aria-hidden="true" />
                          </Button>
                        </div>
                        {isGit && (
                          <div className="grid gap-2 sm:grid-cols-2">
                            <FormField
                              {...rb}
                              name={`ranges.${i}.ref`}
                              label="Ref"
                              required={type === 'gitlab'}
                              mono
                              placeholder={type === 'github' ? '留空使用默认分支' : '例如 main'}
                            />
                            <FormField
                              {...rb}
                              name={`ranges.${i}.pathsText`}
                              label="Paths"
                              mono
                              placeholder="留空同步全部路径"
                            />
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {rangesErr && <FieldError>{rangesErr}</FieldError>}
          </>
        ) : (
          <FormFieldArray
            control={ctl}
            name="ranges"
            label="同步范围"
            addLabel="添加范围"
            defaultItem={() => newRange(kinds[0] as RangeKind)}
            disabled={pending}
            error={rangesErr}
            renderRow={(_item, i, { disabled }) => {
              const kind = (ranges[i]?.kind ?? kinds[0]) as RangeKind;
              const rb = { control: ctl, disabled };
              const idPh = kind === 'github_repo' ? 'owner/repo' : kind === 'nextcloud_path' ? '/培训资料' : undefined;
              return (
                <div className="flex flex-col gap-2 rounded-item border border-line p-2.5">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">范围 {i + 1}</span>
                    <Controller
                      control={ctl}
                      name={`ranges.${i}.enabled`}
                      render={({ field }) => (
                        <>
                          <Switch
                            size="sm"
                            checked={field.value}
                            disabled={disabled}
                            aria-label={`启用范围 ${i + 1}`}
                            onCheckedChange={field.onChange}
                          />
                          <span className="text-xs text-muted-foreground">{field.value ? '启用' : '停用'}</span>
                        </>
                      )}
                    />
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {kinds.length > 1 && (
                      <SelectField {...rb} name={`ranges.${i}.kind`} label="类型" options={kindOpts} />
                    )}
                    <FormField
                      {...rb}
                      name={`ranges.${i}.externalId`}
                      label={RANGE_META[kind][1]}
                      required
                      mono
                      placeholder={idPh}
                    />
                    {isGit && (
                      <FormField
                        {...rb}
                        name={`ranges.${i}.ref`}
                        label="Ref"
                        required={type === 'gitlab'}
                        mono
                        placeholder={type === 'github' ? '留空使用默认分支' : '例如 main'}
                      />
                    )}
                    {pathsMeta && (
                      <FormField {...rb} name={`ranges.${i}.pathsText`} mono className="sm:col-span-2" {...pathsMeta} />
                    )}
                  </div>
                </div>
              );
            }}
          />
        )}
      </FieldGroup>
    );
  }

  // Step 3: Schedule & deletion policy + summary
  const enabledRanges = ranges.filter((r) => r.enabled && r.externalId.trim());
  return (
    <FieldGroup className="gap-4">
      <div className="flex flex-col gap-2">
        <FormField {...base} name="cron" label="同步 cron（UTC）" mono placeholder="留空不自动同步" />
        <div className="flex flex-wrap items-center gap-1.5">
          {CRON_PRESETS.map((preset) => (
            <Button
              key={preset.label}
              type="button"
              variant={cron.trim() === preset.value ? 'secondary' : 'outline'}
              size="xs"
              disabled={pending}
              onClick={() => form.setValue('cron', preset.value, { shouldDirty: true })}
            >
              {preset.label}
            </Button>
          ))}
        </div>
      </div>

      {type === 'feed' ? (
        <FieldDescription>Feed 只暴露最近窗口，不会把条目滚出窗口当作删除；因此不提供删除传播开关。</FieldDescription>
      ) : (
        <SwitchField
          {...base}
          name="syncDeletions"
          label="远端删除时停用文档"
          description="开启后，远端删除或移出范围的文件在下次同步时会自动停用，不再参与检索。"
        />
      )}

      <SourceSummaryCard providerLabel={provider.label} name={name} cron={cron} enabledRanges={enabledRanges} />
    </FieldGroup>
  );
}
