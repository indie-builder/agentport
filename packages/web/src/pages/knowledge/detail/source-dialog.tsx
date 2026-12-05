import {
  type KnowledgeSourceInput,
  knowledgeSourceConfigTypeSchema,
  knowledgeSourceRangeKindSchema,
  knowledgeSourceStatusSchema,
} from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Controller, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import {
  LField,
  ModalDialog,
  SimpleSelect,
  sourceStatusLabel,
} from '../../../components/knowledge/knowledge-shared.js';
import { Button } from '../../../components/ui/button.js';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '../../../components/ui/field.js';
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

type RangeDraft = Omit<KnowledgeSourceInput['ranges'][number], 'kind'> & {
  clientId: string;
  kind: RangeKind;
};

const authOpts = [
  { value: 'cloud_basic', label: 'Cloud Basic' },
  { value: 'cloud_scoped', label: 'Cloud Scoped' },
  { value: 'dc_pat', label: 'Data Center PAT' },
];
const emptyFields: Record<FieldKey, string> = {
  appId: '',
  baseUrl: '',
  email: '',
  cloudId: '',
  username: '',
  operatorUnionId: '',
  clientId: '',
};
const credOf = (t: SourceType, m: AuthMode) => {
  const c = CONNECTORS[t]?.cred;
  return typeof c === 'function' ? c(m) : (c ?? null);
};
const isReq = (s: FieldSpec, m: AuthMode) =>
  typeof s.required === 'function' ? s.required(m) : (s.required ?? true);
const newRange = (kind: RangeKind): RangeDraft => ({
  clientId: crypto.randomUUID(),
  kind,
  externalId: '',
  ref: null,
  paths: kind === 'seafile_repo' ? ['/'] : [],
  enabled: true,
});
const sfIssue = (paths: string[]) =>
  paths.some((p) => p.trim() === '/')
    ? null
    : !paths.length || paths.some((p) => !p.trim().replace(/^\/+|\/+$/g, ''))
      ? '每个 Seafile 范围都需要目录根；全库请填 /'
      : paths.some((p) => /[\\\0]/.test(p) || p.split('/').some((s) => s === '..'))
        ? 'Seafile 路径不能包含反斜杠或 ..'
        : null;
const toRangeInput = ({ clientId: _, ...r }: RangeDraft) => ({
  ...r,
  externalId: r.externalId.trim(),
  paths:
    r.kind === 'seafile_repo'
      ? r.paths.some((p) => p.trim() === '/')
        ? []
        : r.paths.map((p) => p.trim().replace(/^\/+|\/+$/g, ''))
      : r.paths,
});

const sourceBaseSchema = z.object({
  type: knowledgeSourceConfigTypeSchema,
  name: z.string(),
  secret: z.string(),
  fields: z.object({
    appId: z.string(),
    baseUrl: z.string(),
    email: z.string(),
    cloudId: z.string(),
    username: z.string(),
    operatorUnionId: z.string(),
    clientId: z.string(),
  }),
  authMode: z.enum(['cloud_basic', 'cloud_scoped', 'dc_pat']),
  cron: z.string(),
  syncDeletions: z.boolean(),
  status: knowledgeSourceStatusSchema,
  ranges: z.array(
    z.object({
      clientId: z.string(),
      kind: knowledgeSourceRangeKindSchema,
      externalId: z.string(),
      ref: z.string().nullable(),
      paths: z.array(z.string()),
      enabled: z.boolean(),
    }),
  ),
});
type SourceForm = z.infer<typeof sourceBaseSchema>;

