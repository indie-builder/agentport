import {
  FAQ_ANSWER_REQUIRED_MESSAGE,
  KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS,
  knowledgeFaqAnswerStrategySchema,
  knowledgeFaqSchema,
} from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { History, Plus, X } from 'lucide-react';
import { type ClipboardEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { type Control, Controller, type FieldPath, type FieldValues, Watch } from 'react-hook-form';
import { z } from 'zod';

import {
  errorMessage,
  type KnowledgeFaq,
  type KnowledgeFaqDetail,
  type KnowledgeFaqSummary,
  type KnowledgeFolder,
} from '../../lib/api.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { applyProblemToForm } from '../../lib/form.js';
import { rpc } from '../../lib/orpc.js';
import {
  isTerminalKnowledgeJob,
  knowledgeKeys,
  summarizeFaqJobs,
  useCreateKnowledgeFaq,
  useKnowledgeDocumentVersions,
  useKnowledgeFaq,
  useKnowledgeFaqImportJobs,
  usePublishKnowledgeFaq,
  useRetryKnowledgeJob,
  useRollbackKnowledgeDocument,
  useUpdateKnowledgeFaq,
} from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { DialogShell } from '../dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../draft-guard.js';
import { FormField, FormFieldArray, SelectField, SwitchField } from '../form-dialog.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Textarea } from '../ui/textarea.js';
import { folderOptions, splitCsv, toastMut, versionLabel } from './knowledge-common.js';

export const metaStr = (m: Record<string, unknown> | undefined, k: string) =>
  typeof m?.[k] === 'string' && m[k] ? (m[k] as string) : null;

const STRATEGY_OPTS = [
  { value: 'all', label: '全部答案' },
  { value: 'random', label: '随机一条' },
] as const;

const InlineRetryAlert = ({ error, onRetry }: { error: unknown; onRetry: () => void }) => (
  <div role="alert" className="flex items-center gap-2 rounded-item border border-line px-3 py-2 text-xs text-danger">
    <span className="min-w-0 flex-1">{errorMessage(error)}</span>
    <Button type="button" variant="outline" size="sm" onClick={onRetry}>
      重试
    </Button>
  </div>
);

function QuestionChipField<T extends FieldValues, N extends FieldPath<T>>({
  control,
  name,
  label,
  placeholder,
  description,
  disabled,
}: {
  control: Control<T>;
  name: N;
  label: string;
  placeholder?: string;
  description?: string;
  disabled?: boolean;
}) {
  const inputId = useId();
  const [draft, setDraft] = useState('');

  return (
    <Controller
      control={control}
      name={name}
      render={({ field, fieldState }) => {
        const list: string[] = Array.isArray(field.value) ? field.value : [];
        const appendMany = (rawItems: string[]) => {
          const seen = new Set(list);
          const added: string[] = [];
          for (const raw of rawItems) {
            const v = raw.trim();
            if (!v || seen.has(v)) continue;
            seen.add(v);
            added.push(v);
          }
          if (added.length > 0) field.onChange([...list, ...added]);
        };
        const commitDraft = () => {
          const v = draft.trim();
          if (!v) return;
          appendMany([v]);
          setDraft('');
        };
        const removeAt = (idx: number) => {
          field.onChange(list.filter((_, i) => i !== idx));
        };
        const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            commitDraft();
          } else if (e.key === 'Backspace' && draft === '' && list.length > 0) {
            e.preventDefault();
            removeAt(list.length - 1);
          }
        };
        const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
          const text = e.clipboardData.getData('text');
          if (!/[\r\n]/.test(text)) return;
          e.preventDefault();
          appendMany(text.split(/\r?\n/));
        };

        return (
          <Field data-invalid={Boolean(fieldState.error)} data-disabled={disabled}>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor={inputId}>{label}</FieldLabel>
              {list.length > 0 && (
                <span className="font-mono text-2xs tabular-nums text-muted-foreground">{list.length} 条</span>
              )}
            </div>
            <div className="flex flex-col gap-2 rounded-item border border-line bg-surface p-2">
              {list.length > 0 && (
                <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
                  {list.map((item, idx) => (
                    <span
                      key={item}
                      className="inline-flex max-w-full items-center gap-1 rounded-tag bg-chip px-2 py-0.5 text-xs text-fg"
                    >
                      <span className="truncate" title={item}>
                        {item}
                      </span>
                      <button
                        type="button"
                        disabled={disabled}
                        aria-label={`移除 ${item}`}
                        onClick={() => removeAt(idx)}
                        className="shrink-0 rounded-sm p-0.5 text-muted-foreground outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <X className="size-3" aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <Input
                  id={inputId}
                  value={draft}
                  disabled={disabled}
                  placeholder={placeholder ?? '输入问题按回车添加，支持粘贴多行…'}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  onBlur={() => {
                    commitDraft();
                    field.onBlur();
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  disabled={disabled || !draft.trim()}
                  aria-label={`添加${label}`}
                  onClick={commitDraft}
                >
                  <Plus aria-hidden="true" />
                </Button>
              </div>
            </div>
            {description && <FieldDescription>{description}</FieldDescription>}
            <FieldError>{fieldState.error?.message}</FieldError>
          </Field>
        );
      }}
    />
  );
}

const faqFormSchema = z.object({
  title: z.string().max(KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS),
  question: knowledgeFaqSchema.shape.question,
  similarQuestions: z.array(z.string().trim().min(1).max(500)).max(50),
  negativeQuestions: z.array(z.string().trim().min(1).max(500)).max(50),
  answers: z
    .array(z.object({ value: z.string().max(20_000) }))
    .min(1, '至少一个答案')
    .refine((a) => a.some((x) => x.value.trim().length > 0), FAQ_ANSWER_REQUIRED_MESSAGE),
  folderId: z.string(),
  tags: z.string(),
  answerStrategy: knowledgeFaqAnswerStrategySchema,
  isRecommended: z.boolean(),
});

async function waitForFaqIndexJob(jobId: string, signal: AbortSignal): Promise<'succeeded' | 'failed' | 'timeout'> {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && !signal.aborted) {
    const job = await rpc.knowledge.jobs.get({ params: { jobId } }, { signal });
    if (job.status === 'succeeded') return 'succeeded';
    if (isTerminalKnowledgeJob(job.status)) return 'failed';
    await new Promise<void>((resolve) => {
      const id = window.setTimeout(resolve, 400);
      signal.addEventListener(
        'abort',
        () => {
          window.clearTimeout(id);
          resolve();
        },
        { once: true },
      );
    });
  }
  return 'timeout';
}

export function FaqDialog({
  baseId,
  documentId,
  folders,
  canPublish = false,
  onClose,
}: {
  baseId: string;
  documentId?: string;
  folders: KnowledgeFolder[];
  canPublish?: boolean;
  onClose: () => void;
}) {
  const detail = useKnowledgeFaq(documentId ?? null);
  const dialog = useDialogClose(onClose);
  if (documentId !== undefined && detail.data === undefined) {
    return (
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(false, dialog.close)}
      >
        <DialogShell title="编辑 FAQ">
          {detail.isPending ? (
            <LoadingState rows={4} />
          ) : detail.error ? (
            <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
          ) : null}
        </DialogShell>
      </Dialog>
    );
  }
  return (
    <FaqEditorDialog
      baseId={baseId}
      detail={detail.data}
      detailError={detail.isError ? detail.error : null}
      onRetryDetail={() => void detail.refetch()}
      folders={folders}
      canPublish={canPublish}
      onClose={onClose}
    />
  );
}

function FaqEditorDialog({
  baseId,
  detail,
  detailError,
  onRetryDetail,
  folders,
  canPublish,
  onClose,
}: {
  baseId: string;
  detail: KnowledgeFaqDetail | undefined;
  detailError: unknown;
  onRetryDetail: () => void;
  folders: KnowledgeFolder[];
  canPublish: boolean;
  onClose: () => void;
}) {
  const formId = useId();
  const create = useCreateKnowledgeFaq(baseId);
  const update = useUpdateKnowledgeFaq(baseId);
  const publish = usePublishKnowledgeFaq(baseId);
  const client = useQueryClient();
  const [init] = useState(() => detail);
  const expVer = init?.draftVersion?.id ?? init?.publishedVersion?.id;
  const dialog = useDialogClose(onClose);
  const [saveMode, setSaveMode] = useState<'draft' | 'publish' | null>(null);
  const [saved, setSaved] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const form = useZodForm(faqFormSchema, {
    defaultValues: {
      title: init?.document.title ?? '',
      question: init?.faq?.question ?? '',
      similarQuestions: init?.faq?.similarQuestions ?? [],
      negativeQuestions: init?.faq?.negativeQuestions ?? [],
      answers: (init?.faq?.answers.length ? init.faq.answers : ['']).map((value) => ({ value })),
      folderId: init?.document.folderId ?? 'null',
      tags: init?.document.tags.join(', ') ?? '',
      answerStrategy: init?.faq?.answerStrategy ?? 'all',
      isRecommended: init?.faq?.isRecommended ?? true,
    },
  });

  const pending = saveMode !== null && !saved;
  const dirty = !saved && form.formState.isDirty;
  const guard = useDraftGuard(dirty, pending, dialog.close);

  const runSave = (mode: 'draft' | 'publish') => {
    void form.handleSubmit(
      async (v) => {
        if (pending) return;
        setSubmitError(null);
        setSaveMode(mode);
        const ac = new AbortController();
        abortRef.current = ac;
        try {
          const faq: KnowledgeFaq = {
            question: v.question,
            similarQuestions: v.similarQuestions,
            negativeQuestions: v.negativeQuestions,
            answers: v.answers.map((a) => a.value.trim()).filter(Boolean),
            answerStrategy: v.answerStrategy,
            isRecommended: v.isRecommended,
          };
          const common = {
            ...(v.title.trim() ? { title: v.title.trim() } : {}),
            faq,
            folderId: v.folderId === 'null' ? null : v.folderId,
            tags: splitCsv(v.tags),
          };
          let result: { documentId: string; jobId: string };
          if (init) {
            if (!expVer) throw new Error('当前 FAQ 没有可编辑的版本，请刷新后重试。');
            result = await update.mutateAsync({ documentId: init.document.id, ...common, expectedVersionId: expVer });
          } else {
            result = await create.mutateAsync(common);
          }

          if (mode === 'draft') {
            toastSuccess('FAQ 草稿已保存，发布后可召回');
            setSaved(true);
            guard.finish();
            return;
          }

          const jobState = await waitForFaqIndexJob(result.jobId, ac.signal);
          if (ac.signal.aborted) return;
          if (jobState === 'succeeded') {
            const latest = await rpc.knowledge.faqs.get({ params: { documentId: result.documentId } });
            if (latest.draftVersion) {
              await publish.mutateAsync({
                documentId: result.documentId,
                versionId: latest.draftVersion.id,
                expectedVersionId: latest.document.currentVersionId,
              });
              toastSuccess('FAQ 已保存并发布');
            } else {
              toastSuccess('FAQ 已保存');
            }
          } else {
            void client.invalidateQueries({ queryKey: knowledgeKeys.faqs(baseId) });
            toast.warning(
              jobState === 'failed'
                ? 'FAQ 草稿已保存，但索引任务失败，请在列表中检查后手动发布'
                : 'FAQ 草稿已保存，索引仍在后台进行中，完成后可在列表中发布',
            );
          }
          setSaved(true);
          guard.finish();
        } catch (err) {
          if (!ac.signal.aborted && !applyProblemToForm(form, err)) {
            setSubmitError(errorMessage(err));
          }
        } finally {
          setSaveMode(null);
        }
      },
      () => setSubmitError(null),
    )();
  };

  const c = form.control;
  const ansErr = form.formState.errors.answers;
  const rootErr = ansErr?.root?.message ?? (!Array.isArray(ansErr) ? ansErr?.message : undefined);

  const footer = (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button type="button" variant="ghost" disabled={pending} onClick={guard.close}>
        取消
      </Button>
      <Button
        type="button"
        variant={canPublish ? 'outline' : 'default'}
        disabled={pending}
        aria-busy={saveMode === 'draft'}
        onClick={() => runSave('draft')}
      >
        {saveMode === 'draft' ? '保存中…' : '存为草稿'}
      </Button>
      {canPublish && (
        <Button type="submit" form={formId} disabled={pending} aria-busy={saveMode === 'publish'}>
          {saveMode === 'publish' ? '索引并发布中…' : '保存并发布'}
        </Button>
      )}
    </div>
  );

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(pending, guard.close)}
      >
        <DialogShell
          title={init ? '编辑 FAQ' : '新建 FAQ'}
          className="max-w-190 sm:max-w-190"
          closeDisabled={pending}
          footer={footer}
        >
          <form
            id={formId}
            aria-label={init ? '编辑 FAQ' : '新建 FAQ'}
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              runSave(canPublish ? 'publish' : 'draft');
            }}
          >
            <FieldGroup className="gap-4">
              {detailError != null && <InlineRetryAlert error={detailError} onRetry={onRetryDetail} />}
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                <FormField control={c} name="title" label="标题" placeholder="默认使用标准问" disabled={pending} />
                <SelectField
                  control={c}
                  name="folderId"
                  label="文件夹"
                  options={folderOptions(folders)}
                  disabled={pending}
                />
              </FieldGroup>
              <FormField control={c} name="question" label="标准问" required disabled={pending} />
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                <QuestionChipField
                  control={c}
                  name="similarQuestions"
                  label="相似问"
                  placeholder="输入相似问按回车添加，支持粘贴多行…"
                  disabled={pending}
                />
                <QuestionChipField
                  control={c}
                  name="negativeQuestions"
                  label="反例问题"
                  placeholder="输入反例按回车添加，支持粘贴多行…"
                  description="规范化后完全相同才排除该 FAQ"
                  disabled={pending}
                />
              </FieldGroup>
              <FormFieldArray
                control={c}
                name="answers"
                label="答案"
                addLabel="添加答案"
                emptyLabel="至少需要一条答案"
                defaultItem={{ value: '' }}
                disabled={pending}
                error={rootErr}
                renderRow={(_item, idx, { disabled }) => {
                  const msg = Array.isArray(ansErr) ? ansErr[idx]?.value?.message : undefined;
                  return (
                    <Field className="gap-1" invalid={Boolean(msg ?? rootErr)}>
                      <Textarea
                        {...form.register(`answers.${idx}.value`)}
                        aria-label={`答案 ${idx + 1}`}
                        rows={3}
                        disabled={disabled}
                      />
                      <FieldError>{msg}</FieldError>
                    </Field>
                  );
                }}
              />
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                <SelectField
                  control={c}
                  name="answerStrategy"
                  label="答案策略"
                  disabled={pending}
                  description="只影响检索命中；管理详情与导出始终保留全部答案。"
                  options={STRATEGY_OPTS}
                />
                <SwitchField
                  control={c}
                  name="isRecommended"
                  label="推荐"
                  disabled={pending}
                  description={
                    <Watch
                      control={c}
                      name="isRecommended"
                      render={(rec) => (rec ? '可被推荐筛选命中' : '不参与推荐筛选')}
                    />
                  }
                />
              </FieldGroup>
              <FormField control={c} name="tags" label="标签" placeholder="以逗号分隔" disabled={pending} />
              {submitError && (
                <p role="alert" className="text-sm text-destructive">
                  {submitError}
                </p>
              )}
            </FieldGroup>
          </form>
        </DialogShell>
      </Dialog>
      <DraftGuardDialogs guard={guard} draft="FAQ 草稿会丢失。" pending={pending} />
    </>
  );
}

