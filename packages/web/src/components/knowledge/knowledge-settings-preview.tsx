import type { KnowledgeBaseSettings } from '@agentport/shared';
import { useState } from 'react';
import { usePreviewKnowledgeChunks } from '../../lib/queries.js';
import { FormField } from '../form-fields.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../motion-collapsible.js';
import { ErrorState, LoadingState } from '../states.js';
import { Button } from '../ui/button.js';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Switch } from '../ui/switch.js';
import { Textarea } from '../ui/textarea.js';

const PREVIEW_SAMPLE = `# 发布流程

上线前需要完成以下检查，确认无误后再通知值班同学执行发布。

## 上线检查

- 确认变更单已审批通过
- 回滚方案已同步给值班
- 监控与告警在看板上可见

## 值班分工

| 角色 | 职责 | 时间 |
| --- | --- | --- |
| 发布负责人 | 执行发布与回滚 | 20:00 |
| 观察员 | 跟踪错误率与延迟 | 20:10 |
| 记录员 | 记录关键时间点 | 全程 |

发布完成后观察 30 分钟，错误率与延迟回到基线视为发布成功；出现异常时按回滚方案处理，并在处理记录里补齐原因。`;

export function ChunkPreviewCollapsible({
  baseId,
  chunkTokens,
  chunkOverlap,
  onValidate,
}: {
  baseId: string;
  chunkTokens: number | null;
  chunkOverlap: number | null;
  onValidate: () => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [sample, setSample] = useState(PREVIEW_SAMPLE);
  const preview = usePreviewKnowledgeChunks(baseId);
  const previewResult = preview.isError ? null : (preview.data ?? null);

  const runPreview = () => {
    if (!onValidate() || chunkTokens === null || chunkOverlap === null) return;
    preview.mutate({ sample, chunkTokens, chunkOverlap });
  };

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
              onClick={runPreview}
            >
              {preview.isPending ? '预览中…' : '预览'}
            </Button>
          </div>
          {preview.isPending ? <LoadingState rows={2} /> : null}
          {preview.isError ? (
            <ErrorState title="分块预览没有生成" error={preview.error} onRetry={runPreview} />
          ) : null}
          {previewResult ? (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-muted-foreground">
                {previewResult.stats.count} 块 · 平均 {previewResult.stats.avgChars} 字符 · 最小{' '}
                {previewResult.stats.minChars} · 最大 {previewResult.stats.maxChars}
              </p>
              <ul className="flex flex-col gap-2">
                {previewResult.chunks.map((chunk) => (
                  <li
                    key={chunk.index}
                    className="flex flex-col gap-1 rounded-item border border-line p-3"
                  >
                    <div className="flex items-baseline justify-between gap-3">
                      <p className="min-w-0 truncate text-sm font-medium">
                        第 {chunk.index + 1} 块
                        {chunk.heading ? (
                          <span className="ml-2 text-xs font-normal text-muted-foreground">
                            {chunk.heading}
                          </span>
                        ) : null}
                      </p>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {chunk.length} 字符
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                      {chunk.content.length > 200
                        ? `${chunk.content.slice(0, 200)}…`
                        : chunk.content}
                    </p>
                  </li>
                ))}
              </ul>
              {previewResult.truncated ? (
                <p className="text-xs text-muted-foreground">仅显示前 50 块</p>
              ) : null}
            </div>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function ImageProcessingFields({
  image,
  imageVectorMinScore,
  imageVectorsBlocked,
  pending,
  errors,
  onPatchImage,
  onMinScoreChange,
}: {
  image: KnowledgeBaseSettings['imageProcessing'];
  imageVectorMinScore: string;
  imageVectorsBlocked: boolean;
  pending: boolean;
  errors: {
    imageModel?: string | undefined;
    imageAction?: string | undefined;
    imageVector?: string | undefined;
    imageVectorMinScore?: string | undefined;
  };
  onPatchImage: (next: Partial<KnowledgeBaseSettings['imageProcessing']>) => void;
  onMinScoreChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-4">
      <div className="flex items-center gap-2">
        <Switch
          id="knowledge-settings-image-enabled"
          checked={image.enabled}
          disabled={pending}
          aria-label="图片处理"
          onCheckedChange={(checked) =>
            onPatchImage({ enabled: checked, ...(checked ? {} : { imageVectorEnabled: false }) })
          }
        />
        <FieldLabel htmlFor="knowledge-settings-image-enabled">图片处理</FieldLabel>
      </div>
      <Collapsible open={image.enabled} className="empty:hidden">
        <CollapsibleContent animated>
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <FormField
              label="视觉模型"
              htmlFor="knowledge-settings-image-model"
              required
              error={errors.imageModel}
              className="gap-1.5 sm:col-span-2"
            >
              <Input
                id="knowledge-settings-image-model"
                value={image.model ?? ''}
                disabled={pending}
                className="font-mono"
                placeholder="网关支持的模型 ID"
                aria-invalid={Boolean(errors.imageModel)}
                onChange={(e) => onPatchImage({ model: e.target.value || null })}
              />
            </FormField>
            {(
              [
                ['knowledge-settings-image-ocr', 'ocrEnabled', 'OCR'],
                ['knowledge-settings-image-caption', 'captionEnabled', '图片描述'],
              ] as const
            ).map(([id, key, label]) => (
              <Field key={key} orientation="horizontal" className="items-center gap-2">
                <Switch
                  id={id}
                  checked={image[key]}
                  disabled={pending}
                  aria-label={label}
                  aria-invalid={Boolean(errors.imageAction)}
                  aria-describedby={
                    errors.imageAction ? 'knowledge-settings-image-action-error' : undefined
                  }
                  onCheckedChange={(checked) => onPatchImage({ [key]: checked })}
                />
                <FieldLabel htmlFor={id}>{label}</FieldLabel>
              </Field>
            ))}
            <FieldError id="knowledge-settings-image-action-error" className="sm:col-span-2">
              {errors.imageAction}
            </FieldError>
            <FormField
              label="描述语言"
              htmlFor="knowledge-settings-image-language"
              className="gap-1.5"
            >
              <Input
                id="knowledge-settings-image-language"
                value={image.descriptionLanguage}
                disabled={pending}
                maxLength={35}
                onChange={(e) => onPatchImage({ descriptionLanguage: e.target.value })}
              />
            </FormField>
            <FormField
              label="自定义指令"
              htmlFor="knowledge-settings-image-instructions"
              className="gap-1.5 sm:col-span-2"
            >
              <Textarea
                id="knowledge-settings-image-instructions"
                value={image.customInstructions}
                disabled={pending}
                maxLength={2000}
                rows={2}
                onChange={(e) => onPatchImage({ customInstructions: e.target.value })}
              />
            </FormField>
            <Field orientation="horizontal" className="items-center gap-2">
              <Switch
                id="knowledge-settings-image-vector"
                checked={image.imageVectorEnabled}
                disabled={pending || (imageVectorsBlocked && !image.imageVectorEnabled)}
                aria-label="图片向量"
                aria-invalid={Boolean(errors.imageVector)}
                aria-describedby={
                  errors.imageVector ? 'knowledge-settings-image-vector-error' : undefined
                }
                onCheckedChange={(checked) => onPatchImage({ imageVectorEnabled: checked })}
              />
              <FieldLabel htmlFor="knowledge-settings-image-vector">图片向量</FieldLabel>
            </Field>
            <FormField
              label="向量最低分"
              htmlFor="knowledge-settings-image-min-score"
              error={errors.imageVectorMinScore}
              className="gap-1.5"
            >
              <Input
                id="knowledge-settings-image-min-score"
                inputMode="decimal"
                value={imageVectorMinScore}
                disabled={pending || (imageVectorsBlocked && !image.imageVectorEnabled)}
                aria-invalid={Boolean(errors.imageVectorMinScore)}
                onChange={(e) => onMinScoreChange(e.target.value)}
              />
            </FormField>
            <FieldError id="knowledge-settings-image-vector-error" className="sm:col-span-2">
              {errors.imageVector}
            </FieldError>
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
  );
}
