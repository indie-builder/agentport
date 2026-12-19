import {
  type KnowledgeSourceInput,
  knowledgeSourceRangeKindSchema,
  knowledgeSourceStatusSchema,
} from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Controller, type UseFormReturn, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { DialogShell } from '../../../components/dialog-shell.js';
import { FormDialog, FormField, FormFieldArray, SelectField, SwitchField } from '../../../components/form-dialog.js';
import { sourceStatusLabel, splitCsv } from '../../../components/knowledge/knowledge-common.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { FieldDescription, FieldGroup } from '../../../components/ui/field.js';
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '../../../components/ui/password-input.js';
import { Switch } from '../../../components/ui/switch.js';
import type { KnowledgeSource } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { useDialogClose } from '../../../lib/dialog-guard.js';
import { useCreateKnowledgeSource, useUpdateKnowledgeSource } from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import {
  type AuthMode,
  CONNECTORS,
  type ConnectorSpec,
  type FieldKey,
  type FieldSpec,
  provOf,
  RANGE_META,
  type RangeKind,
  type SourceType,
} from './source-connectors.js';

const AUTH_OPTS = [
  { value: 'cloud_basic', label: 'Cloud Basic' },
  { value: 'cloud_scoped', label: 'Cloud Scoped' },
  { value: 'dc_pat', label: 'Data Center PAT' },
] as const;

const credOf = (t: SourceType, m: AuthMode) => {
  const c = CONNECTORS[t]?.cred;
  return typeof c === 'function' ? c(m) : (c ?? null);
};
const isReq = (s: FieldSpec, m: AuthMode) => (typeof s.required === 'function' ? s.required(m) : (s.required ?? true));
const visFields = (t: SourceType, m: AuthMode) => (provOf(t).fields ?? []).filter((f) => !f.visible || f.visible(m));

const sfPaths = (raw: string) => raw.split(',').map((p) => p.trim());
const sfIssue = (raw: string) => {
  const paths = sfPaths(raw);
  if (paths.some((p) => p === '/')) return null;
  if (!paths.length || paths.some((p) => !p.replace(/^\/+|\/+$/g, '')))
    return '每个 Seafile 范围都需要目录根；全库请填 /';
  return paths.some((p) => /[\\\0]/.test(p) || p.split('/').some((s) => s === '..'))
    ? 'Seafile 路径不能包含反斜杠或 ..'
    : null;
};

const sourceBaseSchema = z.object({
  name: z.string().trim().min(1).max(120),
  secret: z.string(),
  fields: z.object({
    appId: z.string(),
    baseUrl: z.string(),
    email: z.string(),
    cloudId: z.string(),
    username: z.string(),
    operatorUnionId: z.string(),
    clientId: z.string(),
    corpId: z.string(),
  }),
  authMode: z.enum(['cloud_basic', 'cloud_scoped', 'dc_pat']),
  cron: z.string(),
  syncDeletions: z.boolean(),
  status: knowledgeSourceStatusSchema,
  ranges: z.array(
    z.object({
      kind: knowledgeSourceRangeKindSchema,
      externalId: z.string(),
      ref: z.string(),
      pathsText: z.string(),
      enabled: z.boolean(),
    }),
  ),
});
type SourceForm = z.infer<typeof sourceBaseSchema>;
type RangeRow = SourceForm['ranges'][number];

const newRange = (kind: RangeKind): RangeRow => ({
  kind,
  externalId: '',
  ref: '',
  pathsText: kind === 'seafile_repo' ? '/' : '',
  enabled: true,
});

const toRangeInput = (r: RangeRow): KnowledgeSourceInput['ranges'][number] => {
  const kind = r.kind as RangeKind;
  const paths =
    kind === 'seafile_repo'
      ? sfPaths(r.pathsText).some((p) => p === '/')
        ? []
        : sfPaths(r.pathsText).map((p) => p.replace(/^\/+|\/+$/g, ''))
      : kind === 'github_repo' || kind === 'gitlab_project'
        ? splitCsv(r.pathsText)
        : [];
  return { kind, externalId: r.externalId.trim(), ref: r.ref.trim() || null, paths, enabled: r.enabled };
};

