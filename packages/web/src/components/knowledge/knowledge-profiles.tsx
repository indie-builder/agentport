import {
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
  knowledgeBaseInputSchema,
  knowledgeEmbeddingProtocolSchema,
  knowledgeModelProfileKindSchema,
  supportsKnowledgeImageVectors,
} from '@agentport/shared';
import { Cpu } from 'lucide-react';
import { type KeyboardEvent, useEffect, useState } from 'react';
import type { UseFormReturn } from 'react-hook-form';
import { z } from 'zod';
import { errorMessage, type KnowledgeModelProfile } from '../../lib/api.js';
import { withFieldMessages } from '../../lib/form.js';
import {
  useCreateKnowledgeBase,
  useCreateKnowledgeModelProfile,
  useDeleteKnowledgeModelProfile,
  useKnowledgeModelProfileSelections,
  useKnowledgeModelProfiles,
  useTestKnowledgeModelProfile,
  useUpdateKnowledgeModelProfile,
} from '../../lib/queries.js';
import { slugFromName } from '../../lib/slug.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { FormDialog, FormField, SelectField, SwitchField, TextareaField } from '../form-dialog.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '../ui/password-input.js';
import { Disclosure, ModalDialog, QueryView } from './knowledge-shared.js';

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

const reqStr = (msg: string) => z.string().refine((v) => v.trim() !== '', msg);
const profileSchema = z.object({
  kind: knowledgeModelProfileKindSchema,
  name: reqStr('请填写 profile 名称'),
  endpointUrl: reqStr('请填写 Endpoint URL'),
  model: reqStr('请填写模型 ID'),
  apiKey: z.string(),
  protocol: knowledgeEmbeddingProtocolSchema,
  imageInput: z.boolean(),
  enabled: z.boolean(),
});

const defaultProfile = (
  p: KnowledgeModelProfile | null,
  locked?: KnowledgeModelProfile['kind'],
) => ({
  kind: locked ?? p?.kind ?? ('embedding' as const),
  name: p?.name ?? '',
  endpointUrl: p?.endpointUrl ?? '',
  model: p?.model ?? '',
  apiKey: '',
  protocol: p?.embeddingProtocol ?? ('openai' as const),
  imageInput: p?.imageInputEnabled ?? false,
  enabled: p?.enabled ?? true,
});

