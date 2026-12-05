import type { KnowledgeBase, KnowledgeBaseSettings } from '@agentport/shared';
import {
  knowledgeBaseInputSchema,
  knowledgeImageProcessingSchema,
  slugSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { can } from '../../lib/access.js';
import { withFieldMessages } from '../../lib/form.js';
import {
  meQuery,
  useDuplicateKnowledgeBase,
  useKnowledgeModelProfileSelections,
  usePreviewKnowledgeChunks,
  useRebuildKnowledgeBase,
  useUpdateKnowledgeBase,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { FormDialog, FormField, TextareaField } from '../form-dialog.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../motion-collapsible.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Switch } from '../ui/switch.js';
import { Textarea } from '../ui/textarea.js';
import { DialogActions, LField, ModalDialog, QueryView, SimpleSelect } from './knowledge-shared.js';

const DESC_MAX = 500;
const NAME_MAX = 120;
const SLUG_MAX = 64;
const SLUG_MSG =
  slugSchema.safeParse('-').error?.issues[0]?.message ?? '仅允许小写字母、数字、- 和 _';
const baseInfoSchema = z.object({
  name: withFieldMessages(z.string().trim(), knowledgeBaseInputSchema.shape.name, {
    tooSmall: '不能为空，请填写后再保存',
    tooBig: '最多 120 个字符',
  }),
  description: withFieldMessages(z.string(), knowledgeBaseInputSchema.shape.description.unwrap(), {
    tooBig: `最多 ${DESC_MAX} 个字符`,
  }),
});
const duplicateSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, '不能为空，请填写后再保存')
    .max(NAME_MAX, `最多 ${NAME_MAX} 个字符`),
  slug: z
    .string()
    .trim()
    .refine((v) => v === '' || slugSchema.safeParse(v).success, SLUG_MSG),
  description: z.string().max(DESC_MAX, `最多 ${DESC_MAX} 个字符`),
});

