import type { KnowledgeDocument, KnowledgeDocumentVersion } from '@agentport/shared';
import { Pencil, Tags, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useController } from 'react-hook-form';
import { z } from 'zod';
import {
  FormDialog,
  FormField,
  RhfInput,
  RhfSelect,
  SelectInput,
} from '../../../components/form-fields.js';
import {
  documentStatusLabel,
  folderOptions,
  KbFormDialog,
  onToast,
  ReloadableFormDialog,
  splitCsv,
  useDialogControl,
  versionLabel,
} from '../../../components/knowledge/knowledge-shared.js';
import {
  ActionConfirm,
  DiffViewerDialog,
  ListStateBoundary,
  useActionConfirm,
} from '../../../components/list-scaffold.js';
import { SourceEditor } from '../../../components/source-editor.js';
import { Button } from '../../../components/ui/button.js';
import { FieldGroup, FieldLabel } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import { Textarea } from '../../../components/ui/textarea.js';
import {
  errorMessage,
  type KnowledgeChunk,
  type KnowledgeFolder,
  type KnowledgeTag,
} from '../../../lib/api.js';
import * as Q from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';

export function TagDialog({ baseId, onClose }: { baseId: string; onClose: () => void }) {
  const tags = Q.useKnowledgeTags(baseId);
  const create = Q.useCreateKnowledgeTag(baseId);
  const rename = Q.useRenameKnowledgeTag(baseId);
  const remove = Q.useDeleteKnowledgeTag(baseId);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const deleteConfirm = useActionConfirm<KnowledgeTag>(async (tag) => {
    await remove.mutateAsync(tag.id);
    toastSuccess('标签已删除');
  });
  const trimmed = name.trim();
  const pending = create.isPending || rename.isPending || remove.isPending;

  const submitRename = () => {
    if (!editing) return;
    const next = editing.name.trim();
    if (next === '' || next === tags.data?.find((t) => t.id === editing.id)?.name) return;
    rename.mutate(
      { tagId: editing.id, name: next },
      onToast('标签已重命名', () => setEditing(null)),
    );
  };

  return (
    <>
      <FormDialog
        onClose={onClose}
        title="管理标签"
        size="md"
        isDirty={trimmed !== ''}
        isSubmitting={pending}
        footer={null}
        confirmDiscard={{ draft: '标签草稿会丢失。' }}
      >
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate(
              trimmed,
              onToast('标签已添加', () => setName('')),
            );
          }}
        >
          <FormField label="标签名称" htmlFor="knowledge-tag-name" className="flex-1 gap-1.5">
            <Input
              id="knowledge-tag-name"
              value={name}
              maxLength={64}
              disabled={pending}
              onChange={(e) => setName(e.target.value)}
            />
          </FormField>
          <Button type="submit" disabled={pending || trimmed === ''} aria-busy={create.isPending}>
            添加
          </Button>
        </form>
        <ListStateBoundary
          isLoading={tags.isPending}
          error={tags.isError ? tags.error : undefined}
          onRetry={() => void tags.refetch()}
          loadingRows={2}
          isEmpty={(tags.data?.length ?? 0) === 0}
          empty={{ scale: 'inline', icon: <Tags aria-hidden="true" />, title: '暂无标签' }}
        >
          <ul className="flex flex-col">
            {(tags.data ?? []).map((tag) => (
              <li
                key={tag.id}
                className="flex items-center gap-2 border-b py-2 text-sm last:border-b-0"
              >
                {editing?.id === tag.id ? (
                  <form
                    className="flex min-w-0 flex-1 items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      submitRename();
                    }}
                  >
                    <FieldLabel htmlFor="knowledge-tag-rename" className="sr-only">
                      标签名称
                    </FieldLabel>
                    <Input
                      id="knowledge-tag-rename"
                      className="min-w-0 flex-1"
                      value={editing.name}
                      maxLength={64}
                      disabled={rename.isPending}
                      autoFocus
                      onChange={(e) => setEditing({ id: tag.id, name: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditing(null);
                        }
                      }}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      disabled={rename.isPending}
                      onClick={() => setEditing(null)}
                    >
                      取消
                    </Button>
                    <Button
                      type="submit"
                      disabled={
                        rename.isPending ||
                        editing.name.trim() === '' ||
                        editing.name.trim() === tag.name
                      }
                      aria-busy={rename.isPending}
                    >
                      保存
                    </Button>
                  </form>
                ) : (
                  <>
                    <span className="min-w-0 flex-1 truncate">{tag.name}</span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`重命名标签 ${tag.name}`}
                      disabled={pending}
                      onClick={() => setEditing({ id: tag.id, name: tag.name })}
                    >
                      <Pencil />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`删除标签 ${tag.name}`}
                      disabled={pending}
                      onClick={() => deleteConfirm.ask(tag)}
                    >
                      <Trash2 />
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </ListStateBoundary>
      </FormDialog>
      <ActionConfirm
        state={deleteConfirm}
        title="删除标签"
        description={(t) => `将删除标签「${t.name}」，并从所有文档上移除；文档本身不会删除。`}
      />
    </>
  );
}