function ProfileForm({
  profile = null,
  lockedKind,
  nested = false,
  submitLabel,
  pendingLabel,
  submitVariant = 'default',
  onCancel,
  onSaved,
  onDirtyChange,
  onPendingChange,
}: {
  profile?: KnowledgeModelProfile | null;
  lockedKind?: 'embedding';
  nested?: boolean;
  submitLabel?: string;
  pendingLabel?: string;
  submitVariant?: 'default' | 'outline';
  onCancel?: () => void;
  onSaved?: (profile: KnowledgeModelProfile) => void;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const create = useCreateKnowledgeModelProfile();
  const update = useUpdateKnowledgeModelProfile();
  const form = useZodForm(profileSchema, { defaultValues: defaultProfile(profile, lockedKind) });
  const [kind, protocol, model] = form.watch(['kind', 'protocol', 'model']);
  const effKind = lockedKind ?? kind;
  const busy = form.formState.isSubmitting;
  const imgCap =
    effKind === 'embedding' &&
    supportsKnowledgeImageVectors({ protocol, model, supportsImageInput: true });
  const dirty =
    Object.entries(form.formState.dirtyFields).some(([k, v]) => k !== 'enabled' && Boolean(v)) ||
    (effKind === 'asr' && Boolean(form.formState.dirtyFields.enabled));
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => onPendingChange?.(busy), [busy, onPendingChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const save = form.handleSubmit(async (v) => {
    const rk = lockedKind ?? v.kind;
    const ok =
      rk === 'embedding' &&
      supportsKnowledgeImageVectors({
        protocol: v.protocol,
        model: v.model,
        supportsImageInput: true,
      });
    const input = {
      name: v.name.trim(),
      endpointUrl: v.endpointUrl.trim(),
      model: v.model.trim(),
      ...(rk === 'embedding'
        ? { embeddingProtocol: v.protocol, imageInputEnabled: ok && v.imageInput }
        : {}),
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
      onSaved?.(saved);
    } catch (err) {
      toastError(err);
    } finally {
      onPendingChange?.(false);
    }
  });

  const onEnter = nested
    ? (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void save();
        }
      }
    : undefined;

  const textField = (
    name: 'name' | 'endpointUrl' | 'model',
    label: string,
    opts?: { placeholder?: string; className?: string; mono?: boolean },
  ) => (
    <FormField
      control={form.control}
      name={name}
      label={label}
      required
      disabled={busy}
      {...(opts?.className ? { className: opts.className } : {})}
    >
      {(f, m) => (
        <Input
          {...f}
          id={m.id}
          disabled={busy}
          placeholder={opts?.placeholder}
          className={opts?.mono ? 'font-mono' : undefined}
          onKeyDown={onEnter}
          aria-invalid={m.invalid}
          aria-describedby={m.describedBy}
        />
      )}
    </FormField>
  );

  const body = (
    <>
      <FieldGroup className="grid gap-3 sm:grid-cols-2">
        {!profile && !lockedKind && (
          <SelectField
            control={form.control}
            name="kind"
            label="类型"
            disabled={busy}
            options={(['embedding', 'rerank', 'asr'] as const).map((k) => ({
              value: k,
              label: KIND_LABEL[k],
            }))}
          />
        )}
        {textField('name', '名称')}
        {textField('endpointUrl', 'Endpoint URL', {
          placeholder: 'https://…',
          className: 'sm:col-span-2',
        })}
        {textField('model', '模型', { mono: true })}
        <FormField control={form.control} name="apiKey" label="API Key" disabled={busy}>
          {(f, m) => (
            <PasswordInput name={f.name} autoComplete="off" disabled={busy}>
              <PasswordInputControl
                id={m.id}
                ref={f.ref}
                onChange={f.onChange}
                onBlur={f.onBlur}
                onKeyDown={onEnter}
                placeholder={profile?.hasSecret ? '留空保持原密钥' : '可选'}
              />
              <PasswordInputToggle />
            </PasswordInput>
          )}
        </FormField>
        {effKind === 'embedding' && (
          <SelectField
            control={form.control}
            name="protocol"
            label="Embedding 协议"
            disabled={busy}
            options={[
              { value: 'openai', label: 'OpenAI' },
              { value: 'cohere_v2', label: 'Cohere v2' },
            ]}
          />
        )}
      </FieldGroup>
      {effKind === 'asr' && (
        <div className="flex flex-col gap-3">
          <FieldDescription>协议固定为 OpenAI 转录（段级时间）。</FieldDescription>
          <SwitchField control={form.control} name="enabled" label="启用" disabled={busy} />
        </div>
      )}
      {effKind === 'embedding' && (
        <>
          <SwitchField
            control={form.control}
            name="imageInput"
            label="图片输入"
            disabled={busy || !imgCap}
          />
          <FieldDescription>
            {imgCap
              ? `Embedding 维度固定 ${KNOWLEDGE_EMBEDDING_DIMENSIONS}，不可配置。`
              : `仅 Cohere v2 协议的 embed-v4.0 支持图片输入；维度固定 ${KNOWLEDGE_EMBEDDING_DIMENSIONS}。`}
          </FieldDescription>
        </>
      )}
      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onCancel}>
            取消
          </Button>
        )}
        <Button
          type={nested ? 'button' : 'submit'}
          variant={submitVariant}
          size="sm"
          disabled={busy}
          aria-busy={busy}
          {...(nested ? { onClick: () => void save() } : {})}
        >
          {busy ? (pendingLabel ?? '保存中…') : (submitLabel ?? '保存')}
        </Button>
      </div>
    </>
  );
  return nested ? (
    <div className="flex flex-col gap-3 rounded-item border border-line p-3">{body}</div>
  ) : (
    <form className="flex flex-col gap-3 rounded-item border border-line p-3" onSubmit={save}>
      {body}
    </form>
  );
}

