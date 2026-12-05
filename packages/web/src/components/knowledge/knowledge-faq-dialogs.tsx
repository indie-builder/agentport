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
import {
  errorMessage,
  type KnowledgeFaq,
  type KnowledgeFaqDetail,
  type KnowledgeFaqSummary,
  type KnowledgeFolder,
} from '../../lib/api.js';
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
import { FormDialog, FormField, SelectField, SwitchField, TextareaField } from '../form-dialog.js';
import { RequiredMark } from '../required-mark.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Field, FieldError, FieldGroup, FieldLegend, FieldSet } from '../ui/field.js';
import { Textarea } from '../ui/textarea.js';
import {
  folderOptions,
  ModalDialog,
  QueryView,
  splitCsv,
  splitLines,
  toastMut,
  versionLabel,
} from './knowledge-shared.js';

export const metaStr = (m: Record<string, unknown> | undefined, k: string) =>
  typeof m?.[k] === 'string' && m[k] ? (m[k] as string) : null;

const faqVal = knowledgeFaqSchema.pick({ question: true, answers: true });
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
  .superRefine((v, ctx) => {
    const p = faqVal.safeParse({ question: v.question, answers: v.answers });
    if (p.success) return;
    const seen = new Set<string>();
    for (const iss of p.error.issues) {
      const k = iss.path.map(String).join('.');
      if (seen.has(k)) continue;
      seen.add(k);
      let message = iss.message;
      if (iss.path[0] === 'question')
        message =
          iss.code === 'too_small'
            ? '请填写标准问'
            : iss.code === 'too_big'
              ? `最多 ${String(iss.maximum)} 个字符`
              : message;
      else if (iss.path[0] === 'answers')
        message =
          iss.path.length === 2 && iss.code === 'too_big'
            ? `每个答案最多 ${String(iss.maximum)} 个字符`
            : iss.path.length === 1 && iss.code === 'too_small'
              ? '至少一个答案'
              : iss.path.length === 1 && iss.code === 'custom'
                ? '至少填写一个答案'
                : message;
      ctx.addIssue({ code: 'custom', path: iss.path, message });
    }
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
  if (documentId !== undefined && detail.data === undefined) {
    return (
      <ModalDialog title="编辑 FAQ" onClose={onClose}>
        <QueryView
          pending={detail.isPending}
          error={detail.error}
          onRetry={() => void detail.refetch()}
          rows={4}
        />
      </ModalDialog>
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
  const [ansKeys, setAnsKeys] = useState(() =>
    (init?.faq?.answers.length ? init.faq.answers : ['']).map(() => crypto.randomUUID()),
  );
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
        answers: init?.faq?.answers.length ? init.faq.answers : [''],
        folderId: init?.document.folderId ?? 'null',
        tags: init?.document.tags.join(', ') ?? '',
        answerStrategy: init?.faq?.answerStrategy ?? 'all',
        isRecommended: init?.faq?.isRecommended ?? true,
      }}
      onSubmit={async (v) => {
        const faq: KnowledgeFaq = {
          question: v.question.trim(),
          similarQuestions: splitLines(v.similarQuestions),
          negativeQuestions: splitLines(v.negativeQuestions),
          answers: v.answers.map((a) => a.trim()).filter(Boolean),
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
          await update.mutateAsync({
            documentId: init.document.id,
            ...common,
            expectedVersionId: expVer,
          });
        } else await create.mutateAsync(common);
        toastSuccess('FAQ 草稿已保存，发布后可召回');
      }}
    >
      {(form, { pending }) => {
        const answers = form.watch('answers');
        const ansErr = form.formState.errors.answers;
        const rootErr = !Array.isArray(ansErr) ? ansErr?.message : undefined;
        return (
          <>
            {detailError != null && (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-item border border-line px-3 py-2 text-xs text-danger"
              >
                <span className="min-w-0 flex-1">{errorMessage(detailError)}</span>
                <Button type="button" variant="outline" size="sm" onClick={onRetryDetail}>
                  重试
                </Button>
              </div>
            )}
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="title"
                label="标题"
                placeholder="默认使用标准问"
                disabled={pending}
              />
              <SelectField
                control={form.control}
                name="folderId"
                label="文件夹"
                options={folderOptions(folders)}
                disabled={pending}
              />
            </FieldGroup>
            <FormField
              control={form.control}
              name="question"
              label="标准问"
              required
              disabled={pending}
            />
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <TextareaField
                control={form.control}
                name="similarQuestions"
                label="相似问"
                rows={4}
                placeholder="每行一个"
                disabled={pending}
              />
              <TextareaField
                control={form.control}
                name="negativeQuestions"
                label="反例问题"
                rows={4}
                placeholder="每行一个；规范化后完全相同才排除该 FAQ"
                disabled={pending}
              />
            </FieldGroup>
            <FieldSet className="gap-1.5">
              <FieldLegend variant="label" inline tone={ansErr ? 'danger' : 'default'}>
                答案 <RequiredMark />
              </FieldLegend>
              <div className="flex flex-col gap-2">
                {answers.map((_, i) => {
                  const msg = Array.isArray(ansErr) ? ansErr[i]?.message : undefined;
                  return (
                    <div key={ansKeys[i] ?? i} className="flex items-start gap-2">
                      <Field className="min-w-0 flex-1 gap-1" invalid={Boolean(msg ?? rootErr)}>
                        <Textarea
                          {...form.register(`answers.${i}`)}
                          aria-label={`答案 ${i + 1}`}
                          rows={3}
                          disabled={pending}
                          className="min-w-0 flex-1"
                        />
                        <FieldError>{msg}</FieldError>
                      </Field>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`删除答案 ${i + 1}`}
                        disabled={pending || answers.length === 1}
                        onClick={() => {
                          setAnsKeys((ks) => ks.filter((_, k) => k !== i));
                          form.setValue(
                            'answers',
                            answers.filter((_, k) => k !== i),
                            { shouldDirty: true },
                          );
                        }}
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
                  onClick={() => {
                    setAnsKeys((ks) => [...ks, crypto.randomUUID()]);
                    form.setValue('answers', [...answers, ''], { shouldDirty: true });
                  }}
                >
                  <Plus data-icon="inline-start" aria-hidden="true" /> 添加答案
                </Button>
              </div>
              <FieldError>{rootErr}</FieldError>
            </FieldSet>
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <SelectField
                control={form.control}
                name="answerStrategy"
                label="答案策略"
                disabled={pending}
                description="只影响检索命中；管理详情与导出始终保留全部答案。"
                options={[
                  { value: 'all', label: '全部答案' },
                  { value: 'random', label: '随机一条' },
                ]}
              />
              <SwitchField
                control={form.control}
                name="isRecommended"
                label="推荐"
                disabled={pending}
                description={form.watch('isRecommended') ? '可被推荐筛选命中' : '不参与推荐筛选'}
              />
            </FieldGroup>
            <FormField
              control={form.control}
              name="tags"
              label="标签"
              placeholder="以逗号分隔"
              disabled={pending}
            />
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
    draft != null &&
    draft.metadata.faqImport !== undefined &&
    draft.metadata.publication !== 'published';
  const indexOk = (!draftJobId || st === 'succeeded') && !missing;
  const indexFailed = (st === 'failed' || st === 'cancelled') && !missing;

  return (
    <ModalDialog title="发布 FAQ" pending={publish.isPending} onClose={onClose}>
      {({ close }) => (
        <QueryView
          pending={cached === undefined && detail.isPending}
          error={cached === undefined && detail.isError ? detail.error : null}
          onRetry={() => void detail.refetch()}
          rows={2}
        >
          {cached && (
            <div className="flex flex-col gap-4">
              {detail.isError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-item border border-line px-3 py-2 text-xs text-danger"
                >
                  <span className="min-w-0 flex-1">{errorMessage(detail.error)}</span>
                  <Button variant="outline" size="sm" onClick={() => void detail.refetch()}>
                    重试
                  </Button>
                </div>
              )}
              <p className={draft ? 'text-sm text-fg' : 'text-sm text-muted-foreground'}>
                {draft
                  ? `将 v${draft.version}「${cached.faq?.question ?? cached.document.title}」发布为可召回版本；历史版本保留。`
                  : '没有待发布的草稿；当前发布版本已是最新。'}
              </p>
              {importDraft ? (
                <p className="text-xs text-danger">
                  该草稿属于导入批次，请在导入对话框中整批发布。
                </p>
              ) : draft && draftJobId && missing ? (
                <p className="text-xs text-danger">
                  本次索引任务记录已被清理，无法确认索引结果，暂不能发布。
                </p>
              ) : draft && draftJobId && st === undefined ? (
                <p className="text-xs text-muted-foreground">等待本次索引任务完成…</p>
              ) : indexFailed ? (
                <p className="text-xs text-danger">本次索引失败，重试后再发布。</p>
              ) : null}
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={close} disabled={publish.isPending}>
                  取消
                </Button>
                {canExecute && indexFailed && jobId && (
                  <Button
                    variant="outline"
                    disabled={retry.isPending}
                    aria-busy={retry.isPending}
                    onClick={() =>
                      retry.mutate(jobId, {
                        onSuccess: (r) => setRetriedId(r.jobId),
                        onError: toastError,
                      })
                    }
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
                      {
                        documentId,
                        versionId: draft.id,
                        expectedVersionId: cached.document.currentVersionId,
                      },
                      toastMut('FAQ 已发布', close),
                    )
                  }
                >
                  {publish.isPending ? '发布中…' : '发布'}
                </Button>
              </div>
            </div>
          )}
        </QueryView>
      )}
    </ModalDialog>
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
  const [selId, setSelId] = useState<string | null>(null);
  const selected = versions.versions.find((v) => v.id === selId) ?? null;
  const blocked =
    selected !== null &&
    selected.metadata.faqImport !== undefined &&
    selected.metadata.publication !== 'published';
  return (
    <ModalDialog
      title="FAQ 版本历史"
      pending={rollback.isPending}
      className="max-w-170 sm:max-w-170"
      onClose={onClose}
    >
      {({ close }) => (
        <QueryView
          pending={versions.isPending}
          error={versions.isError ? versions.error : null}
          onRetry={() => void versions.refetch()}
          empty={versions.isSuccess && !versions.versions.length}
          emptyProps={{
            variant: 'idle',
            scale: 'inline',
            icon: <History aria-hidden="true" />,
            title: '还没有历史版本',
          }}
        >
          <div className="flex flex-col gap-3">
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
                      {v.id === item.currentVersionId && (
                        <StatusBadge tone="success">当前发布</StatusBadge>
                      )}
                      <span className="ml-auto text-2xs text-muted-foreground">
                        {new Date(v.createdAt).toLocaleString('zh-CN')}
                      </span>
                    </span>
                    <span className={v.faq ? 'text-sm text-fg' : 'text-xs text-muted-foreground'}>
                      {v.faq ? v.faq.question : '没有 FAQ 正文'}
                    </span>
                    {v.faq?.answers.map((a) => (
                      <span
                        key={`${v.id}-${a}`}
                        className="line-clamp-2 text-xs text-muted-foreground"
                      >
                        {a}
                      </span>
                    ))}
                  </ButtonPrimitive>
                </li>
              ))}
            </ul>
            {canPublish && versions.versions.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">
                  {blocked
                    ? '导入批次草稿需整批发布，不能逐条上线'
                    : !selected
                      ? '选择要回退的版本'
                      : ''}
                </span>
                <div className="ml-auto flex gap-2">
                  <Button variant="outline" onClick={close} disabled={rollback.isPending}>
                    取消
                  </Button>
                  <Button
                    disabled={
                      !selected ||
                      selected.id === item.currentVersionId ||
                      blocked ||
                      rollback.isPending
                    }
                    aria-busy={rollback.isPending}
                    data-agent-confirm={
                      selected
                        ? `将 FAQ「${item.faq?.question ?? item.title}」回退到版本 ${versionLabel(selected)}`
                        : `将 FAQ「${item.faq?.question ?? item.title}」回退到所选历史版本`
                    }
                    onClick={() =>
                      selected &&
                      rollback.mutate(
                        {
                          documentId: item.id,
                          versionId: selected.id,
                          expectedVersionId: item.currentVersionId,
                        },
                        toastMut('FAQ 已回退', () => {
                          void client.invalidateQueries({ queryKey: knowledgeKeys.faq(item.id) });
                          void client.invalidateQueries({ queryKey: knowledgeKeys.faqs(baseId) });
                          close();
                        }),
                      )
                    }
                  >
                    {rollback.isPending ? '回退中…' : '回退到所选版本'}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </QueryView>
      )}
    </ModalDialog>
  );
}
