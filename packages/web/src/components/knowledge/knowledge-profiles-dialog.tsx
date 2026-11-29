import {
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
  knowledgeEmbeddingProtocolSchema,
  knowledgeModelProfileKindSchema,
  supportsKnowledgeImageVectors,
} from '@agentport/shared';
import { Cpu } from 'lucide-react';
import { type KeyboardEvent, useState } from 'react';
import { z } from 'zod';
import { errorMessage, type KnowledgeModelProfile } from '../../lib/api.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { FormDialog, RhfInput, RhfSelect, RhfSwitch } from '../form-fields.js';
import { ActionConfirm, ListStateBoundary, useActionConfirm } from '../list-scaffold.js';
import { Button } from '../ui/button.js';
import { FieldDescription, FieldGroup } from '../ui/field.js';
import { queryStateProps, RhfSecret } from './knowledge-shared.js';

const requiredTrimmed = (msg: string) =>
  z.string().superRefine((v, ctx) => {
    if (v.trim() === '') ctx.addIssue({ code: 'custom', message: msg });
  });

const profileFormSchema = z.object({
  kind: knowledgeModelProfileKindSchema,
  name: requiredTrimmed('请填写 profile 名称'),
  endpointUrl: requiredTrimmed('请填写 Endpoint URL'),
  model: requiredTrimmed('请填写模型 ID'),
  apiKey: z.string(),
  protocol: knowledgeEmbeddingProtocolSchema,
  imageInput: z.boolean(),
  enabled: z.boolean(),
});

