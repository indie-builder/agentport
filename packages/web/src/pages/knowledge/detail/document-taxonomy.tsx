import type { KnowledgeDocument } from '@agentport/shared';
import {
  ChevronRight,
  Folder,
  FolderOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Tags,
  Trash2,
} from 'lucide-react';
import { type DragEvent, useEffect, useMemo, useRef, useState } from 'react';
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
import { cn } from '../../../lib/cn.js';
import { guardedOpenChange, useDialogClose, useTriggerFocus } from '../../../lib/dialog-guard.js';
import { isImeComposing } from '../../../lib/ime.js';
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

export const DOCS_DND_MIME = 'application/x-agentport-docs';

function hasDraggedDocs(e: DragEvent): boolean {
  return Array.from(e.dataTransfer.types).includes(DOCS_DND_MIME);
}

function readDraggedDocIds(e: DragEvent): string[] {
  const raw = e.dataTransfer.getData(DOCS_DND_MIME);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  } catch {
    return [];
  }
}

const folderSchema = z.object({ name: z.string().trim().min(1).max(120) });

export function computeRecursiveFolderCounts(
  folders: readonly KnowledgeFolder[],
  docs: readonly Pick<KnowledgeDocument, 'folderId'>[],
): Map<string, number> {
  const direct = new Map<string, number>();
  let uncategorized = 0;
  for (const doc of docs) {
    if (!doc.folderId) {
      uncategorized += 1;
    } else {
      direct.set(doc.folderId, (direct.get(doc.folderId) ?? 0) + 1);
    }
  }
  const children = new Map<string, string[]>();
  for (const f of folders) {
    if (!f.parentId) continue;
    const list = children.get(f.parentId) ?? [];
    list.push(f.id);
    children.set(f.parentId, list);
  }
  const totals = new Map<string, number>();
  const visiting = new Set<string>();
  const sum = (id: string): number => {
    const cached = totals.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return direct.get(id) ?? 0;
    visiting.add(id);
    let n = direct.get(id) ?? 0;
    for (const childId of children.get(id) ?? []) n += sum(childId);
    visiting.delete(id);
    totals.set(id, n);
    return n;
  };
  for (const f of folders) sum(f.id);
  totals.set('all', docs.length);
  totals.set('null', uncategorized);
  return totals;
}

