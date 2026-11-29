import { useRef } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField, SelectInput } from '../../../components/form-fields.js';
import { folderOptions } from '../../../components/knowledge/knowledge-shared.js';
import { SourceEditor } from '../../../components/source-editor.js';
import { FieldGroup } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import type { KnowledgeFolder } from '../../../lib/api.js';
import { useCreateKnowledgeManualDocument, useImportKnowledgeUrl } from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';

const manualDocumentFormSchema = z.object({
  title: z.string(),
  content: z.string(),
  tags: z.string(),
  target: z.string(),
});

export function ManualDocumentDialog({
  baseId,
  folderId,
  folders,
  onClose,
}: {
  baseId: string;
  folderId: string | null;
  folders: KnowledgeFolder[];
  onClose: () => void;
}) {
  const create = useCreateKnowledgeManualDocument(baseId);
  const finishRef = useRef<() => void>(onClose);
  const { register, control, handleSubmit, watch, formState } = useZodForm(
    manualDocumentFormSchema,
    {
      defaultValues: { title: '', content: '', tags: '', target: folderId ?? 'null' },
    },
  );
  const invalid = watch('title').trim() === '' || watch('content').trim() === '';
  const options = folderOptions(folders);

  const submit = handleSubmit((values) => {
    create.mutate(
      {
        title: values.title.trim(),
        content: values.content,
        folderId: values.target === 'null' ? null : values.target,
        tags: values.tags
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
      },
      {
        onSuccess: () => {
          toastSuccess('已创建手写文档，正在解析');
          finishRef.current();
        },
        onError: toastError,
      },
    );
  });

  return (
    <FormDialog
      onClose={onClose}
      title="手写文档"
      size="md"
      isDirty={formState.isDirty}
      isSubmitting={create.isPending}
      submitDisabled={invalid}
      submitLabel="导入"
      submittingLabel="导入中…"
      onSubmit={submit}
      confirmDiscard={{ draft: '手写文档草稿会丢失。' }}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FieldGroup>
            <FormField label="标题" htmlFor="knowledge-manual-title" required className="gap-1.5">
              <Input
                id="knowledge-manual-title"
                {...register('title')}
                maxLength={300}
                disabled={create.isPending}
              />
            </FormField>
            <FormField label="文件夹" htmlFor="knowledge-manual-folder" className="gap-1.5">
              <Controller
                control={control}
                name="target"
                render={({ field }) => (
                  <SelectInput
                    id="knowledge-manual-folder"
                    value={field.value}
                    disabled={create.isPending}
                    onValueChange={field.onChange}
                    options={options}
                  />
                )}
              />
            </FormField>
            <FormField label="标签" htmlFor="knowledge-manual-tags" className="gap-1.5">
              <Input
                id="knowledge-manual-tags"
                {...register('tags')}
                disabled={create.isPending}
                placeholder="以逗号分隔"
              />
            </FormField>
            <FormField
              label="正文（Markdown）"
              htmlFor="knowledge-manual-content"
              required
              className="gap-1.5"
            >
              <Controller
                control={control}
                name="content"
                render={({ field }) => (
                  <SourceEditor
                    id="knowledge-manual-content"
                    aria-label="正文（Markdown）"
                    value={field.value}
                    onChange={field.onChange}
                    language="markdown"
                    disabled={create.isPending}
                    className="min-h-48"
                  />
                )}
              />
            </FormField>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}

const urlImportFormSchema = z.object({ url: z.string(), target: z.string() });

export function UrlImportDialog({
  baseId,
  folderId,
  folders,
  onClose,
}: {
  baseId: string;
  folderId: string | null;
  folders: KnowledgeFolder[];
  onClose: () => void;
}) {
  const create = useImportKnowledgeUrl(baseId);
  const finishRef = useRef<() => void>(onClose);
  const { register, control, handleSubmit, watch, formState } = useZodForm(urlImportFormSchema, {
    defaultValues: { url: '', target: folderId ?? 'null' },
  });
  const urlValue = watch('url');
  const validUrl = /^https?:\/\/\S+$/i.test(urlValue.trim());
  const invalidUrl = urlValue.trim() !== '' && !validUrl;
  const options = folderOptions(folders);

  const submit = handleSubmit((values) => {
    create.mutate(
      { url: values.url.trim(), folderId: values.target === 'null' ? null : values.target },
      {
        onSuccess: () => {
          toastSuccess('已提交抓取任务');
          finishRef.current();
        },
        onError: toastError,
      },
    );
  });

  return (
    <FormDialog
      onClose={onClose}
      title="导入网址"
      size="md"
      isDirty={formState.isDirty}
      isSubmitting={create.isPending}
      submitDisabled={!validUrl}
      submitLabel="导入"
      submittingLabel="导入中…"
      onSubmit={submit}
      confirmDiscard={{ draft: '网址导入草稿会丢失。' }}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FieldGroup>
            <FormField
              label="网址"
              htmlFor="knowledge-url"
              required
              error={invalidUrl ? '请填写以 http:// 或 https:// 开头的完整地址' : null}
              description={invalidUrl ? undefined : '支持网页、PDF 与纯文本类文件，最大 32 MB。'}
              errorId="knowledge-url-error"
              descriptionId="knowledge-url-hint"
              className="gap-1.5"
            >
              <Input
                id="knowledge-url"
                type="url"
                {...register('url')}
                disabled={create.isPending}
                placeholder="https://example.com/doc"
                aria-invalid={invalidUrl}
                aria-describedby={invalidUrl ? 'knowledge-url-error' : 'knowledge-url-hint'}
              />
            </FormField>
            <FormField label="文件夹" htmlFor="knowledge-url-folder" className="gap-1.5">
              <Controller
                control={control}
                name="target"
                render={({ field }) => (
                  <SelectInput
                    id="knowledge-url-folder"
                    value={field.value}
                    disabled={create.isPending}
                    onValueChange={field.onChange}
                    options={options}
                  />
                )}
              />
            </FormField>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
