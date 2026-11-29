import type { KnowledgeDocument } from '@agentport/shared';
import { Pencil, Tags, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { FormDialog, FormField, SelectInput } from '../../../components/form-fields.js';
import {
  documentStatusLabel,
  folderOptions,
} from '../../../components/knowledge/knowledge-shared.js';
import { ListStateBoundary } from '../../../components/list-scaffold.js';
import { Button } from '../../../components/ui/button.js';
import { FieldGroup, FieldLabel } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import type { KnowledgeFolder, KnowledgeTag } from '../../../lib/api.js';
import {
  useCreateKnowledgeTag,
  useDeleteKnowledgeTag,
  useKnowledgeTags,
  useRenameKnowledgeTag,
  useUpdateKnowledgeDocument,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';

export function TagDialog({ baseId, onClose }: { baseId: string; onClose: () => void }) {
  const tags = useKnowledgeTags(baseId);
  const create = useCreateKnowledgeTag(baseId);
  const rename = useRenameKnowledgeTag(baseId);
  const remove = useDeleteKnowledgeTag(baseId);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeTag | null>(null);
  const trimmed = name.trim();
  const pending = create.isPending || rename.isPending || remove.isPending;

  const submitRename = (): void => {
    if (!editing) return;
    const next = editing.name.trim();
    const current = tags.data?.find((t) => t.id === editing.id)?.name;
    if (next === '' || next === current) return;
    rename.mutate(
      { tagId: editing.id, name: next },
      {
        onSuccess: () => {
          setEditing(null);
          toastSuccess('标签已重命名');
        },
        onError: toastError,
      },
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
            create.mutate(trimmed, {
              onSuccess: () => {
                setName('');
                toastSuccess('标签已添加');
              },
              onError: toastError,
            });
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
                        if (e.key !== 'Escape') return;
                        e.preventDefault();
                        setEditing(null);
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
                      onClick={() => setDeleting(tag)}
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
      {deleting ? (
        <ConfirmDialog
          open
          title="删除标签"
          description={`将删除标签「${deleting.name}」，并从所有文档上移除；文档本身不会删除。`}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await remove.mutateAsync(deleting.id);
            toastSuccess('标签已删除');
          }}
        />
      ) : null}
    </>
  );
}

const documentPropertiesSchema = z.object({
  title: z.string().trim().min(1, '请填写文档标题').max(300, '最多 300 个字符'),
  folderId: z.string(),
  tags: z.string(),
  status: z.enum(['ready', 'disabled']),
});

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
  const update = useUpdateKnowledgeDocument(baseId);
  const finishRef = useRef<() => void>(onClose);
  const [initial] = useState(() => ({
    title: document.title,
    folderId: document.folderId ?? 'null',
    tags: document.tags.join(', '),
    status: document.status === 'disabled' ? ('disabled' as const) : ('ready' as const),
  }));
  const { register, control, handleSubmit, formState } = useZodForm(documentPropertiesSchema, {
    defaultValues: initial,
  });
  const statusEditable = document.status === 'ready' || document.status === 'disabled';

  const submit = handleSubmit((values) => {
    update.mutate(
      {
        documentId: document.id,
        patch: {
          title: values.title,
          folderId: values.folderId === 'null' ? null : values.folderId,
          tags: values.tags
            .split(',')
            .map((i) => i.trim())
            .filter(Boolean),
          ...(statusEditable ? { status: values.status } : {}),
        },
      },
      {
        onSuccess: () => {
          toastSuccess('文档已更新');
          finishRef.current();
        },
        onError: toastError,
      },
    );
  });

  return (
    <FormDialog
      onClose={onClose}
      title="编辑文档"
      size="md"
      isDirty={formState.isDirty}
      isSubmitting={update.isPending}
      onSubmit={submit}
      confirmDiscard={{ draft: '文档属性草稿会丢失。' }}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FieldGroup>
            <FormField
              label="标题"
              htmlFor="document-title"
              required
              error={formState.errors.title?.message}
              errorId="document-title-error"
              className="gap-1.5"
            >
              <Input
                id="document-title"
                {...register('title')}
                maxLength={300}
                disabled={update.isPending}
                aria-required="true"
                aria-invalid={Boolean(formState.errors.title)}
                aria-describedby={formState.errors.title ? 'document-title-error' : undefined}
              />
            </FormField>
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <FormField label="文件夹" htmlFor="document-folder" className="gap-1.5">
                <Controller
                  control={control}
                  name="folderId"
                  render={({ field }) => (
                    <SelectInput
                      id="document-folder"
                      value={field.value}
                      disabled={update.isPending}
                      onValueChange={field.onChange}
                      options={folderOptions(folders)}
                    />
                  )}
                />
              </FormField>
              <FormField label="状态" htmlFor="document-status" className="gap-1.5">
                {statusEditable ? (
                  <Controller
                    control={control}
                    name="status"
                    render={({ field }) => (
                      <SelectInput
                        id="document-status"
                        value={field.value}
                        disabled={update.isPending}
                        onValueChange={(next) => {
                          if (next === 'ready' || next === 'disabled') field.onChange(next);
                        }}
                        options={[
                          { value: 'ready', label: '可检索' },
                          { value: 'disabled', label: '已停用' },
                        ]}
                      />
                    )}
                  />
                ) : (
                  <Input
                    id="document-status"
                    value={documentStatusLabel[document.status]}
                    disabled
                  />
                )}
              </FormField>
            </FieldGroup>
            <FormField label="标签" htmlFor="document-tags" className="gap-1.5">
              <Input
                id="document-tags"
                {...register('tags')}
                disabled={update.isPending}
                placeholder="以逗号分隔"
              />
            </FormField>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
