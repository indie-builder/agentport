import {
  FAQ_ANSWER_REQUIRED_MESSAGE,
  KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS,
  knowledgeFaqAnswerStrategySchema,
  knowledgeFaqSchema,
} from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { History } from 'lucide-react';
import { useState } from 'react';
import { Watch } from 'react-hook-form';
import { z } from 'zod';

import {
  errorMessage,
  type KnowledgeFaq,
  type KnowledgeFaqDetail,
  type KnowledgeFaqSummary,
  type KnowledgeFolder,
} from '../../lib/api.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import {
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
import { toastError, toastSuccess } from '../../lib/toast.js';
import { DialogShell } from '../dialog-shell.js';
import { FormDialog, FormField, FormFieldArray, SelectField, SwitchField, TextareaField } from '../form-dialog.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
import { Field, FieldError, FieldGroup } from '../ui/field.js';
import { Textarea } from '../ui/textarea.js';
import { folderOptions, splitCsv, splitLines, toastMut, versionLabel } from './knowledge-common.js';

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

const faqFormSchema = z.object({
  title: z.string().max(KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS),
  question: knowledgeFaqSchema.shape.question,
  similarQuestions: z.string(),
  negativeQuestions: z.string(),
  answers: z
    .array(z.object({ value: z.string().max(20_000) }))
    .min(1, '至少一个答案')
    .refine((a) => a.some((x) => x.value.trim().length > 0), FAQ_ANSWER_REQUIRED_MESSAGE),
  folderId: z.string(),
  tags: z.string(),
  answerStrategy: knowledgeFaqAnswerStrategySchema,
  isRecommended: z.boolean(),
});

export function FaqDialog({
  baseId,
  documentId,
  folders,
  onClose,
}: {
  baseId: string;
  documentId?: string;
  folders: KnowledgeFolder[];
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
  onClose,
}: {
  baseId: string;
  detail: KnowledgeFaqDetail | undefined;
  detailError: unknown;
  onRetryDetail: () => void;
  folders: KnowledgeFolder[];
  onClose: () => void;
}) {
  const create = useCreateKnowledgeFaq(baseId);
  const update = useUpdateKnowledgeFaq(baseId);
  const [init] = useState(() => detail);
  const expVer = init?.draftVersion?.id ?? init?.publishedVersion?.id;
  return (
    <FormDialog
      title={init ? '编辑 FAQ' : '新建 FAQ'}
      className="max-w-190 sm:max-w-190"
      onClose={onClose}
      schema={faqFormSchema}
      draft="FAQ 草稿会丢失。"
      submitLabel="保存草稿"
      defaultValues={{
        title: init?.document.title ?? '',
        question: init?.faq?.question ?? '',
        similarQuestions: init?.faq?.similarQuestions.join('\n') ?? '',
        negativeQuestions: init?.faq?.negativeQuestions.join('\n') ?? '',
        answers: (init?.faq?.answers.length ? init.faq.answers : ['']).map((value) => ({ value })),
        folderId: init?.document.folderId ?? 'null',
        tags: init?.document.tags.join(', ') ?? '',
        answerStrategy: init?.faq?.answerStrategy ?? 'all',
        isRecommended: init?.faq?.isRecommended ?? true,
      }}
      onSubmit={async (v) => {
        const faq: KnowledgeFaq = {
          question: v.question,
          similarQuestions: splitLines(v.similarQuestions),
          negativeQuestions: splitLines(v.negativeQuestions),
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
        if (init) {
          if (!expVer) throw new Error('当前 FAQ 没有可编辑的版本，请刷新后重试。');
          await update.mutateAsync({ documentId: init.document.id, ...common, expectedVersionId: expVer });
        } else await create.mutateAsync(common);
        toastSuccess('FAQ 草稿已保存，发布后可召回');
      }}
    >
      {(form, { pending }) => {
        const c = form.control;
        const ansErr = form.formState.errors.answers;
        const rootErr = ansErr?.root?.message ?? (!Array.isArray(ansErr) ? ansErr?.message : undefined);
        return (
          <>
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
              <TextareaField
                control={c}
                name="similarQuestions"
                label="相似问"
                rows={4}
                placeholder="每行一个"
                disabled={pending}
              />
              <TextareaField
                control={c}
                name="negativeQuestions"
                label="反例问题"
                rows={4}
                placeholder="每行一个；规范化后完全相同才排除该 FAQ"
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
          </>
        );
      }}
    </FormDialog>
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