const makeSourceSchema = (editing: boolean, hasSecret: boolean) =>
  sourceBaseSchema.superRefine((v, ctx) => {
    if (!v.name.trim()) ctx.addIssue({ code: 'custom', path: ['name'], message: '请填写来源名称' });
    const cred = credOf(v.type, v.authMode);
    if (cred && !(editing && hasSecret) && !v.secret)
      ctx.addIssue({ code: 'custom', path: ['secret'], message: `请填写 ${cred.label}` });
    for (const sp of (CONNECTORS[v.type]?.fields ?? []).filter(
      (f) => !f.visible || f.visible(v.authMode),
    )) {
      if (isReq(sp, v.authMode) && !v.fields[sp.key].trim())
        ctx.addIssue({ code: 'custom', path: ['fields', sp.key], message: `请填写 ${sp.label}` });
    }
    v.ranges.forEach((r, i) => {
      if (!r.externalId.trim())
        ctx.addIssue({
          code: 'custom',
          path: ['ranges', i, 'externalId'],
          message: `请填写${RANGE_META[r.kind][1]}`,
        });
      if (v.type === 'gitlab' && !r.ref?.trim())
        ctx.addIssue({ code: 'custom', path: ['ranges', i, 'ref'], message: '请填写 Ref' });
      if (v.type === 'seafile') {
        const e = sfIssue(r.paths);
        if (e) ctx.addIssue({ code: 'custom', path: ['ranges', i, 'paths'], message: e });
      }
    });
    const rootErr = !v.ranges.length
      ? '至少需要一个范围'
      : v.ranges.some((r) => !r.externalId.trim())
        ? '每个范围都需要外部 ID'
        : v.type === 'gitlab' && v.ranges.some((r) => !r.ref?.trim())
          ? '每个 GitLab 范围都需要 Ref'
          : v.type === 'yuque' && v.ranges.some((r) => !/^[1-9]\d*$/.test(r.externalId.trim()))
            ? '语雀知识库 ID 需为正整数'
            : v.type === 'nextcloud' && v.ranges.some((r) => !r.externalId.trim().startsWith('/'))
              ? 'Nextcloud 目录路径需以 / 开头'
              : v.type === 'seafile'
                ? (v.ranges.map((r) => sfIssue(r.paths)).find(Boolean) ?? null)
                : !v.ranges.some((r) => r.enabled)
                  ? '至少需要一个启用的范围'
                  : null;
    if (rootErr) ctx.addIssue({ code: 'custom', path: ['ranges', 'root'], message: rootErr });
  });