export function FaqPublishDialog({
  baseId,
  documentId,
  canExecute,
  onClose,
}: {
  baseId: string;
  documentId: string;
  canExecute: boolean;
  onClose: () => void;
}) {
  const detail = useKnowledgeFaq(documentId);
  const publish = usePublishKnowledgeFaq(baseId);
  const retry = useRetryKnowledgeJob(baseId);
  const dialog = useDialogClose(onClose);
  const cached = detail.data;
  const draft = cached?.draftVersion;
  const draftJobId = draft
    ? (metaStr(draft.metadata, 'indexingJobId') ?? metaStr(draft.metadata, 'faqImportJobId'))
    : null;
  const [retriedId, setRetriedId] = useState<string | null>(null);
  const jobId = retriedId ?? draftJobId;
  const { chunkIds, results } = useKnowledgeFaqImportJobs(baseId, jobId ? [jobId] : []);
  const js = summarizeFaqJobs(results, chunkIds);
  const missing = js.missing.size > 0;
  const st = jobId ? js.statuses.get(jobId) : undefined;
  const importDraft =
    draft != null && draft.metadata.faqImport !== undefined && draft.metadata.publication !== 'published';
  const indexOk = (!draftJobId || st === 'succeeded') && !missing;
  const indexFailed = (st === 'failed' || st === 'cancelled') && !missing;

  const statusNote: [string, string] | null = importDraft
    ? ['text-danger', '该草稿属于导入批次，请在导入对话框中整批发布。']
    : draft && draftJobId && missing
      ? ['text-danger', '本次索引任务记录已被清理，无法确认索引结果，暂不能发布。']
      : draft && draftJobId && st === undefined
        ? ['text-muted-foreground', '等待本次索引任务完成…']
        : indexFailed
          ? ['text-danger', '本次索引失败，重试后再发布。']
          : null;

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(publish.isPending, dialog.close)}
    >
      <DialogShell
        title="发布 FAQ"
        closeDisabled={publish.isPending}
        footer={
          cached && (
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={dialog.close} disabled={publish.isPending}>
                取消
              </Button>
              {canExecute && indexFailed && jobId && (
                <Button
                  variant="outline"
                  disabled={retry.isPending}
                  aria-busy={retry.isPending}
                  onClick={() => retry.mutate(jobId, { onSuccess: (r) => setRetriedId(r.jobId), onError: toastError })}
                >
                  {retry.isPending ? '重试中…' : '重试索引'}
                </Button>
              )}
              <Button
                disabled={!draft || importDraft || !indexOk || publish.isPending}
                aria-busy={publish.isPending}
                onClick={() =>
                  draft &&
                  publish.mutate(
                    { documentId, versionId: draft.id, expectedVersionId: cached.document.currentVersionId },
                    toastMut('FAQ 已发布', dialog.close),
                  )
                }
              >
                {publish.isPending ? '发布中…' : '发布'}
              </Button>
            </div>
          )
        }
      >
        {cached === undefined && detail.isPending ? (
          <LoadingState rows={2} />
        ) : cached === undefined && detail.isError ? (
          <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
        ) : (
          cached && (
            <div className="flex flex-col gap-4">
              {detail.isError && <InlineRetryAlert error={detail.error} onRetry={() => void detail.refetch()} />}
              <p className={draft ? 'text-sm text-fg' : 'text-sm text-muted-foreground'}>
                {draft
                  ? `将 v${draft.version}「${cached.faq?.question ?? cached.document.title}」发布为可召回版本；历史版本保留。`
                  : '没有待发布的草稿；当前发布版本已是最新。'}
              </p>
              {statusNote && <p className={`text-xs ${statusNote[0]}`}>{statusNote[1]}</p>}
            </div>
          )
        )}
      </DialogShell>
    </Dialog>
  );
}

