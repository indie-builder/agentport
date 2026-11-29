import { knowledgeBaseInputSchema } from '@agentport/shared';
import { ChevronRight } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField, NumberField, SelectInput } from '../../components/form-fields.js';
import { ProfileForm } from '../../components/knowledge/profile-form.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { cn } from '../../lib/cn.js';
import { withFieldMessages } from '../../lib/form.js';
import { useCreateKnowledgeBase, useKnowledgeModelProfileSelections } from '../../lib/queries.js';
import { slugFromName } from '../../lib/slug.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const baseInputShape = knowledgeBaseInputSchema.shape;

const intRange = (min: number, max: number, msg: string) =>
  z
    .number()
    .int(msg)
    .min(min, msg)
    .max(max, msg)
    .nullable()
    .refine((v): v is number => v !== null, msg);

const CHUNK_FIELDS = [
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

const baseFormSchema = z.object({
  slug: withFieldMessages(
    z.string().trim(),
    baseInputShape.slug,
    { tooBig: '最多 64 个字符，请精简后再保存' },
    { allowEmpty: true },
  ),
  name: withFieldMessages(z.string().trim(), baseInputShape.name, {
    tooSmall: '不能为空，请填写后再保存',
    tooBig: '最多 120 个字符',
  }),
  description: withFieldMessages(z.string(), baseInputShape.description.unwrap(), {
    tooBig: '最多 500 个字符',
  }),
  embeddingProfileId: z.string().min(1, '请选择 embedding profile'),
  rerankProfileId: z.string(),
  asrProfileId: z.string(),
  chunkTokens: intRange(200, 4000, '需为 200–4000 的整数'),
  chunkOverlap: intRange(0, 1000, '需为 0–1000 的整数'),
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
  const enabled = (profiles.data ?? []).filter((p) => p.enabled);
  const embedding = enabled.filter((p) => p.kind === 'embedding');
  const rerank = enabled.filter((p) => p.kind === 'rerank');
  const asr = enabled.filter((p) => p.kind === 'asr');
  const form = useZodForm(baseFormSchema, {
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
    } satisfies BaseForm,
  });
  const errors = form.formState.errors;
  const [profileDirty, setProfileDirty] = useState(false);
  const [profilePending, setProfilePending] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const finishRef = useRef<() => void>(onClose);
  const pending = create.isPending || profilePending;
  const missingProfiles = profiles.isSuccess && embedding.length === 0;
  const onlyEmbedding = embedding.length === 1 ? embedding[0] : undefined;

  useEffect(() => {
    if (!onlyEmbedding || form.getValues('embeddingProfileId') !== '') return;
    form.setValue('embeddingProfileId', onlyEmbedding.id, { shouldValidate: true });
  }, [onlyEmbedding, form]);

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

  const submit = form.handleSubmit((values) => {
    if (values.chunkTokens === null || values.chunkOverlap === null) return;
    const slug =
      values.slug || slugFromName(values.name) || `kb-${crypto.randomUUID().slice(0, 8)}`;
    create.mutate(
      {
        slug,
        name: values.name,
        description: values.description,
        embeddingProfileId: values.embeddingProfileId,
        rerankProfileId: values.rerankProfileId === 'none' ? null : values.rerankProfileId,
        asrProfileId: values.asrProfileId === 'none' ? null : values.asrProfileId,
        settings: {
          chunkTokens: values.chunkTokens,
          chunkOverlap: values.chunkOverlap,
          wikiAutoUpdate: values.wikiAutoUpdate,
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

  return (
    <FormDialog
      onClose={onClose}
      title="新建知识库"
      size="md"
      finalFocus={finalFocus}
      isDirty={form.formState.isDirty || profileDirty}
      isSubmitting={pending}
      submitDisabled={missingProfiles}
      submitLabel="创建"
      submittingLabel="创建中…"
      onSubmit={submit}
      confirmDiscard={{ draft: '新建知识库草稿会丢失。' }}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <>
            <FieldGroup className="gap-3">
              <FormField
                label="名称"
                htmlFor="knowledge-name"
                required
                error={errors.name?.message}
                className="gap-1.5"
              >
                <Input
                  {...form.register('name')}
                  id="knowledge-name"
                  disabled={pending}
                  aria-required="true"
                  aria-invalid={Boolean(errors.name)}
                />
              </FormField>
              <FormField
                label="描述"
                htmlFor="knowledge-description"
                error={errors.description?.message}
                className="gap-1.5"
              >
                <Textarea
                  {...form.register('description')}
                  id="knowledge-description"
                  disabled={pending}
                  rows={2}
                  aria-invalid={Boolean(errors.description)}
                />
              </FormField>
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
                  <FormField
                    label="Slug"
                    htmlFor="knowledge-slug"
                    description="留空时按名称生成"
                    error={errors.slug?.message}
                    className="gap-1.5"
                  >
                    <Input
                      {...form.register('slug')}
                      id="knowledge-slug"
                      disabled={pending}
                      aria-invalid={Boolean(errors.slug)}
                      className="font-mono"
                    />
                  </FormField>
                  {profiles.isError ? (
                    <div className="flex items-center gap-2">
                      <FieldError>模型 profile 没有加载出来</FieldError>
                      <Button variant="link" size="xs" onClick={() => void profiles.refetch()}>
                        重试
                      </Button>
                    </div>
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
                        form.setValue('embeddingProfileId', profile.id, { shouldValidate: true });
                      }}
                      onDirtyChange={setProfileDirty}
                      onPendingChange={setProfilePending}
                    />
                  ) : null}
                  {embedding.length > 1 ? (
                    <FormField
                      label="Embedding"
                      htmlFor="knowledge-embedding"
                      required
                      error={errors.embeddingProfileId?.message}
                      className="gap-1.5"
                    >
                      <Controller
                        control={form.control}
                        name="embeddingProfileId"
                        render={({ field }) => (
                          <SelectInput
                            id="knowledge-embedding"
                            value={field.value}
                            disabled={pending}
                            aria-invalid={Boolean(errors.embeddingProfileId)}
                            onValueChange={(next) =>
                              form.setValue('embeddingProfileId', next, {
                                shouldDirty: true,
                                shouldValidate: true,
                              })
                            }
                            options={embedding.map((p) => ({ value: p.id, label: p.name }))}
                          />
                        )}
                      />
                    </FormField>
                  ) : onlyEmbedding ? (
                    <Field className="gap-1.5">
                      <span className="text-sm font-medium">Embedding</span>
                      <div className="flex h-8 items-center rounded-lg border border-line bg-muted px-2.5 text-sm text-muted-foreground">
                        {onlyEmbedding.name}
                      </div>
                    </Field>
                  ) : null}
                  <FieldGroup className="grid gap-3 sm:grid-cols-2">
                    {(
                      [
                        {
                          name: 'rerankProfileId',
                          id: 'knowledge-rerank',
                          label: '重排',
                          items: rerank,
                        },
                        {
                          name: 'asrProfileId',
                          id: 'knowledge-asr',
                          label: '音频转录',
                          items: asr,
                        },
                      ] as const
                    ).map((cfg) => (
                      <FormField
                        key={cfg.name}
                        label={cfg.label}
                        htmlFor={cfg.id}
                        className="gap-1.5"
                      >
                        <Controller
                          control={form.control}
                          name={cfg.name}
                          render={({ field }) => (
                            <SelectInput
                              id={cfg.id}
                              value={field.value}
                              disabled={pending}
                              onValueChange={field.onChange}
                              options={[
                                { value: 'none', label: '不启用' },
                                ...cfg.items.map((p) => ({ value: p.id, label: p.name })),
                              ]}
                            />
                          )}
                        />
                      </FormField>
                    ))}
                    {CHUNK_FIELDS.map((cfg) => (
                      <FormField
                        key={cfg.name}
                        label={cfg.label}
                        htmlFor={cfg.id}
                        error={errors[cfg.name]?.message}
                        className="gap-1.5"
                      >
                        <Controller
                          control={form.control}
                          name={cfg.name}
                          render={({ field }) => (
                            <NumberField
                              id={cfg.id}
                              value={field.value}
                              min={cfg.min}
                              max={cfg.max}
                              step={cfg.step}
                              disabled={pending}
                              inputMode="numeric"
                              aria-invalid={Boolean(errors[cfg.name])}
                              onValueChange={field.onChange}
                            />
                          )}
                        />
                      </FormField>
                    ))}
                    <Field orientation="horizontal" className="items-center gap-2 sm:col-span-2">
                      <Checkbox
                        id="knowledge-wiki-auto"
                        checked={form.watch('wikiAutoUpdate')}
                        disabled={pending}
                        onCheckedChange={(checked) =>
                          form.setValue('wikiAutoUpdate', checked, { shouldDirty: true })
                        }
                      />
                      <FieldLabel htmlFor="knowledge-wiki-auto">文档更新后自动刷新 Wiki</FieldLabel>
                    </Field>
                  </FieldGroup>
                </div>
              </CollapsibleContent>
            </Collapsible>
          </>
        );
      }}
    </FormDialog>
  );
}