export function BaseInfoDialog({
  base,
  onClose,
  finalFocus,
}: {
  base: KnowledgeBase;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const update = useUpdateKnowledgeBase();
  return (
    <FormDialog
      title="编辑信息"
      onClose={onClose}
      finalFocus={finalFocus}
      schema={baseInfoSchema}
      defaultValues={{ name: base.name, description: base.description }}
      draft="知识库信息草稿会丢失。"
      onSubmit={async (v) => {
        await update.mutateAsync({
          baseId: base.id,
          patch: { name: v.name, description: v.description },
        });
        toastSuccess('已保存知识库信息');
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField control={form.control} name="name" label="名称" required disabled={pending} />
          <TextareaField
            control={form.control}
            name="description"
            label="描述"
            rows={3}
            disabled={pending}
            description={
              <span className="block text-right tabular-nums">
                {form.watch('description').length}/{DESC_MAX}
              </span>
            }
          />
        </>
      )}
    </FormDialog>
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
  const duplicate = useDuplicateKnowledgeBase();
  return (
    <FormDialog
      title="复制知识库"
      onClose={onClose}
      finalFocus={finalFocus}
      schema={duplicateSchema}
      defaultValues={{
        name: `${base.name.slice(0, NAME_MAX - 3)} 副本`,
        slug: '',
        description: base.description,
      }}
      draft="复制草稿会丢失。"
      submitLabel="复制"
      pendingLabel="复制中…"
      onSubmit={async (v) => {
        const created = await duplicate.mutateAsync({
          baseId: base.id,
          body: { name: v.name, description: v.description, ...(v.slug ? { slug: v.slug } : {}) },
        });
        toastSuccess(`已复制为「${created.name}」`);
        onDuplicated(created.id);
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
            placeholder={`${base.slug.slice(0, SLUG_MAX - 5)}-copy`}
            description="留空自动生成（-copy、-2…）"
          />
          <TextareaField
            control={form.control}
            name="description"
            label="描述"
            rows={3}
            disabled={pending}
            description={
              <span className="block text-right tabular-nums">
                {form.watch('description').length}/{DESC_MAX}
              </span>
            }
          />
        </>
      )}
    </FormDialog>
  );
}

const PREVIEW_SAMPLE =
  '# 发布流程\n\n上线前需要完成以下检查，确认无误后再通知值班同学执行发布。\n\n## 上线检查\n\n- 确认变更单已审批通过\n- 回滚方案已同步给值班\n- 监控与告警在看板上可见\n\n## 值班分工\n\n| 角色 | 职责 | 时间 |\n| --- | --- | --- |\n| 发布负责人 | 执行发布与回滚 | 20:00 |\n| 观察员 | 跟踪错误率与延迟 | 20:10 |\n| 记录员 | 记录关键时间点 | 全程 |\n\n发布完成后观察 30 分钟，错误率与延迟回到基线视为发布成功；出现异常时按回滚方案处理，并在处理记录里补齐原因。';

function chunkErrs(tokensStr: string, overlapStr: string) {
  const e: Record<string, string | undefined> = {};
  const t = Number(tokensStr);
  const o = Number(overlapStr);
  if (!Number.isInteger(t) || t < 200 || t > 4000) e.chunkTokens = '分块长度需为 200–4000 的整数';
  if (!Number.isInteger(o) || o < 0 || o >= (Number.isInteger(t) ? t : 200))
    e.chunkOverlap = '分块重叠需为 0 到小于分块长度的整数';
  return e;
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
  const [settings, setSettings] = useState<KnowledgeBaseSettings>(() => ({
    ...base.settings,
    imageProcessing: base.settings.imageProcessing ?? knowledgeImageProcessingSchema.parse({}),
  }));
  const [embId, setEmbId] = useState(base.embeddingProfileId);
  const [rerankId, setRerankId] = useState(base.rerankProfileId ?? 'none');
  const [asrId, setAsrId] = useState(base.asrProfileId ?? 'none');
  const [chunkTokens, setChunkTokens] = useState(String(base.settings.chunkTokens));
  const [chunkOverlap, setChunkOverlap] = useState(String(base.settings.chunkOverlap));
  const [minScoreStr, setMinScoreStr] = useState(
    String(settings.imageProcessing.imageVectorMinScore),
  );
  const [previewOpen, setPreviewOpen] = useState(false);
  const [sample, setSample] = useState(PREVIEW_SAMPLE);
  const preview = usePreviewKnowledgeChunks(base.id);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [confirming, setConfirming] = useState(false);
  const pending = update.isPending || rebuild.isPending;
  const sig = JSON.stringify({
    settings,
    embId,
    rerankId,
    asrId,
    chunkTokens,
    chunkOverlap,
    minScoreStr,
  });
  const initSig = useRef(sig);
  const dirty = sig !== initSig.current;

  const list = profiles.data ?? [];
  const optsOf = (kind: 'embedding' | 'rerank' | 'asr', current: string | null) => {
    const rows = list
      .filter((p) => p.kind === kind && (p.enabled || p.id === current))
      .map((p) => ({
        value: p.id,
        label: kind === 'asr' && !p.enabled ? `${p.name}（已停用）` : p.name,
        disabled: kind === 'asr' ? !p.enabled : undefined,
      }));
    return kind === 'embedding' ? rows : [{ value: 'none', label: '不启用' }, ...rows];
  };
  const embOpts = optsOf('embedding', base.embeddingProfileId);
  const imgVecBlocked =
    profiles.isSuccess &&
    list.find((p) => p.kind === 'embedding' && p.id === embId)?.supportsImageVectors !== true;
  const img = settings.imageProcessing;
  const patchImg = (p: Partial<KnowledgeBaseSettings['imageProcessing']>) =>
    setSettings({ ...settings, imageProcessing: { ...img, ...p } });

  const runPreview = () => {
    const ce = chunkErrs(chunkTokens, chunkOverlap);
    setErrors((prev) => ({ ...prev, chunkTokens: ce.chunkTokens, chunkOverlap: ce.chunkOverlap }));
    if (!ce.chunkTokens && !ce.chunkOverlap)
      preview.mutate({
        sample,
        chunkTokens: Number(chunkTokens),
        chunkOverlap: Number(chunkOverlap),
      });
  };

  return (
    <>
      <ModalDialog
        title="知识库设置"
        pending={pending}
        dirty={dirty}
        draft="知识库设置草稿会丢失。"
        finalFocus={finalFocus}
        onClose={onClose}
      >
        {({ close, finish }) => (
          <>
            <form
              className="flex flex-col gap-4"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                const model = img.model?.trim() || null;
                const next = chunkErrs(chunkTokens, chunkOverlap);
                if (img.enabled && !model) next.imageModel = '请填写视觉模型 ID';
                if (img.enabled && !img.ocrEnabled && !img.captionEnabled)
                  next.imageAction = 'OCR 与图片描述至少开启一个';
                if (img.imageVectorEnabled && (!img.enabled || imgVecBlocked))
                  next.imageVector =
                    img.enabled && imgVecBlocked
                      ? '所选 embedding profile 不支持图片向量，请关闭「图片向量」后再保存'
                      : '图片向量需要 Cohere embed-v4.0，并在 profile 里开启图片输入';
                const ms = Number(minScoreStr);
                if (img.imageVectorEnabled && (!Number.isFinite(ms) || ms < -1 || ms > 1))
                  next.imageVectorMinScore = '向量最低分需为 -1 到 1 之间的数字';
                setErrors(next);
                if (Object.values(next).some(Boolean)) return;
                update.mutate(
                  {
                    baseId: base.id,
                    patch: {
                      ...(embId !== base.embeddingProfileId ? { embeddingProfileId: embId } : {}),
                      rerankProfileId: rerankId === 'none' ? null : rerankId,
                      asrProfileId: asrId === 'none' ? null : asrId,
                      settings: {
                        ...settings,
                        chunkTokens: Number(chunkTokens),
                        chunkOverlap: Number(chunkOverlap),
                        imageProcessing: {
                          ...img,
                          model: img.enabled ? model : null,
                          imageVectorEnabled: img.enabled && img.imageVectorEnabled,
                          imageVectorMinScore: ms,
                        },
                      },
                    },
                  },
                  {
                    onSuccess: () => {
                      toastSuccess('知识库设置已保存');
                      finish();
                    },
                    onError: toastError,
                  },
                );
              }}
            >
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                <LField
                  id="ks-emb"
                  label="Embedding"
                  req
                  className="sm:col-span-2"
                  desc={
                    embId !== base.embeddingProfileId
                      ? '保存后立即切换检索模型；已有文档需重建后恢复向量检索。'
                      : undefined
                  }
                >
                  <SimpleSelect
                    id="ks-emb"
                    value={embId}
                    options={embOpts}
                    onValueChange={setEmbId}
                    disabled={pending || profiles.isPending || !embOpts.length}
                  />
                </LField>
                <LField id="ks-rerank" label="重排" className="sm:col-span-2">
                  <SimpleSelect
                    id="ks-rerank"
                    value={rerankId}
                    options={optsOf('rerank', base.rerankProfileId)}
                    onValueChange={setRerankId}
                    disabled={pending || profiles.isPending}
                  />
                </LField>
                <LField id="ks-tokens" label="分块长度（字符）" req err={errors.chunkTokens}>
                  <Input
                    id="ks-tokens"
                    inputMode="numeric"
                    value={chunkTokens}
                    disabled={pending}
                    aria-invalid={Boolean(errors.chunkTokens)}
                    onChange={(e) => setChunkTokens(e.target.value)}
                  />
                </LField>
                <LField id="ks-overlap" label="分块重叠（字符）" req err={errors.chunkOverlap}>
                  <Input
                    id="ks-overlap"
                    inputMode="numeric"
                    value={chunkOverlap}
                    disabled={pending}
                    aria-invalid={Boolean(errors.chunkOverlap)}
                    onChange={(e) => setChunkOverlap(e.target.value)}
                  />
                </LField>
                <Field className="gap-1.5 sm:col-span-2">
                  <Collapsible open={previewOpen} onOpenChange={setPreviewOpen}>
                    <CollapsibleTrigger className="w-fit text-sm font-medium text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      分块预览
                    </CollapsibleTrigger>
                    <CollapsibleContent animated>
                      <div className="flex flex-col gap-3 pt-2">
                        <LField id="ks-sample" label="示例文本">
                          <Textarea
                            id="ks-sample"
                            value={sample}
                            rows={8}
                            maxLength={20000}
                            disabled={preview.isPending}
                            onChange={(e) => setSample(e.target.value)}
                          />
                        </LField>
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
                        <QueryView
                          pending={preview.isPending}
                          error={preview.isError ? preview.error : null}
                          errorTitle="分块预览没有生成"
                          onRetry={runPreview}
                          rows={2}
                        >
                          {preview.data && (
                            <div className="flex flex-col gap-2">
                              <p className="text-xs text-muted-foreground">
                                {preview.data.stats.count} 块 · 平均 {preview.data.stats.avgChars}{' '}
                                字符 · 最小 {preview.data.stats.minChars} · 最大{' '}
                                {preview.data.stats.maxChars}
                              </p>
                              <ul className="flex flex-col gap-2">
                                {preview.data.chunks.map((c) => (
                                  <li
                                    key={c.index}
                                    className="flex flex-col gap-1 rounded-item border border-line p-3"
                                  >
                                    <div className="flex items-baseline justify-between gap-3">
                                      <p className="min-w-0 truncate text-sm font-medium">
                                        第 {c.index + 1} 块
                                        {c.heading && (
                                          <span className="ml-2 text-xs font-normal text-muted-foreground">
                                            {c.heading}
                                          </span>
                                        )}
                                      </p>
                                      <span className="shrink-0 text-xs text-muted-foreground">
                                        {c.length} 字符
                                      </span>
                                    </div>
                                    <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                                      {c.content.length > 200
                                        ? `${c.content.slice(0, 200)}…`
                                        : c.content}
                                    </p>
                                  </li>
                                ))}
                              </ul>
                              {preview.data.truncated && (
                                <p className="text-xs text-muted-foreground">仅显示前 50 块</p>
                              )}
                            </div>
                          )}
                        </QueryView>
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                </Field>
                <LField id="ks-asr" label="音频转录" className="sm:col-span-2">
                  <SimpleSelect
                    id="ks-asr"
                    value={asrId}
                    options={optsOf('asr', base.asrProfileId)}
                    onValueChange={setAsrId}
                    disabled={pending || profiles.isPending}
                  />
                </LField>
                {profiles.isError && (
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
                )}
              </FieldGroup>
              {(
                [
                  ['ks-wiki', 'wikiAutoUpdate', '文档更新后自动刷新 Wiki'],
                  ['ks-sum', 'autoSummary', '摄取后自动生成摘要'],
                  ['ks-tag', 'autoTag', '摄取后自动生成标签'],
                ] as const
              ).map(([id, k, label]) => (
                <Field key={id} orientation="horizontal" className="items-center gap-2">
                  <Checkbox
                    id={id}
                    checked={Boolean(settings[k])}
                    disabled={pending}
                    onCheckedChange={(c) => setSettings({ ...settings, [k]: c })}
                  />
                  <FieldLabel htmlFor={id}>{label}</FieldLabel>
                </Field>
              ))}
              <FieldDescription className="-mt-2">
                需 worker 配置摘要模型（KNOWLEDGE_SUMMARY_MODEL）后生效。
              </FieldDescription>
              <div className="flex flex-col gap-3 border-t border-line pt-4">
                <div className="flex items-center gap-2">
                  <Switch
                    id="ks-img-en"
                    checked={img.enabled}
                    disabled={pending}
                    aria-label="图片处理"
                    onCheckedChange={(c) =>
                      patchImg({ enabled: c, ...(c ? {} : { imageVectorEnabled: false }) })
                    }
                  />
                  <FieldLabel htmlFor="ks-img-en">图片处理</FieldLabel>
                </div>
                <Collapsible open={img.enabled} className="empty:hidden">
                  <CollapsibleContent animated>
                    <FieldGroup className="grid gap-3 sm:grid-cols-2">
                      <LField
                        id="ks-img-model"
                        label="视觉模型"
                        req
                        err={errors.imageModel}
                        className="sm:col-span-2"
                      >
                        <Input
                          id="ks-img-model"
                          value={img.model ?? ''}
                          disabled={pending}
                          className="font-mono"
                          placeholder="网关支持的模型 ID"
                          aria-invalid={Boolean(errors.imageModel)}
                          onChange={(e) => patchImg({ model: e.target.value || null })}
                        />
                      </LField>
                      {(
                        [
                          ['ks-ocr', 'ocrEnabled', 'OCR'],
                          ['ks-cap', 'captionEnabled', '图片描述'],
                        ] as const
                      ).map(([id, k, label]) => (
                        <Field key={id} orientation="horizontal" className="items-center gap-2">
                          <Switch
                            id={id}
                            checked={img[k]}
                            disabled={pending}
                            aria-label={label}
                            aria-invalid={Boolean(errors.imageAction)}
                            onCheckedChange={(c) => patchImg({ [k]: c })}
                          />
                          <FieldLabel htmlFor={id}>{label}</FieldLabel>
                        </Field>
                      ))}
                      <FieldError className="sm:col-span-2">{errors.imageAction}</FieldError>
                      <LField id="ks-img-lang" label="描述语言">
                        <Input
                          id="ks-img-lang"
                          value={img.descriptionLanguage}
                          disabled={pending}
                          maxLength={35}
                          onChange={(e) => patchImg({ descriptionLanguage: e.target.value })}
                        />
                      </LField>
                      <LField id="ks-img-inst" label="自定义指令" className="sm:col-span-2">
                        <Textarea
                          id="ks-img-inst"
                          value={img.customInstructions}
                          disabled={pending}
                          maxLength={2000}
                          rows={2}
                          onChange={(e) => patchImg({ customInstructions: e.target.value })}
                        />
                      </LField>
                      <Field orientation="horizontal" className="items-center gap-2">
                        <Switch
                          id="ks-img-vec"
                          checked={img.imageVectorEnabled}
                          disabled={pending || (imgVecBlocked && !img.imageVectorEnabled)}
                          aria-label="图片向量"
                          aria-invalid={Boolean(errors.imageVector)}
                          onCheckedChange={(c) => patchImg({ imageVectorEnabled: c })}
                        />
                        <FieldLabel htmlFor="ks-img-vec">图片向量</FieldLabel>
                      </Field>
                      <LField id="ks-img-min" label="向量最低分" err={errors.imageVectorMinScore}>
                        <Input
                          id="ks-img-min"
                          inputMode="decimal"
                          value={minScoreStr}
                          disabled={pending || (imgVecBlocked && !img.imageVectorEnabled)}
                          aria-invalid={Boolean(errors.imageVectorMinScore)}
                          onChange={(e) => setMinScoreStr(e.target.value)}
                        />
                      </LField>
                      <FieldError className="sm:col-span-2">{errors.imageVector}</FieldError>
                      {imgVecBlocked && (
                        <FieldDescription className="sm:col-span-2">
                          所选 embedding profile 不支持图片向量；需要 Cohere embed-v4.0，并在模型
                          profile 里开启图片输入。
                        </FieldDescription>
                      )}
                    </FieldGroup>
                  </CollapsibleContent>
                </Collapsible>
              </div>
              <FieldDescription>
                分块参数只影响之后重新解析的文档；已有内容需要重建索引后才会改用新设置。
              </FieldDescription>
              <DialogActions
                onCancel={close}
                pending={pending}
                submitLabel={update.isPending ? '保存中…' : '保存设置'}
              />
            </form>
            {canExecute && (
              <div className="mt-5 flex flex-col gap-2 border-t border-line pt-4">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm font-medium">重建全部索引</span>
                  <Button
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
        )}
      </ModalDialog>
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