export function FaqHistoryDialog({
  baseId,
  canPublish,
  item,
  onClose,
}: {
  baseId: string;
  canPublish: boolean;
  item: KnowledgeFaqSummary;
  onClose: () => void;
}) {
  const versions = useKnowledgeDocumentVersions(item.id);
  const rollback = useRollbackKnowledgeDocument(baseId);
  const client = useQueryClient();
  const dialog = useDialogClose(onClose);
  const [selId, setSelId] = useState<string | null>(null);
  const selected = versions.versions.find((v) => v.id === selId) ?? null;
  const blocked =
    selected !== null && selected.metadata.faqImport !== undefined && selected.metadata.publication !== 'published';
  const title = item.faq?.question ?? item.title;

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(rollback.isPending, dialog.close)}
    >
      <DialogShell
        title="FAQ 版本历史"
        className="max-w-170 sm:max-w-170"
        closeDisabled={rollback.isPending}
        footer={
          canPublish &&
          versions.versions.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">
                {blocked ? '导入批次草稿需整批发布，不能逐条上线' : !selected ? '选择要回退的版本' : ''}
              </span>
              <div className="ml-auto flex gap-2">
                <Button variant="outline" onClick={dialog.close} disabled={rollback.isPending}>
                  取消
                </Button>
                <Button
                  disabled={!selected || selected.id === item.currentVersionId || blocked || rollback.isPending}
                  aria-busy={rollback.isPending}
                  data-agent-confirm={
                    selected
                      ? `将 FAQ「${title}」回退到版本 ${versionLabel(selected)}`
                      : `将 FAQ「${title}」回退到所选历史版本`
                  }
                  onClick={() =>
                    selected &&
                    rollback.mutate(
                      { documentId: item.id, versionId: selected.id, expectedVersionId: item.currentVersionId },
                      toastMut('FAQ 已回退', () => {
                        void client.invalidateQueries({ queryKey: knowledgeKeys.faq(item.id) });
                        void client.invalidateQueries({ queryKey: knowledgeKeys.faqs(baseId) });
                        dialog.close();
                      }),
                    )
                  }
                >
                  {rollback.isPending ? '回退中…' : '回退到所选版本'}
                </Button>
              </div>
            </div>
          )
        }
      >
        {versions.isPending ? (
          <LoadingState rows={3} />
        ) : versions.isError ? (
          <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
        ) : !versions.versions.length ? (
          <EmptyState variant="idle" scale="inline" icon={<History aria-hidden="true" />} title="还没有历史版本" />
        ) : (
          <ul className="flex max-h-[50vh] flex-col overflow-auto">
            {versions.versions.map((v) => (
              <li key={v.id} className="border-b py-2 last:border-b-0">
                <ButtonPrimitive
                  className="flex w-full flex-col gap-1 text-left"
                  aria-pressed={selId === v.id}
                  onClick={() => setSelId(v.id)}
                >
                  <span className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-medium text-fg">{versionLabel(v)}</span>
                    {v.id === item.currentVersionId && <StatusBadge tone="success">当前发布</StatusBadge>}
                    <span className="ml-auto text-2xs text-muted-foreground">
                      {new Date(v.createdAt).toLocaleString('zh-CN')}
                    </span>
                  </span>
                  <span className={v.faq ? 'text-sm text-fg' : 'text-xs text-muted-foreground'}>
                    {v.faq ? v.faq.question : '没有 FAQ 正文'}
                  </span>
                  {v.faq?.answers.map((a) => (
                    <span key={`${v.id}-${a}`} className="line-clamp-2 text-xs text-muted-foreground">
                      {a}
                    </span>
                  ))}
                </ButtonPrimitive>
              </li>
            ))}
          </ul>
        )}
      </DialogShell>
    </Dialog>
  );
}
