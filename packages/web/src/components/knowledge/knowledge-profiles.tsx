import {
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
  knowledgeBaseInputSchema,
  knowledgeEmbeddingProtocolSchema,
  knowledgeModelProfileKindSchema,
  supportsKnowledgeImageVectors,
} from '@agentport/shared';
import { Activity, AlertCircle, Cpu, Pencil, Plus, Trash2 } from 'lucide-react';
import { type RefObject, useCallback, useEffect, useEffectEvent, useState } from 'react';
import { Controller, type FieldPath, type UseFormReturn, useWatch, Watch } from 'react-hook-form';
import { z } from 'zod';

import { errorMessage, type KnowledgeModelProfile } from '../../lib/api.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import * as Q from '../../lib/queries.js';
import { slugFromName } from '../../lib/slug.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { DialogShell } from '../dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../draft-guard.js';
import { FormDialog, FormField, SelectField, SwitchField, TextareaField } from '../form-dialog.js';
import { RecordRows } from '../record-rows.js';
import { RowActionsMenu, RowActionTrigger, useRowActionsMenu } from '../row-actions-menu.js';
import * as St from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../ui/card.js';
import { Checkbox } from '../ui/checkbox.js';
import { Dialog } from '../ui/dialog.js';
import * as Fd from '../ui/field.js';
import * as PW from '../ui/password-input.js';
import { Disclosure } from './knowledge-common.js';

const FAIL_TEXT: Record<string, string> = {
  auth: '凭证被端点拒绝，请检查 API Key',
  rate_limit: '端点限流，请稍后重试',
  timeout: '端点超时，请检查地址与网络',
  unavailable: '连不上端点，请检查地址与网络',
  bad_response: '端点响应不符合 embedding/rerank/ASR 格式',
};
const KIND_LABEL: Record<KnowledgeModelProfile['kind'], string> = {
  embedding: 'Embedding',
  rerank: '重排',
  asr: 'ASR 转录',
};
const KIND_OPTS = (['embedding', 'rerank', 'asr'] as const).map((k) => ({ value: k, label: KIND_LABEL[k] }));
const PROTO_OPTS = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'cohere_v2', label: 'Cohere v2' },
] as const;
const DIM = KNOWLEDGE_EMBEDDING_DIMENSIONS;

const profileSchema = z.object({
  kind: knowledgeModelProfileKindSchema,
  name: z.string().trim().min(1, '请填写 profile 名称'),
  endpointUrl: z.string().trim().min(1, '请填写 Endpoint URL'),
  model: z.string().trim().min(1, '请填写模型 ID'),
  apiKey: z.string(),
  protocol: knowledgeEmbeddingProtocolSchema,
  imageInput: z.boolean(),
  enabled: z.boolean(),
});
type ProfileFormValues = z.infer<typeof profileSchema>;

const defaultProfile = (p: KnowledgeModelProfile | null, locked?: KnowledgeModelProfile['kind']) => ({
  kind: locked ?? p?.kind ?? ('embedding' as const),
  name: p?.name ?? '',
  endpointUrl: p?.endpointUrl ?? '',
  model: p?.model ?? '',
  apiKey: '',
  protocol: p?.embeddingProtocol ?? ('openai' as const),
  imageInput: p?.imageInputEnabled ?? false,
  enabled: p?.enabled ?? true,
});

