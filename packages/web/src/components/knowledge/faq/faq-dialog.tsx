import { Plus, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import type { KnowledgeFaq, KnowledgeFaqDetail, KnowledgeFolder } from '../../../lib/api.js';
import { errorMessage } from '../../../lib/api.js';
import {
  useCreateKnowledgeFaq,
  useKnowledgeFaq,
  useUpdateKnowledgeFaq,
} from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import { FormDialog, FormField, SelectInput } from '../../form-fields.js';
import { RequiredMark } from '../../required-mark.js';
import { ErrorState, LoadingState } from '../../states.js';
import { Button } from '../../ui/button.js';
import { Field, FieldError, FieldGroup, FieldLegend, FieldSet } from '../../ui/field.js';
import { Input } from '../../ui/input.js';
import { Switch } from '../../ui/switch.js';
import { Textarea } from '../../ui/textarea.js';
import { folderOptions } from '../knowledge-shared.js';
import {
  type FaqForm,
  faqFormSchema,
  indexedErrorMessage,
  rootErrorMessage,
  splitQuestions,
} from './faq-shared.js';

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
  const detail = useKnowledgeFaq(documentId ?? null);
  if (documentId === undefined) {
    return (
      <FaqEditorForm
        baseId={baseId}
        folders={folders}
        initialFolderId={initialFolderId}
        onClose={onClose}
      />
    );
  }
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
  const create = useCreateKnowledgeFaq(baseId);
  const update = useUpdateKnowledgeFaq(baseId);
  const pending = create.isPending || update.isPending;
  const [error, setError] = useState<string | null>(null);
  const [initialDetail] = useState(() => detail);
  const finishRef = useRef<() => void>(onClose);
  const form = useZodForm(faqFormSchema, {
    defaultValues: {
      title: initialDetail?.document.title ?? '',
      question: initialDetail?.faq?.question ?? '',
      similarQuestions: initialDetail?.faq?.similarQuestions.join('\n') ?? '',
      negativeQuestions: initialDetail?.faq?.negativeQuestions.join('\n') ?? '',
      answers:
        initialDetail?.faq?.answers !== undefined && initialDetail.faq.answers.length > 0
          ? initialDetail.faq.answers
          : [''],
      folderId: initialDetail?.document.folderId ?? initialFolderId ?? 'null',
      tags: initialDetail?.document.tags.join(', ') ?? '',
      answerStrategy: initialDetail?.faq?.answerStrategy ?? 'all',
      isRecommended: initialDetail?.faq?.isRecommended ?? true,
    } satisfies FaqForm,
  });
  const answers = form.watch('answers');
  const answerStrategy = form.watch('answerStrategy');
  const isRecommended = form.watch('isRecommended');
  const options = folderOptions(folders);
  const expectedVersionId = initialDetail?.draftVersion?.id ?? initialDetail?.publishedVersion?.id;
  const answerErrors = form.formState.errors.answers;
  const answersRootError = rootErrorMessage(answerErrors);

  const submit = form.handleSubmit((values) => {
    setError(null);
    const faq: KnowledgeFaq = {
      question: values.question.trim(),
      similarQuestions: splitQuestions(values.similarQuestions),
      negativeQuestions: splitQuestions(values.negativeQuestions),
      answers: values.answers.map((answer) => answer.trim()).filter(Boolean),
      answerStrategy: values.answerStrategy,
      isRecommended: values.isRecommended,
    };
    const common = {
      ...(values.title.trim() === '' ? {} : { title: values.title.trim() }),
      faq,
      folderId: values.folderId === 'null' ? null : values.folderId,
      tags: values.tags
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean),
    };
    const onSuccess = (): void => {
      toastSuccess('FAQ 草稿已保存，发布后可召回');
      finishRef.current();
    };
    if (initialDetail) {
      if (expectedVersionId === undefined) {
        setError('当前 FAQ 没有可编辑的版本，请刷新后重试。');
        return;
      }
      update.mutate(
        { documentId: initialDetail.document.id, ...common, expectedVersionId },
        { onSuccess, onError: (reason) => setError(errorMessage(reason)) },
      );
      return;
    }
    create.mutate(common, {
      onSuccess,
      onError: (reason) => setError(errorMessage(reason)),
    });
  });

  return (
    <FormDialog
      title={initialDetail ? '编辑 FAQ' : '新建 FAQ'}
      className="max-w-190 sm:max-w-190"
      isDirty={form.formState.isDirty}
      isSubmitting={pending}
      submitLabel="保存草稿"
      submittingLabel="保存中…"
      error={error}
      confirmDiscard={{ draft: 'FAQ 草稿会丢失。' }}
      onSubmit={() => submit()}
      onClose={onClose}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <>
            {detailError ? (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-item border border-line px-3 py-2 text-xs text-danger"
              >
                <span className="min-w-0 flex-1">{errorMessage(detailError)}</span>
                {onRetryDetail ? (
                  <Button type="button" variant="outline" size="sm" onClick={onRetryDetail}>
                    重试
                  </Button>
                ) : null}
              </div>
            ) : null}
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <FormField
                label="标题"
                htmlFor="faq-title"
                error={form.formState.errors.title?.message}
                className="gap-1.5"
              >
                <Input
                  {...form.register('title')}
                  id="faq-title"
                  disabled={pending}
                  placeholder="默认使用标准问"
                  aria-invalid={Boolean(form.formState.errors.title)}
                />
              </FormField>
              <FormField label="文件夹" htmlFor="faq-folder" className="gap-1.5">
                <SelectInput
                  id="faq-folder"
                  value={form.watch('folderId')}
                  disabled={pending}
                  options={options}
                  onValueChange={(next) =>
                    form.setValue('folderId', next, { shouldDirty: true, shouldValidate: true })
                  }
                />
              </FormField>
            </FieldGroup>
            <FormField
              label="标准问"
              htmlFor="faq-question"
              required
              error={form.formState.errors.question?.message}
              className="gap-1.5"
            >
              <Input
                {...form.register('question')}
                id="faq-question"
                disabled={pending}
                aria-invalid={Boolean(form.formState.errors.question)}
              />
            </FormField>
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <FormField label="相似问" htmlFor="faq-similar" className="gap-1.5">
                <Textarea
                  {...form.register('similarQuestions')}
                  id="faq-similar"
                  rows={4}
                  disabled={pending}
                  placeholder="每行一个"
                />
              </FormField>
              <FormField label="反例问题" htmlFor="faq-negative" className="gap-1.5">
                <Textarea
                  {...form.register('negativeQuestions')}
                  id="faq-negative"
                  rows={4}
                  disabled={pending}
                  placeholder="每行一个；规范化后完全相同才排除该 FAQ"
                />
              </FormField>
            </FieldGroup>
            <FieldSet className="gap-1.5">
              <FieldLegend
                variant="label"
                inline
                tone={form.formState.errors.answers ? 'danger' : 'default'}
              >
                答案 <RequiredMark />
              </FieldLegend>
              <div className="flex flex-col gap-2">
                {answers.map((_answer, index) => {
                  const message = indexedErrorMessage(answerErrors, index);
                  const answerError = message ?? answersRootError;
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: 答案按表单顺序渲染，不提供排序
                    <div key={`answer-${index}`} className="flex items-start gap-2">
                      <Field className="min-w-0 flex-1 gap-1" invalid={Boolean(answerError)}>
                        <Textarea
                          {...form.register(`answers.${index}`)}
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
                          form.setValue(
                            'answers',
                            answers.filter((_, item) => item !== index),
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
                  onClick={() => form.setValue('answers', [...answers, ''], { shouldDirty: true })}
                >
                  <Plus data-icon="inline-start" aria-hidden="true" /> 添加答案
                </Button>
              </div>
              <FieldError id="faq-answers-error">{answersRootError}</FieldError>
            </FieldSet>
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <FormField
                label="答案策略"
                htmlFor="faq-answer-strategy"
                description="只影响检索命中；管理详情与导出始终保留全部答案。"
                className="gap-1.5"
              >
                <SelectInput
                  id="faq-answer-strategy"
                  value={answerStrategy}
                  disabled={pending}
                  options={[
                    { value: 'all', label: '全部答案' },
                    { value: 'random', label: '随机一条' },
                  ]}
                  onValueChange={(next) => {
                    if (next === 'all' || next === 'random') {
                      form.setValue('answerStrategy', next, {
                        shouldDirty: true,
                        shouldValidate: true,
                      });
                    }
                  }}
                />
              </FormField>
              <FormField label="推荐" htmlFor="faq-recommended" className="gap-1.5">
                <span className="flex h-8 items-center gap-2">
                  <Switch
                    id="faq-recommended"
                    checked={isRecommended}
                    disabled={pending}
                    onCheckedChange={(checked) =>
                      form.setValue('isRecommended', checked, { shouldDirty: true })
                    }
                  />
                  <span className="text-xs text-muted-foreground">
                    {isRecommended ? '可被推荐筛选命中' : '不参与推荐筛选'}
                  </span>
                </span>
              </FormField>
            </FieldGroup>
            <FormField label="标签" htmlFor="faq-tags" className="gap-1.5">
              <Input
                {...form.register('tags')}
                id="faq-tags"
                disabled={pending}
                placeholder="以逗号分隔"
              />
            </FormField>
          </>
        );
      }}
    </FormDialog>
  );
}
