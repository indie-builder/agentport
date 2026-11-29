import { type KnowledgeBase, knowledgeImageProcessingSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { can } from '../../lib/access.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  FormField,
  RhfCheckbox,
  RhfInput,
  RhfNumber,
  RhfSelect,
  RhfSwitch,
  RhfTextarea,
} from '../form-fields.js';
import { ActionConfirm, useActionConfirm } from '../list-scaffold.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../motion-collapsible.js';
import { ErrorState, LoadingState } from '../states.js';
import { Button } from '../ui/button.js';
import { FieldDescription, FieldGroup } from '../ui/field.js';
import { Textarea } from '../ui/textarea.js';
import { KbFormDialog, QueryRetryRow, useDialogControl } from './knowledge-shared.js';

const PREVIEW_SAMPLE =
  '# 发布流程\n\n上线前需要完成以下检查，确认无误后再通知值班同学执行发布。\n\n' +
  '## 上线检查\n\n- 确认变更单已审批通过\n- 回滚方案已同步给值班\n- 监控与告警在看板上可见\n\n' +
  '## 值班分工\n\n| 角色 | 职责 | 时间 |\n| --- | --- | --- |\n' +
  '| 发布负责人 | 执行发布与回滚 | 20:00 |\n| 观察员 | 跟踪错误率与延迟 | 20:10 |\n| 记录员 | 记录关键时间点 | 全程 |\n\n' +
  '发布完成后观察 30 分钟，错误率与延迟回到基线视为发布成功；出现异常时按回滚方案处理，并在处理记录里补齐原因。';