function ProfileForm(p: {
  profile?: KnowledgeModelProfile | null;
  lockedKind?: 'embedding';
  submitLabel?: string;
  pendingLabel?: string;
  submitVariant?: 'default' | 'outline';
  onCancel?: () => void;
  onSaved?: (profile: KnowledgeModelProfile) => void;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
  bare?: boolean;
}) {
  const { profile = null, lockedKind, onDirtyChange, onPendingChange } = p;
  const [create, update] = [Q.useCreateKnowledgeModelProfile(), Q.useUpdateKnowledgeModelProfile()];
  const form = useZodForm(profileSchema, { defaultValues: defaultProfile(profile, lockedKind) });
  const c = form.control;
  const kind = useWatch({ control: c, name: 'kind' });
  const [effKind, busy] = [lockedKind ?? kind, form.formState.isSubmitting];
  const dirty =
    Object.entries(form.formState.dirtyFields).some(([k, v]) => k !== 'enabled' && Boolean(v)) ||
    (effKind === 'asr' && Boolean(form.formState.dirtyFields.enabled));
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => {
    onPendingChange?.(busy);
    return () => {
      onPendingChange?.(false);
    };
  }, [busy, onPendingChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const save = form.handleSubmit(async (v) => {
    const rk = lockedKind ?? v.kind;
    const ok =
      rk === 'embedding' &&
      supportsKnowledgeImageVectors({ protocol: v.protocol, model: v.model, supportsImageInput: true });
    const input = {
      name: v.name,
      endpointUrl: v.endpointUrl,
      model: v.model,
      ...(rk === 'embedding' ? { embeddingProtocol: v.protocol, imageInputEnabled: ok && v.imageInput } : {}),
      ...(rk === 'asr' ? { enabled: v.enabled } : {}),
      ...(v.apiKey ? { apiKey: v.apiKey } : {}),
    };
    onPendingChange?.(true);
    try {
      const saved = profile
        ? await update.mutateAsync({ id: profile.id, patch: input })
        : await create.mutateAsync({ kind: rk, ...input });
      toastSuccess(
        profile
          ? '模型 profile 已保存'
          : lockedKind === 'embedding'
            ? 'Embedding profile 已创建'
            : '模型 profile 已创建',
      );
      form.reset(defaultProfile(profile ? saved : null, lockedKind));
      p.onSaved?.(saved);
    } catch (err) {
      toastError(err);
    } finally {
      onPendingChange?.(false);
    }
  });

  const ff = (
    name: FieldPath<ProfileFormValues>,
    label: string,
    extra?: { required?: boolean; mono?: boolean; placeholder?: string; className?: string },
  ) => <FormField control={c} name={name} label={label} disabled={busy} {...extra} />;

  return (
    <form
      className={p.bare ? 'flex flex-col gap-3' : 'flex flex-col gap-3 rounded-item border border-line p-3'}
      onSubmit={save}
    >
      <Fd.FieldGroup className="grid gap-3 sm:grid-cols-2">
        {!profile && !lockedKind && (
          <SelectField control={c} name="kind" label="类型" disabled={busy} options={KIND_OPTS} />
        )}
        {ff('name', '名称', { required: true })}
        {ff('endpointUrl', 'Endpoint URL', { required: true, placeholder: 'https://…', className: 'sm:col-span-2' })}
        {ff('model', '模型', { required: true, mono: true })}
        <FormField control={c} name="apiKey" label="API Key" disabled={busy}>
          {(f, m) => (
            <PW.PasswordInput name={f.name} autoComplete="off" disabled={busy}>
              <PW.PasswordInputControl
                id={m.id}
                ref={f.ref}
                onChange={f.onChange}
                onBlur={f.onBlur}
                placeholder={profile?.hasSecret ? '留空保持原密钥' : '可选'}
              />
              <PW.PasswordInputToggle />
            </PW.PasswordInput>
          )}
        </FormField>
        {effKind === 'embedding' && (
          <SelectField control={c} name="protocol" label="Embedding 协议" disabled={busy} options={PROTO_OPTS} />
        )}
      </Fd.FieldGroup>
      {effKind === 'asr' && (
        <div className="flex flex-col gap-3">
          <Fd.FieldDescription>协议固定为 OpenAI 转录（段级时间）。</Fd.FieldDescription>
          <SwitchField control={c} name="enabled" label="启用" disabled={busy} />
        </div>
      )}
      {effKind === 'embedding' && (
        <Watch
          control={c}
          name={['protocol', 'model']}
          render={([protocol, model]) => {
            const imgCap = supportsKnowledgeImageVectors({ protocol, model, supportsImageInput: true });
            return (
              <>
                <SwitchField control={c} name="imageInput" label="图片输入" disabled={busy || !imgCap} />
                <Fd.FieldDescription>
                  {imgCap
                    ? `Embedding 维度固定 ${DIM}，不可配置。`
                    : `仅 Cohere v2 协议的 embed-v4.0 支持图片输入；维度固定 ${DIM}。`}
                </Fd.FieldDescription>
              </>
            );
          }}
        />
      )}
      <div className="flex justify-end gap-2">
        {p.onCancel && (
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={p.onCancel}>
            取消
          </Button>
        )}
        <Button type="submit" variant={p.submitVariant ?? 'default'} size="sm" disabled={busy} aria-busy={busy}>
          {busy ? (p.pendingLabel ?? '保存中…') : (p.submitLabel ?? '保存')}
        </Button>
      </div>
    </form>
  );
}

const profileMeta = (p: KnowledgeModelProfile) =>
  [
    p.kind === 'embedding'
      ? `维度固定 ${DIM} · ${p.embeddingProtocol === knowledgeEmbeddingProtocolSchema.enum.cohere_v2 ? 'Cohere v2' : 'OpenAI'}`
      : p.kind === 'rerank'
        ? '无维度'
        : 'OpenAI 转录（段级时间）',
    p.hasSecret ? '已保存密钥' : '无密钥',
    p.kind === 'embedding' && p.imageInputEnabled ? '支持图片输入' : null,
    p.enabled ? null : '已停用',
  ]
    .filter(Boolean)
    .join(' · ');

export function KnowledgeProfilesManager({
  onDirtyChange,
  onPendingChange,
  showCreateButton = true,
  openCreateRef,
}: {
  onDirtyChange?: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
  showCreateButton?: boolean;
  openCreateRef?: RefObject<(() => void) | null>;
} = {}) {
  const profiles = Q.useKnowledgeModelProfiles();
  const [deleteProfile, testProfile] = [Q.useDeleteKnowledgeModelProfile(), Q.useTestKnowledgeModelProfile()];
  const rowMenu = useRowActionsMenu<KnowledgeModelProfile>();
  const [editing, setEditing] = useState<KnowledgeModelProfile | 'new' | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeModelProfile | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});
  const [formDirty, setFormDirty] = useState(false);
  const [formPending, setFormPending] = useState(false);
  const [confirmSwitch, setConfirmSwitch] = useState<(() => void) | null>(null);

  const handleDirty = (d: boolean) => {
    setFormDirty(d);
    onDirtyChange?.(d);
  };
  const handlePending = useCallback(
    (p: boolean) => {
      setFormPending(p);
      onPendingChange?.(p);
    },
    [onPendingChange],
  );

  const requestEdit = (next: KnowledgeModelProfile | 'new' | null) => {
    if (formPending) return;
    const apply = () => {
      handleDirty(false);
      setEditing(next);
    };
    if (formDirty) setConfirmSwitch(() => apply);
    else apply();
  };

  const openCreate = useEffectEvent(() => requestEdit('new'));
  useEffect(() => {
    if (!openCreateRef) return;
    openCreateRef.current = openCreate;
    return () => {
      openCreateRef.current = null;
    };
  }, [openCreateRef]);

  const test = (p: KnowledgeModelProfile) => {
    setResults((prev) => ({ ...prev, [p.id]: '测试中…' }));
    testProfile.mutate(p.id, {
      onSuccess: (r) =>
        setResults((prev) => ({
          ...prev,
          [p.id]: r.ok ? '连接正常' : (FAIL_TEXT[r.kind ?? ''] ?? '端点返回异常，请检查配置'),
        })),
      onError: (err) => setResults((prev) => ({ ...prev, [p.id]: errorMessage(err) })),
    });
  };
  const rows = profiles.data ?? [];

  return (
    <>
      <div className="flex flex-col gap-4">
        {editing === null ? (
          showCreateButton && (
            <div className="flex justify-end">
              <Button size="sm" disabled={formPending} onClick={() => requestEdit('new')}>
                新增模型配置
              </Button>
            </div>
          )
        ) : (
          <Card hover="static" size="sm">
            <CardContent>
              <ProfileForm
                bare
                key={editing === 'new' ? 'new' : editing.id}
                profile={editing === 'new' ? null : editing}
                onCancel={() => requestEdit(null)}
                onSaved={() => {
                  handlePending(false);
                  handleDirty(false);
                  setEditing(null);
                }}
                onDirtyChange={handleDirty}
                onPendingChange={handlePending}
              />
            </CardContent>
          </Card>
        )}
        {profiles.isPending ? (
          <St.LoadingState rows={2} layout="cards" />
        ) : profiles.isError ? (
          <St.ErrorState
            error={profiles.error}
            title="模型 profile 没有加载出来"
            onRetry={() => void profiles.refetch()}
          />
        ) : !rows.length ? (
          <St.EmptyState
            variant="idle"
            scale="inline"
            icon={<Cpu aria-hidden="true" />}
            title="还没有模型 Profile"
            description="新增 Embedding、重排或 ASR Profile 后可供知识库使用。"
          />
        ) : (
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2">
            {rows.map((p) => (
              <li key={p.id} className="min-w-0">
                <Card size="sm" hover="shadow" className="h-full">
                  <CardHeader>
                    <div className="flex min-w-0 items-center gap-2">
                      <CardTitle className="min-w-0 truncate" title={p.name}>
                        {p.name}
                      </CardTitle>
                      <StatusBadge className="shrink-0">{KIND_LABEL[p.kind]}</StatusBadge>
                    </div>
                    <CardAction>
                      <RowActionTrigger menu={rowMenu} row={p} label={`更多操作 ${p.name}`} />
                    </CardAction>
                  </CardHeader>
                  <CardContent>
                    <RecordRows
                      rows={[
                        {
                          label: '模型',
                          value: (
                            <span className="block truncate" title={p.model}>
                              {p.model}
                            </span>
                          ),
                          mono: true,
                        },
                        {
                          label: '端点',
                          value: (
                            <span className="block truncate" title={p.endpointUrl}>
                              {URL.canParse(p.endpointUrl) ? new URL(p.endpointUrl).host : p.endpointUrl}
                            </span>
                          ),
                          mono: true,
                        },
                        {
                          label: '配置',
                          value: <span className="text-xs text-muted-foreground">{profileMeta(p)}</span>,
                        },
                      ]}
                    />
                    {results[p.id] && <p className="mt-2 text-xs text-muted-foreground">{results[p.id]}</p>}
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </div>
      <RowActionsMenu
        menu={rowMenu}
        items={(p) => [
          {
            label: results[p.id] === '测试中…' ? '测试中…' : '测试连通',
            icon: Activity,
            disabled: results[p.id] === '测试中…',
            onSelect: () => test(p),
          },
          { label: '编辑', icon: Pencil, disabled: formPending, onSelect: () => requestEdit(p) },
          {
            label: '删除',
            icon: Trash2,
            danger: true,
            separatorBefore: true,
            disabled: formPending,
            onSelect: () => setDeleting(p),
          },
        ]}
      />
      <ConfirmDialog
        open={confirmSwitch !== null}
        title="放弃未保存的更改？"
        description="切换编辑对象会丢弃当前 profile 草稿。"
        confirmLabel="放弃并切换"
        confirmDisabled={formPending}
        onClose={() => setConfirmSwitch(null)}
        onConfirm={async () => {
          const fn = confirmSwitch;
          setConfirmSwitch(null);
          fn?.();
        }}
      />
      {deleting && (
        <ConfirmDialog
          open
          title="删除模型 profile"
          description={`将删除「${deleting.name}」。仍被知识库使用时无法删除，需先在知识库设置里切换。`}
          confirmLabel="确认删除"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await deleteProfile.mutateAsync(deleting.id);
            toastSuccess('模型 profile 已删除');
          }}
        />
      )}
    </>
  );
}

export function KnowledgeProfilesDialog({
  onClose,
  finalFocus,
}: {
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const [formDirty, setFormDirty] = useState(false);
  const [formPending, setFormPending] = useState(false);
  const dialog = useDialogClose(onClose);
  const guard = useDraftGuard(formDirty, formPending, dialog.close);

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(formPending, guard.close)}
      >
        <DialogShell
          title="模型配置"
          description="知识库的 embedding、重排与音频转录 profile；凭证只写不回显。"
          closeDisabled={formPending}
          finalFocus={finalFocus}
        >
          <KnowledgeProfilesManager onDirtyChange={setFormDirty} onPendingChange={setFormPending} />
        </DialogShell>
      </Dialog>
      <DraftGuardDialogs guard={guard} draft="模型 profile 草稿会丢失。" pending={formPending} />
    </>
  );
}

const kbShape = knowledgeBaseInputSchema.shape;
const intRange = (min: number, max: number) =>
  z.string().refine((v) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max;
  }, `需为 ${min}–${max} 的整数`);
