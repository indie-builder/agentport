import type { KnowledgeBase, KnowledgeJob } from '@agentport/shared';
import {
  knowledgeBaseInputSchema,
  knowledgeChunkStrategySchema,
  knowledgeImageProcessingSchema,
} from '@agentport/shared';
import { Loader2, Wrench } from 'lucide-react';
import { type Control, Controller, type FieldErrors, type FieldPath, type FieldValues, Watch } from 'react-hook-form';
import { z } from 'zod';

import { FormField, SelectField, SwitchField, TextareaField } from '../form-dialog.js';
import { Collapsible, CollapsibleContent } from '../motion-collapsible.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Progress, ProgressIndicator, ProgressTrack, ProgressValue } from '../ui/progress.js';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Switch } from '../ui/switch.js';
import {
  CHUNK_STRATEGY_LABELS,
  DEFAULT_SEPARATORS,
  formatSeparatorToken,
  parseSeparatorToken,
} from './chunk-debug-drawer.js';
import { contentKindLabel } from './knowledge-common.js';

const DESC_MAX = 500;
const CUSTOM_MODEL = '__custom__';
const EMPTY_MODEL = '__empty__';

const STRATEGY_OPTS = (['auto', 'heading', 'heuristic', 'recursive'] as const).map((v) => ({
  value: v,
  label: CHUNK_STRATEGY_LABELS[v],
}));

export const parseSeparatorsText = (raw: string): string[] =>
  raw
    .split(',')
    .map((part) => parseSeparatorToken(part.trim()))
    .filter((s) => s.length > 0);

const formatSeparatorsText = (list: readonly string[] | undefined): string =>
  (list && list.length > 0 ? list : DEFAULT_SEPARATORS).map(formatSeparatorToken).join(', ');

