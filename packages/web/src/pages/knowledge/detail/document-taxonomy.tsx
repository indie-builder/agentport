import { Folder, FolderOpen, Pencil, Plus, Tags, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';

import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { RowActionsMenu, RowActionTrigger, useRowActionsMenu } from '../../../components/crud-collection.js';
import { DialogShell } from '../../../components/dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../../../components/draft-guard.js';
import { FormDialog, FormField } from '../../../components/form-dialog.js';
import { treeFolders, TreeItemButton } from '../../../components/knowledge/knowledge-common.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/states.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { Field, FieldLabel } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import type { KnowledgeFolder, KnowledgeTag } from '../../../lib/api.js';
import { guardedOpenChange, useDialogClose, useTriggerFocus } from '../../../lib/dialog-guard.js';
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

const folderSchema = z.object({ name: z.string().trim().min(1).max(120) });

export function FolderSidebar(p: {
  baseId: string;
  folders: KnowledgeFolder[];
  isPending: boolean;
  isError: boolean;
  onRetry: () => void;
  folderId: string | undefined;
  onFolderChange: (id: string | undefined) => void;
  canManage: boolean;
}) {
  const deleteFolder = useDeleteKnowledgeFolder(p.baseId);
  const menu = useRowActionsMenu<KnowledgeFolder>();
  const trig = useTriggerFocus();
  const [dialog, setDialog] = useState<
    { mode: 'create'; parentId: string | null } | { mode: 'rename'; folder: KnowledgeFolder } | null
  >(null);
  const [deleting, setDeleting] = useState<KnowledgeFolder | null>(null);
  const createdIdRef = useRef<string | null>(null);

  const rows = [
    { id: 'all', label: '全部文档', depth: 0 },
    { id: 'null', label: '未分类', depth: 0 },
    ...treeFolders(p.folders),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-medium text-fg">文件夹</h2>
        {p.canManage && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="新建文件夹"
            title="新建文件夹"
            onClick={(e) => {
              trig.track(e);
              setDialog({ mode: 'create', parentId: null });
            }}
          >
            <Plus />
          </Button>
        )}
      </div>
      {p.isPending && <LoadingState rows={3} />}
      {p.isError && (
        <Button variant="link" size="xs" onClick={p.onRetry}>
          文件夹没有加载出来，重试
        </Button>
      )}
      <ul className="flex flex-col">
        {rows.map((f) => {
          const entry = f.id === 'all' || f.id === 'null' ? null : p.folders.find((x) => x.id === f.id);
          return (
            <li key={f.id} className="group/folder flex items-center gap-0.5">
              <TreeItemButton
                active={(p.folderId ?? 'all') === f.id}
                depth={f.depth}
                className="flex-1 items-center gap-1.5"
                onClick={() => p.onFolderChange(f.id === 'all' ? undefined : f.id)}
              >
                {f.depth === 0 ? (
                  <FolderOpen className="size-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <Folder className="size-3.5 shrink-0" aria-hidden="true" />
                )}
                <span className="truncate">{f.label}</span>
              </TreeItemButton>
              {entry && p.canManage && (
                <span className="inline-flex transition-opacity duration-150 ease-out-soft [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/folder:opacity-100 group-focus-within/folder:opacity-100 has-focus-visible:opacity-100 has-data-open:opacity-100">
                  <RowActionTrigger
                    menu={menu}
                    row={entry}
                    label={`文件夹操作 ${entry.name}`}
                    onTrigger={trig.capture}
                  />
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {dialog && (
        <FolderDialog
          baseId={p.baseId}
          state={dialog}
          finalFocus={trig.finalFocus}
          onCreated={(f) => {
            createdIdRef.current = f.id;
          }}
          onClose={() => {
            setDialog(null);
            const id = createdIdRef.current;
            if (id) {
              createdIdRef.current = null;
              p.onFolderChange(id);
            }
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          open
          title="删除文件夹"
          description={`将删除「${deleting.name}」及其子文件夹。其中的文档会移到未分类，不会被删除。`}
          finalFocus={trig.finalFocus}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await deleteFolder.mutateAsync(deleting.id);
            if (p.folderId === deleting.id) p.onFolderChange(undefined);
            toastSuccess('文件夹已删除');
          }}
        />
      )}
      <RowActionsMenu
        menu={menu}
        items={(e) => [
          { label: '重命名', icon: Pencil, onSelect: () => setDialog({ mode: 'rename', folder: e }) },
          { label: '新建子文件夹', icon: Plus, onSelect: () => setDialog({ mode: 'create', parentId: e.id }) },
          { label: '删除', icon: Trash2, danger: true, onSelect: () => setDeleting(e) },
        ]}
      />
    </div>
  );
}

function FolderDialog(p: {
  baseId: string;
  state: { mode: 'create'; parentId: string | null } | { mode: 'rename'; folder: KnowledgeFolder };
  onClose: () => void;
  onCreated: (f: KnowledgeFolder) => void;
  finalFocus: () => HTMLElement | null;
}) {
  const create = useCreateKnowledgeFolder(p.baseId);
  const update = useUpdateKnowledgeFolder(p.baseId);
  const renaming = p.state.mode === 'rename';
  return (
    <FormDialog
      title={renaming ? '重命名文件夹' : '新建文件夹'}
      onClose={p.onClose}
      finalFocus={p.finalFocus}
      schema={folderSchema}
      draft="文件夹名称草稿会丢失。"
      submitLabel={renaming ? '保存' : '创建'}
      defaultValues={{ name: p.state.mode === 'rename' ? p.state.folder.name : '' }}
      onSubmit={async (v) => {
        if (p.state.mode === 'rename') {
          await update.mutateAsync({ folderId: p.state.folder.id, patch: { name: v.name } });
          toastSuccess('文件夹已重命名');
        } else {
          const f = await create.mutateAsync({ parentId: p.state.parentId, name: v.name });
          toastSuccess('文件夹已创建');
          p.onCreated(f);
        }
      }}
    >
      {(form, { pending }) => <FormField control={form.control} name="name" label="名称" required disabled={pending} />}
    </FormDialog>
  );
}

export function TagDialog(p: { baseId: string; onClose: () => void }) {
  const tags = useKnowledgeTags(p.baseId);
  const create = useCreateKnowledgeTag(p.baseId);
  const rename = useRenameKnowledgeTag(p.baseId);
  const remove = useDeleteKnowledgeTag(p.baseId);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeTag | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const editingId = editing?.id ?? null;
  useEffect(() => {
    if (editingId) renameInputRef.current?.focus();
  }, [editingId]);
  const trimmed = name.trim();
  const pending = create.isPending || rename.isPending || remove.isPending;
  const dialog = useDialogClose(p.onClose);
  const guard = useDraftGuard(trimmed !== '', pending, dialog.close);

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(pending, guard.close)}
      >
        <DialogShell title="管理标签" closeDisabled={pending}>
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
            <Field className="flex-1 gap-1.5">
              <FieldLabel htmlFor="knowledge-tag-name">标签名称</FieldLabel>
              <Input
                id="knowledge-tag-name"
                value={name}
                maxLength={64}
                disabled={pending}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Button type="submit" disabled={pending || !trimmed} aria-busy={create.isPending}>
              添加
            </Button>
          </form>
          {tags.isPending ? (
            <div className="mt-3">
              <LoadingState rows={2} />
            </div>
          ) : tags.isError ? (
            <div className="mt-3">
              <ErrorState error={tags.error} onRetry={() => void tags.refetch()} />
            </div>
          ) : !tags.data?.length ? (
            <EmptyState variant="idle" scale="inline" icon={<Tags aria-hidden="true" />} title="暂无标签" />
          ) : (
            <ul className="mt-3 flex flex-col">
              {tags.data.map((t) => (
                <li key={t.id} className="flex items-center gap-2 border-b py-2 text-sm last:border-b-0">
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
                        ref={renameInputRef}
                        id="knowledge-tag-rename"
                        className="min-w-0 flex-1"
                        value={editing.name}
                        maxLength={64}
                        disabled={rename.isPending}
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
                        disabled={rename.isPending || !editing.name.trim() || editing.name.trim() === t.name}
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
          )}
        </DialogShell>
      </Dialog>
      <DraftGuardDialogs guard={guard} draft="标签草稿会丢失。" pending={pending} />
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