export function FolderSidebar(p: {
  baseId: string;
  folders: KnowledgeFolder[];
  folderCounts?: ReadonlyMap<string, number> | undefined;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  isPending: boolean;
  isError: boolean;
  onRetry: () => void;
  folderId: string | undefined;
  onFolderChange: (id: string | undefined) => void;
  onDropDocuments?: ((docIds: string[], targetFolderId: string | null) => void) | undefined;
  canManage: boolean;
}) {
  const deleteFolder = useDeleteKnowledgeFolder(p.baseId);
  const updateFolder = useUpdateKnowledgeFolder(p.baseId);
  const menu = useRowActionsMenu<KnowledgeFolder>();
  const trig = useTriggerFocus();
  const [createDialog, setCreateDialog] = useState<{ parentId: string | null } | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeFolder | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const createdIdRef = useRef<string | null>(null);

  const renamingId = renaming?.id ?? null;
  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingId]);

  const rows = [
    { id: 'all', label: '全部文档', depth: 0 },
    { id: 'null', label: '未分类', depth: 0 },
    ...treeFolders(p.folders),
  ];

  const commitInlineRename = () => {
    if (!renaming) return;
    const current = p.folders.find((f) => f.id === renaming.id);
    const next = renaming.name.trim();
    setRenaming(null);
    if (!current || !next || next === current.name) return;
    updateFolder.mutate(
      { folderId: current.id, patch: { name: next } },
      {
        onSuccess: () => toastSuccess('文件夹已重命名'),
        onError: toastError,
      },
    );
  };

  const dndHandlers = (rowId: string) => {
    if (!p.canManage || !p.onDropDocuments || rowId === 'all') return {};
    const targetFolderId = rowId === 'null' ? null : rowId;
    return {
      onDragOver: (e: DragEvent) => {
        if (!hasDraggedDocs(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (dropTarget !== rowId) setDropTarget(rowId);
      },
      onDragLeave: () => {
        if (dropTarget === rowId) setDropTarget(null);
      },
      onDrop: (e: DragEvent) => {
        if (!hasDraggedDocs(e)) return;
        e.preventDefault();
        setDropTarget(null);
        const ids = readDraggedDocIds(e);
        if (ids.length) p.onDropDocuments?.(ids, targetFolderId);
      },
    };
  };

  if (p.collapsed) {
    return (
      <div className="flex w-11 shrink-0 flex-col items-center gap-1.5 border-r border-line pr-2">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="展开文件夹栏"
          title="展开文件夹栏"
          onClick={p.onToggleCollapsed}
        >
          <PanelLeftOpen aria-hidden="true" />
        </Button>
        {p.canManage && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="新建文件夹"
            title="新建文件夹"
            onClick={(e) => {
              trig.track(e);
              setCreateDialog({ parentId: null });
            }}
          >
            <Plus aria-hidden="true" />
          </Button>
        )}
        <ul className="mt-1 flex flex-col items-center gap-1">
          {rows.map((f) => {
            const active = (p.folderId ?? 'all') === f.id;
            const count = p.folderCounts?.get(f.id);
            const title = count !== undefined ? `${f.label}（${count}）` : f.label;
            return (
              <li
                key={f.id}
                className={cn('rounded-item', dropTarget === f.id && 'bg-selected ring-2 ring-ring outline-none')}
                {...dndHandlers(f.id)}
              >
                <Button
                  variant={active ? 'secondary' : 'ghost'}
                  size="icon-sm"
                  aria-label={title}
                  aria-current={active ? 'true' : undefined}
                  title={title}
                  onClick={() => p.onFolderChange(f.id === 'all' ? undefined : f.id)}
                >
                  {f.depth === 0 ? <FolderOpen aria-hidden="true" /> : <Folder aria-hidden="true" />}
                </Button>
              </li>
            );
          })}
        </ul>
        {createDialog && (
          <FolderCreateDialog
            baseId={p.baseId}
            parentId={createDialog.parentId}
            finalFocus={trig.finalFocus}
            onCreated={(f) => {
              createdIdRef.current = f.id;
            }}
            onClose={() => {
              setCreateDialog(null);
              const id = createdIdRef.current;
              if (id) {
                createdIdRef.current = null;
                p.onFolderChange(id);
              }
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2 border-r border-line pr-3">
      <div className="flex items-center justify-between gap-1">
        <h2 className="text-sm font-medium text-fg">文件夹</h2>
        <div className="flex items-center gap-0.5">
          {p.canManage && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="新建文件夹"
              title="新建文件夹"
              onClick={(e) => {
                trig.track(e);
                setCreateDialog({ parentId: null });
              }}
            >
              <Plus aria-hidden="true" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="收起文件夹栏"
            title="收起文件夹栏"
            onClick={p.onToggleCollapsed}
          >
            <PanelLeftClose aria-hidden="true" />
          </Button>
        </div>
      </div>
      {p.isPending && <LoadingState rows={3} />}
      {p.isError && (
        <Button variant="link" size="xs" onClick={p.onRetry}>
          文件夹没有加载出来，重试
        </Button>
      )}
      <ul className="flex flex-col gap-0.5">
        {rows.map((f) => {
          const entry = f.id === 'all' || f.id === 'null' ? null : (p.folders.find((x) => x.id === f.id) ?? null);
          const count = p.folderCounts?.get(f.id);
          const isEditing = entry !== null && renaming?.id === entry.id;
          const isDropHere = dropTarget === f.id;
          return (
            <li
              key={f.id}
              className={cn(
                'group/folder flex items-center gap-0.5 rounded-item transition-colors duration-150 ease-out-soft',
                isDropHere && 'bg-selected ring-2 ring-ring outline-none',
              )}
              {...dndHandlers(f.id)}
            >
              {isEditing && entry ? (
                <div className="flex min-w-0 flex-1 items-center gap-1 py-0.5 pl-2">
                  <Input
                    ref={renameInputRef}
                    value={renaming.name}
                    maxLength={120}
                    disabled={updateFolder.isPending}
                    aria-label="重命名文件夹"
                    className="h-7 min-w-0 flex-1 text-xs"
                    onChange={(e) => setRenaming({ id: entry.id, name: e.target.value })}
                    onBlur={commitInlineRename}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitInlineRename();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setRenaming(null);
                      }
                    }}
                  />
                </div>
              ) : (
                <>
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
                    <span
                      className="min-w-0 flex-1 truncate"
                      title={entry && p.canManage ? `${f.label}（双击重命名）` : f.label}
                      onDoubleClick={(e) => {
                        if (!entry || !p.canManage) return;
                        e.stopPropagation();
                        setRenaming({ id: entry.id, name: entry.name });
                      }}
                    >
                      {f.label}
                    </span>
                    {count !== undefined && (
                      <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">{count}</span>
                    )}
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
                </>
              )}
            </li>
          );
        })}
      </ul>
      {createDialog && (
        <FolderCreateDialog
          baseId={p.baseId}
          parentId={createDialog.parentId}
          finalFocus={trig.finalFocus}
          onCreated={(f) => {
            createdIdRef.current = f.id;
          }}
          onClose={() => {
            setCreateDialog(null);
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
          { label: '重命名', icon: Pencil, onSelect: () => setRenaming({ id: e.id, name: e.name }) },
          { label: '新建子文件夹', icon: Plus, onSelect: () => setCreateDialog({ parentId: e.id }) },
          { label: '删除', icon: Trash2, danger: true, onSelect: () => setDeleting(e) },
        ]}
      />
    </div>
  );
}

export function FolderBreadcrumbBar(p: {
  folders: readonly KnowledgeFolder[];
  folderId: string | undefined;
  folderCounts?: ReadonlyMap<string, number> | undefined;
  canManage: boolean;
  onFolderChange: (id: string | undefined) => void;
  onDropDocuments?: ((docIds: string[], targetFolderId: string | null) => void) | undefined;
}) {
  const [dropOver, setDropOver] = useState<string | null>(null);
  const byId = useMemo(() => new Map(p.folders.map((f) => [f.id, f])), [p.folders]);

  const crumbs = useMemo(() => {
    if (!p.folderId || p.folderId === 'null') return [];
    const chain: KnowledgeFolder[] = [];
    const seen = new Set<string>();
    let cur = byId.get(p.folderId);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.unshift(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return chain;
  }, [byId, p.folderId]);

  const childFolders = useMemo(() => {
    if (p.folderId === 'null') return [];
    const parentId = p.folderId ?? null;
    return p.folders.filter((f) => f.parentId === parentId);
  }, [p.folders, p.folderId]);

  if (p.folderId === undefined && childFolders.length === 0) return null;

  const dropProps = (targetId: string, folderTarget: string | null) =>
    p.canManage && p.onDropDocuments
      ? {
          onDragOver: (e: DragEvent) => {
            if (!hasDraggedDocs(e)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (dropOver !== targetId) setDropOver(targetId);
          },
          onDragLeave: () => {
            if (dropOver === targetId) setDropOver(null);
          },
          onDrop: (e: DragEvent) => {
            if (!hasDraggedDocs(e)) return;
            e.preventDefault();
            setDropOver(null);
            const ids = readDraggedDocIds(e);
            if (ids.length) p.onDropDocuments?.(ids, folderTarget);
          },
        }
      : {};

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {p.folderId !== undefined && (
        <nav
          aria-label="文件夹路径"
          className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground"
        >
          <button
            type="button"
            onClick={() => p.onFolderChange(undefined)}
            className="rounded-tag px-1.5 py-0.5 text-muted-foreground hover:bg-hover hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            全部文档
          </button>
          {p.folderId === 'null' ? (
            <>
              <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
              <span className="px-1 font-medium text-fg">未分类</span>
            </>
          ) : (
            crumbs.map((c, idx) => {
              const last = idx === crumbs.length - 1;
              return (
                <span key={c.id} className="inline-flex items-center gap-1" {...dropProps(`crumb-${c.id}`, c.id)}>
                  <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
                  {last ? (
                    <span className="px-1 font-medium text-fg">{c.name}</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => p.onFolderChange(c.id)}
                      className={cn(
                        'rounded-tag px-1.5 py-0.5 text-muted-foreground hover:bg-hover hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        dropOver === `crumb-${c.id}` && 'bg-selected text-fg ring-2 ring-ring outline-none',
                      )}
                    >
                      {c.name}
                    </button>
                  )}
                </span>
              );
            })
          )}
        </nav>
      )}
      {childFolders.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {childFolders.map((sub) => {
            const cnt = p.folderCounts?.get(sub.id);
            return (
              <button
                key={sub.id}
                type="button"
                onClick={() => p.onFolderChange(sub.id)}
                {...dropProps(`tile-${sub.id}`, sub.id)}
                className={cn(
                  'inline-flex max-w-52 items-center gap-1.5 rounded-item border border-line bg-surface px-2.5 py-1.5 text-xs text-fg transition-colors duration-150 ease-out-soft hover:bg-hover outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  dropOver === `tile-${sub.id}` && 'border-line-strong bg-selected ring-2 ring-ring outline-none',
                )}
              >
                <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 truncate font-medium">{sub.name}</span>
                {cnt !== undefined && (
                  <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">{cnt}</span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function FolderCreateDialog(p: {
  baseId: string;
  parentId: string | null;
  onClose: () => void;
  onCreated: (f: KnowledgeFolder) => void;
  finalFocus: () => HTMLElement | null;
}) {
  const create = useCreateKnowledgeFolder(p.baseId);
  return (
    <FormDialog
      title={p.parentId ? '新建子文件夹' : '新建文件夹'}
      onClose={p.onClose}
      finalFocus={p.finalFocus}
      schema={folderSchema}
      draft="文件夹名称草稿会丢失。"
      submitLabel="创建"
      defaultValues={{ name: '' }}
      onSubmit={async (v) => {
        const f = await create.mutateAsync({ parentId: p.parentId, name: v.name });
        toastSuccess('文件夹已创建');
        p.onCreated(f);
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
