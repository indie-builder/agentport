import {
  type KnowledgeBase,
  type KnowledgeBaseSettings,
  knowledgeImageProcessingSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { can } from '../../lib/access.js';
import {
  meQuery,
  useKnowledgeModelProfileSelections,
  useRebuildKnowledgeBase,
  useUpdateKnowledgeBase,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { FormDialog, FormField, NumberField, SelectInput } from '../form-fields.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../ui/field.js';
import { ChunkPreviewCollapsible, ImageProcessingFields } from './knowledge-settings-preview.js';

function chunkSettingErrors(
  chunkTokens: number | null,
  chunkOverlap: number | null,
): { chunkTokens?: string; chunkOverlap?: string } {
  const next: { chunkTokens?: string; chunkOverlap?: string } = {};
  if (
    chunkTokens === null ||
    !Number.isInteger(chunkTokens) ||
    chunkTokens < 200 ||
    chunkTokens > 4000
  ) {
    next.chunkTokens = '分块长度需为 200–4000 的整数';
  }
  const bound = chunkTokens !== null && Number.isInteger(chunkTokens) ? chunkTokens : 200;
  if (
    chunkOverlap === null ||
    !Number.isInteger(chunkOverlap) ||
    chunkOverlap < 0 ||
    chunkOverlap >= bound
  ) {
    next.chunkOverlap = '分块重叠需为 0 到小于分块长度的整数';
  }
  return next;
}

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
  const finishRef = useRef<() => void>(onClose);
  const [settings, setSettings] = useState<KnowledgeBaseSettings>(() => ({
    ...base.settings,
    imageProcessing: base.settings.imageProcessing ?? knowledgeImageProcessingSchema.parse({}),
  }));
  const [embeddingProfileId, setEmbeddingProfileId] = useState(base.embeddingProfileId);
  const [rerankProfileId, setRerankProfileId] = useState(base.rerankProfileId ?? 'none');
  const [asrProfileId, setAsrProfileId] = useState(base.asrProfileId ?? 'none');
  const [chunkTokens, setChunkTokens] = useState<number | null>(base.settings.chunkTokens);
  const [chunkOverlap, setChunkOverlap] = useState<number | null>(base.settings.chunkOverlap);
  const [imageVectorMinScore, setImageVectorMinScore] = useState(
    String(settings.imageProcessing.imageVectorMinScore),
  );
  const [errors, setErrors] = useState<{
    chunkTokens?: string | undefined;
    chunkOverlap?: string | undefined;
    imageModel?: string | undefined;
    imageAction?: string | undefined;
    imageVector?: string | undefined;
    imageVectorMinScore?: string | undefined;
  }>({});
  const [confirming, setConfirming] = useState(false);
  const pending = update.isPending || rebuild.isPending;
  const sig = JSON.stringify({
    settings,
    embeddingProfileId,
    rerankProfileId,
    asrProfileId,
    chunkTokens,
    chunkOverlap,
    imageVectorMinScore,
  });
  const initialSig = useRef(sig);
  const dirty = sig !== initialSig.current;

  const profileFor = (kind: 'embedding' | 'rerank' | 'asr', currentId: string | null) =>
    (profiles.data ?? []).filter((p) => p.kind === kind && (p.enabled || p.id === currentId));
  const embedding = profileFor('embedding', base.embeddingProfileId);
  const rerank = profileFor('rerank', base.rerankProfileId);
  const asr = profileFor('asr', base.asrProfileId);
  const selectedEmbedding = (profiles.data ?? []).find(
    (p) => p.kind === 'embedding' && p.id === embeddingProfileId,
  );
  const imageVectorsBlocked =
    profiles.isSuccess && selectedEmbedding?.supportsImageVectors !== true;
  const image = settings.imageProcessing;
  const patchImage = (next: Partial<KnowledgeBaseSettings['imageProcessing']>) =>
    setSettings({ ...settings, imageProcessing: { ...image, ...next } });

  const save = () => {
    const model = image.model?.trim() || null;
    const nextErrors: typeof errors = chunkSettingErrors(chunkTokens, chunkOverlap);
    if (image.enabled && model === null) nextErrors.imageModel = '请填写视觉模型 ID';
    if (image.enabled && !image.ocrEnabled && !image.captionEnabled) {
      nextErrors.imageAction = 'OCR 与图片描述至少开启一个';
    }
    if (image.imageVectorEnabled && (!image.enabled || imageVectorsBlocked)) {
      nextErrors.imageVector =
        image.enabled && imageVectorsBlocked
          ? '所选 embedding profile 不支持图片向量，请关闭「图片向量」后再保存'
          : '图片向量需要 Cohere embed-v4.0，并在 profile 里开启图片输入';
    }
    const minScore = Number(imageVectorMinScore);
    if (image.imageVectorEnabled && (!Number.isFinite(minScore) || minScore < -1 || minScore > 1)) {
      nextErrors.imageVectorMinScore = '向量最低分需为 -1 到 1 之间的数字';
    }
    setErrors(nextErrors);
    if (Object.values(nextErrors).some(Boolean) || chunkTokens === null || chunkOverlap === null)
      return;
    update.mutate(
      {
        baseId: base.id,
        patch: {
          ...(embeddingProfileId === base.embeddingProfileId ? {} : { embeddingProfileId }),
          rerankProfileId: rerankProfileId === 'none' ? null : rerankProfileId,
          asrProfileId: asrProfileId === 'none' ? null : asrProfileId,
          settings: {
            ...settings,
            chunkTokens,
            chunkOverlap,
            imageProcessing: {
              ...image,
              enabled: image.enabled,
              model: image.enabled ? model : null,
              imageVectorEnabled: image.enabled && image.imageVectorEnabled,
              imageVectorMinScore: minScore,
            },
          },
        },
      },
      {
        onSuccess: () => {
          toastSuccess('知识库设置已保存');
          finishRef.current();
        },
        onError: toastError,
      },
    );
  };

  return (
    <>
      <FormDialog
        onClose={onClose}
        title="知识库设置"
        size="md"
        finalFocus={finalFocus}
        isDirty={dirty}
        isSubmitting={pending}
        submitLabel="保存设置"
        submittingLabel="保存中…"
        onSubmit={save}
        confirmDiscard={{ draft: '知识库设置草稿会丢失。' }}
      >
        {(controls) => {
          finishRef.current = controls.finish;
          return (
            <>
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                <FormField
                  label="Embedding"
                  htmlFor="knowledge-settings-embedding"
                  required
                  description={
                    embeddingProfileId !== base.embeddingProfileId
                      ? '保存后立即切换检索模型；已有文档需重建后恢复向量检索。'
                      : undefined
                  }
                  className="gap-1.5 sm:col-span-2"
                >
                  <SelectInput
                    id="knowledge-settings-embedding"
                    value={embeddingProfileId}
                    disabled={pending || profiles.isPending || embedding.length === 0}
                    onValueChange={setEmbeddingProfileId}
                    options={embedding.map((p) => ({ value: p.id, label: p.name }))}
                  />
                </FormField>
                <FormField
                  label="重排"
                  htmlFor="knowledge-settings-rerank"
                  className="gap-1.5 sm:col-span-2"
                >
                  <SelectInput
                    id="knowledge-settings-rerank"
                    value={rerankProfileId}
                    disabled={pending || profiles.isPending}
                    onValueChange={setRerankProfileId}
                    options={[
                      { value: 'none', label: '不启用' },
                      ...rerank.map((p) => ({ value: p.id, label: p.name })),
                    ]}
                  />
                </FormField>
                <FormField
                  label="分块长度（字符）"
                  htmlFor="knowledge-settings-chunk-tokens"
                  required
                  error={errors.chunkTokens}
                  className="gap-1.5"
                >
                  <NumberField
                    id="knowledge-settings-chunk-tokens"
                    value={chunkTokens}
                    min={200}
                    max={4000}
                    step={50}
                    disabled={pending}
                    inputMode="numeric"
                    aria-invalid={Boolean(errors.chunkTokens)}
                    onValueChange={setChunkTokens}
                  />
                </FormField>
                <FormField
                  label="分块重叠（字符）"
                  htmlFor="knowledge-settings-chunk-overlap"
                  required
                  error={errors.chunkOverlap}
                  className="gap-1.5"
                >
                  <NumberField
                    id="knowledge-settings-chunk-overlap"
                    value={chunkOverlap}
                    min={0}
                    step={20}
                    disabled={pending}
                    inputMode="numeric"
                    aria-invalid={Boolean(errors.chunkOverlap)}
                    onValueChange={setChunkOverlap}
                  />
                </FormField>
                <div className="sm:col-span-2">
                  <ChunkPreviewCollapsible
                    baseId={base.id}
                    chunkTokens={chunkTokens}
                    chunkOverlap={chunkOverlap}
                    onValidate={() => {
                      const issues = chunkSettingErrors(chunkTokens, chunkOverlap);
                      setErrors((prev) => ({
                        ...prev,
                        chunkTokens: issues.chunkTokens,
                        chunkOverlap: issues.chunkOverlap,
                      }));
                      return !issues.chunkTokens && !issues.chunkOverlap;
                    }}
                  />
                </div>
                <FormField
                  label="音频转录"
                  htmlFor="knowledge-settings-asr"
                  className="gap-1.5 sm:col-span-2"
                >
                  <SelectInput
                    id="knowledge-settings-asr"
                    value={asrProfileId}
                    disabled={pending || profiles.isPending}
                    onValueChange={setAsrProfileId}
                    options={[
                      { value: 'none', label: '不启用' },
                      ...asr.map((p) => ({
                        value: p.id,
                        label: p.enabled ? p.name : `${p.name}（已停用）`,
                        disabled: !p.enabled,
                      })),
                    ]}
                  />
                </FormField>
                {profiles.isError ? (
                  <div className="flex items-center gap-2 sm:col-span-2">
                    <FieldError>模型 profile 没有加载出来</FieldError>
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      onClick={() => void profiles.refetch()}
                    >
                      重试
                    </Button>
                  </div>
                ) : null}
              </FieldGroup>
              {(
                [
                  ['knowledge-settings-wiki-auto', 'wikiAutoUpdate', '文档更新后自动刷新 Wiki'],
                  ['knowledge-settings-auto-summary', 'autoSummary', '摄取后自动生成摘要'],
                  ['knowledge-settings-auto-tag', 'autoTag', '摄取后自动生成标签'],
                ] as const
              ).map(([id, key, label]) => (
                <Field key={key} orientation="horizontal" className="items-center gap-2">
                  <Checkbox
                    id={id}
                    checked={Boolean(settings[key])}
                    disabled={pending}
                    onCheckedChange={(checked) => setSettings({ ...settings, [key]: checked })}
                  />
                  <FieldLabel htmlFor={id}>{label}</FieldLabel>
                </Field>
              ))}
              <FieldDescription className="-mt-2">
                需 worker 配置摘要模型（KNOWLEDGE_SUMMARY_MODEL）后生效。
              </FieldDescription>
              <ImageProcessingFields
                image={image}
                imageVectorMinScore={imageVectorMinScore}
                imageVectorsBlocked={imageVectorsBlocked}
                pending={pending}
                errors={errors}
                onPatchImage={patchImage}
                onMinScoreChange={setImageVectorMinScore}
              />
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
                      disabled={pending || dirty}
                      aria-busy={rebuild.isPending}
                      onClick={() => setConfirming(true)}
                    >
                      {rebuild.isPending ? '重建中…' : '重建全部索引'}
                    </Button>
                  </div>
                  <FieldDescription>
                    逐文档从原件生成并切换新版本，人工分块修改与未发布的草稿都不会带入；失败文档保留原版本，已成功的文档不会回滚。
                    {dirty ? '有未保存的设置，保存后才能重建。' : null}
                  </FieldDescription>
                </div>
              ) : null}
            </>
          );
        }}
      </FormDialog>
      {confirming ? (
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
      ) : null}
    </>
  );
}
