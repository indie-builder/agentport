import type { KnowledgeBase, KnowledgeChunkStrategy } from '@agentport/shared';
import { knowledgeBaseInputSchema, knowledgeImageProcessingSchema, slugSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, Cpu, Database, FileText, Image, RefreshCw, Scissors, Sparkles, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { z } from 'zod';

import { can } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { guardedOpenChange, useDialogClose, useTriggerFocus } from '../../lib/dialog-guard.js';
import { applyProblemToForm } from '../../lib/form.js';
import {
  meQuery,
  useDuplicateKnowledgeBase,
  useKnowledgeJobs,
  useKnowledgeModelProfileSelections,
  useModelProviders,
  useRebuildKnowledgeBase,
  useUpdateKnowledgeBase,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { SourcesTab } from '../../pages/knowledge/detail/sources-tab.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { DraftGuardDialogs, useDraftGuard } from '../draft-guard.js';
import { FormDialog, FormField } from '../form-dialog.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Field, FieldGroup, FieldLabel } from '../ui/field.js';
import { ChunkDebugDrawer, type ChunkDebugParams } from './chunk-debug-drawer.js';
import type { KnowledgeCaps } from './knowledge-common.js';
import {
  AutomationSettingsSection,
  buildSettingsDefaults,
  ChunkingSettingsSection,
  DescField,
  MaintenanceSettingsSection,
  makeSettingsSchema,
  MediaSettingsSection,
  ModelsSettingsSection,
  parseSeparatorsText,
  type SettingsValues,
} from './knowledge-settings-sections.js';

const NAME_MAX = 120;
const SLUG_MAX = 64;

export type KnowledgeSettingsSection =
  'basic' | 'models' | 'chunking' | 'media' | 'sources' | 'automation' | 'maintenance';

const NAV_ITEMS: ReadonlyArray<{
  id: KnowledgeSettingsSection;
  label: string;
  icon: typeof FileText;
  fields: readonly string[];
}> = [
  { id: 'basic', label: '基本信息', icon: FileText, fields: ['name', 'description'] },
  { id: 'models', label: '模型与检索', icon: Cpu, fields: ['embeddingProfileId', 'rerankProfileId'] },
  {
    id: 'chunking',
    label: '分块与解析',
    icon: Scissors,
    fields: [
      'chunkStrategy',
      'chunkTokens',
      'chunkOverlap',
      'chunkSeparatorsText',
      'parentChildEnabled',
      'parentChunkTokens',
    ],
  },
  {
    id: 'media',
    label: '图像与音频',
    icon: Image,
    fields: [
      'asrProfileId',
      'imgEnabled',
      'visionModel',
      'ocrEnabled',
      'captionEnabled',
      'descriptionLanguage',
      'customInstructions',
      'imageVectorEnabled',
      'imageVectorMinScore',
    ],
  },
  { id: 'sources', label: '数据源同步', icon: RefreshCw, fields: [] },
  {
    id: 'automation',
    label: '自动化与 Wiki',
    icon: Sparkles,
    fields: ['autoSummary', 'summaryModel', 'autoTag', 'autoQuestions', 'questionCount', 'wikiAutoUpdate'],
  },
  { id: 'maintenance', label: '索引维护', icon: Database, fields: [] },
];

const duplicateSchema = z.object({
  name: knowledgeBaseInputSchema.shape.name,
  description: knowledgeBaseInputSchema.shape.description.unwrap(),
  slug: z.union([z.literal(''), slugSchema]),
});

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

export function KnowledgeSettingsDialog({
  base,
  caps,
  initialSection = 'basic',
  sourceId,
  onSelectSource,
  onOpenDocument,
  onClose,
  finalFocus,
}: {
  base: KnowledgeBase;
  caps?: KnowledgeCaps | undefined;
  initialSection?: KnowledgeSettingsSection | undefined;
  sourceId?: string | undefined;
  onSelectSource?: ((id: string | undefined) => void) | undefined;
  onOpenDocument?: ((id: string) => void) | undefined;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const formId = useId();
  const dialog = useDialogClose(onClose);
  const update = useUpdateKnowledgeBase();
  const rebuild = useRebuildKnowledgeBase(base.id);
  const profiles = useKnowledgeModelProfileSelections();
  const jobs = useKnowledgeJobs(base.id);
  const me = useQuery(meQuery);

  const resolvedCaps: KnowledgeCaps = caps ?? {
    content: can(me.data, 'knowledge.content.manage'),
    sources: can(me.data, 'knowledge.sources.manage'),
    execute: can(me.data, 'knowledge.execute'),
    publish: can(me.data, 'knowledge.publish'),
    update: can(me.data, 'knowledge.update'),
    import: can(me.data, 'knowledge.import'),
    export: can(me.data, 'knowledge.export'),
  };
  const modelProviders = useModelProviders(can(me.data, 'models.read'));

  const [section, setSection] = useState<KnowledgeSettingsSection>(initialSection);
  const [localSourceId, setLocalSourceId] = useState<string | undefined>(sourceId);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [reindexPrompt, setReindexPrompt] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [debugParams, setDebugParams] = useState<ChunkDebugParams | null>(null);
  const debugFocus = useTriggerFocus();

  const activeSourceId = onSelectSource ? sourceId : localSourceId;
  const handleSelectSource = onSelectSource ?? setLocalSourceId;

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
  const form = useZodForm(schema, { defaultValues: buildSettingsDefaults(base) });
  const c = form.control;
  const errs = form.formState.errors;
  const pending = submitting || rebuild.isPending;
  const dirty = form.formState.isDirty;
  const guard = useDraftGuard(dirty, pending, dialog.close);
  const readOnly = pending || !resolvedCaps.update;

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
  const initImg = base.settings.imageProcessing ?? knowledgeImageProcessingSchema.parse({});
  const activeReindexJob = (jobs.data ?? []).find(
    (j) => j.type === 'reindex' && (j.status === 'queued' || j.status === 'running'),
  );

  const sectionHasError = (secId: KnowledgeSettingsSection) => {
    const item = NAV_ITEMS.find((n) => n.id === secId);
    return Boolean(item?.fields.some((f) => Boolean(errs[f as keyof SettingsValues])));
  };

  const openChunkDebugger = async (trigger: HTMLElement) => {
    debugFocus.capture(trigger);
    const ok = await form.trigger([
      'chunkStrategy',
      'chunkTokens',
      'chunkOverlap',
      'chunkSeparatorsText',
      'parentChunkTokens',
    ]);
    if (!ok) return;
    const v = form.getValues();
    setDebugParams({
      chunkStrategy: v.chunkStrategy as KnowledgeChunkStrategy,
      chunkTokens: Number(v.chunkTokens),
      chunkOverlap: Number(v.chunkOverlap),
      ...(v.chunkStrategy === 'recursive' ? { chunkSeparators: parseSeparatorsText(v.chunkSeparatorsText) } : {}),
      parentChildEnabled: v.parentChildEnabled,
      parentChunkTokens: Number(v.parentChunkTokens) || 1536,
    });
  };

  const submit = form.handleSubmit(
    async (v) => {
      if (pending || !resolvedCaps.update) return;
      setSubmitError(null);
      setSubmitting(true);
      try {
        const ms = Number(v.imageVectorMinScore);
        const resolvedVision = v.visionModel.trim() || null;
        const parsedQc = Number(v.questionCount);
        const parsedSeps = v.chunkStrategy === 'recursive' ? parseSeparatorsText(v.chunkSeparatorsText) : undefined;
        const parsedParentTokens = Number(v.parentChunkTokens);
        const affectsIndex =
          v.embeddingProfileId !== base.embeddingProfileId ||
          Number(v.chunkTokens) !== base.settings.chunkTokens ||
          Number(v.chunkOverlap) !== base.settings.chunkOverlap ||
          v.chunkStrategy !== (base.settings.chunkStrategy ?? 'auto') ||
          v.parentChildEnabled !== Boolean(base.settings.parentChildEnabled) ||
          (v.parentChildEnabled && parsedParentTokens !== (base.settings.parentChunkTokens ?? 1536)) ||
          JSON.stringify(parsedSeps ?? null) !== JSON.stringify(base.settings.chunkSeparators ?? null);

        const { chunkSeparators: _prevSeps, ...restSettings } = base.settings;
        await update.mutateAsync({
          baseId: base.id,
          patch: {
            name: v.name,
            description: v.description,
            ...(v.embeddingProfileId !== base.embeddingProfileId ? { embeddingProfileId: v.embeddingProfileId } : {}),
            rerankProfileId: v.rerankProfileId === 'none' ? null : v.rerankProfileId,
            asrProfileId: v.asrProfileId === 'none' ? null : v.asrProfileId,
            settings: {
              ...restSettings,
              chunkStrategy: v.chunkStrategy,
              ...(parsedSeps ? { chunkSeparators: parsedSeps } : {}),
              parentChildEnabled: v.parentChildEnabled,
              ...(v.parentChildEnabled && Number.isInteger(parsedParentTokens)
                ? { parentChunkTokens: parsedParentTokens }
                : {}),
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
                model: v.imgEnabled ? resolvedVision : null,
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
        form.reset(v);
        toastSuccess('知识库设置已保存');
        if (affectsIndex && resolvedCaps.execute) setReindexPrompt(true);
        else guard.finish();
      } catch (err) {
        if (!applyProblemToForm(form, err)) setSubmitError(errorMessage(err));
      } finally {
        setSubmitting(false);
      }
    },
    (errors) => {
      setSubmitError(null);
      const firstBad = NAV_ITEMS.find((n) => n.fields.some((f) => Boolean(errors[f as keyof SettingsValues])));
      if (firstBad) setSection(firstBad.id);
    },
  );

  const isFormSection = section !== 'sources' && section !== 'maintenance';

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(pending, guard.close)}
      >
        <DialogContent
          showCloseButton={false}
          finalFocus={finalFocus}
          className="top-[6dvh]! flex h-[86dvh] max-h-[86dvh] w-[calc(100%-2rem)] max-w-4xl translate-y-0! flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
        >
          <DialogHeader bordered className="shrink-0 flex-row items-center justify-between gap-4 px-5 py-3.5">
            <div className="min-w-0">
              <DialogTitle>知识库设置</DialogTitle>
              <DialogDescription>
                <span className="block truncate">{base.name}</span>
              </DialogDescription>
            </div>
            <DialogClose
              disabled={pending}
              render={<Button variant="ghost" size="icon-sm" aria-label="关闭" className="-mr-2" />}
            >
              <X className="size-3.5" aria-hidden="true" />
            </DialogClose>
          </DialogHeader>

          <div className="flex min-h-0 flex-1">
            <nav
              aria-label="知识库设置分组"
              className="flex w-48 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-line bg-sidebar p-2.5"
            >
              {NAV_ITEMS.map((item) => {
                const active = section === item.id;
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setSection(item.id)}
                    className={cn(
                      'flex h-8 w-full items-center gap-2 rounded-item px-2.5 text-left text-xs transition-colors duration-150 ease-out-soft outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      active
                        ? 'bg-sidebar-selected font-medium text-selected-foreground'
                        : 'text-muted-foreground hover:bg-sidebar-hover hover:text-fg',
                    )}
                  >
                    <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {sectionHasError(item.id) && (
                      <span className="size-1.5 shrink-0 rounded-full bg-danger" aria-label="有未通过校验项" />
                    )}
                  </button>
                );
              })}
            </nav>

            <div className="min-w-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
              {reindexPrompt && (
                <div
                  role="status"
                  className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-item border border-line bg-warning-soft px-3.5 py-2.5 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <AlertCircle className="size-4 shrink-0 text-warning" aria-hidden="true" />
                    <span className="font-medium text-fg">索引相关配置已保存，已有文档需重建索引后生效</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      type="button"
                      size="xs"
                      disabled={rebuild.isPending}
                      aria-busy={rebuild.isPending}
                      onClick={() => setConfirming(true)}
                    >
                      {rebuild.isPending ? '重建中…' : '立即重建全部索引'}
                    </Button>
                    <Button type="button" variant="ghost" size="xs" onClick={() => dialog.close()}>
                      稍后再说
                    </Button>
                  </div>
                </div>
              )}

              {section === 'sources' ? (
                <div className="flex min-w-0 flex-col gap-4">
                  <div>
                    <h3 className="text-sm font-medium text-fg">数据源同步</h3>
                    <p className="mt-0.5 text-xs text-muted-foreground">管理外部知识源连接、同步范围与定时调度策略。</p>
                  </div>
                  <SourcesTab
                    baseId={base.id}
                    caps={resolvedCaps}
                    sourceId={activeSourceId}
                    onSelectSource={handleSelectSource}
                    onOpenDocument={(docId) => {
                      dialog.close();
                      onOpenDocument?.(docId);
                    }}
                  />
                </div>
              ) : section === 'maintenance' ? (
                <MaintenanceSettingsSection
                  canExecute={resolvedCaps.execute}
                  pending={pending}
                  dirty={dirty}
                  rebuildPending={rebuild.isPending}
                  activeReindexJob={activeReindexJob}
                  onRequestRebuild={() => setConfirming(true)}
                />
              ) : (
                <form
                  id={formId}
                  aria-label="知识库设置表单"
                  noValidate
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submit();
                  }}
                >
                  <FieldGroup className="gap-4">
                    {section === 'basic' && (
                      <>
                        <h3 className="text-sm font-medium text-fg">基本信息</h3>
                        <FormField control={c} name="name" label="名称" required disabled={readOnly} />
                        <DescField control={c} name="description" disabled={readOnly} />
                        <Field className="gap-1.5">
                          <FieldLabel>Slug 标识</FieldLabel>
                          <div className="flex h-8 items-center rounded-item border border-line bg-sunken px-2.5 font-mono text-xs text-muted-foreground">
                            {base.slug}
                          </div>
                        </Field>
                      </>
                    )}
                    {section === 'models' && (
                      <ModelsSettingsSection
                        base={base}
                        control={c}
                        disabled={readOnly}
                        profilesPending={profiles.isPending}
                        profilesError={profiles.isError}
                        onRetryProfiles={() => void profiles.refetch()}
                        embOpts={optsOf('embedding', base.embeddingProfileId)}
                        rerankOpts={optsOf('rerank', base.rerankProfileId)}
                      />
                    )}
                    {section === 'chunking' && (
                      <ChunkingSettingsSection
                        control={c}
                        disabled={readOnly}
                        onOpenDebugger={(el) => void openChunkDebugger(el)}
                      />
                    )}
                    {section === 'media' && (
                      <MediaSettingsSection
                        control={c}
                        errors={errs}
                        disabled={readOnly}
                        profilesPending={profiles.isPending}
                        asrOpts={optsOf('asr', base.asrProfileId)}
                        availableModels={availableModels}
                        allowedImgVec={allowedImgVec}
                        onDisableImageVector={() => form.setValue('imageVectorEnabled', false, { shouldDirty: true })}
                      />
                    )}
                    {section === 'automation' && (
                      <AutomationSettingsSection control={c} disabled={readOnly} availableModels={availableModels} />
                    )}
                    {submitError && (
                      <p role="alert" className="text-sm text-destructive">
                        {submitError}
                      </p>
                    )}
                  </FieldGroup>
                </form>
              )}
            </div>
          </div>

          <div
            data-slot="dialog-footer"
            className="flex shrink-0 items-center justify-between gap-3 border-t border-line px-5 py-3"
          >
            <span className="text-xs text-muted-foreground">
              {dirty ? '有未保存的更改' : isFormSection ? '所有更改已同步' : '操作将实时生效'}
            </span>
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" disabled={pending} onClick={guard.close}>
                {dirty ? '取消' : '关闭'}
              </Button>
              {resolvedCaps.update && (isFormSection || dirty) && (
                <Button
                  type={isFormSection ? 'submit' : 'button'}
                  {...(isFormSection ? { form: formId } : { onClick: () => void submit() })}
                  disabled={pending || !dirty}
                  aria-busy={pending}
                >
                  {pending ? '保存中…' : '保存设置'}
                </Button>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <DraftGuardDialogs guard={guard} draft="知识库设置草稿会丢失。" pending={pending} />

      {debugParams && (
        <ChunkDebugDrawer
          open
          onOpenChange={(open) => {
            if (!open) setDebugParams(null);
          }}
          baseId={base.id}
          params={debugParams}
          finalFocus={debugFocus.finalFocus}
        />
      )}

      {confirming && (
        <ConfirmDialog
          open
          title="重建全部索引"
          description="逐文档从原件生成并切换新版本，人工分块修改与未发布的草稿都不会带入；失败文档保留原版本，已成功的文档不会回滚。"
          confirmLabel="确认重建"
          onClose={() => setConfirming(false)}
          onConfirm={async () => {
            await rebuild.mutateAsync({ chunksOnly: false, confirmOverwriteManualChunks: true });
            setReindexPrompt(false);
            toastSuccess('已开始重建全部索引');
          }}
        />
      )}
    </>
  );
}