const makeSourceSchema = (type: SourceType, editing: boolean, hasSecret: boolean) =>
  sourceBaseSchema.superRefine((v, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const cred = credOf(type, v.authMode);
    if (cred && !(editing && hasSecret) && !v.secret) issue(['secret'], `请填写 ${cred.label}`);
    for (const sp of visFields(type, v.authMode))
      if (isReq(sp, v.authMode) && !v.fields[sp.key].trim()) issue(['fields', sp.key], `请填写 ${sp.label}`);
    let rootErr: string | null = !v.ranges.length ? '至少需要一个范围' : null;
    v.ranges.forEach((r, i) => {
      if (!r.externalId.trim()) {
        issue(['ranges', i, 'externalId'], `请填写${RANGE_META[r.kind][1]}`);
        rootErr ??= '每个范围都需要外部 ID';
      }
      if (type === 'gitlab' && !r.ref.trim()) {
        issue(['ranges', i, 'ref'], '请填写 Ref');
        rootErr ??= '每个 GitLab 范围都需要 Ref';
      }
      const se = type === 'seafile' ? sfIssue(r.pathsText) : null;
      if (se) {
        issue(['ranges', i, 'pathsText'], se);
        rootErr ??= se;
      }
    });
    if (!rootErr && type === 'yuque' && v.ranges.some((r) => !/^[1-9]\d*$/.test(r.externalId.trim())))
      rootErr = '语雀知识库 ID 需为正整数';
    if (!rootErr && type === 'nextcloud' && v.ranges.some((r) => !r.externalId.trim().startsWith('/')))
      rootErr = 'Nextcloud 目录路径需以 / 开头';
    if (!rootErr && !v.ranges.some((r) => r.enabled)) rootErr = '至少需要一个启用的范围';
    if (rootErr) issue(['ranges', 'root'], rootErr);
  });

function buildConfig(
  type: SourceType,
  v: SourceForm,
  norm: ReturnType<typeof toRangeInput>[],
): Record<string, unknown> {
  if (type === 'feed') return {};
  const cfg: Record<string, unknown> = { syncDeletions: v.syncDeletions };
  if (type === 'confluence') cfg.authMode = v.authMode;
  for (const sp of visFields(type, v.authMode)) {
    const val = v.fields[sp.key].trim();
    if (val || isReq(sp, v.authMode)) cfg[sp.key] = val;
  }
  if (type === 'github' || type === 'gitlab') cfg.projectId = norm[0]?.externalId ?? '';
  if (type === 'gitlab') cfg.ref = norm.find((r) => r.ref)?.ref ?? '';
  return cfg;
}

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

