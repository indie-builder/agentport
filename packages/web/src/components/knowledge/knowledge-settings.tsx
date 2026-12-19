import type { KnowledgeBase } from '@agentport/shared';
import { knowledgeBaseInputSchema, knowledgeImageProcessingSchema, slugSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { type Control, Controller, type FieldPath, type FieldValues, Watch } from 'react-hook-form';
import { z } from 'zod';

import { can } from '../../lib/access.js';
import {
  meQuery,
  useDuplicateKnowledgeBase,
  useKnowledgeModelProfileSelections,
  useModelProviders,
  usePreviewKnowledgeChunks,
  useRebuildKnowledgeBase,
  useUpdateKnowledgeBase,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { FormDialog, FormField, SelectField, SwitchField, TextareaField } from '../form-dialog.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../motion-collapsible.js';
import { ErrorState, LoadingState } from '../states.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Switch } from '../ui/switch.js';
import { Textarea } from '../ui/textarea.js';

const DESC_MAX = 500;
const NAME_MAX = 120;
const SLUG_MAX = 64;
const PREVIEW_SAMPLE =
  '# 发布流程\n\n上线前需要完成以下检查，确认无误后再通知值班同学执行发布。\n\n## 上线检查\n\n- 确认变更单已审批通过\n- 回滚方案已同步给值班\n- 监控与告警在看板上可见\n\n## 值班分工\n\n| 角色 | 职责 | 时间 |\n| --- | --- | --- |\n| 发布负责人 | 执行发布与回滚 | 20:00 |\n| 观察员 | 跟踪错误率与延迟 | 20:10 |\n| 记录员 | 记录关键时间点 | 全程 |\n\n发布完成后观察 30 分钟，错误率与延迟回到基线视为发布成功；出现异常时按回滚方案处理，并在处理记录里补齐原因。';

const baseInfoSchema = z.object({
  name: knowledgeBaseInputSchema.shape.name,
  description: knowledgeBaseInputSchema.shape.description.unwrap(),
});

const duplicateSchema = baseInfoSchema.extend({
  slug: z.union([z.literal(''), slugSchema]),
});

const DescField = <T extends FieldValues>(p: { control: Control<T>; name: FieldPath<T>; disabled: boolean }) => (
  <TextareaField
    control={p.control}
    name={p.name}
    label="描述"
    rows={3}
    disabled={p.disabled}
    description={
      <Watch
        control={p.control}
        name={p.name}
        render={(val) => (
          <span className="block text-right tabular-nums">
            {typeof val === 'string' ? val.length : 0}/{DESC_MAX}
          </span>
        )}
      />
    }
  />
);

export function BaseInfoDialog(p: { base: KnowledgeBase; onClose: () => void; finalFocus: () => HTMLElement | null }) {
  const update = useUpdateKnowledgeBase();
  return (
    <FormDialog
      title="编辑信息"
      onClose={p.onClose}
      finalFocus={p.finalFocus}
      schema={baseInfoSchema}
      defaultValues={{ name: p.base.name, description: p.base.description }}
      draft="知识库信息草稿会丢失。"
      onSubmit={async (v) => {
        await update.mutateAsync({ baseId: p.base.id, patch: { name: v.name, description: v.description } });
        toastSuccess('已保存知识库信息');
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField control={form.control} name="name" label="名称" required disabled={pending} />
          <DescField control={form.control} name="description" disabled={pending} />
        </>
      )}
    </FormDialog>
  );
}

export function DuplicateBaseDialog(p: {
  base: KnowledgeBase;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
  onDuplicated: (baseId: string) => void;
}) {
  const duplicate = useDuplicateKnowledgeBase();
  return (
    <FormDialog
      title="复制知识库"
      onClose={p.onClose}
      finalFocus={p.finalFocus}
      schema={duplicateSchema}
      defaultValues={{ name: `${p.base.name.slice(0, NAME_MAX - 3)} 副本`, slug: '', description: p.base.description }}
      draft="复制草稿会丢失。"
      submitLabel="复制"
      pendingLabel="复制中…"
      onSubmit={async (v) => {
        const created = await duplicate.mutateAsync({
          baseId: p.base.id,
          body: { name: v.name, description: v.description, ...(v.slug ? { slug: v.slug } : {}) },
        });
        toastSuccess(`已复制为「${created.name}」`);
        p.onDuplicated(created.id);
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField control={form.control} name="name" label="名称" required disabled={pending} />
          <FormField
            control={form.control}
            name="slug"
            label="Slug"
            mono
            disabled={pending}
            placeholder={`${p.base.slug.slice(0, SLUG_MAX - 5)}-copy`}
            description="留空自动生成（-copy、-2…）"
          />
          <DescField control={form.control} name="description" disabled={pending} />
        </>
      )}
    </FormDialog>
  );
}

const makeSettingsSchema = (allowedImgVec: Set<string> | null) =>
  z
    .object({
      embeddingProfileId: z.string(),
      rerankProfileId: z.string(),
      asrProfileId: z.string(),
      chunkTokens: z.string(),
      chunkOverlap: z.string(),
      wikiAutoUpdate: z.boolean(),
      autoSummary: z.boolean(),
      autoTag: z.boolean(),
      autoQuestions: z.boolean(),
      questionCount: z.string(),
      summaryModel: z.string().max(200),
      visionModel: z.string().max(200),
      imgEnabled: z.boolean(),
      imgModel: z.string().max(200),
      ocrEnabled: z.boolean(),
      captionEnabled: z.boolean(),
      descriptionLanguage: z.string().max(35),
      customInstructions: z.string().max(2000),
      imageVectorEnabled: z.boolean(),
      imageVectorMinScore: z.string(),
    })
    .superRefine((v, ctx) => {
      const add = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
      const t = Number(v.chunkTokens);
      const o = Number(v.chunkOverlap);
      if (!Number.isInteger(t) || t < 200 || t > 4000) add('chunkTokens', '分块长度需为 200–4000 的整数');
      if (!Number.isInteger(o) || o < 0 || o >= (Number.isInteger(t) ? t : 200))
        add('chunkOverlap', '分块重叠需为 0 到小于分块长度的整数');
      if (v.autoQuestions) {
        const qc = Number(v.questionCount);
        if (!Number.isInteger(qc) || qc < 1 || qc > 5) add('questionCount', '每块生成问题数需为 1–5 的整数');
      }
      if (v.imgEnabled && !v.imgModel.trim() && !v.visionModel.trim()) add('imgModel', '请填写视觉模型 ID');
      if (v.imgEnabled && !v.ocrEnabled && !v.captionEnabled) add('ocrEnabled', 'OCR 与图片描述至少开启一个');
      const blocked = allowedImgVec !== null && !allowedImgVec.has(v.embeddingProfileId);
      if (v.imageVectorEnabled && (!v.imgEnabled || blocked))
        add(
          'imageVectorEnabled',
          v.imgEnabled && blocked
            ? '所选 embedding profile 不支持图片向量，请关闭「图片向量」后再保存'
            : '图片向量需要 Cohere embed-v4.0，并在 profile 里开启图片输入',
        );
      const ms = Number(v.imageVectorMinScore);
      if (v.imageVectorEnabled && (!Number.isFinite(ms) || ms < -1 || ms > 1))
        add('imageVectorMinScore', '向量最低分需为 -1 到 1 之间的数字');
    });

const CUSTOM_MODEL = '__custom__';
const EMPTY_MODEL = '__empty__';

function ModelPickerField<T extends FieldValues>(p: {
  control: Control<T>;
  name: FieldPath<T>;
  label: string;
  options: readonly string[];
  placeholder?: string;
  description?: string;
  required?: boolean;
  disabled: boolean;
  className?: string;
}) {
  return (
    <FormField
      control={p.control}
      name={p.name}
      label={p.label}
      required={p.required}
      disabled={p.disabled}
      description={p.description}
      className={p.className}
    >
      {(field, { id, invalid, describedBy }) => {
        const val = typeof field.value === 'string' ? field.value : '';
        const isKnown = val !== '' && p.options.includes(val);
        const selectVal = val === '' ? EMPTY_MODEL : isKnown ? val : CUSTOM_MODEL;
        const selectItems = [
          { value: EMPTY_MODEL, label: '使用默认配置' },
          ...p.options.map((m) => ({ value: m, label: m })),
          { value: CUSTOM_MODEL, label: '自定义模型 ID' },
        ];
        return (
          <div className="flex flex-col gap-2">
            {p.options.length > 0 && (
              <Select
                value={selectVal}
                items={selectItems}
                disabled={p.disabled}
                onValueChange={(next) => {
                  if (next === null) return;
                  if (next === EMPTY_MODEL) field.onChange('');
                  else if (next === CUSTOM_MODEL) {
                    if (isKnown) field.onChange('');
                  } else {
                    field.onChange(next);
                  }
                }}
              >
                <SelectTrigger className="w-full" aria-label={`${p.label}预设`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {selectItems.map((it) => (
                      <SelectItem key={it.value} value={it.value}>
                        {it.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            )}
            <Input
              id={id}
              ref={field.ref}
              name={field.name}
              value={val}
              disabled={p.disabled}
              placeholder={p.placeholder ?? '留空使用默认模型，或输入自定义模型 ID'}
              className="font-mono text-xs"
              aria-invalid={invalid}
              aria-describedby={describedBy}
              onChange={(e) => field.onChange(e.target.value)}
              onBlur={field.onBlur}
            />
          </div>
        );
      }}
    </FormField>
  );
}

function ChunkPreview({ baseId, onValidate }: { baseId: string; onValidate: () => Promise<[number, number] | null> }) {
  const [open, setOpen] = useState(false);
  const [sample, setSample] = useState(PREVIEW_SAMPLE);
  const preview = usePreviewKnowledgeChunks(baseId);
  const run = async () => {
    const pair = await onValidate();
    if (pair) preview.mutate({ sample, chunkTokens: pair[0], chunkOverlap: pair[1] });
  };
  const d = preview.data;
  return (
    <Field className="gap-1.5 sm:col-span-2">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="w-fit text-sm font-medium text-fg hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring">
          分块预览
        </CollapsibleTrigger>
        <CollapsibleContent animated>
          <div className="flex flex-col gap-3 pt-2">
            <Field className="gap-1.5">
              <FieldLabel htmlFor="ks-sample">示例文本</FieldLabel>
              <Textarea
                id="ks-sample"
                value={sample}
                rows={8}
                maxLength={20000}
                disabled={preview.isPending}
                onChange={(e) => setSample(e.target.value)}
              />
            </Field>
            <div className="flex justify-end">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={preview.isPending}
                aria-busy={preview.isPending}
                onClick={() => void run()}
              >
                {preview.isPending ? '预览中…' : '预览'}
              </Button>
            </div>
            {preview.isPending ? (
              <LoadingState rows={2} />
            ) : preview.isError ? (
              <ErrorState error={preview.error} title="分块预览没有生成" onRetry={() => void run()} />
            ) : (
              d && (
                <div className="flex flex-col gap-2">
                  <p className="text-xs text-muted-foreground">
                    {d.stats.count} 块 · 平均 {d.stats.avgChars} 字符 · 最小 {d.stats.minChars} · 最大{' '}
                    {d.stats.maxChars}
                  </p>
                  <ul className="flex flex-col gap-2">
                    {d.chunks.map((c) => (
                      <li key={c.index} className="flex flex-col gap-1 rounded-item border border-line p-3">
                        <div className="flex items-baseline justify-between gap-3">
                          <p className="min-w-0 truncate text-sm font-medium">
                            第 {c.index + 1} 块
                            {c.heading && (
                              <span className="ml-2 text-xs font-normal text-muted-foreground">{c.heading}</span>
                            )}
                          </p>
                          <span className="shrink-0 text-xs text-muted-foreground">{c.length} 字符</span>
                        </div>
                        <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                          {c.content.length > 200 ? `${c.content.slice(0, 200)}…` : c.content}
                        </p>
                      </li>
                    ))}
                  </ul>
                  {d.truncated && <p className="text-xs text-muted-foreground">仅显示前 50 块</p>}
                </div>
              )
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </Field>
  );
}

const FLAG_ROWS = [
  ['ks-wiki', 'wikiAutoUpdate', '文档更新后自动刷新 Wiki'],
  ['ks-sum', 'autoSummary', '摄取后自动生成摘要'],
  ['ks-tag', 'autoTag', '摄取后自动生成标签'],
  ['ks-qgen', 'autoQuestions', '摄取后自动为分块生成检索问题'],
] as const;

export function KnowledgeSettingsDialog({
  base,
  onClose,
  finalFocus,
}: {
  base: KnowledgeBase;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const update = useUpdateKnowledgeBase();
  const rebuild = useRebuildKnowledgeBase(base.id);
  const profiles = useKnowledgeModelProfileSelections();
  const me = useQuery(meQuery);
  const canExecute = can(me.data, 'knowledge.execute');
  const canReadModels = can(me.data, 'models.read');
  const modelProviders = useModelProviders(canReadModels);
  const [confirming, setConfirming] = useState(false);

  const availableModels = useMemo(() => {
    const set = new Set<string>();
    for (const provider of modelProviders.data ?? []) {
      if (!provider.enabled) continue;
      for (const m of provider.models) set.add(m);
    }
    return Array.from(set);
  }, [modelProviders.data]);

  const allowedImgVec = useMemo(
    () =>
      profiles.isSuccess
        ? new Set(
            (profiles.data ?? []).filter((p) => p.kind === 'embedding' && p.supportsImageVectors).map((p) => p.id),
          )
        : null,
    [profiles.isSuccess, profiles.data],
  );
  const schema = useMemo(() => makeSettingsSchema(allowedImgVec), [allowedImgVec]);
  const list = profiles.data ?? [];
  const optsOf = (kind: 'embedding' | 'rerank' | 'asr', cur: string | null) => {
    const rows = list
      .filter((p) => p.kind === kind && (p.enabled || p.id === cur))
      .map((p) => ({
        value: p.id,
        label: kind === 'asr' && !p.enabled ? `${p.name}（已停用）` : p.name,
        disabled: kind === 'asr' ? !p.enabled : undefined,
      }));
    return kind === 'embedding' ? rows : [{ value: 'none', label: '不启用', disabled: undefined }, ...rows];
  };
  const embOpts = optsOf('embedding', base.embeddingProfileId);
  const asrOpts = optsOf('asr', base.asrProfileId);
  const initImg = base.settings.imageProcessing ?? knowledgeImageProcessingSchema.parse({});

  return (
    <>
      <FormDialog
        title="知识库设置"
        onClose={onClose}
        finalFocus={finalFocus}
        schema={schema}
        draft="知识库设置草稿会丢失。"
        submitLabel="保存设置"
        pending={rebuild.isPending}
        defaultValues={{
          embeddingProfileId: base.embeddingProfileId,
          rerankProfileId: base.rerankProfileId ?? 'none',
          asrProfileId: base.asrProfileId ?? 'none',
          chunkTokens: String(base.settings.chunkTokens),
          chunkOverlap: String(base.settings.chunkOverlap),
          wikiAutoUpdate: base.settings.wikiAutoUpdate,
          autoSummary: Boolean(base.settings.autoSummary),
          autoTag: Boolean(base.settings.autoTag),
          autoQuestions: Boolean(base.settings.autoQuestions),
          questionCount: String(base.settings.questionCount ?? 3),
          summaryModel: base.settings.summaryModel ?? '',
          visionModel: base.settings.visionModel ?? initImg.model ?? '',
          imgEnabled: initImg.enabled,
          imgModel: initImg.model ?? base.settings.visionModel ?? '',
          ocrEnabled: initImg.ocrEnabled,
          captionEnabled: initImg.captionEnabled,
          descriptionLanguage: initImg.descriptionLanguage,
          customInstructions: initImg.customInstructions,
          imageVectorEnabled: initImg.imageVectorEnabled,
          imageVectorMinScore: String(initImg.imageVectorMinScore),
        }}
        onSubmit={async (v) => {
          const ms = Number(v.imageVectorMinScore);
          const resolvedVision = v.visionModel.trim() || null;
          const resolvedImgModel = v.imgModel.trim() || resolvedVision;
          const parsedQc = Number(v.questionCount);
          await update.mutateAsync({
            baseId: base.id,
            patch: {
              ...(v.embeddingProfileId !== base.embeddingProfileId ? { embeddingProfileId: v.embeddingProfileId } : {}),
              rerankProfileId: v.rerankProfileId === 'none' ? null : v.rerankProfileId,
              asrProfileId: v.asrProfileId === 'none' ? null : v.asrProfileId,
              settings: {
                ...base.settings,
                wikiAutoUpdate: v.wikiAutoUpdate,
                autoSummary: v.autoSummary,
                autoTag: v.autoTag,
                autoQuestions: v.autoQuestions,
                questionCount: Number.isInteger(parsedQc) && parsedQc >= 1 && parsedQc <= 5 ? parsedQc : 3,
                summaryModel: v.summaryModel.trim() || null,
                visionModel: resolvedVision,
                chunkTokens: Number(v.chunkTokens),
                chunkOverlap: Number(v.chunkOverlap),
                imageProcessing: {
                  enabled: v.imgEnabled,
                  model: v.imgEnabled ? resolvedImgModel : null,
                  ocrEnabled: v.ocrEnabled,
                  captionEnabled: v.captionEnabled,
                  descriptionLanguage: v.descriptionLanguage,
                  customInstructions: v.customInstructions,
                  imageVectorEnabled: v.imgEnabled && v.imageVectorEnabled,
                  imageVectorMinScore: Number.isFinite(ms) ? ms : initImg.imageVectorMinScore,
                },
              },
            },
          });
          toastSuccess('知识库设置已保存');
        }}
      >
        {(form, { pending, dirty }) => {
          const c = form.control;
          const errs = form.formState.errors;
          return (
            <>
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                <Watch
                  control={c}
                  name="embeddingProfileId"
                  render={(embId) => (
                    <SelectField
                      control={c}
                      name="embeddingProfileId"
                      label="Embedding"
                      required
                      className="sm:col-span-2"
                      disabled={pending || profiles.isPending || !embOpts.length}
                      options={embOpts}
                      description={
                        embId !== base.embeddingProfileId
                          ? '保存后立即切换检索模型；已有文档需重建后恢复向量检索。'
                          : undefined
                      }
                    />
                  )}
                />
                <SelectField
                  control={c}
                  name="rerankProfileId"
                  label="重排"
                  className="sm:col-span-2"
                  disabled={pending || profiles.isPending}
                  options={optsOf('rerank', base.rerankProfileId)}
                />
                <FormField control={c} name="chunkTokens" label="分块长度（字符）" required disabled={pending} />
                <FormField control={c} name="chunkOverlap" label="分块重叠（字符）" required disabled={pending} />
                <ChunkPreview
                  baseId={base.id}
                  onValidate={async () => {
                    if (!(await form.trigger(['chunkTokens', 'chunkOverlap']))) return null;
                    const [t, o] = form.getValues(['chunkTokens', 'chunkOverlap']);
                    return [Number(t), Number(o)];
                  }}
                />
                <FormField
                  control={c}
                  name="asrProfileId"
                  label="音频转录"
                  className="sm:col-span-2"
                  disabled={pending || profiles.isPending}
                >
                  {(f, { id, invalid, describedBy }) => (
                    <Select
                      value={f.value}
                      onValueChange={(v) => v !== null && f.onChange(v)}
                      items={asrOpts.map(({ value, label }) => ({ value, label }))}
                      disabled={pending || profiles.isPending}
                    >
                      <SelectTrigger id={id} className="w-full" aria-invalid={invalid} aria-describedby={describedBy}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {asrOpts.map((o) => (
                            <SelectItem key={o.value} value={o.value} {...(o.disabled ? { disabled: true } : {})}>
                              {o.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  )}
                </FormField>
                {profiles.isError && (
                  <div className="flex items-center gap-2 sm:col-span-2">
                    <FieldError>模型 profile 没有加载出来</FieldError>
                    <Button type="button" variant="link" size="xs" onClick={() => void profiles.refetch()}>
                      重试
                    </Button>
                  </div>
                )}
              </FieldGroup>
              {FLAG_ROWS.map(([id, k, label]) => (
                <Controller
                  key={id}
                  control={c}
                  name={k}
                  render={({ field }) => (
                    <Field orientation="horizontal" className="items-center gap-2">
                      <Checkbox id={id} checked={field.value} disabled={pending} onCheckedChange={field.onChange} />
                      <FieldLabel htmlFor={id}>{label}</FieldLabel>
                    </Field>
                  )}
                />
              ))}
              <Watch
                control={c}
                name="autoQuestions"
                render={(autoQ) =>
                  autoQ ? (
                    <FormField
                      control={c}
                      name="questionCount"
                      label="每块生成问题数（1–5）"
                      disabled={pending}
                      className="max-w-52"
                    />
                  ) : null
                }
              />
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                <ModelPickerField
                  control={c}
                  name="summaryModel"
                  label="摘要与增强模型"
                  options={availableModels}
                  disabled={pending}
                  description="用于自动摘要、标签、问题生成与知识库画像。"
                />
                <ModelPickerField
                  control={c}
                  name="visionModel"
                  label="视觉模型"
                  options={availableModels}
                  disabled={pending}
                  description="用于图片 OCR 与视觉描述的默认模型。"
                />
              </FieldGroup>
              <div className="flex flex-col gap-3 border-t border-line pt-4">
                <Controller
                  control={c}
                  name="imgEnabled"
                  render={({ field }) => (
                    <div className="flex items-center gap-2">
                      <Switch
                        id="ks-img-en"
                        checked={field.value}
                        disabled={pending}
                        aria-label="图片处理"
                        onCheckedChange={(on) => {
                          field.onChange(on);
                          if (!on) form.setValue('imageVectorEnabled', false, { shouldDirty: true });
                        }}
                      />
                      <FieldLabel htmlFor="ks-img-en">图片处理</FieldLabel>
                    </div>
                  )}
                />
                <Watch
                  control={c}
                  name={['embeddingProfileId', 'imgEnabled', 'imageVectorEnabled']}
                  render={([embId, imgEnabled, imgVecEnabled]) => {
                    const imgVecBlocked = allowedImgVec !== null && !allowedImgVec.has(embId);
                    return (
                      <Collapsible open={imgEnabled} className="empty:hidden">
                        <CollapsibleContent animated>
                          <FieldGroup className="grid gap-3 sm:grid-cols-2">
                            <ModelPickerField
                              control={c}
                              name="imgModel"
                              label="图片处理视觉模型"
                              required
                              options={availableModels}
                              placeholder="留空则沿用上方视觉模型"
                              className="sm:col-span-2"
                              disabled={pending}
                            />
                            <SwitchField control={c} name="ocrEnabled" label="OCR" disabled={pending} />
                            <SwitchField control={c} name="captionEnabled" label="图片描述" disabled={pending} />
                            <FieldError className="sm:col-span-2">{errs.ocrEnabled?.message}</FieldError>
                            <FormField control={c} name="descriptionLanguage" label="描述语言" disabled={pending} />
                            <TextareaField
                              control={c}
                              name="customInstructions"
                              label="自定义指令"
                              rows={2}
                              className="sm:col-span-2"
                              disabled={pending}
                            />
                            <SwitchField
                              control={c}
                              name="imageVectorEnabled"
                              label="图片向量"
                              disabled={pending || (imgVecBlocked && !imgVecEnabled)}
                            />
                            <FormField
                              control={c}
                              name="imageVectorMinScore"
                              label="向量最低分"
                              disabled={pending || (imgVecBlocked && !imgVecEnabled)}
                            />
                            <FieldError className="sm:col-span-2">{errs.imageVectorEnabled?.message}</FieldError>
                            {imgVecBlocked && (
                              <FieldDescription className="sm:col-span-2">
                                所选 embedding profile 不支持图片向量；需要 Cohere embed-v4.0，并在模型 profile
                                里开启图片输入。
                              </FieldDescription>
                            )}
                          </FieldGroup>
                        </CollapsibleContent>
                      </Collapsible>
                    );
                  }}
                />
              </div>
              <FieldDescription>
                分块参数只影响之后重新解析的文档；已有内容需要重建索引后才会改用新设置。
              </FieldDescription>
              {canExecute && (
                <div className="flex flex-col gap-2 border-t border-line pt-4">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-medium">重建全部索引</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={pending || dirty}
                      aria-busy={rebuild.isPending}
                      onClick={() => setConfirming(true)}
                    >
                      {rebuild.isPending ? '重建中…' : '重建全部索引'}
                    </Button>
                  </div>
                  <FieldDescription>
                    逐文档从原件生成并切换新版本，人工分块修改与未发布的草稿都不会带入；失败文档保留原版本，已成功的文档不会回滚。
                    {dirty && '有未保存的设置，保存后才能重建。'}
                  </FieldDescription>
                </div>
              )}
            </>
          );
        }}
      </FormDialog>
      {confirming && (
        <ConfirmDialog
          open
          title="重建全部索引"
          description="逐文档从原件生成并切换新版本，人工分块修改与未发布的草稿都不会带入；失败文档保留原版本，已成功的文档不会回滚。"
          confirmLabel="确认重建"
          onClose={() => setConfirming(false)}
          onConfirm={async () => {
            await rebuild.mutateAsync({ chunksOnly: false, confirmOverwriteManualChunks: true });
            toastSuccess('已开始重建全部索引');
          }}
        />
      )}
    </>
  );
}
