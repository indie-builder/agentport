import type { KnowledgeDocument } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { createMenuController } from '@ui-sdk/react/menu';
import {
  EllipsisVertical,
  FileText,
  Folder,
  FolderOpen,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { FormDialog, FormField } from '../../../components/form-fields.js';
import {
  ControlledMenu,
  connectedEl,
  documentStatusMap,
  focusProps,
  type KnowledgeCaps,
  treeFolders,
  useDialogControl,
} from '../../../components/knowledge/knowledge-shared.js';
import {
  ActionConfirm,
  MappedStatusBadge,
  useActionConfirm,
} from '../../../components/list-scaffold.js';
import { LoadingState } from '../../../components/states.js';
import { Button } from '../../../components/ui/button.js';
import { Checkbox } from '../../../components/ui/checkbox.js';
import { DropdownMenuTrigger } from '../../../components/ui/dropdown-menu.js';
import { Input } from '../../../components/ui/input.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../components/ui/table.js';
import type { KnowledgeFolder } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { formatDateTime, formatRelative } from '../../../lib/format.js';
import * as Q from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';

export const buildFolderFilterOptions = (folders: KnowledgeFolder[]) => [
  { id: 'all', label: '全部文档', depth: 0 },
  { id: 'null', label: '未分类', depth: 0 },
  ...treeFolders(folders),
];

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
  onCreated: (folder: KnowledgeFolder) => void;
  finalFocus: () => HTMLElement | null;
}) {
  const create = Q.useCreateKnowledgeFolder(baseId);
  const update = Q.useUpdateKnowledgeFolder(baseId);
  const initialName = state.mode === 'rename' ? state.folder.name : '';
  const [name, setName] = useState(initialName);
  const { finishRef, done } = useDialogControl(onClose);
  const pending = create.isPending || update.isPending;
  const trimmed = name.trim();
  const unchanged = state.mode === 'rename' && trimmed === state.folder.name;

  const submit = () => {
    if (state.mode === 'rename') {
      update.mutate(
        { folderId: state.folder.id, patch: { name: trimmed } },
        done('文件夹已重命名'),
      );
      return;
    }
    create.mutate(
      { parentId: state.parentId, name: trimmed },
      {
        onSuccess: (f) => {
          toastSuccess('文件夹已创建');
          onCreated(f);
          finishRef.current();
        },
        onError: toastError,
      },
    );
  };

  return (
    <FormDialog
      onClose={onClose}
      title={state.mode === 'rename' ? '重命名文件夹' : '新建文件夹'}
      size="md"
      finalFocus={finalFocus}
      isDirty={name !== initialName}
      isSubmitting={pending}
      submitDisabled={trimmed === '' || unchanged}
      submitLabel={state.mode === 'rename' ? '保存' : '创建'}
      submittingLabel="保存中…"
      onSubmit={submit}
      confirmDiscard={{ draft: '文件夹名称草稿会丢失。' }}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FormField label="名称" htmlFor="knowledge-folder-name" required className="gap-1.5">
            <Input
              id="knowledge-folder-name"
              value={name}
              maxLength={120}
              disabled={pending}
              onChange={(e) => setName(e.target.value)}
            />
          </FormField>
        );
      }}
    </FormDialog>
  );
}