export const DescField = <T extends FieldValues>(p: { control: Control<T>; name: FieldPath<T>; disabled: boolean }) => (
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

export const makeSettingsSchema = (allowedImgVec: Set<string> | null) =>
  z
    .object({
      name: knowledgeBaseInputSchema.shape.name,
      description: knowledgeBaseInputSchema.shape.description.unwrap(),
      embeddingProfileId: z.string(),
      rerankProfileId: z.string(),
      asrProfileId: z.string(),
      chunkStrategy: knowledgeChunkStrategySchema,
      chunkTokens: z.string(),
      chunkOverlap: z.string(),
      chunkSeparatorsText: z.string(),
      parentChildEnabled: z.boolean(),
      parentChunkTokens: z.string(),
      wikiAutoUpdate: z.boolean(),
      autoSummary: z.boolean(),
      autoTag: z.boolean(),
      autoQuestions: z.boolean(),
      questionCount: z.string(),
      summaryModel: z.string().max(200),
      visionModel: z.string().max(200),
      imgEnabled: z.boolean(),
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
      if (v.chunkStrategy === 'recursive') {
        const seps = parseSeparatorsText(v.chunkSeparatorsText);
        if (seps.length < 1 || seps.length > 8) add('chunkSeparatorsText', '请配置 1–8 个分隔符（逗号分隔）');
        else if (seps.some((s) => s.length > 32)) add('chunkSeparatorsText', '单个分隔符不能超过 32 个字符');
      }
      if (v.parentChildEnabled) {
        const pt = Number(v.parentChunkTokens);
        if (!Number.isInteger(pt) || pt < 512 || pt > 4096) add('parentChunkTokens', '父块长度需为 512–4096 的整数');
      }
      if (v.autoQuestions) {
        const qc = Number(v.questionCount);
        if (!Number.isInteger(qc) || qc < 1 || qc > 5) add('questionCount', '每块生成问题数需为 1–5 的整数');
      }
      if (v.imgEnabled && !v.visionModel.trim()) add('visionModel', '开启图片处理时请填写视觉模型 ID');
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

export type SettingsValues = z.infer<ReturnType<typeof makeSettingsSchema>>;

export function buildSettingsDefaults(base: KnowledgeBase): SettingsValues {
  const initImg = base.settings.imageProcessing ?? knowledgeImageProcessingSchema.parse({});
  return {
    name: base.name,
    description: base.description,
    embeddingProfileId: base.embeddingProfileId,
    rerankProfileId: base.rerankProfileId ?? 'none',
    asrProfileId: base.asrProfileId ?? 'none',
    chunkStrategy: base.settings.chunkStrategy ?? 'auto',
    chunkTokens: String(base.settings.chunkTokens),
    chunkOverlap: String(base.settings.chunkOverlap),
    chunkSeparatorsText: formatSeparatorsText(base.settings.chunkSeparators),
    parentChildEnabled: Boolean(base.settings.parentChildEnabled),
    parentChunkTokens: String(base.settings.parentChunkTokens ?? 1536),
    wikiAutoUpdate: base.settings.wikiAutoUpdate,
    autoSummary: Boolean(base.settings.autoSummary),
    autoTag: Boolean(base.settings.autoTag),
    autoQuestions: Boolean(base.settings.autoQuestions),
    questionCount: String(base.settings.questionCount ?? 3),
    summaryModel: base.settings.summaryModel ?? '',
    visionModel: initImg.model ?? base.settings.visionModel ?? '',
    imgEnabled: initImg.enabled,
    ocrEnabled: initImg.ocrEnabled,
    captionEnabled: initImg.captionEnabled,
    descriptionLanguage: initImg.descriptionLanguage,
    customInstructions: initImg.customInstructions,
    imageVectorEnabled: initImg.imageVectorEnabled,
    imageVectorMinScore: String(initImg.imageVectorMinScore),
  };
}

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

type ProfileOption = { value: string; label: string; disabled?: boolean | undefined };

export function ModelsSettingsSection(p: {
  base: KnowledgeBase;
  control: Control<SettingsValues>;
  disabled: boolean;
  profilesPending: boolean;
  profilesError: boolean;
  onRetryProfiles: () => void;
  embOpts: ProfileOption[];
  rerankOpts: ProfileOption[];
}) {
  const rd = p.base.settings.retrievalDefaults;
  return (
    <>
      <h3 className="text-sm font-medium text-fg">模型与检索</h3>
      <Watch
        control={p.control}
        name="embeddingProfileId"
        render={(embId) => (
          <SelectField
            control={p.control}
            name="embeddingProfileId"
            label="Embedding 模型"
            required
            disabled={p.disabled || p.profilesPending || !p.embOpts.length}
            options={p.embOpts}
            description={
              embId !== p.base.embeddingProfileId
                ? '保存后立即切换检索模型；已有文档需重建索引后恢复向量检索。'
                : undefined
            }
          />
        )}
      />
      <SelectField
        control={p.control}
        name="rerankProfileId"
        label="重排模型（Rerank）"
        disabled={p.disabled || p.profilesPending}
        options={p.rerankOpts}
      />
      {p.profilesError && (
        <div className="flex items-center gap-2">
          <FieldError>模型 profile 没有加载出来</FieldError>
          <Button type="button" variant="link" size="xs" onClick={p.onRetryProfiles}>
            重试
          </Button>
        </div>
      )}
      <div className="flex flex-col gap-2 rounded-item border border-line bg-sunken/60 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-fg">默认检索参数</span>
          <span className="text-2xs text-muted-foreground">可在「检索与评估」工作区调优并保存</span>
        </div>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs sm:grid-cols-3">
          <div>
            <dt className="text-muted-foreground">Top K</dt>
            <dd className="font-mono tabular-nums text-fg">{rd?.topK ?? 10}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">向量最低分</dt>
            <dd className="font-mono tabular-nums text-fg">{rd?.minVectorScore ?? 0.3}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">默认重排</dt>
            <dd className="text-fg">{rd?.rerank === false ? '关闭' : '开启'}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">检索范围</dt>
            <dd className="text-fg">
              {(rd?.kinds ?? ['document', 'faq', 'wiki']).map((k) => contentKindLabel[k]).join(' / ')}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">FAQ 优先</dt>
            <dd className="text-fg">{rd?.faqPriority ? '开启' : '关闭'}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">直接答案门槛</dt>
            <dd className="font-mono tabular-nums text-fg">{rd?.faqDirectAnswerThreshold ?? 0.9}</dd>
          </div>
        </dl>
      </div>
    </>
  );
}

export function ChunkingSettingsSection(p: {
  control: Control<SettingsValues>;
  disabled: boolean;
  onOpenDebugger: (trigger: HTMLElement) => void;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-fg">分块与解析</h3>
        <Button type="button" variant="outline" size="sm" onClick={(e) => p.onOpenDebugger(e.currentTarget)}>
          <Wrench data-icon="inline-start" aria-hidden="true" /> 打开分块调试器
        </Button>
      </div>
      <SelectField
        control={p.control}
        name="chunkStrategy"
        label="分块策略"
        disabled={p.disabled}
        options={STRATEGY_OPTS}
        description="自动模式根据文档标题结构智能切换标题层级或段落启发式切分。"
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField
          control={p.control}
          name="chunkTokens"
          label="目标分块长度（200–4000）"
          required
          disabled={p.disabled}
        />
        <FormField
          control={p.control}
          name="chunkOverlap"
          label="分块重叠长度（0–1000）"
          required
          disabled={p.disabled}
        />
      </div>
      <Watch
        control={p.control}
        name="chunkStrategy"
        render={(strategy) =>
          strategy === 'recursive' ? (
            <FormField
              control={p.control}
              name="chunkSeparatorsText"
              label="递归分隔符（逗号分隔，支持 \\n 与 \\t）"
              mono
              disabled={p.disabled}
              placeholder="\n\n, \n, 。, ；, . "
              description="按优先级依次切分超长文本，最多 8 项。"
            />
          ) : null
        }
      />
      <div className="flex flex-col gap-3 rounded-item border border-line p-3.5">
        <SwitchField
          control={p.control}
          name="parentChildEnabled"
          label="启用父子分块（Parent-Child）"
          description="叶子小块用于精准召回，检索命中时补充父块完整上下文。"
          disabled={p.disabled}
        />
        <Watch
          control={p.control}
          name="parentChildEnabled"
          render={(enabled) =>
            enabled ? (
              <FormField
                control={p.control}
                name="parentChunkTokens"
                label="父块目标长度（512–4096）"
                disabled={p.disabled}
                className="max-w-60"
              />
            ) : null
          }
        />
      </div>
      <FieldDescription>分块参数对之后新上传或重新解析的文档生效；保存修改后可直接触发全库重建。</FieldDescription>
    </>
  );
}

export function MediaSettingsSection(p: {
  control: Control<SettingsValues>;
  errors: FieldErrors<SettingsValues>;
  disabled: boolean;
  profilesPending: boolean;
  asrOpts: ProfileOption[];
  availableModels: readonly string[];
  allowedImgVec: Set<string> | null;
  onDisableImageVector: () => void;
}) {
  return (
    <>
      <h3 className="text-sm font-medium text-fg">图像与音频</h3>
      <FormField
        control={p.control}
        name="asrProfileId"
        label="音频转录模型（ASR）"
        disabled={p.disabled || p.profilesPending}
      >
        {(f, { id, invalid, describedBy }) => (
          <Select
            value={f.value}
            onValueChange={(v) => v !== null && f.onChange(v)}
            items={p.asrOpts.map(({ value, label }) => ({ value, label }))}
            disabled={p.disabled || p.profilesPending}
          >
            <SelectTrigger id={id} className="w-full" aria-invalid={invalid} aria-describedby={describedBy}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {p.asrOpts.map((o) => (
                  <SelectItem key={o.value} value={o.value} {...(o.disabled ? { disabled: true } : {})}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        )}
      </FormField>

      <div className="flex flex-col gap-3 border-t border-line pt-4">
        <Controller
          control={p.control}
          name="imgEnabled"
          render={({ field }) => (
            <Field orientation="horizontal" className="items-center justify-between">
              <div className="min-w-0 flex-1">
                <FieldLabel htmlFor="ks-img-en">启用图片理解与多模态处理</FieldLabel>
                <FieldDescription>解析文档内嵌图片并执行 OCR、视觉描述或图片向量检索。</FieldDescription>
              </div>
              <Switch
                id="ks-img-en"
                checked={field.value}
                disabled={p.disabled}
                aria-label="启用图片处理"
                onCheckedChange={(on) => {
                  field.onChange(on);
                  if (!on) p.onDisableImageVector();
                }}
              />
            </Field>
          )}
        />
        <Watch
          control={p.control}
          name={['embeddingProfileId', 'imgEnabled', 'imageVectorEnabled']}
          render={([embId, imgEnabled, imgVecEnabled]) => {
            const imgVecBlocked = p.allowedImgVec !== null && !p.allowedImgVec.has(embId);
            return (
              <Collapsible open={imgEnabled} className="empty:hidden">
                <CollapsibleContent animated>
                  <FieldGroup className="grid gap-3 pt-1 sm:grid-cols-2">
                    <ModelPickerField
                      control={p.control}
                      name="visionModel"
                      label="视觉模型"
                      required
                      options={p.availableModels}
                      placeholder="选择或输入支持视觉的多模态模型 ID"
                      description="统一用于图片 OCR 与视觉描述。"
                      className="sm:col-span-2"
                      disabled={p.disabled}
                    />
                    <SwitchField control={p.control} name="ocrEnabled" label="OCR 文字识别" disabled={p.disabled} />
                    <SwitchField control={p.control} name="captionEnabled" label="图片视觉描述" disabled={p.disabled} />
                    <FieldError className="sm:col-span-2">{p.errors.ocrEnabled?.message}</FieldError>
                    <FormField control={p.control} name="descriptionLanguage" label="描述语言" disabled={p.disabled} />
                    <TextareaField
                      control={p.control}
                      name="customInstructions"
                      label="自定义视觉指令"
                      rows={2}
                      className="sm:col-span-2"
                      disabled={p.disabled}
                    />
                    <SwitchField
                      control={p.control}
                      name="imageVectorEnabled"
                      label="图片向量检索"
                      disabled={p.disabled || (imgVecBlocked && !imgVecEnabled)}
                    />
                    <FormField
                      control={p.control}
                      name="imageVectorMinScore"
                      label="图片向量最低分"
                      disabled={p.disabled || (imgVecBlocked && !imgVecEnabled)}
                    />
                    <FieldError className="sm:col-span-2">{p.errors.imageVectorEnabled?.message}</FieldError>
                    {imgVecBlocked && (
                      <FieldDescription className="sm:col-span-2">
                        当前 Embedding 模型不支持图片向量；需使用 Cohere embed-v4.0 并开启图片输入。
                      </FieldDescription>
                    )}
                  </FieldGroup>
                </CollapsibleContent>
              </Collapsible>
            );
          }}
        />
      </div>
    </>
  );
}

export function AutomationSettingsSection(p: {
  control: Control<SettingsValues>;
  disabled: boolean;
  availableModels: readonly string[];
}) {
  return (
    <>
      <h3 className="text-sm font-medium text-fg">自动化与 Wiki</h3>
      <ModelPickerField
        control={p.control}
        name="summaryModel"
        label="摘要与增强模型"
        options={p.availableModels}
        disabled={p.disabled}
        description="用于自动摘要、标签、问题生成与知识库画像。"
      />
      <div className="flex flex-col gap-3 rounded-item border border-line p-3.5">
        <SwitchField control={p.control} name="autoSummary" label="摄取后自动生成摘要" disabled={p.disabled} />
        <SwitchField control={p.control} name="autoTag" label="摄取后自动生成标签" disabled={p.disabled} />
        <SwitchField
          control={p.control}
          name="autoQuestions"
          label="摄取后自动为分块生成检索问题"
          disabled={p.disabled}
        />
        <Watch
          control={p.control}
          name="autoQuestions"
          render={(autoQ) =>
            autoQ ? (
              <FormField
                control={p.control}
                name="questionCount"
                label="每块生成问题数（1–5）"
                disabled={p.disabled}
                className="max-w-52"
              />
            ) : null
          }
        />
        <div className="border-t border-line pt-3">
          <SwitchField
            control={p.control}
            name="wikiAutoUpdate"
            label="文档更新后自动刷新 Wiki"
            description="当源文档变更时自动触发关联 Wiki 页面增量更新。"
            disabled={p.disabled}
          />
        </div>
      </div>
    </>
  );
}

export function MaintenanceSettingsSection(p: {
  canExecute: boolean;
  pending: boolean;
  dirty: boolean;
  rebuildPending: boolean;
  activeReindexJob: KnowledgeJob | undefined;
  onRequestRebuild: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div>
        <h3 className="text-sm font-medium text-fg">索引维护</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          修改 Embedding 模型或分块策略后，可对全部已有文档执行重新解析与索引重建。
        </p>
      </div>
      <div className="flex flex-col gap-3 rounded-item border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-fg">重建全部索引</span>
              {p.activeReindexJob && (
                <StatusBadge tone="brand">
                  <Loader2 className="mr-1 inline size-3 animate-spin" aria-hidden="true" />
                  进行中
                </StatusBadge>
              )}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              逐文档从原件生成并切换新版本，人工分块修改与未发布草稿不会带入；失败文档保留原版本。
            </p>
          </div>
          {p.canExecute && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={p.pending || p.dirty || Boolean(p.activeReindexJob)}
              aria-busy={p.rebuildPending}
              onClick={p.onRequestRebuild}
            >
              {p.rebuildPending ? '提交中…' : '重建全部索引'}
            </Button>
          )}
        </div>
        {p.dirty && <p className="text-xs text-warning">当前有未保存的配置修改，请先保存后再执行重建。</p>}
        {p.activeReindexJob && (
          <div className="flex flex-col gap-1.5 border-t border-line pt-3">
            <Progress
              value={p.activeReindexJob.progress}
              gap="md"
              aria-label="全库重建进度"
              className="grid-cols-[minmax(0,1fr)_auto]"
            >
              <ProgressTrack className="col-span-1">
                <ProgressIndicator />
              </ProgressTrack>
              <ProgressValue>{p.activeReindexJob.progress}%</ProgressValue>
            </Progress>
            {p.activeReindexJob.step && (
              <span className="text-xs text-muted-foreground">{p.activeReindexJob.step}</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