const baseFormSchema = z.object({
  slug: z
    .string()
    .trim()
    .superRefine((v, ctx) => {
      if (!v) return;
      const r = kbShape.slug.safeParse(v);
      if (!r.success) ctx.addIssue({ code: 'custom', message: r.error.issues[0]?.message ?? '格式不正确' });
    }),
  name: kbShape.name,
  description: kbShape.description.unwrap(),
  embeddingProfileId: z.string().min(1, '请选择 embedding profile'),
  rerankProfileId: z.string(),
  asrProfileId: z.string(),
  chunkTokens: intRange(200, 4000),
  chunkOverlap: intRange(0, 1000),
  wikiAutoUpdate: z.boolean(),
});
type BaseForm = z.infer<typeof baseFormSchema>;

function CreateEmbeddingProfileDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (profile: KnowledgeModelProfile) => void;
}) {
  const [formDirty, setFormDirty] = useState(false);
  const [formPending, setFormPending] = useState(false);
  const dialog = useDialogClose(onClose);
  const guard = useDraftGuard(formDirty, formPending, dialog.close);

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(formPending, guard.close)}
      >
        <DialogShell
          title="配置 Embedding 模型"
          description="创建完成后自动返回并选中该 Embedding Profile。"
          closeDisabled={formPending}
        >
          <ProfileForm
            lockedKind="embedding"
            submitLabel="创建并使用"
            pendingLabel="创建中…"
            onCancel={guard.close}
            onSaved={(saved) => {
              onCreated(saved);
              guard.finish();
            }}
            onDirtyChange={setFormDirty}
            onPendingChange={setFormPending}
          />
        </DialogShell>
      </Dialog>
      <DraftGuardDialogs guard={guard} draft="Embedding profile 草稿会丢失。" pending={formPending} />
    </>
  );
}

