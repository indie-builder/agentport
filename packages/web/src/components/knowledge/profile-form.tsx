import {
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
  knowledgeEmbeddingProtocolSchema,
  knowledgeModelProfileKindSchema,
  supportsKnowledgeImageVectors,
} from '@agentport/shared';
import { type KeyboardEvent, useEffect } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import type { KnowledgeModelProfile } from '../../lib/api.js';
import {
  useCreateKnowledgeModelProfile,
  useUpdateKnowledgeModelProfile,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { FormField, SelectInput } from '../form-fields.js';
import { Button } from '../ui/button.js';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '../ui/password-input.js';
import { Switch } from '../ui/switch.js';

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

type ProfileFormValues = z.infer<typeof profileFormSchema>;

function defaultProfileValues(
  profile: KnowledgeModelProfile | null,
  lockedKind?: KnowledgeModelProfile['kind'],
): ProfileFormValues {
  return {
    kind: lockedKind ?? profile?.kind ?? 'embedding',
    name: profile?.name ?? '',
    endpointUrl: profile?.endpointUrl ?? '',
    model: profile?.model ?? '',
    apiKey: '',
    protocol: profile?.embeddingProtocol ?? 'openai',
    imageInput: profile?.imageInputEnabled ?? false,
    enabled: profile?.enabled ?? true,
  };
}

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
  const create = useCreateKnowledgeModelProfile();
  const update = useUpdateKnowledgeModelProfile();
  const { register, control, handleSubmit, watch, reset, formState } = useZodForm(
    profileFormSchema,
    { defaultValues: defaultProfileValues(profile, lockedKind) },
  );
  const { errors, dirtyFields, isSubmitting } = formState;
  const apiKeyReg = register('apiKey');
  const [kind, protocol, model] = watch(['kind', 'protocol', 'model']);
  const effectiveKind = lockedKind ?? kind;
  const busy = isSubmitting;
  const imageCapable =
    effectiveKind === 'embedding' &&
    supportsKnowledgeImageVectors({ protocol, model, supportsImageInput: true });
  const dirty =
    Object.entries(dirtyFields).some(([k, v]) => k !== 'enabled' && Boolean(v)) ||
    (effectiveKind === 'asr' && Boolean(dirtyFields.enabled));
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => onPendingChange?.(isSubmitting), [isSubmitting, onPendingChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const save = handleSubmit(async (values) => {
    const resolvedKind = lockedKind ?? values.kind;
    const imgCapable =
      resolvedKind === 'embedding' &&
      supportsKnowledgeImageVectors({
        protocol: values.protocol,
        model: values.model,
        supportsImageInput: true,
      });
    const input = {
      name: values.name.trim(),
      endpointUrl: values.endpointUrl.trim(),
      model: values.model.trim(),
      ...(resolvedKind === 'embedding'
        ? { embeddingProtocol: values.protocol, imageInputEnabled: imgCapable && values.imageInput }
        : {}),
      ...(resolvedKind === 'asr' ? { enabled: values.enabled } : {}),
      ...(values.apiKey === '' ? {} : { apiKey: values.apiKey }),
    };
    onPendingChange?.(true);
    try {
      const saved =
        profile === null
          ? await create.mutateAsync({ kind: resolvedKind, ...input })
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

  const submitOnEnter = nested
    ? (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void save();
        }
      }
    : undefined;

  const fields = (
    <>
      <FieldGroup className="grid gap-3 sm:grid-cols-2">
        {profile === null && lockedKind === undefined ? (
          <FormField label="类型" htmlFor={`${idPrefix}-kind`} className="gap-1.5">
            <Controller
              control={control}
              name="kind"
              render={({ field }) => (
                <SelectInput
                  id={`${idPrefix}-kind`}
                  value={field.value}
                  disabled={busy}
                  onValueChange={(next) => {
                    if (next === 'embedding' || next === 'rerank' || next === 'asr') {
                      field.onChange(next);
                    }
                  }}
                  options={[
                    { value: 'embedding', label: 'Embedding' },
                    { value: 'rerank', label: '重排' },
                    { value: 'asr', label: 'ASR 转录' },
                  ]}
                />
              )}
            />
          </FormField>
        ) : null}
        <FormField
          label="名称"
          htmlFor={`${idPrefix}-name`}
          required
          error={errors.name?.message}
          className="gap-1.5"
        >
          <Input
            id={`${idPrefix}-name`}
            {...register('name')}
            disabled={busy}
            onKeyDown={submitOnEnter}
            aria-invalid={Boolean(errors.name)}
          />
        </FormField>
        <FormField
          label="Endpoint URL"
          htmlFor={`${idPrefix}-endpoint`}
          required
          error={errors.endpointUrl?.message}
          className="gap-1.5 sm:col-span-2"
        >
          <Input
            id={`${idPrefix}-endpoint`}
            {...register('endpointUrl')}
            disabled={busy}
            placeholder="https://…"
            onKeyDown={submitOnEnter}
            aria-invalid={Boolean(errors.endpointUrl)}
          />
        </FormField>
        <FormField
          label="模型"
          htmlFor={`${idPrefix}-model`}
          required
          error={errors.model?.message}
          className="gap-1.5"
        >
          <Input
            id={`${idPrefix}-model`}
            {...register('model')}
            disabled={busy}
            className="font-mono"
            onKeyDown={submitOnEnter}
            aria-invalid={Boolean(errors.model)}
          />
        </FormField>
        <FormField label="API Key" htmlFor={`${idPrefix}-key`} className="gap-1.5">
          <PasswordInput name={apiKeyReg.name} autoComplete="off" disabled={busy}>
            <PasswordInputControl
              id={`${idPrefix}-key`}
              ref={apiKeyReg.ref}
              onChange={apiKeyReg.onChange}
              onBlur={apiKeyReg.onBlur}
              onKeyDown={submitOnEnter}
              placeholder={profile?.hasSecret ? '留空保持原密钥' : '可选'}
            />
            <PasswordInputToggle />
          </PasswordInput>
        </FormField>
        {effectiveKind === 'embedding' ? (
          <FormField label="Embedding 协议" htmlFor={`${idPrefix}-protocol`} className="gap-1.5">
            <Controller
              control={control}
              name="protocol"
              render={({ field }) => (
                <SelectInput
                  id={`${idPrefix}-protocol`}
                  value={field.value}
                  disabled={busy}
                  onValueChange={(next) => {
                    const parsed = knowledgeEmbeddingProtocolSchema.safeParse(next);
                    if (parsed.success) field.onChange(parsed.data);
                  }}
                  options={[
                    { value: 'openai', label: 'OpenAI' },
                    { value: 'cohere_v2', label: 'Cohere v2' },
                  ]}
                />
              )}
            />
          </FormField>
        ) : null}
      </FieldGroup>
      {effectiveKind === 'asr' ? (
        <div className="flex flex-col gap-3">
          <FieldDescription>协议固定为 OpenAI 转录（段级时间）。</FieldDescription>
          <Field orientation="horizontal" className="items-center gap-2">
            <Controller
              control={control}
              name="enabled"
              render={({ field }) => (
                <Switch
                  id={`${idPrefix}-enabled`}
                  checked={field.value}
                  disabled={busy}
                  aria-label="启用"
                  onCheckedChange={field.onChange}
                />
              )}
            />
            <FieldLabel htmlFor={`${idPrefix}-enabled`}>启用</FieldLabel>
          </Field>
        </div>
      ) : null}
      {effectiveKind === 'embedding' ? (
        <>
          <Field orientation="horizontal" className="items-center gap-2">
            <Controller
              control={control}
              name="imageInput"
              render={({ field }) => (
                <Switch
                  id={`${idPrefix}-image-input`}
                  checked={imageCapable && field.value}
                  disabled={busy || !imageCapable}
                  aria-label="图片输入"
                  onCheckedChange={field.onChange}
                />
              )}
            />
            <FieldLabel htmlFor={`${idPrefix}-image-input`}>图片输入</FieldLabel>
          </Field>
          <FieldDescription>
            {imageCapable
              ? `Embedding 维度固定 ${KNOWLEDGE_EMBEDDING_DIMENSIONS}，不可配置。`
              : `仅 Cohere v2 协议的 embed-v4.0 支持图片输入；维度固定 ${KNOWLEDGE_EMBEDDING_DIMENSIONS}。`}
          </FieldDescription>
        </>
      ) : null}
      <div className="flex justify-end gap-2">
        {onCancel ? (
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onCancel}>
            取消
          </Button>
        ) : null}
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

  if (nested) {
    return <div className="flex flex-col gap-3 rounded-item border border-line p-3">{fields}</div>;
  }

  return (
    <form className="flex flex-col gap-3 rounded-item border border-line p-3" onSubmit={save}>
      {fields}
    </form>
  );
}