const docPropsSchema = z.object({
  title: z.string().trim().min(1, '请填写文档标题').max(300, '最多 300 个字符'),
  folderId: z.string(),
  tags: z.string(),
  status: z.enum(['ready', 'disabled']),
});
const docStatusOpts = [
  { value: 'ready', label: '可检索' },
  { value: 'disabled', label: '已停用' },
];

export function DocumentDialog({
  baseId,
  document,
  folders,
  onClose,
}: {
  baseId: string;
  document: KnowledgeDocument;
  folders: KnowledgeFolder[];
  onClose: () => void;
}) {
  const update = Q.useUpdateKnowledgeDocument(baseId);
  const { finishRef, done } = useDialogControl(onClose);
  const [initial] = useState(() => ({
    title: document.title,
    folderId: document.folderId ?? 'null',
    tags: document.tags.join(', '),
    status: document.status === 'disabled' ? ('disabled' as const) : ('ready' as const),
  }));
  const { control, handleSubmit, formState } = useZodForm(docPropsSchema, {
    defaultValues: initial,
  });
  const statusEditable = document.status === 'ready' || document.status === 'disabled';
  const fp = { control, disabled: update.isPending, className: 'gap-1.5' };
  const submit = handleSubmit((v) =>
    update.mutate(
      {
        documentId: document.id,
        patch: {
          title: v.title,
          folderId: v.folderId === 'null' ? null : v.folderId,
          tags: splitCsv(v.tags),
          ...(statusEditable ? { status: v.status } : {}),
        },
      },
      done('文档已更新'),
    ),
  );

  return (
    <KbFormDialog
      onClose={onClose}
      title="编辑文档"
      size="md"
      isDirty={formState.isDirty}
      isSubmitting={update.isPending}
      onSubmit={submit}
      draft="文档属性草稿会丢失。"
      finishRef={finishRef}
    >
      <FieldGroup>
        <RhfInput {...fp} name="title" id="document-title" label="标题" required />
        <FieldGroup className="grid gap-3 sm:grid-cols-2">
          <RhfSelect
            {...fp}
            name="folderId"
            id="document-folder"
            label="文件夹"
            options={folderOptions(folders)}
          />
          {statusEditable ? (
            <RhfSelect
              {...fp}
              name="status"
              id="document-status"
              label="状态"
              options={docStatusOpts}
            />
          ) : (
            <FormField label="状态" htmlFor="document-status" className="gap-1.5">
              <Input id="document-status" value={documentStatusLabel[document.status]} disabled />
            </FormField>
          )}
        </FieldGroup>
        <RhfInput {...fp} name="tags" id="document-tags" label="标签" placeholder="以逗号分隔" />
      </FieldGroup>
    </KbFormDialog>
  );
}