export function CreateBaseDialog({
  canManageModels,
  onClose,
  finalFocus,
  onCreated,
}: {
  canManageModels: boolean;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
  onCreated: (base: { id: string; name: string }) => void;
}) {
  const [create, profiles] = [Q.useCreateKnowledgeBase(), Q.useKnowledgeModelProfileSelections()];
  const missing = profiles.isSuccess && !(profiles.data ?? []).some((p) => p.enabled && p.kind === 'embedding');
  const [creatingEmb, setCreatingEmb] = useState(false);
  const [createdEmbId, setCreatedEmbId] = useState<string | null>(null);

  return (
    <>
      <FormDialog
        title="新建知识库"
        onClose={onClose}
        finalFocus={finalFocus}
        schema={baseFormSchema}
        draft="新建知识库草稿会丢失。"
        submitLabel="创建"
        pendingLabel="创建中…"
        submitDisabled={missing}
        defaultValues={{
          slug: '',
          name: '',
          description: '',
          embeddingProfileId: '',
          rerankProfileId: 'none',
          asrProfileId: 'none',
          chunkTokens: '800',
          chunkOverlap: '120',
          wikiAutoUpdate: false,
        }}
        onSubmit={async (v) => {
          const base = await create.mutateAsync({
            slug: v.slug || slugFromName(v.name) || `kb-${crypto.randomUUID().slice(0, 8)}`,
            name: v.name,
            description: v.description,
            embeddingProfileId: v.embeddingProfileId,
            rerankProfileId: v.rerankProfileId === 'none' ? null : v.rerankProfileId,
            asrProfileId: v.asrProfileId === 'none' ? null : v.asrProfileId,
            settings: {
              chunkTokens: Number(v.chunkTokens),
              chunkOverlap: Number(v.chunkOverlap),
              wikiAutoUpdate: v.wikiAutoUpdate,
            },
          });
          toastSuccess(`已创建「${base.name}」`);
          onCreated({ id: base.id, name: base.name });
        }}
      >
        {(form, { pending }) => (
          <CreateBaseFields
            form={form}
            pending={pending}
            canManageModels={canManageModels}
            profiles={profiles}
            missing={missing}
            createdEmbId={createdEmbId}
            onOpenCreateEmb={() => setCreatingEmb(true)}
          />
        )}
      </FormDialog>
      {creatingEmb && (
        <CreateEmbeddingProfileDialog onClose={() => setCreatingEmb(false)} onCreated={(p) => setCreatedEmbId(p.id)} />
      )}
    </>
  );
}