export function KnowledgeProfilesDialog({
  onClose,
  finalFocus,
}: {
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const profiles = useKnowledgeModelProfiles();
  const deleteProfile = useDeleteKnowledgeModelProfile();
  const testProfile = useTestKnowledgeModelProfile();
  const [editing, setEditing] = useState<KnowledgeModelProfile | 'new' | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeModelProfile | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});
  const [formDirty, setFormDirty] = useState(false);
  const [formPending, setFormPending] = useState(false);
  const [confirmSwitch, setConfirmSwitch] = useState<(() => void) | null>(null);

  const requestEdit = (next: KnowledgeModelProfile | 'new' | null) => {
    if (formPending) return;
    const apply = () => {
      setFormDirty(false);
      setEditing(next);
    };
    if (formDirty) setConfirmSwitch(() => apply);
    else apply();
  };

  const test = async (p: KnowledgeModelProfile) => {
    setResults((prev) => ({ ...prev, [p.id]: '测试中…' }));
    try {
      const r = await testProfile.mutateAsync(p.id);
      setResults((prev) => ({
        ...prev,
        [p.id]: r.ok ? '连接正常' : (FAIL_TEXT[r.kind ?? ''] ?? '端点返回异常，请检查配置'),
      }));
    } catch (err) {
      setResults((prev) => ({ ...prev, [p.id]: errorMessage(err) }));
    }
  };

  return (
    <>
      <ModalDialog
        title="模型配置"
        description="知识库的 embedding、重排与音频转录 profile；凭证只写不回显。"
        pending={formPending}
        dirty={formDirty}
        draft="模型 profile 草稿会丢失。"
        finalFocus={finalFocus}
        onClose={onClose}
      >
        <div className="flex flex-col gap-4">
          {editing === null ? (
            <div className="flex justify-end">
              <Button size="sm" disabled={formPending} onClick={() => requestEdit('new')}>
                新增 profile
              </Button>
            </div>
          ) : (
            <ProfileForm
              key={editing === 'new' ? 'new' : editing.id}
              profile={editing === 'new' ? null : editing}
              onCancel={() => requestEdit(null)}
              onSaved={() => {
                setFormPending(false);
                setFormDirty(false);
                setEditing(null);
              }}
              onDirtyChange={setFormDirty}
              onPendingChange={setFormPending}
            />
          )}
          <QueryView
            pending={profiles.isPending}
            error={profiles.isError ? profiles.error : null}
            errorTitle="模型 profile 没有加载出来"
            onRetry={() => void profiles.refetch()}
            rows={2}
            empty={profiles.isSuccess && (profiles.data ?? []).length === 0}
            emptyProps={{
              variant: 'idle',
              scale: 'inline',
              icon: <Cpu aria-hidden="true" />,
              title: '还没有模型 Profile',
              description: '新增 Embedding、重排或 ASR Profile 后可供知识库使用。',
            }}
          >
            <ul className="flex flex-col gap-2">
              {(profiles.data ?? []).map((p) => (
                <li key={p.id} className="flex flex-col gap-2 rounded-item border border-line p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">
                        {p.name}
                        <span className="ml-2 text-xs text-muted-foreground">
                          {KIND_LABEL[p.kind]}
                        </span>
                      </p>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {p.model} · {p.endpointUrl}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {p.kind === 'embedding'
                          ? `维度固定 ${KNOWLEDGE_EMBEDDING_DIMENSIONS} · ${p.embeddingProtocol === knowledgeEmbeddingProtocolSchema.enum.cohere_v2 ? 'Cohere v2' : 'OpenAI'}`
                          : p.kind === 'rerank'
                            ? '无维度'
                            : 'OpenAI 转录（段级时间） · 请通过上传音频验证'}{' '}
                        · {p.hasSecret ? '已保存密钥' : '无密钥'}
                        {p.kind === 'embedding' && p.imageInputEnabled ? ' · 支持图片输入' : ''}
                        {p.enabled ? '' : ' · 已停用'}
                      </p>
                    </div>
                    <div className="flex shrink-0 gap-1">
                      {p.kind !== 'asr' && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void test(p)}
                          disabled={results[p.id] === '测试中…'}
                        >
                          测试
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={formPending}
                        onClick={() => requestEdit(p)}
                      >
                        编辑
                      </Button>
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={formPending}
                        onClick={() => setDeleting(p)}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                  {results[p.id] && (
                    <p className="text-xs text-muted-foreground">{results[p.id]}</p>
                  )}
                </li>
              ))}
            </ul>
          </QueryView>
        </div>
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
      </ModalDialog>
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

const kbShape = knowledgeBaseInputSchema.shape;
const intRange = (min: number, max: number) =>
  z.string().refine((v) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max;
  }, `需为 ${min}–${max} 的整数`);