const defaultProfileValues = (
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

const KIND_OPTIONS = [
  { value: 'embedding', label: 'Embedding' },
  { value: 'rerank', label: '重排' },
  { value: 'asr', label: 'ASR 转录' },
];
const PROTOCOL_OPTIONS = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'cohere_v2', label: 'Cohere v2' },
];
const FAILURE_TEXT: Record<string, string> = {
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

export function ProfileForm({
  profile = null,
  lockedKind,
  nested = false,
  idPrefix = 'knowledge-profile',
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
  idPrefix?: string;
  submitLabel?: string;
  pendingLabel?: string;
  submitVariant?: 'default' | 'outline';
  onCancel?: () => void;
  onSaved?: (profile: KnowledgeModelProfile) => void;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const create = Q.useCreateKnowledgeModelProfile();
  const update = Q.useUpdateKnowledgeModelProfile();
  const { control, handleSubmit, watch, reset, formState } = useZodForm(profileFormSchema, {
    defaultValues: defaultProfileValues(profile, lockedKind),
  });
  const { dirtyFields, isSubmitting } = formState;
  const [kind, protocol, model] = watch(['kind', 'protocol', 'model']);
  const effectiveKind = lockedKind ?? kind;
  const imageCapable =
    effectiveKind === 'embedding' &&
    supportsKnowledgeImageVectors({ protocol, model, supportsImageInput: true });
  const dirty =
    Object.entries(dirtyFields).some(([k, v]) => k !== 'enabled' && Boolean(v)) ||
    (effectiveKind === 'asr' && Boolean(dirtyFields.enabled));
  useEditStateNotify(dirty, isSubmitting, onDirtyChange, onPendingChange);

  const save = handleSubmit(async (v) => {
    const k = lockedKind ?? v.kind;
    const imgCapable =
      k === 'embedding' &&
      supportsKnowledgeImageVectors({
        protocol: v.protocol,
        model: v.model,
        supportsImageInput: true,
      });
    const input = {
      name: v.name.trim(),
      endpointUrl: v.endpointUrl.trim(),
      model: v.model.trim(),
      ...(k === 'embedding'
        ? { embeddingProtocol: v.protocol, imageInputEnabled: imgCapable && v.imageInput }
        : {}),
      ...(k === 'asr' ? { enabled: v.enabled } : {}),
      ...(v.apiKey === '' ? {} : { apiKey: v.apiKey }),
    };
    onPendingChange?.(true);
    try {
      const saved =
        profile === null
          ? await create.mutateAsync({ kind: k, ...input })
          : await update.mutateAsync({ id: profile.id, patch: input });
      toastSuccess(
        profile === null
          ? lockedKind === 'embedding'
            ? 'Embedding profile 已创建'
            : '模型 profile 已创建'
          : '模型 profile 已保存',
      );
      reset(defaultProfileValues(profile === null ? null : saved, lockedKind));
      onSaved?.(saved);
    } catch (error) {
      toastError(error);
    } finally {
      onPendingChange?.(false);
    }
  });

  const fp = { control, disabled: isSubmitting, className: 'gap-1.5' };
  const onEnter = nested
    ? (e: KeyboardEvent<HTMLElement>) => {
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          void save();
        }
      }
    : undefined;
  const cls = 'flex flex-col gap-3 rounded-item border border-line p-3';
  const body = (
    <>
      <FieldGroup className="grid gap-3 sm:grid-cols-2" onKeyDown={onEnter}>
        {profile === null && lockedKind === undefined ? (
          <RhfSelect
            {...fp}
            name="kind"
            id={`${idPrefix}-kind`}
            label="类型"
            options={KIND_OPTIONS}
          />
        ) : null}
        <RhfInput {...fp} name="name" id={`${idPrefix}-name`} label="名称" required />
        <RhfInput
          {...fp}
          name="endpointUrl"
          id={`${idPrefix}-endpoint`}
          label="Endpoint URL"
          required
          placeholder="https://…"
          className="gap-1.5 sm:col-span-2"
        />
        <RhfInput
          {...fp}
          name="model"
          id={`${idPrefix}-model`}
          label="模型"
          required
          inputClassName="font-mono"
        />
        <RhfSecret
          {...fp}
          name="apiKey"
          id={`${idPrefix}-key`}
          label="API Key"
          placeholder={profile?.hasSecret ? '留空保持原密钥' : '可选'}
        />
        {effectiveKind === 'embedding' ? (
          <RhfSelect
            {...fp}
            name="protocol"
            id={`${idPrefix}-protocol`}
            label="Embedding 协议"
            options={PROTOCOL_OPTIONS}
          />
        ) : null}
      </FieldGroup>
      {effectiveKind === 'asr' ? (
        <div className="flex flex-col gap-3">
          <FieldDescription>协议固定为 OpenAI 转录（段级时间）。</FieldDescription>
          <RhfSwitch
            control={control}
            name="enabled"
            id={`${idPrefix}-enabled`}
            label="启用"
            disabled={isSubmitting}
          />
        </div>
      ) : null}
      {effectiveKind === 'embedding' ? (
        <>
          <RhfSwitch
            control={control}
            name="imageInput"
            id={`${idPrefix}-image-input`}
            label="图片输入"
            disabled={isSubmitting || !imageCapable}
          />
          <FieldDescription>
            {imageCapable
              ? `Embedding 维度固定 ${KNOWLEDGE_EMBEDDING_DIMENSIONS}，不可配置。`
              : `仅 Cohere v2 协议的 embed-v4.0 支持图片输入；维度固定 ${KNOWLEDGE_EMBEDDING_DIMENSIONS}。`}
          </FieldDescription>
        </>
      ) : null}
      <div className="flex justify-end gap-2">
        {onCancel ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isSubmitting}
            onClick={onCancel}
          >
            取消
          </Button>
        ) : null}
        <Button
          type={nested ? 'button' : 'submit'}
          variant={submitVariant}
          size="sm"
          disabled={isSubmitting}
          aria-busy={isSubmitting}
          {...(nested ? { onClick: () => void save() } : {})}
        >
          {isSubmitting ? (pendingLabel ?? '保存中…') : (submitLabel ?? '保存')}
        </Button>
      </div>
    </>
  );

  return nested ? (
    <div className={cls}>{body}</div>
  ) : (
    <form className={cls} onSubmit={save}>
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
  const profiles = Q.useKnowledgeModelProfiles();
  const deleteProfile = Q.useDeleteKnowledgeModelProfile();
  const testProfile = Q.useTestKnowledgeModelProfile();
  const [editing, setEditing] = useState<KnowledgeModelProfile | 'new' | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});
  const [formDirty, setFormDirty] = useState(false);
  const [formPending, setFormPending] = useState(false);
  const switchConfirm = useActionConfirm<() => void>(async (apply) => apply());
  const deleteConfirm = useActionConfirm<KnowledgeModelProfile>(async (item) => {
    await deleteProfile.mutateAsync(item.id);
    toastSuccess('模型 profile 已删除');
  });

  const requestEditing = (next: KnowledgeModelProfile | 'new' | null) => {
    if (formPending) return;
    const apply = () => {
      setFormDirty(false);
      setEditing(next);
    };
    if (formDirty) switchConfirm.ask(apply);
    else apply();
  };

  const test = async (p: KnowledgeModelProfile) => {
    setResults((prev) => ({ ...prev, [p.id]: '测试中…' }));
    try {
      const r = await testProfile.mutateAsync(p.id);
      setResults((prev) => ({
        ...prev,
        [p.id]: r.ok ? '连接正常' : (FAILURE_TEXT[r.kind ?? ''] ?? '端点返回异常，请检查配置'),
      }));
    } catch (error) {
      setResults((prev) => ({ ...prev, [p.id]: errorMessage(error) }));
    }
  };

  const items = profiles.data ?? [];

  return (
    <>
      <FormDialog
        onClose={onClose}
        title="模型配置"
        description="知识库的 embedding、重排与音频转录 profile；凭证只写不回显。"
        size="md"
        finalFocus={finalFocus}
        isDirty={formDirty}
        isSubmitting={formPending}
        footer={null}
        confirmDiscard={{ draft: '模型 profile 草稿会丢失。' }}
      >
        {editing === null ? (
          <div className="flex justify-end">
            <Button size="sm" disabled={formPending} onClick={() => requestEditing('new')}>
              新增 profile
            </Button>
          </div>
        ) : (
          <ProfileForm
            key={editing === 'new' ? 'new' : editing.id}
            profile={editing === 'new' ? null : editing}
            onCancel={() => requestEditing(null)}
            onSaved={() => {
              setFormPending(false);
              setFormDirty(false);
              setEditing(null);
            }}
            onDirtyChange={setFormDirty}
            onPendingChange={setFormPending}
          />
        )}
        <ListStateBoundary
          {...queryStateProps(profiles)}
          errorTitle="模型 profile 没有加载出来"
          loadingRows={2}
          isEmpty={profiles.isSuccess && items.length === 0}
          empty={{
            scale: 'inline',
            icon: <Cpu aria-hidden="true" />,
            title: '还没有模型 Profile',
            description: '新增 Embedding、重排或 ASR Profile 后可供知识库使用。',
          }}
        >
          <ul className="flex flex-col gap-2">
            {items.map((p) => (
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
                    {p.kind === 'asr' ? null : (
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
                      onClick={() => requestEditing(p)}
                    >
                      编辑
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={formPending}
                      onClick={() => deleteConfirm.ask(p)}
                    >
                      删除
                    </Button>
                  </div>
                </div>
                {results[p.id] ? (
                  <p className="text-xs text-muted-foreground">{results[p.id]}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </ListStateBoundary>
        <ActionConfirm
          state={switchConfirm}
          title="放弃未保存的更改？"
          description="切换编辑对象会丢弃当前 profile 草稿。"
          confirmLabel="放弃并切换"
          tone="default"
        />
      </FormDialog>
      <ActionConfirm
        state={deleteConfirm}
        title="删除模型 profile"
        description={(p) =>
          `将删除「${p.name}」。仍被知识库使用时无法删除，需先在知识库设置里切换。`
        }
        confirmLabel="确认删除"
      />
    </>
  );
}