function SourcePickerDialog({ onPick, onClose }: { onPick: (t: SourceType) => void; onClose: () => void }) {
  const dialog = useDialogClose(onClose);
  return (
    <Dialog
      open={dialog.open}
      onOpenChange={(n) => !n && dialog.close()}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
    >
      <DialogShell
        title="新建来源"
        className="max-w-190 sm:max-w-190"
        footer={
          <div className="flex justify-end">
            <Button type="button" variant="outline" onClick={dialog.close}>
              取消
            </Button>
          </div>
        }
      >
        <div className="flex flex-col">
          {(Object.entries(CONNECTORS) as Array<[SourceType, ConnectorSpec]>).map(([t, sp]) => (
            <ButtonPrimitive
              key={t}
              type="button"
              onClick={() => onPick(t)}
              className="flex items-center gap-3 border-b border-line px-2 py-3 text-left outline-none transition-colors duration-150 ease-out-soft last:border-b-0 hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-item border border-line text-muted-foreground">
                <sp.icon className="size-4" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-fg">{sp.label}</span>
                <span className="block text-xs text-muted-foreground">{sp.description}</span>
              </span>
            </ButtonPrimitive>
          ))}
        </div>
      </DialogShell>
    </Dialog>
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
  const editing = source !== undefined;
  const create = useCreateKnowledgeSource(baseId);
  const update = useUpdateKnowledgeSource(baseId);
  const [confirmSwitch, setConfirmSwitch] = useState(false);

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
        : [newRange(provOf(type).ranges[0] as RangeKind)],
    };
  }, [source, type]);

  const handleSubmit = async (v: SourceForm) => {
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
      return;
    }
    await create.mutateAsync({
      name: v.name,
      syncCron,
      ranges: norm,
      type,
      config: buildConfig(type, v, norm),
      secrets: c ? { [c.key]: v.secret } : {},
    } as KnowledgeSourceInput);
    toastSuccess('来源已创建');
  };

  return (
    <>
      <FormDialog
        title={editing ? '编辑来源' : '新建来源'}
        className="max-w-190 sm:max-w-190"
        schema={schema}
        defaultValues={defaultValues}
        draft="来源配置草稿会丢失。"
        submitLabel={editing ? '保存' : '创建'}
        pendingLabel={editing ? '保存中…' : '创建中…'}
        pending={create.isPending || update.isPending}
        onClose={onClose}
        onSubmit={handleSubmit}
      >
        {(form, { pending, dirty }) => (
          <SourceConfigFields
            form={form}
            type={type}
            source={source}
            pending={pending}
            onSwitchType={
              onChangeType ? () => (!pending && dirty ? setConfirmSwitch(true) : onChangeType()) : undefined
            }
          />
        )}
      </FormDialog>
      {onChangeType && (
        <ConfirmDialog
          open={confirmSwitch}
          title="放弃未保存的更改？"
          description="切换来源类型会清空当前连接与范围草稿。"
          confirmLabel="放弃并切换"
          confirmDisabled={create.isPending || update.isPending}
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

function SourceConfigFields({
  form,
  type,
  source,
  pending,
  onSwitchType,
}: {
  form: UseFormReturn<SourceForm>;
  type: SourceType;
  source?: KnowledgeSource | undefined;
  pending: boolean;
  onSwitchType?: (() => void) | undefined;
}) {
  const editing = source !== undefined;
  const hasSecret = source?.hasSecret ?? false;
  const ctl = form.control;
  const [authMode, status, ranges] = useWatch({ control: ctl, name: ['authMode', 'status', 'ranges'] });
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
  const rangesErr = !ranges.length
    ? '至少需要一个范围'
    : !ranges.some((r) => r.enabled)
      ? '至少需要一个启用的范围'
      : (form.formState.errors.ranges?.root?.message ?? undefined);
  const base = { control: ctl, disabled: pending };
  const isGit = type === 'github' || type === 'gitlab';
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

  return (
    <>
      <div className="flex items-center gap-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-item border border-line text-muted-foreground">
          <provider.icon className="size-3.5" aria-hidden="true" />
        </span>
        <span className="text-xs font-medium text-fg">{provider.label}</span>
        {onSwitchType && (
          <Button type="button" variant="ghost" size="xs" className="ml-auto" disabled={pending} onClick={onSwitchType}>
            更换来源
          </Button>
        )}
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-fg">连接</span>
        <FieldGroup className="grid gap-3 sm:grid-cols-2">
          <FormField {...base} name="name" label="名称" required className={cn(!editing && 'sm:col-span-2')} />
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
      </div>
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
                {kinds.length > 1 && <SelectField {...rb} name={`ranges.${i}.kind`} label="类型" options={kindOpts} />}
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
      <FormField {...base} name="cron" label="同步 cron（UTC）" mono placeholder="留空不自动同步" />
      {type === 'feed' ? (
        <FieldDescription>Feed 只暴露最近窗口，不会把条目滚出窗口当作删除；因此不提供删除传播开关。</FieldDescription>
      ) : (
        <SwitchField {...base} name="syncDeletions" label="远端删除时停用文档" />
      )}
    </>
  );
}
