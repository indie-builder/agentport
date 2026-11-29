import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { createMenuController } from '@ui-sdk/react/menu';
import { EllipsisVertical, Folder, FolderOpen, Pencil, Plus, Trash2 } from 'lucide-react';
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { FormDialog, FormField } from '../../../components/form-fields.js';
import { treeFolders } from '../../../components/knowledge/knowledge-shared.js';
import { LoadingState } from '../../../components/states.js';
import { Button } from '../../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import { Input } from '../../../components/ui/input.js';
import type { KnowledgeFolder } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import {
  useCreateKnowledgeFolder,
  useDeleteKnowledgeFolder,
  useUpdateKnowledgeFolder,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';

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
  const create = useCreateKnowledgeFolder(baseId);
  const update = useUpdateKnowledgeFolder(baseId);
  const initialName = state.mode === 'rename' ? state.folder.name : '';
  const [name, setName] = useState(initialName);
  const finishRef = useRef<() => void>(onClose);
  const pending = create.isPending || update.isPending;
  const trimmed = name.trim();
  const unchanged = state.mode === 'rename' && trimmed === state.folder.name;

  const submit = (): void => {
    if (state.mode === 'rename') {
      update.mutate(
        { folderId: state.folder.id, patch: { name: trimmed } },
        {
          onSuccess: () => {
            toastSuccess('文件夹已重命名');
            finishRef.current();
          },
          onError: toastError,
        },
      );
      return;
    }
    create.mutate(
      { parentId: state.parentId, name: trimmed },
      {
        onSuccess: (folder) => {
          toastSuccess('文件夹已创建');
          onCreated(folder);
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

export function buildFolderFilterOptions(folders: KnowledgeFolder[]) {
  return [
    { id: 'all', label: '全部文档', depth: 0 },
    { id: 'null', label: '未分类', depth: 0 },
    ...treeFolders(folders),
  ];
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
  const deleteFolder = useDeleteKnowledgeFolder(baseId);
  const [folderMenu] = useState(() => createMenuController<KnowledgeFolder>());
  const folderTriggerRef = useRef<HTMLElement | null>(null);
  const [folderDialog, setFolderDialog] = useState<
    { mode: 'create'; parentId: string | null } | { mode: 'rename'; folder: KnowledgeFolder } | null
  >(null);
  const [createdFolder, setCreatedFolder] = useState<string | null>(null);
  const [deletingFolder, setDeletingFolder] = useState<KnowledgeFolder | null>(null);

  useEffect(() => {
    if (folderDialog !== null || createdFolder === null) return;
    onFolderChange(createdFolder);
    setCreatedFolder(null);
  }, [createdFolder, folderDialog, onFolderChange]);

  const folderOptions = buildFolderFilterOptions(folders);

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
        {folderOptions.map((folder) => {
          const active = (folderId ?? 'all') === folder.id;
          const entry =
            folder.id === 'all' || folder.id === 'null'
              ? null
              : folders.find((item) => item.id === folder.id);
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
                        onFocus={(e) => {
                          folderTriggerRef.current = e.currentTarget;
                        }}
                        onPointerDown={(e) => {
                          folderTriggerRef.current = e.currentTarget;
                        }}
                        onClick={(e) => {
                          folderTriggerRef.current = e.currentTarget;
                        }}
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
          finalFocus={() =>
            folderTriggerRef.current?.isConnected ? folderTriggerRef.current : null
          }
          onCreated={(folder) => setCreatedFolder(folder.id)}
          onClose={() => setFolderDialog(null)}
        />
      ) : null}
      {deletingFolder ? (
        <ConfirmDialog
          open
          title="删除文件夹"
          description={`将删除「${deletingFolder.name}」及其子文件夹。其中的文档会移到未分类，不会被删除。`}
          finalFocus={() =>
            folderTriggerRef.current?.isConnected ? folderTriggerRef.current : null
          }
          onClose={() => setDeletingFolder(null)}
          onConfirm={async () => {
            await deleteFolder.mutateAsync(deletingFolder.id);
            if (folderId === deletingFolder.id) onFolderChange(undefined);
            toastSuccess('文件夹已删除');
          }}
        />
      ) : null}
      <DropdownMenu controller={folderMenu}>
        <DropdownMenuContent align="end" sideOffset={4} className="w-40">
          {(state) => {
            const entry = state.payload as KnowledgeFolder | undefined;
            if (!entry) return null;
            return (
              <DropdownMenuGroup>
                <DropdownMenuItem
                  onSelect={() => setFolderDialog({ mode: 'rename', folder: entry })}
                >
                  <Pencil /> 重命名
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => setFolderDialog({ mode: 'create', parentId: entry.id })}
                >
                  <Plus /> 新建子文件夹
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onSelect={() => setDeletingFolder(entry)}>
                  <Trash2 /> 删除
                </DropdownMenuItem>
              </DropdownMenuGroup>
            );
          }}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
