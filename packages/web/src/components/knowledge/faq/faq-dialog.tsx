import {
  KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS,
  knowledgeFaqAnswerStrategySchema,
  knowledgeFaqSchema,
} from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { History, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import type {
  KnowledgeFaq,
  KnowledgeFaqDetail,
  KnowledgeFaqSummary,
  KnowledgeFolder,
} from '../../../lib/api.js';
import { errorMessage } from '../../../lib/api.js';
import * as Q from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import { FormDialog, RhfInput, RhfSelect, RhfSwitch, RhfTextarea } from '../../form-fields.js';
import { ListStateBoundary } from '../../list-scaffold.js';
import { RequiredMark } from '../../required-mark.js';
import { ErrorState, LoadingState } from '../../states.js';
import { StatusBadge } from '../../status-badge.js';
import { Button } from '../../ui/button.js';
import { Field, FieldError, FieldGroup, FieldLegend, FieldSet } from '../../ui/field.js';
import { Textarea } from '../../ui/textarea.js';
import {
  folderOptions,
  InlineRetryBanner,
  KbFormDialog,
  readString,
  splitCsv,
  useDialogControl,
  versionLabel,
} from '../knowledge-shared.js';

const faqValidationSchema = knowledgeFaqSchema.pick({ question: true, answers: true });
const faqFormSchema = z
  .object({
    title: z
      .string()
      .max(KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS, `最多 ${KNOWLEDGE_DOCUMENT_TITLE_MAX_CHARS} 个字符`),
    question: z.string(),
    similarQuestions: z.string(),
    negativeQuestions: z.string(),
    answers: z.array(z.string()),
    folderId: z.string(),
    tags: z.string(),
    answerStrategy: knowledgeFaqAnswerStrategySchema,
    isRecommended: z.boolean(),
  })
  .superRefine((values, ctx) => {
    const parsed = faqValidationSchema.safeParse({
      question: values.question,
      answers: values.answers,
    });
    if (parsed.success) return;
    const seen = new Set<string>();
    for (const issue of parsed.error.issues) {
      const pathKey = issue.path.map(String).join('.');
      if (seen.has(pathKey)) continue;
      seen.add(pathKey);
      let message = issue.message;
      if (issue.path[0] === 'question') {
        if (issue.code === 'too_small') message = '请填写标准问';
        else if (issue.code === 'too_big') message = `最多 ${String(issue.maximum)} 个字符`;
      } else if (issue.path[0] === 'answers') {
        if (issue.path.length === 2 && issue.code === 'too_big')
          message = `每个答案最多 ${String(issue.maximum)} 个字符`;
        else if (issue.path.length === 1 && issue.code === 'too_small') message = '至少一个答案';
        else if (issue.path.length === 1 && issue.code === 'custom') message = '至少填写一个答案';
      }
      ctx.addIssue({ code: 'custom', path: issue.path, message });
    }
  });

const splitLinesNl = (v: string) =>
  v
    .split('\n')
    .map((i) => i.trim())
    .filter(Boolean);
const errMsg = (entry: unknown) => {
  const e = entry as { message?: unknown } | undefined;
  return typeof e?.message === 'string' ? e.message : undefined;
};
const strategyOptions = [
  { value: 'all', label: '全部答案' },
  { value: 'random', label: '随机一条' },
];

export function FaqDialog({
  baseId,
  documentId,
  folders,
  initialFolderId,
  onClose,
}: {
  baseId: string;
  documentId?: string;
  folders: KnowledgeFolder[];
  initialFolderId: string | null;
  onClose: () => void;
}) {
  const detail = Q.useKnowledgeFaq(documentId ?? null);
  if (documentId === undefined)
    return (
      <FaqEditorForm
        baseId={baseId}
        folders={folders}
        initialFolderId={initialFolderId}
        onClose={onClose}
      />
    );
  if (detail.data === undefined) {
    return (
      <FormDialog title="编辑 FAQ" onClose={onClose} readOnly footer={null}>
        {detail.isPending ? (
          <LoadingState rows={4} />
        ) : (
          <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
        )}
      </FormDialog>
    );
  }
  return (
    <FaqEditorForm
      baseId={baseId}
      detail={detail.data}
      detailError={detail.isError ? detail.error : null}
      onRetryDetail={() => void detail.refetch()}
      folders={folders}
      initialFolderId={initialFolderId}
      onClose={onClose}
    />
  );
}

function FaqEditorForm({
  baseId,
  detail,
  detailError,
  onRetryDetail,
  folders,
  initialFolderId,
  onClose,
}: {
  baseId: string;
  detail?: KnowledgeFaqDetail;
  detailError?: unknown;
  onRetryDetail?: () => void;
  folders: KnowledgeFolder[];
  initialFolderId: string | null;
  onClose: () => void;
}) {
  const create = Q.useCreateKnowledgeFaq(baseId);
  const update = Q.useUpdateKnowledgeFaq(baseId);
  const pending = create.isPending || update.isPending;
  const [error, setError] = useState<string | null>(null);
  const [initialDetail] = useState(() => detail);
  const { finishRef } = useDialogControl(onClose);
  const { control, register, handleSubmit, watch, setValue, formState } = useZodForm(
    faqFormSchema,
    {
      defaultValues: {
        title: initialDetail?.document.title ?? '',
        question: initialDetail?.faq?.question ?? '',
        similarQuestions: initialDetail?.faq?.similarQuestions.join('\n') ?? '',
        negativeQuestions: initialDetail?.faq?.negativeQuestions.join('\n') ?? '',
        answers: initialDetail?.faq?.answers?.length ? initialDetail.faq.answers : [''],
        folderId: initialDetail?.document.folderId ?? initialFolderId ?? 'null',
        tags: initialDetail?.document.tags.join(', ') ?? '',
        answerStrategy: initialDetail?.faq?.answerStrategy ?? 'all',
        isRecommended: initialDetail?.faq?.isRecommended ?? true,
      },
    },
  );
  const [answers, isRecommended] = watch(['answers', 'isRecommended']);
  const expectedVersionId = initialDetail?.draftVersion?.id ?? initialDetail?.publishedVersion?.id;
  const answerErrors = formState.errors.answers;
  const answersRootError = Array.isArray(answerErrors) ? undefined : errMsg(answerErrors);
  const fp = { control, disabled: pending, className: 'gap-1.5' };

  const submit = handleSubmit((v) => {
    setError(null);
    const faq: KnowledgeFaq = {
      question: v.question.trim(),
      similarQuestions: splitLinesNl(v.similarQuestions),
      negativeQuestions: splitLinesNl(v.negativeQuestions),
      answers: v.answers.map((a) => a.trim()).filter(Boolean),
      answerStrategy: v.answerStrategy,
      isRecommended: v.isRecommended,
    };
    const common = {
      ...(v.title.trim() === '' ? {} : { title: v.title.trim() }),
      faq,
      folderId: v.folderId === 'null' ? null : v.folderId,
      tags: splitCsv(v.tags),
    };
    const handlers = {
      onSuccess: () => {
        toastSuccess('FAQ 草稿已保存，发布后可召回');
        finishRef.current();
      },
      onError: (r: unknown) => setError(errorMessage(r)),
    };
    if (initialDetail) {
      if (expectedVersionId === undefined) {
        setError('当前 FAQ 没有可编辑的版本，请刷新后重试。');
        return;
      }
      update.mutate(
        { documentId: initialDetail.document.id, ...common, expectedVersionId },
        handlers,
      );
      return;
    }
    create.mutate(common, handlers);
  });

  return (
    <KbFormDialog
      title={initialDetail ? '编辑 FAQ' : '新建 FAQ'}
      className="max-w-190 sm:max-w-190"
      isDirty={formState.isDirty}
      isSubmitting={pending}
      submitLabel="保存草稿"
      submittingLabel="保存中…"
      error={error}
      draft="FAQ 草稿会丢失。"
      finishRef={finishRef}
      onSubmit={() => submit()}
      onClose={onClose}
    >
      {detailError ? (
        <InlineRetryBanner
          error={detailError}
          {...(onRetryDetail ? { onRetry: onRetryDetail } : {})}
        />
      ) : null}
      <FieldGroup className="grid gap-3 sm:grid-cols-2">
        <RhfInput {...fp} name="title" id="faq-title" label="标题" placeholder="默认使用标准问" />
        <RhfSelect
          {...fp}
          name="folderId"
          id="faq-folder"
          label="文件夹"
          options={folderOptions(folders)}
        />
      </FieldGroup>
      <RhfInput {...fp} name="question" id="faq-question" label="标准问" required />
      <FieldGroup className="grid gap-3 sm:grid-cols-2">
        <RhfTextarea
          {...fp}
          name="similarQuestions"
          id="faq-similar"
          label="相似问"
          rows={4}
          placeholder="每行一个"
        />
        <RhfTextarea
          {...fp}
          name="negativeQuestions"
          id="faq-negative"
          label="反例问题"
          rows={4}
          placeholder="每行一个；规范化后完全相同才排除该 FAQ"
        />
      </FieldGroup>
      <FieldSet className="gap-1.5">
        <FieldLegend variant="label" inline tone={answerErrors ? 'danger' : 'default'}>
          答案 <RequiredMark />
        </FieldLegend>
        <div className="flex flex-col gap-2">
          {answers.map((_answer, index) => {
            const message = Array.isArray(answerErrors) ? errMsg(answerErrors[index]) : undefined;
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: 答案按表单顺序渲染，不提供排序
              <div key={`answer-${index}`} className="flex items-start gap-2">
                <Field
                  className="min-w-0 flex-1 gap-1"
                  invalid={Boolean(message ?? answersRootError)}
                >
                  <Textarea
                    {...register(`answers.${index}`)}
                    id={`faq-answer-${index}`}
                    aria-label={`答案 ${index + 1}`}
                    aria-describedby={
                      answersRootError && !message ? 'faq-answers-error' : undefined
                    }
                    rows={3}
                    disabled={pending}
                    className="min-w-0 flex-1"
                  />
                  <FieldError id={`faq-answer-${index}-error`}>{message}</FieldError>
                </Field>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`删除答案 ${index + 1}`}
                  disabled={pending || answers.length === 1}
                  onClick={() =>
                    setValue(
                      'answers',
                      answers.filter((_, i) => i !== index),
                      { shouldDirty: true },
                    )
                  }
                >
                  <Trash2 />
                </Button>
              </div>
            );
          })}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            disabled={pending}
            onClick={() => setValue('answers', [...answers, ''], { shouldDirty: true })}
          >
            <Plus data-icon="inline-start" aria-hidden="true" /> 添加答案
          </Button>
        </div>
        <FieldError id="faq-answers-error">{answersRootError}</FieldError>
      </FieldSet>
      <FieldGroup className="grid gap-3 sm:grid-cols-2">
        <RhfSelect
          {...fp}
          name="answerStrategy"
          id="faq-answer-strategy"
          label="答案策略"
          description="只影响检索命中；管理详情与导出始终保留全部答案。"
          options={strategyOptions}
        />
        <RhfSwitch
          control={control}
          name="isRecommended"
          id="faq-recommended"
          label="推荐"
          description={isRecommended ? '可被推荐筛选命中' : '不参与推荐筛选'}
          disabled={pending}
        />
      </FieldGroup>
      <RhfInput {...fp} name="tags" id="faq-tags" label="标签" placeholder="以逗号分隔" />
    </KbFormDialog>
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
  const versions = Q.useKnowledgeDocumentVersions(item.id);
  const rollback = Q.useRollbackKnowledgeDocument(baseId);
  const qc = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = versions.versions.find((v) => v.id === selectedId) ?? null;
  const blockedImport =
    selected !== null &&
    selected.metadata.faqImport !== undefined &&
    selected.metadata.publication !== 'published';
  const showFooter = versions.isSuccess && canPublish && versions.versions.length > 0;
  const confirmText = selected
    ? `将 FAQ「${item.faq?.question ?? item.title}」回退到版本 ${versionLabel(selected)}`
    : `将 FAQ「${item.faq?.question ?? item.title}」回退到所选历史版本`;

  return (
    <FormDialog
      title="FAQ 版本历史"
      className="max-w-170 sm:max-w-170"
      isSubmitting={rollback.isPending}
      onClose={onClose}
      footer={
        !showFooter
          ? null
          : (controls) => (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">
                  {blockedImport
                    ? '导入批次草稿需整批发布，不能逐条上线'
                    : selected === null
                      ? '选择要回退的版本'
                      : ''}
                </span>
                <div className="ml-auto flex gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={controls.close}
                    disabled={rollback.isPending}
                  >
                    取消
                  </Button>
                  <Button
                    disabled={
                      selected === null ||
                      selected.id === item.currentVersionId ||
                      blockedImport ||
                      rollback.isPending
                    }
                    aria-busy={rollback.isPending}
                    data-agent-confirm={confirmText}
                    onClick={() => {
                      if (!selected) return;
                      rollback.mutate(
                        {
                          documentId: item.id,
                          versionId: selected.id,
                          expectedVersionId: item.currentVersionId,
                        },
                        {
                          onSuccess: () => {
                            void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.faq(item.id) });
                            void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.faqs(baseId) });
                            toastSuccess('FAQ 已回退');
                            controls.finish();
                          },
                          onError: toastError,
                        },
                      );
                    }}
                  >
                    {rollback.isPending ? '回退中…' : '回退到所选版本'}
                  </Button>
                </div>
              </div>
            )
      }
    >
      <ListStateBoundary
        isLoading={versions.isPending}
        error={versions.error}
        onRetry={() => void versions.refetch()}
        loadingRows={3}
        isEmpty={versions.versions.length === 0}
        empty={{ scale: 'inline', icon: <History aria-hidden="true" />, title: '还没有历史版本' }}
      >
        <ul className="flex max-h-[50vh] flex-col overflow-auto">
          {versions.versions.map((v) => (
            <li key={v.id} className="border-b py-2 last:border-b-0">
              <ButtonPrimitive
                className="flex w-full flex-col gap-1 text-left"
                aria-pressed={selectedId === v.id}
                onClick={() => setSelectedId(v.id)}
              >
                <span className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-medium text-fg">{versionLabel(v)}</span>
                  {v.id === item.currentVersionId ? (
                    <StatusBadge tone="success">当前发布</StatusBadge>
                  ) : null}
                  <span className="ml-auto text-2xs text-muted-foreground">
                    {new Date(v.createdAt).toLocaleString('zh-CN')}
                  </span>
                </span>
                {v.faq ? (
                  <span className="text-sm text-fg">{v.faq.question}</span>
                ) : (
                  <span className="text-xs text-muted-foreground">没有 FAQ 正文</span>
                )}
                {v.faq?.answers.map((ans) => (
                  <span
                    key={`${v.id}-${ans}`}
                    className="line-clamp-2 text-xs text-muted-foreground"
                  >
                    {ans}
                  </span>
                ))}
              </ButtonPrimitive>
            </li>
          ))}
        </ul>
      </ListStateBoundary>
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
  const detail = Q.useKnowledgeFaq(documentId);
  const publish = Q.usePublishKnowledgeFaq(baseId);
  const retry = Q.useRetryKnowledgeJob(baseId);
  const cached = detail.data;
  const draft = cached?.draftVersion;
  const draftJobId =
    draft == null
      ? null
      : (readString(draft.metadata, 'indexingJobId') ??
        readString(draft.metadata, 'faqImportJobId'));
  const [retriedJobId, setRetriedJobId] = useState<string | null>(null);
  const jobId = retriedJobId ?? draftJobId;
  const { chunkIds, results } = Q.useKnowledgeFaqImportJobs(baseId, jobId === null ? [] : [jobId]);
  const jobSum = Q.summarizeFaqJobs(results, chunkIds);
  const jobMissing = jobSum.missing.size > 0;
  const jobStatus = jobId === null ? undefined : jobSum.statuses.get(jobId);
  const importDraft =
    draft != null &&
    draft.metadata.faqImport !== undefined &&
    draft.metadata.publication !== 'published';
  const indexSucceeded = (draftJobId === null || jobStatus === 'succeeded') && !jobMissing;
  const indexFailed = (jobStatus === 'failed' || jobStatus === 'cancelled') && !jobMissing;

  return (
    <FormDialog
      title="发布 FAQ"
      size="md"
      isSubmitting={publish.isPending}
      onClose={onClose}
      footer={
        cached === undefined
          ? null
          : (controls) => (
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={controls.close}
                  disabled={publish.isPending}
                >
                  取消
                </Button>
                {canExecute && indexFailed && jobId !== null ? (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={retry.isPending}
                    aria-busy={retry.isPending}
                    onClick={() =>
                      retry.mutate(jobId, {
                        onSuccess: (r) => setRetriedJobId(r.jobId),
                        onError: toastError,
                      })
                    }
                  >
                    {retry.isPending ? '重试中…' : '重试索引'}
                  </Button>
                ) : null}
                <Button
                  disabled={!draft || importDraft || !indexSucceeded || publish.isPending}
                  aria-busy={publish.isPending}
                  onClick={() => {
                    if (!draft) return;
                    publish.mutate(
                      {
                        documentId,
                        versionId: draft.id,
                        expectedVersionId: cached.document.currentVersionId,
                      },
                      {
                        onSuccess: () => {
                          toastSuccess('FAQ 已发布');
                          controls.finish();
                        },
                        onError: toastError,
                      },
                    );
                  }}
                >
                  {publish.isPending ? '发布中…' : '发布'}
                </Button>
              </div>
            )
      }
    >
      {cached === undefined && detail.isPending ? <LoadingState rows={2} /> : null}
      {cached === undefined && detail.isError ? (
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      ) : null}
      {cached === undefined ? null : (
        <>
          {detail.isError ? (
            <InlineRetryBanner error={detail.error} onRetry={() => void detail.refetch()} />
          ) : null}
          {draft ? (
            <p className="text-sm text-fg">
              将 v{draft.version}「{cached.faq?.question ?? cached.document.title}
              」发布为可召回版本；历史版本保留。
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">
              没有待发布的草稿；当前发布版本已是最新。
            </p>
          )}
          {importDraft ? (
            <p className="text-xs text-danger">该草稿属于导入批次，请在导入对话框中整批发布。</p>
          ) : draft && draftJobId !== null && jobMissing ? (
            <p className="text-xs text-danger">
              本次索引任务记录已被清理，无法确认索引结果，暂不能发布。
            </p>
          ) : draft && draftJobId !== null && jobStatus === undefined ? (
            <p className="text-xs text-muted-foreground">等待本次索引任务完成…</p>
          ) : indexFailed ? (
            <p className="text-xs text-danger">本次索引失败，重试后再发布。</p>
          ) : null}
        </>
      )}
    </FormDialog>
  );
}