const manualDocSchema = z.object({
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
  const create = Q.useCreateKnowledgeManualDocument(baseId);
  const { finishRef, done } = useDialogControl(onClose);
  const { control, handleSubmit, watch, formState } = useZodForm(manualDocSchema, {
    defaultValues: { title: '', content: '', tags: '', target: folderId ?? 'null' },
  });
  const contentField = useController({ control, name: 'content' }).field;
  const invalid = watch('title').trim() === '' || watch('content').trim() === '';
  const fp = { control, disabled: create.isPending, className: 'gap-1.5' };
  const submit = handleSubmit((v) =>
    create.mutate(
      {
        title: v.title.trim(),
        content: v.content,
        folderId: v.target === 'null' ? null : v.target,
        tags: splitCsv(v.tags),
      },
      done('已创建手写文档，正在解析'),
    ),
  );

  return (
    <KbFormDialog
      onClose={onClose}
      title="手写文档"
      size="md"
      isDirty={formState.isDirty}
      isSubmitting={create.isPending}
      submitDisabled={invalid}
      submitLabel="导入"
      submittingLabel="导入中…"
      onSubmit={submit}
      draft="手写文档草稿会丢失。"
      finishRef={finishRef}
    >
      <FieldGroup>
        <RhfInput {...fp} name="title" id="knowledge-manual-title" label="标题" required />
        <RhfSelect
          {...fp}
          name="target"
          id="knowledge-manual-folder"
          label="文件夹"
          options={folderOptions(folders)}
        />
        <RhfInput
          {...fp}
          name="tags"
          id="knowledge-manual-tags"
          label="标签"
          placeholder="以逗号分隔"
        />
        <FormField
          label="正文（Markdown）"
          htmlFor="knowledge-manual-content"
          required
          className="gap-1.5"
        >
          <SourceEditor
            id="knowledge-manual-content"
            aria-label="正文（Markdown）"
            value={contentField.value}
            onChange={contentField.onChange}
            language="markdown"
            disabled={create.isPending}
            className="min-h-48"
          />
        </FormField>
      </FieldGroup>
    </KbFormDialog>
  );
}

const urlImportSchema = z.object({
  url: z
    .string()
    .trim()
    .refine(
      (v) => v === '' || /^https?:\/\/\S+$/i.test(v),
      '请填写以 http:// 或 https:// 开头的完整地址',
    ),
  target: z.string(),
});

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
  const create = Q.useImportKnowledgeUrl(baseId);
  const { finishRef, done } = useDialogControl(onClose);
  const { control, handleSubmit, watch, formState } = useZodForm(urlImportSchema, {
    defaultValues: { url: '', target: folderId ?? 'null' },
  });
  const validUrl = /^https?:\/\/\S+$/i.test(watch('url').trim());
  const fp = { control, disabled: create.isPending, className: 'gap-1.5' };
  const submit = handleSubmit((v) =>
    create.mutate(
      { url: v.url.trim(), folderId: v.target === 'null' ? null : v.target },
      done('已提交抓取任务'),
    ),
  );

  return (
    <KbFormDialog
      onClose={onClose}
      title="导入网址"
      size="md"
      isDirty={formState.isDirty}
      isSubmitting={create.isPending}
      submitDisabled={!validUrl}
      submitLabel="导入"
      submittingLabel="导入中…"
      onSubmit={submit}
      draft="网址导入草稿会丢失。"
      finishRef={finishRef}
    >
      <FieldGroup>
        <RhfInput
          {...fp}
          name="url"
          id="knowledge-url"
          type="url"
          label="网址"
          required
          description="支持网页、PDF 与纯文本类文件，最大 32 MB。"
          placeholder="https://example.com/doc"
        />
        <RhfSelect
          {...fp}
          name="target"
          id="knowledge-url-folder"
          label="文件夹"
          options={folderOptions(folders)}
        />
      </FieldGroup>
    </KbFormDialog>
  );
}