const baseFormSchema = z.object({
  slug: withFieldMessages(
    z.string().trim(),
    kbShape.slug,
    { tooBig: '最多 64 个字符，请精简后再保存' },
    { allowEmpty: true },
  ),
  name: withFieldMessages(z.string().trim(), kbShape.name, {
    tooSmall: '不能为空，请填写后再保存',
    tooBig: '最多 120 个字符',
  }),
  description: withFieldMessages(z.string(), kbShape.description.unwrap(), {
    tooBig: '最多 500 个字符',
  }),
  embeddingProfileId: z.string().min(1, '请选择 embedding profile'),
  rerankProfileId: z.string(),
  asrProfileId: z.string(),
  chunkTokens: intRange(200, 4000),
  chunkOverlap: intRange(0, 1000),
  wikiAutoUpdate: z.boolean(),
});
type BaseForm = z.infer<typeof baseFormSchema>;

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
  const create = useCreateKnowledgeBase();
  const profiles = useKnowledgeModelProfileSelections();
  const list = (profiles.data ?? []).filter((p) => p.enabled);
  const embedding = list.filter((p) => p.kind === 'embedding');
  const rerank = list.filter((p) => p.kind === 'rerank');
  const asr = list.filter((p) => p.kind === 'asr');
  const missing = profiles.isSuccess && !embedding.length;
  const [profilePending, setProfilePending] = useState(false);

  return (
    <FormDialog
      title="新建知识库"
      onClose={onClose}
      finalFocus={finalFocus}
      schema={baseFormSchema}
      draft="新建知识库草稿会丢失。"
      submitLabel="创建"
      pendingLabel="创建中…"
      pending={profilePending}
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
          embedding={embedding}
          rerank={rerank}
          asr={asr}
          missing={missing}
          onProfilePending={setProfilePending}
        />
      )}
    </FormDialog>
  );
}

