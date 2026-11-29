import { type KnowledgeBase, knowledgeBaseInputSchema, slugSchema } from '@agentport/shared';
import { ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { cn } from '../../lib/cn.js';
import { withFieldMessages } from '../../lib/form.js';
import * as Q from '../../lib/queries.js';
import { slugFromName } from '../../lib/slug.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { RhfCheckbox, RhfInput, RhfNumber, RhfSelect, RhfTextarea } from '../form-fields.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../motion-collapsible.js';
import { Field, FieldDescription, FieldGroup } from '../ui/field.js';
import { ProfileForm } from './knowledge-profiles-dialog.js';
import { KbFormDialog, QueryRetryRow, useDialogControl } from './knowledge-shared.js';

const NAME_MAX = 120;
const DESCRIPTION_MAX = 500;
const SLUG_MAX = 64;
const SLUG_RULE_MESSAGE =
  slugSchema.safeParse('-').error?.issues[0]?.message ?? '仅允许小写字母、数字、- 和 _';
const shape = knowledgeBaseInputSchema.shape;

const baseInfoSchema = z.object({
  name: withFieldMessages(z.string().trim(), shape.name, {
    tooSmall: '不能为空，请填写后再保存',
    tooBig: `最多 ${NAME_MAX} 个字符`,
  }),
  description: withFieldMessages(z.string(), shape.description.unwrap(), {
    tooBig: `最多 ${DESCRIPTION_MAX} 个字符`,
  }),
});
const duplicateSchema = baseInfoSchema.extend({
  slug: z
    .string()
    .trim()
    .refine((v) => v === '' || slugSchema.safeParse(v).success, SLUG_RULE_MESSAGE),
});
const intRange = (min: number, max: number, msg: string) =>
  z
    .number()
    .int(msg)
    .min(min, msg)
    .max(max, msg)
    .nullable()
    .refine((v): v is number => v !== null, msg);

const createBaseSchema = baseInfoSchema.extend({
  slug: withFieldMessages(
    z.string().trim(),
    shape.slug,
    { tooBig: `最多 ${SLUG_MAX} 个字符，请精简后再保存` },
    { allowEmpty: true },
  ),
  embeddingProfileId: z.string().min(1, '请选择 embedding profile'),
  rerankProfileId: z.string(),
  asrProfileId: z.string(),
  chunkTokens: intRange(200, 4000, '需为 200–4000 的整数'),
  chunkOverlap: intRange(0, 1000, '需为 0–1000 的整数'),
  wikiAutoUpdate: z.boolean(),
});

const countHint = (len: number) => (
  <span className="block text-right tabular-nums">
    {len}/{DESCRIPTION_MAX}
  </span>
);
const CHUNK_CFG = [
  {
    name: 'chunkTokens',
    id: 'knowledge-chunk-tokens',
    label: '分块长度（字符）',
    min: 200,
    max: 4000,
    step: 50,
  },
  {
    name: 'chunkOverlap',
    id: 'knowledge-chunk-overlap',
    label: '分块重叠（字符）',
    min: 0,
    max: 1000,
    step: 20,
  },
] as const;

export function BaseInfoDialog({
  base,
  onClose,
  finalFocus,
}: {
  base: KnowledgeBase;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const update = Q.useUpdateKnowledgeBase();
  const { finishRef, done } = useDialogControl(onClose);
  const { control, handleSubmit, watch, formState } = useZodForm(baseInfoSchema, {
    defaultValues: { name: base.name, description: base.description },
  });
  const fp = { control, disabled: update.isPending, className: 'gap-1.5' };
  const submit = handleSubmit((v) =>
    update.mutate(
      { baseId: base.id, patch: { name: v.name, description: v.description } },
      done('已保存知识库信息'),
    ),
  );

  return (
    <KbFormDialog
      title="编辑信息"
      finalFocus={finalFocus}
      isDirty={formState.isDirty}
      isSubmitting={update.isPending}
      submitDisabled={!formState.isDirty}
      draft="知识库信息草稿会丢失。"
      finishRef={finishRef}
      onSubmit={() => submit()}
      onClose={onClose}
    >
      <FieldGroup className="gap-3">
        <RhfInput {...fp} name="name" id="knowledge-base-info-name" label="名称" required />
        <RhfTextarea
          {...fp}
          name="description"
          id="knowledge-base-info-description"
          label="描述"
          rows={3}
          description={countHint(watch('description').length)}
        />
      </FieldGroup>
    </KbFormDialog>
  );
}

export function DuplicateBaseDialog({
  base,
  onClose,
  finalFocus,
  onDuplicated,
}: {
  base: KnowledgeBase;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
  onDuplicated: (baseId: string) => void;
}) {
  const duplicate = Q.useDuplicateKnowledgeBase();
  const { finishRef } = useDialogControl(onClose);
  const { control, handleSubmit, watch, formState } = useZodForm(duplicateSchema, {
    defaultValues: {
      name: `${base.name.slice(0, NAME_MAX - 3)} 副本`,
      slug: '',
      description: base.description,
    },
  });
  const fp = { control, disabled: duplicate.isPending, className: 'gap-1.5' };
  const submit = handleSubmit((v) =>
    duplicate.mutate(
      {
        baseId: base.id,
        body: { name: v.name, description: v.description, ...(v.slug ? { slug: v.slug } : {}) },
      },
      {
        onSuccess: (created) => {
          toastSuccess(`已复制为「${created.name}」`);
          finishRef.current();
          onDuplicated(created.id);
        },
        onError: toastError,
      },
    ),
  );

  return (
    <KbFormDialog
      title="复制知识库"
      finalFocus={finalFocus}
      isDirty={formState.isDirty}
      isSubmitting={duplicate.isPending}
      submitLabel="复制"
      submittingLabel="复制中…"
      draft="复制草稿会丢失。"
      finishRef={finishRef}
      onSubmit={() => submit()}
      onClose={onClose}
    >
      <FieldGroup className="gap-3">
        <RhfInput {...fp} name="name" id="knowledge-duplicate-name" label="名称" required />
        <RhfInput
          {...fp}
          name="slug"
          id="knowledge-duplicate-slug"
          label="Slug"
          description="留空自动生成（-copy、-2…）"
          inputClassName="font-mono"
          placeholder={`${base.slug.slice(0, SLUG_MAX - 5)}-copy`}
        />
        <RhfTextarea
          {...fp}
          name="description"
          id="knowledge-duplicate-description"
          label="描述"
          rows={3}
          description={countHint(watch('description').length)}
        />
      </FieldGroup>
    </KbFormDialog>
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
  const create = Q.useCreateKnowledgeBase();
  const profiles = Q.useKnowledgeModelProfileSelections();
  const enabled = (profiles.data ?? []).filter((p) => p.enabled);
  const byKind = (k: 'embedding' | 'rerank' | 'asr') => enabled.filter((p) => p.kind === k);
  const embedding = byKind('embedding');
  const { control, handleSubmit, getValues, setValue, formState } = useZodForm(createBaseSchema, {
    defaultValues: {
      slug: '',
      name: '',
      description: '',
      embeddingProfileId: '',
      rerankProfileId: 'none',
      asrProfileId: 'none',
      chunkTokens: 800,
      chunkOverlap: 120,
      wikiAutoUpdate: false,
    },
  });
  const errors = formState.errors;
  const [profileDirty, setProfileDirty] = useState(false);
  const [profilePending, setProfilePending] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const { finishRef } = useDialogControl(onClose);
  const pending = create.isPending || profilePending;
  const missingProfiles = profiles.isSuccess && embedding.length === 0;
  const onlyEmbedding = embedding.length === 1 ? embedding[0] : undefined;
  const fp = { control, disabled: pending, className: 'gap-1.5' };

  useEffect(() => {
    if (onlyEmbedding && getValues('embeddingProfileId') === '')
      setValue('embeddingProfileId', onlyEmbedding.id, { shouldValidate: true });
  }, [onlyEmbedding, getValues, setValue]);

  useEffect(() => {
    const first = errors.slug
      ? 'knowledge-slug'
      : errors.embeddingProfileId
        ? 'knowledge-embedding'
        : errors.chunkTokens
          ? 'knowledge-chunk-tokens'
          : errors.chunkOverlap
            ? 'knowledge-chunk-overlap'
            : null;
    if (first || missingProfiles || profiles.isError) setAdvancedOpen(true);
    if (advancedOpen && first) document.getElementById(first)?.focus();
  }, [
    advancedOpen,
    missingProfiles,
    profiles.isError,
    errors.slug,
    errors.embeddingProfileId,
    errors.chunkTokens,
    errors.chunkOverlap,
  ]);

  const submit = handleSubmit((v) => {
    if (v.chunkTokens === null || v.chunkOverlap === null) return;
    const slug = v.slug || slugFromName(v.name) || `kb-${crypto.randomUUID().slice(0, 8)}`;
    create.mutate(
      {
        slug,
        name: v.name,
        description: v.description,
        embeddingProfileId: v.embeddingProfileId,
        rerankProfileId: v.rerankProfileId === 'none' ? null : v.rerankProfileId,
        asrProfileId: v.asrProfileId === 'none' ? null : v.asrProfileId,
        settings: {
          chunkTokens: v.chunkTokens,
          chunkOverlap: v.chunkOverlap,
          wikiAutoUpdate: v.wikiAutoUpdate,
        },
      },
      {
        onSuccess: (base) => {
          toastSuccess(`已创建「${base.name}」`);
          onCreated({ id: base.id, name: base.name });
          finishRef.current();
        },
        onError: toastError,
      },
    );
  });

  const optNone = (k: 'rerank' | 'asr') => [
    { value: 'none', label: '不启用' },
    ...byKind(k).map((p) => ({ value: p.id, label: p.name })),
  ];

  return (
    <KbFormDialog
      onClose={onClose}
      title="新建知识库"
      size="md"
      finalFocus={finalFocus}
      isDirty={formState.isDirty || profileDirty}
      isSubmitting={pending}
      submitDisabled={missingProfiles}
      submitLabel="创建"
      submittingLabel="创建中…"
      onSubmit={submit}
      draft="新建知识库草稿会丢失。"
      finishRef={finishRef}
    >
      <FieldGroup className="gap-3">
        <RhfInput {...fp} name="name" id="knowledge-name" label="名称" required />
        <RhfTextarea {...fp} name="description" id="knowledge-description" label="描述" rows={2} />
      </FieldGroup>
      <Collapsible
        open={advancedOpen}
        onOpenChange={setAdvancedOpen}
        className="rounded-item border border-line"
      >
        <CollapsibleTrigger
          type="button"
          className="flex w-full cursor-pointer items-center gap-1.5 rounded-item px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight
            className={cn(
              'size-3.5 shrink-0 transition-transform duration-150 ease-out-soft',
              advancedOpen && 'rotate-90',
            )}
            aria-hidden="true"
          />
          高级设置
        </CollapsibleTrigger>
        <CollapsibleContent keepMounted animated>
          <div className="flex flex-col gap-3 border-t border-line p-3">
            <RhfInput
              {...fp}
              name="slug"
              id="knowledge-slug"
              label="Slug"
              description="留空时按名称生成"
              inputClassName="font-mono"
            />
            {profiles.isError ? (
              <QueryRetryRow
                message="模型 profile 没有加载出来"
                onRetry={() => void profiles.refetch()}
              />
            ) : null}
            {missingProfiles ? (
              <FieldDescription>
                {canManageModels
                  ? '当前无启用的 embedding profile；先创建一个再回填到上方。'
                  : '当前无可用的 embedding 模型。创建知识库前，需要由有「管理模型端点」权限的成员先添加一个。'}
              </FieldDescription>
            ) : null}
            {missingProfiles && canManageModels ? (
              <ProfileForm
                lockedKind="embedding"
                nested
                idPrefix="profile"
                submitLabel="创建 embedding profile"
                pendingLabel="创建中…"
                submitVariant="outline"
                onSaved={(profile) => {
                  setProfilePending(false);
                  setProfileDirty(false);
                  setValue('embeddingProfileId', profile.id, { shouldValidate: true });
                }}
                onDirtyChange={setProfileDirty}
                onPendingChange={setProfilePending}
              />
            ) : null}
            {embedding.length > 1 ? (
              <RhfSelect
                {...fp}
                name="embeddingProfileId"
                id="knowledge-embedding"
                label="Embedding"
                required
                options={embedding.map((p) => ({ value: p.id, label: p.name }))}
              />
            ) : onlyEmbedding ? (
              <Field className="gap-1.5">
                <span className="text-sm font-medium">Embedding</span>
                <div className="flex h-8 items-center rounded-lg border border-line bg-muted px-2.5 text-sm text-muted-foreground">
                  {onlyEmbedding.name}
                </div>
              </Field>
            ) : null}
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <RhfSelect
                {...fp}
                name="rerankProfileId"
                id="knowledge-rerank"
                label="重排"
                options={optNone('rerank')}
              />
              <RhfSelect
                {...fp}
                name="asrProfileId"
                id="knowledge-asr"
                label="音频转录"
                options={optNone('asr')}
              />
              {CHUNK_CFG.map((c) => (
                <RhfNumber key={c.name} {...fp} {...c} inputMode="numeric" />
              ))}
              <RhfCheckbox
                control={control}
                name="wikiAutoUpdate"
                id="knowledge-wiki-auto"
                label="文档更新后自动刷新 Wiki"
                labelVariant="default"
                disabled={pending}
                className="items-center sm:col-span-2"
              />
            </FieldGroup>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </KbFormDialog>
  );
}