export function DocumentDiffDialog({
  documentId,
  versions,
  selectedVersionId,
  finalFocus,
  onClose,
}: {
  documentId: string;
  versions: KnowledgeDocumentVersion[];
  selectedVersionId: string | null;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const idx = Math.max(
    versions.findIndex((v) => v.id === selectedVersionId),
    0,
  );
  const [fromVersionId, setFromVersionId] = useState(
    versions[idx + 1]?.id ?? versions[idx - 1]?.id ?? versions[0]?.id ?? '',
  );
  const [toVersionId, setToVersionId] = useState(versions[idx]?.id ?? '');
  const ready = fromVersionId !== '' && toVersionId !== '' && fromVersionId !== toVersionId;
  const diff = Q.useKnowledgeDocumentDiff(documentId, { fromVersionId, toVersionId }, ready);
  const options = versions.map((v) => ({
    value: v.id,
    label: `${versionLabel(v)}${v.isCurrent ? ' · 当前' : ''}`,
  }));

  return (
    <DiffViewerDialog
      onClose={onClose}
      title="对比版本"
      finalFocus={finalFocus}
      addedLines={ready && diff.data ? diff.data.addedLines : []}
      removedLines={ready && diff.data ? diff.data.removedLines : []}
      addedLabel={diff.data ? `新增 ${diff.data.addedLines.length} 行` : '新增行'}
      removedLabel={diff.data ? `删除 ${diff.data.removedLines.length} 行` : '删除行'}
      isLoading={ready && diff.isPending}
      error={ready && diff.isError ? diff.error : undefined}
      onRetry={() => void diff.refetch()}
      emptyTitle={ready ? '两个版本无差异' : '请选择两个不同的版本'}
      headerSlot={
        <FieldGroup className="grid gap-3 sm:grid-cols-2">
          <FormField label="对比基准" htmlFor="knowledge-diff-from" className="gap-1.5">
            <SelectInput
              id="knowledge-diff-from"
              value={fromVersionId}
              onValueChange={setFromVersionId}
              options={options}
            />
          </FormField>
          <FormField label="目标" htmlFor="knowledge-diff-to" className="gap-1.5">
            <SelectInput
              id="knowledge-diff-to"
              value={toVersionId}
              onValueChange={setToVersionId}
              options={options}
            />
          </FormField>
        </FieldGroup>
      }
    />
  );
}

const chunkFormSchema = z.object({ heading: z.string(), content: z.string() });

export function ChunkDialog({
  baseId,
  documentId,
  versionId,
  chunk,
  onClose,
  onReload,
}: {
  baseId: string;
  documentId: string;
  versionId: string | null;
  chunk?: KnowledgeChunk;
  onClose: () => void;
  onReload: () => Promise<void>;
}) {
  const update = Q.useUpdateKnowledgeChunk(baseId, documentId, versionId);
  const create = Q.useCreateKnowledgeChunk(baseId, documentId, versionId);
  const creating = chunk === undefined;
  const { finishRef } = useDialogControl(onClose);
  const { control, register, handleSubmit, watch, formState } = useZodForm(chunkFormSchema, {
    defaultValues: { heading: chunk?.heading ?? '', content: chunk?.content ?? '' },
  });
  const trimmed = watch('content').trim();
  const [error, setError] = useState<string | null>(null);
  const pending = update.isPending || create.isPending;

  if (chunk?.metadata?.imageRole === 'vector') {
    return (
      <FormDialog onClose={onClose} title="编辑分块" size="md" readOnly>
        <p className="text-sm text-muted-foreground">
          图片向量分块只能启停，正文和图片定位由图片处理生成。
        </p>
      </FormDialog>
    );
  }

  const submit = handleSubmit((v) => {
    setError(null);
    const patch = {
      content: v.content.trim(),
      heading: v.heading.trim() === '' ? null : v.heading.trim(),
    };
    const handlers = {
      onSuccess: () => {
        toastSuccess(creating ? '分块已新增，正在补建向量' : '分块已保存，正在补建向量');
        finishRef.current();
      },
      onError: (r: unknown) => setError(errorMessage(r)),
    };
    if (chunk) update.mutate({ chunkId: chunk.id, patch }, handlers);
    else create.mutate(patch, handlers);
  });

  return (
    <ReloadableFormDialog
      title={creating ? '新增分块' : '编辑分块'}
      formId="knowledge-chunk-form"
      draft="分块正文草稿会丢失。"
      isDirty={formState.isDirty}
      isSubmitting={pending}
      submitDisabled={trimmed === ''}
      submitLabel="保存"
      hasError={error !== null}
      confirmBeforeReload={formState.isDirty}
      reloadTitle="放弃未保存的更改？"
      reloadDescription="重新加载会用服务端版本覆盖当前草稿。"
      reloadConfirmLabel="放弃并重新加载"
      finishRef={finishRef}
      onReload={onReload}
      onSubmit={submit}
      onClose={onClose}
      onError={setError}
    >
      <RhfInput
        control={control}
        name="heading"
        id="knowledge-chunk-heading"
        label="标题"
        disabled={pending}
        className="gap-1.5"
      />
      <FormField label="正文" htmlFor="knowledge-chunk-content" error={error} className="gap-1.5">
        <Textarea
          id="knowledge-chunk-content"
          {...register('content')}
          rows={10}
          disabled={pending}
          aria-invalid={error !== null}
        />
      </FormField>
    </ReloadableFormDialog>
  );
}