export function DocumentsFolderSidebar({
  baseId,
  folders,
  isPending,
  isError,
  onRetry,
  folderId,
  canManage,
  onFolderChange,
}: {
  baseId: string;
  folders: KnowledgeFolder[];
  isPending: boolean;
  isError: boolean;
  onRetry: () => void;
  folderId: string | undefined;
  canManage: boolean;
  onFolderChange: (folderId: string | undefined) => void;
}) {
  const deleteFolder = Q.useDeleteKnowledgeFolder(baseId);
  const [folderMenu] = useState(() => createMenuController<KnowledgeFolder>());
  const folderTriggerRef = useRef<HTMLElement | null>(null);
  const [folderDialog, setFolderDialog] = useState<
    { mode: 'create'; parentId: string | null } | { mode: 'rename'; folder: KnowledgeFolder } | null
  >(null);
  const [createdFolder, setCreatedFolder] = useState<string | null>(null);
  const deleteConfirm = useActionConfirm<KnowledgeFolder>(async (folder) => {
    await deleteFolder.mutateAsync(folder.id);
    if (folderId === folder.id) onFolderChange(undefined);
    toastSuccess('文件夹已删除');
  });

  useEffect(() => {
    if (folderDialog !== null || createdFolder === null) return;
    onFolderChange(createdFolder);
    setCreatedFolder(null);
  }, [createdFolder, folderDialog, onFolderChange]);

  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-medium text-fg">文件夹</h2>
        {canManage ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="新建文件夹"
            title="新建文件夹"
            onClick={() => setFolderDialog({ mode: 'create', parentId: null })}
          >
            <Plus />
          </Button>
        ) : null}
      </div>
      {isPending ? <LoadingState rows={3} /> : null}
      {isError ? (
        <Button variant="link" size="xs" onClick={onRetry}>
          文件夹没有加载出来，重试
        </Button>
      ) : null}
      <ul className="flex flex-col">
        {buildFolderFilterOptions(folders).map((folder) => {
          const active = (folderId ?? 'all') === folder.id;
          const entry =
            folder.id === 'all' || folder.id === 'null'
              ? null
              : folders.find((i) => i.id === folder.id);
          return (
            <li key={folder.id} className="group/folder flex items-center gap-0.5">
              <ButtonPrimitive
                aria-current={active ? 'true' : undefined}
                style={{ '--tree-indent': `${8 + folder.depth * 12}px` } as CSSProperties}
                onClick={() => onFolderChange(folder.id === 'all' ? undefined : folder.id)}
                className={cn(
                  'flex min-w-0 flex-1 items-center gap-1.5 rounded-item py-1.5 pr-2 pl-(--tree-indent) text-left text-sm transition-colors duration-150 ease-out-soft',
                  active
                    ? 'bg-selected font-medium text-selected-foreground'
                    : 'text-muted-foreground hover:bg-hover hover:text-fg',
                )}
              >
                {folder.depth === 0 ? (
                  <FolderOpen className="size-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <Folder className="size-3.5 shrink-0" aria-hidden="true" />
                )}
                <span className="truncate">{folder.label}</span>
              </ButtonPrimitive>
              {entry && canManage ? (
                <span className="inline-flex transition-opacity duration-150 ease-out-soft [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/folder:opacity-100 group-focus-within/folder:opacity-100 has-focus-visible:opacity-100 has-data-open:opacity-100">
                  <DropdownMenuTrigger
                    controller={folderMenu}
                    payload={entry}
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`文件夹操作 ${entry.name}`}
                        {...focusProps(folderTriggerRef)}
                      >
                        <EllipsisVertical />
                      </Button>
                    }
                  />
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
      {folderDialog ? (
        <FolderDialog
          baseId={baseId}
          state={folderDialog}
          finalFocus={() => connectedEl(folderTriggerRef.current)}
          onCreated={(f) => setCreatedFolder(f.id)}
          onClose={() => setFolderDialog(null)}
        />
      ) : null}
      <ActionConfirm
        state={deleteConfirm}
        title="删除文件夹"
        description={(f) => `将删除「${f.name}」及其子文件夹。其中的文档会移到未分类，不会被删除。`}
      />
      <ControlledMenu
        controller={folderMenu}
        items={(entry) => [
          {
            key: 'rename',
            icon: <Pencil />,
            label: '重命名',
            onSelect: () => setFolderDialog({ mode: 'rename', folder: entry }),
          },
          {
            key: 'sub',
            icon: <Plus />,
            label: '新建子文件夹',
            onSelect: () => setFolderDialog({ mode: 'create', parentId: entry.id }),
          },
          {
            key: 'del',
            variant: 'destructive',
            icon: <Trash2 />,
            label: '删除',
            onSelect: () => deleteConfirm.ask(entry),
          },
        ]}
      />
    </>
  );
}

export function DocumentsTable({
  baseId,
  caps,
  documents,
  selectedIds,
  allSelected,
  onToggleAll,
  onToggleOne,
  onOpenDocument,
  onEdit,
  onViewJobs,
}: {
  baseId: string;
  caps: KnowledgeCaps;
  documents: KnowledgeDocument[];
  selectedIds: Set<string>;
  allSelected: boolean;
  onToggleAll: (checked: boolean) => void;
  onToggleOne: (id: string) => void;
  onOpenDocument: (documentId: string) => void;
  onEdit: (document: KnowledgeDocument) => void;
  onViewJobs: (documentId: string) => void;
}) {
  const removeDocument = Q.useDeleteKnowledgeDocument(baseId);
  const reprocessDocument = Q.useReprocessKnowledgeDocument(baseId);
  const [documentMenu] = useState(() => createMenuController<KnowledgeDocument>());
  const actionTriggerRef = useRef<HTMLElement | null>(null);
  const reprocessConfirm = useActionConfirm<KnowledgeDocument>(async (doc) => {
    await reprocessDocument.mutateAsync(doc.id);
    toastSuccess('已提交重新解析任务');
  });
  const deleteConfirm = useActionConfirm<KnowledgeDocument>(async (doc) => {
    await removeDocument.mutateAsync(doc.id);
    toastSuccess('文档已删除');
  });

  return (
    <>
      <Table aria-label="文档列表">
        <TableHeader>
          <TableRow>
            {caps.content || caps.execute ? (
              <TableHead className="w-10">
                <Checkbox
                  checked={allSelected}
                  onCheckedChange={onToggleAll}
                  aria-label="选择全部文档"
                />
              </TableHead>
            ) : null}
            <TableHead>标题</TableHead>
            <TableHead className="w-24">状态</TableHead>
            <TableHead className="w-40">更新</TableHead>
            <TableHead className="w-12">
              <span className="sr-only">操作</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {documents.map((doc) => (
            <TableRow key={doc.id} data-selected={selectedIds.has(doc.id) || undefined}>
              {caps.content || caps.execute ? (
                <TableCell>
                  <Checkbox
                    checked={selectedIds.has(doc.id)}
                    onCheckedChange={() => onToggleOne(doc.id)}
                    aria-label={`选择 ${doc.title}`}
                  />
                </TableCell>
              ) : null}
              <TableCell className="max-w-0">
                <ButtonPrimitive
                  className="block w-full truncate text-left text-fg hover:underline"
                  title={doc.title}
                  onClick={() => {
                    actionTriggerRef.current = null;
                    onOpenDocument(doc.id);
                  }}
                >
                  {doc.title}
                </ButtonPrimitive>
                {doc.tags.length > 0 ? (
                  <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                    {doc.tags.join(' · ')}
                  </span>
                ) : null}
              </TableCell>
              <TableCell>
                <MappedStatusBadge value={doc.status} map={documentStatusMap} />
              </TableCell>
              <TableCell
                className="text-xs text-muted-foreground"
                title={formatDateTime(doc.updatedAt)}
              >
                {formatRelative(doc.updatedAt)}
              </TableCell>
              <TableCell>
                {caps.content ||
                (caps.execute &&
                  doc.disabledReason === null &&
                  doc.status !== 'disabled' &&
                  doc.currentVersionId !== null) ||
                (doc.status === 'failed' && doc.currentVersionId === null) ? (
                  <DropdownMenuTrigger
                    controller={documentMenu}
                    payload={doc}
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`操作 ${doc.title}`}
                        {...focusProps(actionTriggerRef)}
                      >
                        <EllipsisVertical />
                      </Button>
                    }
                  />
                ) : null}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <ActionConfirm
        state={reprocessConfirm}
        title="重新解析文档"
        description={(doc) => `将重新解析「${doc.title}」并生成新版本；人工编辑过的分块会被丢弃。`}
        confirmLabel="重新解析"
        tone="default"
      />
      <ActionConfirm
        state={deleteConfirm}
        title="删除文档"
        description={(doc) => `将删除「${doc.title}」及其分块。引用它的 Wiki 页面会标记为待刷新。`}
      />
      <ControlledMenu
        controller={documentMenu}
        width="w-44"
        items={(doc) => [
          {
            key: 'edit',
            show: caps.content,
            icon: <FolderOpen />,
            label: '移动 / 标注',
            onSelect: () => onEdit(doc),
          },
          {
            key: 'reprocess',
            show:
              caps.execute &&
              doc.disabledReason === null &&
              doc.status !== 'disabled' &&
              (doc.currentVersionId !== null || doc.status === 'failed'),
            icon: <RefreshCw />,
            label: '重新解析',
            onSelect: () => reprocessConfirm.ask(doc),
          },
          {
            key: 'jobs',
            show: doc.status === 'failed' && doc.currentVersionId === null,
            icon: <FileText />,
            label: '查看处理记录',
            onSelect: () => onViewJobs(doc.id),
          },
          {
            key: 'del',
            show: caps.content,
            variant: 'destructive',
            icon: <Trash2 />,
            label: '删除',
            onSelect: () => deleteConfirm.ask(doc),
          },
        ]}
      />
    </>
  );
}