function CreateBaseFields({
  form,
  pending,
  canManageModels,
  profiles,
  embedding,
  rerank,
  asr,
  missing,
  onProfilePending,
}: {
  form: UseFormReturn<BaseForm>;
  pending: boolean;
  canManageModels: boolean;
  profiles: ReturnType<typeof useKnowledgeModelProfileSelections>;
  embedding: Array<{ id: string; name: string }>;
  rerank: Array<{ id: string; name: string }>;
  asr: Array<{ id: string; name: string }>;
  missing: boolean;
  onProfilePending: (v: boolean) => void;
}) {
  const [advOpen, setAdvOpen] = useState(false);
  const onlyEmb = embedding.length === 1 ? embedding[0] : undefined;
  const err = form.formState.errors;
  const hasAdvErr = Boolean(
    missing ||
      profiles.isError ||
      err.slug ||
      err.embeddingProfileId ||
      err.chunkTokens ||
      err.chunkOverlap,
  );

  useEffect(() => {
    if (onlyEmb && form.getValues('embeddingProfileId') === '')
      form.setValue('embeddingProfileId', onlyEmb.id, { shouldValidate: true });
  }, [onlyEmb, form]);

  useEffect(() => {
    if (hasAdvErr) setAdvOpen(true);
  }, [hasAdvErr]);

  const optNone = (xs: Array<{ id: string; name: string }>) => [
    { value: 'none', label: '不启用' },
    ...xs.map((p) => ({ value: p.id, label: p.name })),
  ];

  return (
    <>
      <FormField control={form.control} name="name" label="名称" required disabled={pending} />
      <TextareaField
        control={form.control}
        name="description"
        label="描述"
        rows={2}
        disabled={pending}
      />
      <Disclosure
        label="高级设置"
        open={advOpen}
        onOpenChange={setAdvOpen}
        className="rounded-item border border-line"
        triggerClassName="w-full px-3 py-2.5 text-sm"
      >
        <div className="flex flex-col gap-3 border-t border-line p-3">
          <FormField
            control={form.control}
            name="slug"
            label="Slug"
            mono
            disabled={pending}
            description="留空时按名称生成"
          />
          {profiles.isError && (
            <div className="flex items-center gap-2">
              <FieldError>模型 profile 没有加载出来</FieldError>
              <Button variant="link" size="xs" onClick={() => void profiles.refetch()}>
                重试
              </Button>
            </div>
          )}
          {missing && (
            <FieldDescription>
              {canManageModels
                ? '当前无启用的 embedding profile；先创建一个再回填到上方。'
                : '当前无可用的 embedding 模型。创建知识库前，需要由有「管理模型端点」权限的成员先添加一个。'}
            </FieldDescription>
          )}
          {missing && canManageModels && (
            <ProfileForm
              lockedKind="embedding"
              nested
              submitLabel="创建 embedding profile"
              pendingLabel="创建中…"
              submitVariant="outline"
              onSaved={(p) => {
                onProfilePending(false);
                form.setValue('embeddingProfileId', p.id, { shouldValidate: true });
              }}
              onDirtyChange={() => {}}
              onPendingChange={onProfilePending}
            />
          )}
          {embedding.length > 1 ? (
            <SelectField
              control={form.control}
              name="embeddingProfileId"
              label="Embedding"
              required
              disabled={pending}
              options={embedding.map((p) => ({ value: p.id, label: p.name }))}
            />
          ) : onlyEmb ? (
            <Field className="gap-1.5">
              <span className="text-sm font-medium">Embedding</span>
              <div className="flex h-8 items-center rounded-lg border border-line bg-muted px-2.5 text-sm text-muted-foreground">
                {onlyEmb.name}
              </div>
            </Field>
          ) : null}
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <SelectField
              control={form.control}
              name="rerankProfileId"
              label="重排"
              disabled={pending}
              options={optNone(rerank)}
            />
            <SelectField
              control={form.control}
              name="asrProfileId"
              label="音频转录"
              disabled={pending}
              options={optNone(asr)}
            />
            <FormField
              control={form.control}
              name="chunkTokens"
              label="分块长度（字符）"
              disabled={pending}
            />
            <FormField
              control={form.control}
              name="chunkOverlap"
              label="分块重叠（字符）"
              disabled={pending}
            />
            <Field orientation="horizontal" className="items-center gap-2 sm:col-span-2">
              <Checkbox
                id="knowledge-wiki-auto"
                checked={form.watch('wikiAutoUpdate')}
                disabled={pending}
                onCheckedChange={(c) => form.setValue('wikiAutoUpdate', c, { shouldDirty: true })}
              />
              <FieldLabel htmlFor="knowledge-wiki-auto">文档更新后自动刷新 Wiki</FieldLabel>
            </Field>
          </FieldGroup>
        </div>
      </Disclosure>
    </>
  );
}