function CreateBaseFields({
  form,
  pending,
  canManageModels,
  profiles,
  missing,
  createdEmbId,
  onOpenCreateEmb,
}: {
  form: UseFormReturn<BaseForm>;
  pending: boolean;
  canManageModels: boolean;
  profiles: ReturnType<typeof Q.useKnowledgeModelProfileSelections>;
  missing: boolean;
  createdEmbId: string | null;
  onOpenCreateEmb: () => void;
}) {
  const c = form.control;
  const list = (profiles.data ?? []).filter((p) => p.enabled);
  const embedding = list.filter((p) => p.kind === 'embedding');
  const onlyEmb = embedding.length === 1 ? embedding[0] : undefined;
  const err = form.formState.errors;
  const hasAdvErr = Boolean(
    profiles.isError || err.slug || err.embeddingProfileId || err.chunkTokens || err.chunkOverlap,
  );
  const [advOpen, setAdvOpen] = useState(hasAdvErr);
  const [prevHasAdvErr, setPrevHasAdvErr] = useState(hasAdvErr);
  if (hasAdvErr !== prevHasAdvErr) {
    setPrevHasAdvErr(hasAdvErr);
    if (hasAdvErr) setAdvOpen(true);
  }

  useEffect(() => {
    if (createdEmbId) {
      form.setValue('embeddingProfileId', createdEmbId, { shouldValidate: true });
      return;
    }
    if (onlyEmb && form.getValues('embeddingProfileId') === '')
      form.setValue('embeddingProfileId', onlyEmb.id, { shouldValidate: true });
  }, [onlyEmb, createdEmbId, form]);

  const optNone = (kind: 'rerank' | 'asr') => [
    { value: 'none', label: '不启用' },
    ...list.filter((p) => p.kind === kind).map((p) => ({ value: p.id, label: p.name })),
  ];
  const ff = (
    name: FieldPath<BaseForm>,
    label: string,
    extra?: { required?: boolean; mono?: boolean; description?: string },
  ) => <FormField control={c} name={name} label={label} disabled={pending} {...extra} />;
  const sf = (
    name: FieldPath<BaseForm>,
    label: string,
    options: { value: string; label: string }[],
    required?: boolean,
  ) => <SelectField control={c} name={name} label={label} disabled={pending} options={options} required={required} />;

  return (
    <>
      {missing && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-item border border-line bg-warning-soft px-3.5 py-3"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="min-w-0 text-xs">
              <p className="font-medium text-fg">尚未配置可用的 Embedding 模型</p>
              <p className="mt-0.5 text-muted-foreground">
                {canManageModels
                  ? '创建知识库前需要先添加一个 Embedding Profile，配置后将自动选中。'
                  : '创建知识库前，需要由有「管理模型端点」权限的成员先添加一个 Embedding Profile。'}
              </p>
            </div>
          </div>
          {canManageModels && (
            <Button type="button" variant="outline" size="sm" disabled={pending} onClick={onOpenCreateEmb}>
              <Plus data-icon="inline-start" aria-hidden="true" /> 配置 Embedding 模型
            </Button>
          )}
        </div>
      )}
      {ff('name', '名称', { required: true })}
      <TextareaField control={c} name="description" label="描述" rows={2} disabled={pending} />
      <Disclosure
        label="高级设置"
        open={advOpen}
        onOpenChange={setAdvOpen}
        className="rounded-item border border-line"
        triggerClassName="w-full px-3 py-2.5 text-sm"
      >
        <div className="flex flex-col gap-3 border-t border-line p-3">
          {ff('slug', 'Slug', { mono: true, description: '留空时按名称生成' })}
          {profiles.isError && (
            <div className="flex items-center gap-2">
              <Fd.FieldError>模型 profile 没有加载出来</Fd.FieldError>
              <Button variant="link" size="xs" onClick={() => void profiles.refetch()}>
                重试
              </Button>
            </div>
          )}
          {embedding.length > 1 ? (
            sf(
              'embeddingProfileId',
              'Embedding',
              embedding.map((p) => ({ value: p.id, label: p.name })),
              true,
            )
          ) : onlyEmb ? (
            <Fd.Field className="gap-1.5">
              <span className="text-sm font-medium">Embedding</span>
              <div className="flex h-8 items-center rounded-lg border border-line bg-muted px-2.5 text-sm text-muted-foreground">
                {onlyEmb.name}
              </div>
            </Fd.Field>
          ) : null}
          <Fd.FieldGroup className="grid gap-3 sm:grid-cols-2">
            {sf('rerankProfileId', '重排', optNone('rerank'))}
            {sf('asrProfileId', '音频转录', optNone('asr'))}
            {ff('chunkTokens', '分块长度（字符）')}
            {ff('chunkOverlap', '分块重叠（字符）')}
            <Controller
              control={c}
              name="wikiAutoUpdate"
              render={({ field }) => (
                <Fd.Field orientation="horizontal" className="items-center gap-2 sm:col-span-2">
                  <Checkbox
                    id="knowledge-wiki-auto"
                    checked={field.value}
                    disabled={pending}
                    onCheckedChange={field.onChange}
                  />
                  <Fd.FieldLabel htmlFor="knowledge-wiki-auto">文档更新后自动刷新 Wiki</Fd.FieldLabel>
                </Fd.Field>
              )}
            />
          </Fd.FieldGroup>
        </div>
      </Disclosure>
    </>
  );
}