function ChunkPreviewCollapsible({
  baseId,
  getValues,
  validateChunks,
}: {
  baseId: string;
  getValues: () => { chunkTokens: number | null; chunkOverlap: number | null };
  validateChunks: () => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [sample, setSample] = useState(PREVIEW_SAMPLE);
  const preview = Q.usePreviewKnowledgeChunks(baseId);
  const result = preview.isError ? null : (preview.data ?? null);
  const onRun = () =>
    void validateChunks().then((ok) => {
      if (!ok) return;
      const { chunkTokens, chunkOverlap } = getValues();
      if (chunkTokens !== null && chunkOverlap !== null)
        preview.mutate({ sample, chunkTokens, chunkOverlap });
    });

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="w-fit text-sm font-medium text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        分块预览
      </CollapsibleTrigger>
      <CollapsibleContent animated>
        <div className="flex flex-col gap-3 pt-2">
          <FormField
            label="示例文本"
            htmlFor="knowledge-settings-preview-sample"
            className="gap-1.5"
          >
            <Textarea
              id="knowledge-settings-preview-sample"
              value={sample}
              rows={8}
              maxLength={20000}
              disabled={preview.isPending}
              onChange={(e) => setSample(e.target.value)}
            />
          </FormField>
          <div className="flex justify-end">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={preview.isPending}
              aria-busy={preview.isPending}
              onClick={onRun}
            >
              {preview.isPending ? '预览中…' : '预览'}
            </Button>
          </div>
          {preview.isPending ? <LoadingState rows={2} /> : null}
          {preview.isError ? (
            <ErrorState title="分块预览没有生成" error={preview.error} onRetry={onRun} />
          ) : null}
          {result ? (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-muted-foreground">
                {result.stats.count} 块 · 平均 {result.stats.avgChars} 字符 · 最小{' '}
                {result.stats.minChars} · 最大 {result.stats.maxChars}
              </p>
              <ul className="flex flex-col gap-2">
                {result.chunks.map((c) => (
                  <li
                    key={c.index}
                    className="flex flex-col gap-1 rounded-item border border-line p-3"
                  >
                    <div className="flex items-baseline justify-between gap-3">
                      <p className="min-w-0 truncate text-sm font-medium">
                        第 {c.index + 1} 块
                        {c.heading ? (
                          <span className="ml-2 text-xs font-normal text-muted-foreground">
                            {c.heading}
                          </span>
                        ) : null}
                      </p>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {c.length} 字符
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                      {c.content.length > 200 ? `${c.content.slice(0, 200)}…` : c.content}
                    </p>
                  </li>
                ))}
              </ul>
              {result.truncated ? (
                <p className="text-xs text-muted-foreground">仅显示前 50 块</p>
              ) : null}
            </div>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

const settingsBaseSchema = z.object({
  embeddingProfileId: z.string(),
  rerankProfileId: z.string(),
  asrProfileId: z.string(),
  chunkTokens: z.number().nullable(),
  chunkOverlap: z.number().nullable(),
  wikiAutoUpdate: z.boolean(),
  autoSummary: z.boolean(),
  autoTag: z.boolean(),
  imageEnabled: z.boolean(),
  imageModel: z.string(),
  ocrEnabled: z.boolean(),
  captionEnabled: z.boolean(),
  descriptionLanguage: z.string().max(35),
  customInstructions: z.string().max(2000),
  imageVectorEnabled: z.boolean(),
  imageVectorMinScore: z.string(),
});

const AUTO_FLAGS = [
  ['knowledge-settings-wiki-auto', 'wikiAutoUpdate', '文档更新后自动刷新 Wiki'],
  ['knowledge-settings-auto-summary', 'autoSummary', '摄取后自动生成摘要'],
  ['knowledge-settings-auto-tag', 'autoTag', '摄取后自动生成标签'],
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
  const update = Q.useUpdateKnowledgeBase();
  const rebuild = Q.useRebuildKnowledgeBase(base.id);
  const profiles = Q.useKnowledgeModelProfileSelections();
  const me = useQuery(Q.meQuery);
  const canExecute = can(me.data, 'knowledge.execute');
  const { finishRef, done } = useDialogControl(onClose);
  const initImg = base.settings.imageProcessing ?? knowledgeImageProcessingSchema.parse({});
  const imageBlockedRef = useRef(false);

  const schema = settingsBaseSchema.superRefine((v, ctx) => {
    const add = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (
      v.chunkTokens === null ||
      !Number.isInteger(v.chunkTokens) ||
      v.chunkTokens < 200 ||
      v.chunkTokens > 4000
    )
      add('chunkTokens', '分块长度需为 200–4000 的整数');
    const bound = v.chunkTokens !== null && Number.isInteger(v.chunkTokens) ? v.chunkTokens : 200;
    if (
      v.chunkOverlap === null ||
      !Number.isInteger(v.chunkOverlap) ||
      v.chunkOverlap < 0 ||
      v.chunkOverlap >= bound
    )
      add('chunkOverlap', '分块重叠需为 0 到小于分块长度的整数');
    if (v.imageEnabled && v.imageModel.trim() === '') add('imageModel', '请填写视觉模型 ID');
    if (v.imageEnabled && !v.ocrEnabled && !v.captionEnabled)
      add('ocrEnabled', 'OCR 与图片描述至少开启一个');
    if (v.imageVectorEnabled && (!v.imageEnabled || imageBlockedRef.current)) {
      add(
        'imageVectorEnabled',
        v.imageEnabled && imageBlockedRef.current
          ? '所选 embedding profile 不支持图片向量，请关闭「图片向量」后再保存'
          : '图片向量需要 Cohere embed-v4.0，并在 profile 里开启图片输入',
      );
    }
    const minScore = Number(v.imageVectorMinScore);
    if (v.imageVectorEnabled && (!Number.isFinite(minScore) || minScore < -1 || minScore > 1))
      add('imageVectorMinScore', '向量最低分需为 -1 到 1 之间的数字');
  });

  const { control, handleSubmit, watch, setValue, getValues, trigger, formState } = useZodForm(
    schema,
    {
      defaultValues: {
        embeddingProfileId: base.embeddingProfileId,
        rerankProfileId: base.rerankProfileId ?? 'none',
        asrProfileId: base.asrProfileId ?? 'none',
        chunkTokens: base.settings.chunkTokens,
        chunkOverlap: base.settings.chunkOverlap,
        wikiAutoUpdate: base.settings.wikiAutoUpdate,
        autoSummary: Boolean(base.settings.autoSummary),
        autoTag: Boolean(base.settings.autoTag),
        imageEnabled: initImg.enabled,
        imageModel: initImg.model ?? '',
        ocrEnabled: initImg.ocrEnabled,
        captionEnabled: initImg.captionEnabled,
        descriptionLanguage: initImg.descriptionLanguage,
        customInstructions: initImg.customInstructions,
        imageVectorEnabled: initImg.imageVectorEnabled,
        imageVectorMinScore: String(initImg.imageVectorMinScore),
      },
    },
  );

  const [embeddingProfileId, imageEnabled, imageVectorEnabled] = watch([
    'embeddingProfileId',
    'imageEnabled',
    'imageVectorEnabled',
  ]);
  const selectedEmb = (profiles.data ?? []).find(
    (p) => p.kind === 'embedding' && p.id === embeddingProfileId,
  );
  const imageVectorsBlocked = profiles.isSuccess && selectedEmb?.supportsImageVectors !== true;
  imageBlockedRef.current = imageVectorsBlocked;

  const rebuildConfirm = useActionConfirm<true>(async () => {
    await rebuild.mutateAsync({ chunksOnly: false, confirmOverwriteManualChunks: true });
    toastSuccess('已开始重建全部索引');
  });
  const pending = update.isPending || rebuild.isPending;
  const profBusy = pending || profiles.isPending;
  const profileFor = (kind: 'embedding' | 'rerank' | 'asr', curId: string | null) =>
    (profiles.data ?? []).filter((p) => p.kind === kind && (p.enabled || p.id === curId));
  const embedding = profileFor('embedding', base.embeddingProfileId);
  const embOpts = embedding.map((p) => ({ value: p.id, label: p.name }));
  const rerankOpts = [
    { value: 'none', label: '不启用' },
    ...profileFor('rerank', base.rerankProfileId).map((p) => ({ value: p.id, label: p.name })),
  ];
  const asrOpts = [
    { value: 'none', label: '不启用' },
    ...profileFor('asr', base.asrProfileId).map((p) => ({
      value: p.id,
      label: p.enabled ? p.name : `${p.name}（已停用）`,
      disabled: !p.enabled,
    })),
  ];
  const fp = { control, disabled: pending, className: 'gap-1.5' };
  const fp2 = { control, disabled: pending, className: 'gap-1.5 sm:col-span-2' };
  const sp = { control, disabled: pending };
  const embDesc =
    embeddingProfileId !== base.embeddingProfileId
      ? '保存后立即切换检索模型；已有文档需重建后恢复向量检索。'
      : undefined;
  const imgVecDisabled = pending || (imageVectorsBlocked && !imageVectorEnabled);

  const save = handleSubmit((v) => {
    if (v.chunkTokens === null || v.chunkOverlap === null) return;
    update.mutate(
      {
        baseId: base.id,
        patch: {
          ...(v.embeddingProfileId === base.embeddingProfileId
            ? {}
            : { embeddingProfileId: v.embeddingProfileId }),
          rerankProfileId: v.rerankProfileId === 'none' ? null : v.rerankProfileId,
          asrProfileId: v.asrProfileId === 'none' ? null : v.asrProfileId,
          settings: {
            ...base.settings,
            chunkTokens: v.chunkTokens,
            chunkOverlap: v.chunkOverlap,
            wikiAutoUpdate: v.wikiAutoUpdate,
            autoSummary: v.autoSummary,
            autoTag: v.autoTag,
            imageProcessing: {
              ...initImg,
              enabled: v.imageEnabled,
              model: v.imageEnabled ? v.imageModel.trim() || null : null,
              ocrEnabled: v.ocrEnabled,
              captionEnabled: v.captionEnabled,
              descriptionLanguage: v.descriptionLanguage,
              customInstructions: v.customInstructions,
              imageVectorEnabled: v.imageEnabled && v.imageVectorEnabled,
              imageVectorMinScore: Number(v.imageVectorMinScore),
            },
          },
        },
      },
      done('知识库设置已保存'),
    );
  });

  return (
    <>
      <KbFormDialog
        onClose={onClose}
        title="知识库设置"
        size="md"
        finalFocus={finalFocus}
        isDirty={formState.isDirty}
        isSubmitting={pending}
        submitLabel="保存设置"
        submittingLabel="保存中…"
        onSubmit={save}
        draft="知识库设置草稿会丢失。"
        finishRef={finishRef}
      >
        <FieldGroup className="grid gap-3 sm:grid-cols-2">
          <RhfSelect
            {...fp2}
            name="embeddingProfileId"
            id="knowledge-settings-embedding"
            label="Embedding"
            required
            disabled={profBusy || embedding.length === 0}
            description={embDesc}
            options={embOpts}
          />
          <RhfSelect
            {...fp2}
            name="rerankProfileId"
            id="knowledge-settings-rerank"
            label="重排"
            disabled={profBusy}
            options={rerankOpts}
          />
          <RhfNumber
            {...fp}
            name="chunkTokens"
            id="knowledge-settings-chunk-tokens"
            label="分块长度（字符）"
            required
            min={200}
            max={4000}
            step={50}
            inputMode="numeric"
          />
          <RhfNumber
            {...fp}
            name="chunkOverlap"
            id="knowledge-settings-chunk-overlap"
            label="分块重叠（字符）"
            required
            min={0}
            step={20}
            inputMode="numeric"
          />
          <div className="sm:col-span-2">
            <ChunkPreviewCollapsible
              baseId={base.id}
              getValues={getValues}
              validateChunks={() => trigger(['chunkTokens', 'chunkOverlap'])}
            />
          </div>
          <RhfSelect
            {...fp2}
            name="asrProfileId"
            id="knowledge-settings-asr"
            label="音频转录"
            disabled={profBusy}
            options={asrOpts}
          />
          {profiles.isError ? (
            <QueryRetryRow
              message="模型 profile 没有加载出来"
              onRetry={() => void profiles.refetch()}
              className="sm:col-span-2"
            />
          ) : null}
        </FieldGroup>
        {AUTO_FLAGS.map(([id, name, label]) => (
          <RhfCheckbox
            key={name}
            {...sp}
            name={name}
            id={id}
            label={label}
            labelVariant="default"
            className="items-center"
          />
        ))}
        <FieldDescription className="-mt-2">
          需 worker 配置摘要模型（KNOWLEDGE_SUMMARY_MODEL）后生效。
        </FieldDescription>
        <div className="flex flex-col gap-3 border-t border-line pt-4">
          <RhfSwitch
            {...sp}
            name="imageEnabled"
            id="knowledge-settings-image-enabled"
            label="图片处理"
          />
          <Collapsible
            open={imageEnabled}
            onOpenChange={(next) => !next && setValue('imageVectorEnabled', false)}
            className="empty:hidden"
          >
            <CollapsibleContent animated>
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                <RhfInput
                  {...fp2}
                  name="imageModel"
                  id="knowledge-settings-image-model"
                  label="视觉模型"
                  required
                  inputClassName="font-mono"
                  placeholder="网关支持的模型 ID"
                />
                <RhfSwitch
                  {...sp}
                  name="ocrEnabled"
                  id="knowledge-settings-image-ocr"
                  label="OCR"
                />
                <RhfSwitch
                  {...sp}
                  name="captionEnabled"
                  id="knowledge-settings-image-caption"
                  label="图片描述"
                />
                <RhfInput
                  {...fp}
                  name="descriptionLanguage"
                  id="knowledge-settings-image-language"
                  label="描述语言"
                />
                <RhfTextarea
                  {...fp2}
                  name="customInstructions"
                  id="knowledge-settings-image-instructions"
                  label="自定义指令"
                  rows={2}
                />
                <RhfSwitch
                  {...sp}
                  name="imageVectorEnabled"
                  id="knowledge-settings-image-vector"
                  label="图片向量"
                  disabled={imgVecDisabled}
                />
                <RhfInput
                  {...fp}
                  name="imageVectorMinScore"
                  id="knowledge-settings-image-min-score"
                  label="向量最低分"
                  disabled={imgVecDisabled}
                />
                {imageVectorsBlocked ? (
                  <FieldDescription className="sm:col-span-2">
                    所选 embedding profile 不支持图片向量；需要 Cohere embed-v4.0，并在模型 profile
                    里开启图片输入。
                  </FieldDescription>
                ) : null}
              </FieldGroup>
            </CollapsibleContent>
          </Collapsible>
        </div>
        <FieldDescription>
          分块参数只影响之后重新解析的文档；已有内容需要重建索引后才会改用新设置。
        </FieldDescription>
        {canExecute ? (
          <div className="flex flex-col gap-2 border-t border-line pt-4">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium">重建全部索引</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending || formState.isDirty}
                aria-busy={rebuild.isPending}
                onClick={() => rebuildConfirm.ask(true)}
              >
                {rebuild.isPending ? '重建中…' : '重建全部索引'}
              </Button>
            </div>
            <FieldDescription>
              逐文档从原件生成并切换新版本，人工分块修改与未发布的草稿都不会带入；失败文档保留原版本，已成功的文档不会回滚。
              {formState.isDirty ? '有未保存的设置，保存后才能重建。' : null}
            </FieldDescription>
          </div>
        ) : null}
      </KbFormDialog>
      <ActionConfirm
        state={rebuildConfirm}
        title="重建全部索引"
        description="逐文档从原件生成并切换新版本，人工分块修改与未发布的草稿都不会带入；失败文档保留原版本，已成功的文档不会回滚。"
        confirmLabel="确认重建"
        tone="default"
      />
    </>
  );
}