function buildConfig(
  v: SourceForm,
  norm: ReturnType<typeof toRangeInput>[],
): Record<string, unknown> {
  if (v.type === 'feed') return {};
  const cfg: Record<string, unknown> = { syncDeletions: v.syncDeletions };
  if (v.type === 'confluence') cfg.authMode = v.authMode;
  for (const sp of (CONNECTORS[v.type]?.fields ?? []).filter(
    (f) => !f.visible || f.visible(v.authMode),
  )) {
    const val = v.fields[sp.key].trim();
    if (val || isReq(sp, v.authMode)) cfg[sp.key] = val;
  }
  if (v.type === 'github' || v.type === 'gitlab') cfg.projectId = norm[0]?.externalId ?? '';
  if (v.type === 'gitlab') cfg.ref = v.ranges.find((r) => r.ref)?.ref?.trim() ?? '';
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
  const editing = source !== undefined;
  const hasSecret = source?.hasSecret ?? false;
  const create = useCreateKnowledgeSource(baseId);
  const update = useUpdateKnowledgeSource(baseId);
  const pending = create.isPending || update.isPending;
  const [step, setStep] = useState<'choose' | 'configure'>(editing ? 'configure' : 'choose');
  const [confirmSwitch, setConfirmSwitch] = useState(false);

  const schema = useMemo(() => makeSourceSchema(editing, hasSecret), [editing, hasSecret]);
  const defaultValues = useMemo<SourceForm>(() => {
    const cfg = (k: FieldKey) =>
      typeof source?.config[k] === 'string' ? (source.config[k] as string) : '';
    const am = source?.config.authMode;
    return {
      type: source?.type ?? 'feishu_wiki',
      name: source?.name ?? '',
      secret: '',
      fields: {
        appId: cfg('appId'),
        baseUrl: cfg('baseUrl'),
        email: cfg('email'),
        cloudId: cfg('cloudId'),
        username: cfg('username'),
        operatorUnionId: cfg('operatorUnionId'),
        clientId: cfg('clientId'),
      },
      authMode:
        am === 'cloud_basic' || am === 'cloud_scoped' || am === 'dc_pat' ? am : 'cloud_basic',
      cron: source?.syncCron ?? '',
      syncDeletions: source?.config.syncDeletions === true,
      status: source?.status ?? 'active',
      ranges: source
        ? source.ranges.map(({ id, ...r }) => ({
            ...r,
            clientId: id,
            paths: r.kind === 'seafile_repo' && !r.paths.length ? ['/'] : r.paths,
          }))
        : [newRange(CONNECTORS.feishu_wiki.ranges[0] as RangeKind)],
    };
  }, [source]);

  const form = useZodForm<SourceForm>(schema, { defaultValues });
  const { isDirty, errors } = form.formState;
  const secretReg = form.register('secret');
  const [type, authMode] = useWatch({ control: form.control, name: ['type', 'authMode'] });
  const provider = provOf(type);
  const Icon = provider.icon;
  const cred = credOf(type, authMode);
  const dirty = step === 'configure' && isDirty;
  const visibleFields = (provider.fields ?? []).filter((f) => !f.visible || f.visible(authMode));

  return (
    <ModalDialog
      title={editing ? '编辑来源' : '新建来源'}
      pending={pending}
      dirty={dirty}
      draft="来源配置草稿会丢失。"
      className="max-w-190 sm:max-w-190"
      onClose={onClose}
      footer={(close) => (
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={close} disabled={pending}>
            取消
          </Button>
          {step === 'configure' && (
            <Button type="submit" form="source-form" disabled={pending} aria-busy={pending}>
              {pending ? (editing ? '保存中…' : '创建中…') : editing ? '保存' : '创建'}
            </Button>
          )}
        </div>
      )}
    >
      {({ finish }) => (
        <>
          <form
            id="source-form"
            className="flex flex-col gap-4"
            noValidate
            onSubmit={form.handleSubmit((v) => {
              if (pending) return;
              const norm = v.ranges.map(toRangeInput);
              const syncCron = v.cron.trim() || null;
              const c = credOf(v.type, v.authMode);
              if (source) {
                const st =
                  v.status === 'auth_error'
                    ? v.secret
                      ? 'active'
                      : undefined
                    : v.status === source.status
                      ? undefined
                      : v.status;
                update.mutate(
                  {
                    sourceId: source.id,
                    patch: {
                      name: v.name.trim(),
                      ...(st ? { status: st } : {}),
                      syncCron,
                      ranges: norm,
                      ...(v.type === 'feed' ? {} : { config: buildConfig(v, norm) }),
                      ...(c && v.secret ? { secrets: { [c.key]: v.secret } } : {}),
                    },
                  },
                  {
                    onSuccess: (r) => {
                      const n = r.disabledDocumentIds?.length ?? 0;
                      toastSuccess(n > 0 ? `来源已更新，${n} 个文档立即撤权` : '来源已更新');
                      finish();
                    },
                    onError: toastError,
                  },
                );
              } else {
                create.mutate(
                  {
                    name: v.name.trim(),
                    syncCron,
                    ranges: norm,
                    type: v.type,
                    config: buildConfig(v, norm),
                    secrets: c ? { [c.key]: v.secret } : {},
                  } as KnowledgeSourceInput,
                  {
                    onSuccess: () => {
                      toastSuccess('来源已创建');
                      finish();
                    },
                    onError: toastError,
                  },
                );
              }
            })}
          >
            {step === 'choose' ? (
              <div className="flex flex-col">
                {(Object.entries(CONNECTORS) as Array<[SourceType, ConnectorSpec]>).map(
                  ([t, sp]) => {
                    const OptIcon = sp.icon;
                    return (
                      <ButtonPrimitive
                        key={t}
                        type="button"
                        disabled={pending}
                        onClick={() => {
                          form.reset({
                            ...form.getValues(),
                            type: t,
                            secret: '',
                            fields: { ...emptyFields },
                            authMode: 'cloud_basic',
                            ranges: [newRange(sp.ranges[0] as RangeKind)],
                          });
                          setStep('configure');
                        }}
                        className="flex items-center gap-3 border-b border-line px-2 py-3 text-left transition-colors duration-150 ease-out-soft last:border-b-0 hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                      >
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-item border border-line text-muted-foreground">
                          <OptIcon className="size-4" aria-hidden="true" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium text-fg">{sp.label}</span>
                          <span className="block text-xs text-muted-foreground">
                            {sp.description}
                          </span>
                        </span>
                      </ButtonPrimitive>
                    );
                  },
                )}
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-item border border-line text-muted-foreground">
                    <Icon className="size-3.5" aria-hidden="true" />
                  </span>
                  <span className="text-xs font-medium text-fg">{provider.label}</span>
                  {!editing && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="ml-auto"
                      disabled={pending}
                      onClick={() =>
                        !pending && dirty ? setConfirmSwitch(true) : setStep('choose')
                      }
                    >
                      更换来源
                    </Button>
                  )}
                </div>
                <div className="flex flex-col gap-2">
                  <span className="text-xs font-medium text-fg">连接</span>
                  <FieldGroup className="grid gap-3 sm:grid-cols-2">
                    <LField
                      id="source-name"
                      label="名称"
                      req
                      err={errors.name?.message}
                      className={cn(!editing && 'sm:col-span-2')}
                    >
                      <Input
                        id="source-name"
                        {...form.register('name')}
                        maxLength={120}
                        disabled={pending}
                        aria-invalid={Boolean(errors.name)}
                      />
                    </LField>
                    {editing && (
                      <LField id="ks-status" label="状态">
                        <Controller
                          control={form.control}
                          name="status"
                          render={({ field }) => (
                            <SimpleSelect
                              id="ks-status"
                              value={field.value}
                              disabled={pending}
                              onValueChange={(n) =>
                                (n === 'active' || n === 'paused' || n === 'disabled') &&
                                field.onChange(n)
                              }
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
                      </LField>
                    )}
                    {type === 'confluence' && (
                      <LField id="ks-auth" label="认证模式" className="sm:col-span-2">
                        <Controller
                          control={form.control}
                          name="authMode"
                          render={({ field }) => (
                            <SimpleSelect
                              id="ks-auth"
                              value={field.value}
                              disabled={pending || editing}
                              options={authOpts}
                              onValueChange={(n) => {
                                if (n !== 'cloud_basic' && n !== 'cloud_scoped' && n !== 'dc_pat')
                                  return;
                                field.onChange(n);
                                form.setValue('secret', '', { shouldDirty: true });
                                form.clearErrors(['secret', 'fields.email', 'fields.cloudId']);
                              }}
                            />
                          )}
                        />
                      </LField>
                    )}
                    {visibleFields.map((sp) => (
                      <LField
                        key={sp.key}
                        id={`src-${sp.key}`}
                        label={sp.label}
                        req={isReq(sp, authMode)}
                        err={errors.fields?.[sp.key]?.message}
                        className={cn(sp.colSpan2 && 'sm:col-span-2')}
                      >
                        <Input
                          id={`src-${sp.key}`}
                          {...form.register(`fields.${sp.key}`)}
                          disabled={pending || (editing && sp.identity === true)}
                          aria-invalid={Boolean(errors.fields?.[sp.key])}
                          placeholder={sp.placeholder}
                          className="font-mono"
                        />
                      </LField>
                    ))}
                    {cred && (
                      <LField
                        id="ks-secret"
                        label={cred.label}
                        req={!(editing && hasSecret)}
                        err={errors.secret?.message}
                        desc={cred.desc}
                      >
                        <PasswordInput name={secretReg.name} autoComplete="off" disabled={pending}>
                          <PasswordInputControl
                            id="ks-secret"
                            ref={secretReg.ref}
                            onChange={secretReg.onChange}
                            onBlur={secretReg.onBlur}
                            aria-invalid={Boolean(errors.secret)}
                            placeholder={
                              editing ? (hasSecret ? '留空保持原凭证' : '填写凭证') : '填写凭据'
                            }
                          />
                          <PasswordInputToggle />
                        </PasswordInput>
                      </LField>
                    )}
                    {provider.note && (
                      <FieldDescription className="sm:col-span-2">{provider.note}</FieldDescription>
                    )}
                  </FieldGroup>
                </div>
                <div className="flex flex-col gap-2">
                  <span className="text-xs font-medium text-fg">同步范围</span>
                  <Controller
                    control={form.control}
                    name="ranges"
                    render={({ field }) => {
                      const re = errors.ranges;
                      const banner = !field.value.length
                        ? '至少需要一个范围'
                        : !field.value.some((r) => r.enabled)
                          ? '至少需要一个启用的范围'
                          : (re?.root?.message ?? null);
                      return (
                        <>
                          <RangeRows
                            type={type}
                            ranges={field.value}
                            disabled={pending}
                            errors={field.value.map((_, i) => ({
                              externalId: re?.[i]?.externalId?.message ?? null,
                              ref: re?.[i]?.ref?.message ?? null,
                              paths: re?.[i]?.paths?.message ?? null,
                            }))}
                            onChange={(next) => {
                              if (errors.ranges) form.clearErrors('ranges');
                              field.onChange(next);
                            }}
                          />
                          {banner && <FieldError>{banner}</FieldError>}
                        </>
                      );
                    }}
                  />
                  <LField id="ks-cron" label="同步 cron（UTC）">
                    <Input
                      id="ks-cron"
                      {...form.register('cron')}
                      disabled={pending}
                      placeholder="留空不自动同步"
                      className="font-mono"
                    />
                  </LField>
                  {type === 'feed' ? (
                    <FieldDescription>
                      Feed 只暴露最近窗口，不会把条目滚出窗口当作删除；因此不提供删除传播开关。
                    </FieldDescription>
                  ) : (
                    <Field orientation="horizontal" className="items-center gap-2">
                      <Controller
                        control={form.control}
                        name="syncDeletions"
                        render={({ field }) => (
                          <Switch
                            id="ks-del"
                            checked={field.value}
                            disabled={pending}
                            onCheckedChange={field.onChange}
                          />
                        )}
                      />
                      <FieldLabel htmlFor="ks-del">远端删除时停用文档</FieldLabel>
                    </Field>
                  )}
                </div>
              </>
            )}
          </form>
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
      )}
    </ModalDialog>
  );
}

function RangeRows({
  type,
  ranges,
  disabled,
  errors,
  onChange,
}: {
  type: SourceType;
  ranges: RangeDraft[];
  disabled: boolean;
  errors: Array<{ externalId: string | null; ref: string | null; paths: string | null }>;
  onChange: (r: RangeDraft[]) => void;
}) {
  const kinds = provOf(type).ranges;
  const patch = (i: number, p: Partial<RangeDraft>) =>
    onChange(ranges.map((r, k) => (k === i ? { ...r, ...p } : r)));
  return (
    <div className="flex flex-col gap-2">
      {ranges.map((r, i) => (
        <div key={r.clientId} className="flex flex-col gap-2 rounded-item border border-line p-2.5">
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">范围 {i + 1}</span>
            <Switch
              size="sm"
              checked={r.enabled}
              disabled={disabled}
              aria-label={`启用范围 ${i + 1}`}
              onCheckedChange={(c) => patch(i, { enabled: c })}
            />
            <span className="text-xs text-muted-foreground">{r.enabled ? '启用' : '停用'}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="ml-auto"
              aria-label={`删除范围 ${i + 1}`}
              disabled={disabled}
              onClick={() => onChange(ranges.filter((_, k) => k !== i))}
            >
              <Trash2 />
            </Button>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {kinds.length > 1 && (
              <LField id={`sr-${i}-k`} label="类型">
                <SimpleSelect
                  id={`sr-${i}-k`}
                  value={r.kind}
                  disabled={disabled}
                  onValueChange={(n) => patch(i, { kind: n as RangeKind })}
                  options={kinds.map((k) => ({ value: k, label: RANGE_META[k][0] }))}
                />
              </LField>
            )}
            <LField id={`sr-${i}-e`} label={RANGE_META[r.kind][1]} req err={errors[i]?.externalId}>
              <Input
                id={`sr-${i}-e`}
                value={r.externalId}
                disabled={disabled}
                aria-invalid={errors[i]?.externalId !== null}
                onChange={(e) => patch(i, { externalId: e.target.value })}
                placeholder={
                  r.kind === 'github_repo'
                    ? 'owner/repo'
                    : r.kind === 'nextcloud_path'
                      ? '/培训资料'
                      : undefined
                }
                className="font-mono"
              />
            </LField>
            {(type === 'github' || type === 'gitlab') && (
              <>
                <LField id={`sr-${i}-r`} label="Ref" req={type === 'gitlab'} err={errors[i]?.ref}>
                  <Input
                    id={`sr-${i}-r`}
                    value={r.ref ?? ''}
                    disabled={disabled}
                    aria-invalid={errors[i]?.ref !== null}
                    onChange={(e) => patch(i, { ref: e.target.value.trim() || null })}
                    placeholder={type === 'github' ? '留空使用默认分支' : '例如 main'}
                    className="font-mono"
                  />
                </LField>
                <LField
                  id={`sr-${i}-p`}
                  label="Paths"
                  className="sm:col-span-2"
                  desc={`目录或文件前缀；留空读取${type === 'gitlab' ? '整个项目' : '整个仓库'}；仅同步文本文件。`}
                >
                  <Input
                    id={`sr-${i}-p`}
                    value={r.paths.join(', ')}
                    disabled={disabled}
                    onChange={(e) =>
                      patch(i, {
                        paths: e.target.value
                          .split(',')
                          .map((p) => p.trim())
                          .filter(Boolean),
                      })
                    }
                    placeholder={`用逗号分隔，留空表示${type === 'github' ? '仓库' : '项目'}全部路径`}
                    className="font-mono"
                  />
                </LField>
              </>
            )}
            {type === 'seafile' && (
              <LField
                id={`sr-${i}-p`}
                label="目录根"
                err={errors[i]?.paths}
                className="sm:col-span-2"
                desc="/ 表示整个库；子目录按库内相对路径填写，例如 /Documents。"
              >
                <Input
                  id={`sr-${i}-p`}
                  value={r.paths.join(', ')}
                  disabled={disabled}
                  aria-invalid={errors[i]?.paths !== null}
                  onChange={(e) =>
                    patch(i, { paths: e.target.value.split(',').map((p) => p.trim()) })
                  }
                  placeholder="/ 表示整个库，或用逗号分隔多个库内相对目录"
                  className="font-mono"
                />
              </LField>
            )}
          </div>
        </div>
      ))}
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => onChange([...ranges, newRange(kinds[0] as RangeKind)])}
        >
          <Plus data-icon="inline-start" aria-hidden="true" /> 添加范围
        </Button>
      </div>
    </div>
  );
}
