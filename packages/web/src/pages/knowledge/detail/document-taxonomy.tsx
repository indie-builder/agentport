import { createMenuController } from '@ui-sdk/react/menu';
import { EllipsisVertical, Folder, FolderOpen, Pencil, Plus, Tags, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { FormDialog, FormField } from '../../../components/form-dialog.js';
import {
  focusOf,
  LField,
  MenuItems,
  ModalDialog,
  QueryView,
  TreeItemButton,
  treeFolders,
} from '../../../components/knowledge/knowledge-shared.js';
import { LoadingState } from '../../../components/states.js';
import { Button } from '../../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import { FieldLabel } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import type { KnowledgeFolder, KnowledgeTag } from '../../../lib/api.js';
import {
  useCreateKnowledgeFolder,
  useCreateKnowledgeTag,
  useDeleteKnowledgeFolder,
  useDeleteKnowledgeTag,
  useKnowledgeTags,
  useRenameKnowledgeTag,
  useUpdateKnowledgeFolder,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';

const folderSchema = z.object({
  name: z.string().trim().min(1, '请填写名称').max(120, '最多 120 个字符'),
});

export function FolderSidebar({
  baseId,
  folders,
  isPending,
  isError,
  onRetry,
  folderId,
  onFolderChange,
  canManage,
}: {
  baseId: string;
  folders: KnowledgeFolder[];
  isPending: boolean;
  isError: boolean;
  onRetry: () => void;
  folderId: string | undefined;
  onFolderChange: (id: string | undefined) => void;
  canManage: boolean;
}) {
  const deleteFolder = useDeleteKnowledgeFolder(baseId);
  const [menu] = useState(() => createMenuController<KnowledgeFolder>());
  const trigRef = useRef<HTMLElement | null>(null);
  const [dialog, setDialog] = useState<
    { mode: 'create'; parentId: string | null } | { mode: 'rename'; folder: KnowledgeFolder } | null
  >(null);
  const [deleting, setDeleting] = useState<KnowledgeFolder | null>(null);
  const [createdId, setCreatedId] = useState<string | null>(null);
  useEffect(() => {
    if (!dialog && createdId) {
      onFolderChange(createdId);
      setCreatedId(null);
    }
  }, [createdId, dialog, onFolderChange]);

  const rows = [
    { id: 'all', label: '全部文档', depth: 0 },
    { id: 'null', label: '未分类', depth: 0 },
    ...treeFolders(folders),
  ];
  const mark = (e: { currentTarget: HTMLElement }) => {
    trigRef.current = e.currentTarget;
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-medium text-fg">文件夹</h2>
        {canManage && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="新建文件夹"
            title="新建文件夹"
            onClick={() => setDialog({ mode: 'create', parentId: null })}
          >
            <Plus />
          </Button>
        )}
      </div>
      {isPending && <LoadingState rows={3} />}
      {isError && (
        <Button variant="link" size="xs" onClick={onRetry}>
          文件夹没有加载出来，重试
        </Button>
      )}
      <ul className="flex flex-col">
        {rows.map((f) => {
          const entry =
            f.id === 'all' || f.id === 'null' ? null : folders.find((x) => x.id === f.id);
          return (
            <li key={f.id} className="group/folder flex items-center gap-0.5">
              <TreeItemButton
                active={(folderId ?? 'all') === f.id}
                depth={f.depth}
                className="flex-1 items-center gap-1.5"
                onClick={() => onFolderChange(f.id === 'all' ? undefined : f.id)}
              >
                {f.depth === 0 ? (
                  <FolderOpen className="size-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <Folder className="size-3.5 shrink-0" aria-hidden="true" />
                )}
                <span className="truncate">{f.label}</span>
              </TreeItemButton>
              {entry && canManage && (
                <span className="inline-flex transition-opacity duration-150 ease-out-soft [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/folder:opacity-100 group-focus-within/folder:opacity-100 has-focus-visible:opacity-100 has-data-open:opacity-100">
                  <DropdownMenuTrigger
                    controller={menu}
                    payload={entry}
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`文件夹操作 ${entry.name}`}
                        onFocus={mark}
                        onPointerDown={mark}
                        onClick={mark}
                      >
                        <EllipsisVertical />
                      </Button>
                    }
                  />
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {dialog && (
        <FolderDialog
          baseId={baseId}
          state={dialog}
          finalFocus={focusOf(trigRef.current)}
          onCreated={(f) => setCreatedId(f.id)}
          onClose={() => setDialog(null)}
        />
      )}
      {deleting && (
        <ConfirmDialog
          open
          title="删除文件夹"
          description={`将删除「${deleting.name}」及其子文件夹。其中的文档会移到未分类，不会被删除。`}
          finalFocus={focusOf(trigRef.current)}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await deleteFolder.mutateAsync(deleting.id);
            if (folderId === deleting.id) onFolderChange(undefined);
            toastSuccess('文件夹已删除');
          }}
        />
      )}
      <DropdownMenu controller={menu}>
        <DropdownMenuContent align="end" sideOffset={4} className="w-40">
          {(s) => {
            const e = s.payload as KnowledgeFolder | undefined;
            return e ? (
              <MenuItems
                items={[
                  {
                    label: '重命名',
                    icon: Pencil,
                    onSelect: () => setDialog({ mode: 'rename', folder: e }),
                  },
                  {
                    label: '新建子文件夹',
                    icon: Plus,
                    onSelect: () => setDialog({ mode: 'create', parentId: e.id }),
                  },
                  {
                    label: '删除',
                    icon: Trash2,
                    variant: 'destructive',
                    onSelect: () => setDeleting(e),
                  },
                ]}
              />
            ) : null;
          }}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function FolderDialog({
  baseId,
  state,
  onClose,
  onCreated,
  finalFocus,
}: {
  baseId: string;
  state: { mode: 'create'; parentId: string | null } | { mode: 'rename'; folder: KnowledgeFolder };
  onClose: () => void;
  onCreated: (f: KnowledgeFolder) => void;
  finalFocus: () => HTMLElement | null;
}) {
  const create = useCreateKnowledgeFolder(baseId);
  const update = useUpdateKnowledgeFolder(baseId);
  return (
    <FormDialog
      title={state.mode === 'rename' ? '重命名文件夹' : '新建文件夹'}
      onClose={onClose}
      finalFocus={finalFocus}
      schema={folderSchema}
      draft="文件夹名称草稿会丢失。"
      submitLabel={state.mode === 'rename' ? '保存' : '创建'}
      defaultValues={{ name: state.mode === 'rename' ? state.folder.name : '' }}
      onSubmit={async (v) => {
        if (state.mode === 'rename') {
          await update.mutateAsync({ folderId: state.folder.id, patch: { name: v.name } });
          toastSuccess('文件夹已重命名');
        } else {
          const f = await create.mutateAsync({ parentId: state.parentId, name: v.name });
          toastSuccess('文件夹已创建');
          onCreated(f);
        }
      }}
    >
      {(form, { pending }) => (
        <FormField control={form.control} name="name" label="名称" required disabled={pending} />
      )}
    </FormDialog>
  );
}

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

  return (
    <>
      <ModalDialog
        title="管理标签"
        pending={pending}
        dirty={trimmed !== ''}
        draft="标签草稿会丢失。"
        onClose={onClose}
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
          <LField id="knowledge-tag-name" label="标签名称" className="flex-1">
            <Input
              id="knowledge-tag-name"
              value={name}
              maxLength={64}
              disabled={pending}
              onChange={(e) => setName(e.target.value)}
            />
          </LField>
          <Button type="submit" disabled={pending || !trimmed} aria-busy={create.isPending}>
            添加
          </Button>
        </form>
        <QueryView
          pending={tags.isPending}
          error={tags.isError ? tags.error : null}
          onRetry={() => void tags.refetch()}
          rows={2}
          empty={Boolean(tags.data && !tags.data.length)}
          emptyProps={{
            variant: 'idle',
            scale: 'inline',
            icon: <Tags aria-hidden="true" />,
            title: '暂无标签',
          }}
        >
          <ul className="mt-3 flex flex-col">
            {(tags.data ?? []).map((t) => (
              <li
                key={t.id}
                className="flex items-center gap-2 border-b py-2 text-sm last:border-b-0"
              >
                {editing?.id === t.id ? (
                  <form
                    className="flex min-w-0 flex-1 items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const next = editing.name.trim();
                      if (next && next !== t.name)
                        rename.mutate(
                          { tagId: t.id, name: next },
                          {
                            onSuccess: () => {
                              setEditing(null);
                              toastSuccess('标签已重命名');
                            },
                            onError: toastError,
                          },
                        );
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
                      onChange={(e) => setEditing({ id: t.id, name: e.target.value })}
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
                        rename.isPending || !editing.name.trim() || editing.name.trim() === t.name
                      }
                      aria-busy={rename.isPending}
                    >
                      保存
                    </Button>
                  </form>
                ) : (
                  <>
                    <span className="min-w-0 flex-1 truncate">{t.name}</span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`重命名标签 ${t.name}`}
                      disabled={pending}
                      onClick={() => setEditing({ id: t.id, name: t.name })}
                    >
                      <Pencil />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`删除标签 ${t.name}`}
                      disabled={pending}
                      onClick={() => setDeleting(t)}
                    >
                      <Trash2 />
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </QueryView>
      </ModalDialog>
      {deleting && (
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
      )}
    </>
  );
}
