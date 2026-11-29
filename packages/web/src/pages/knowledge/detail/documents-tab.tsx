import { KNOWLEDGE_DOCUMENT_MAX_BYTES, type KnowledgeDocument } from '@agentport/shared';
import { ToolbarButton } from '@ui-sdk/react/toolbar';
import { ChevronDown, Download, FileText, FolderOpen, Search, Tags, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import { FilterSelect } from '../../../components/filter-select.js';
import { BatchActionDialog } from '../../../components/knowledge/knowledge-documents.js';
import {
  AUDIO_MAX_BYTES,
  documentStatusLabel,
  isAudioUpload,
  type KnowledgeCaps,
  parseKnowledgeDocumentStatusFilter,
  queryStateProps,
  SelectionToolbar,
  StalePollingNote,
  useSelection,
} from '../../../components/knowledge/knowledge-shared.js';
import { ListStateBoundary, SplitSidebarLayout } from '../../../components/list-scaffold.js';
import { PageToolbar } from '../../../components/page.js';
import { SearchInput } from '../../../components/search-input.js';
import { ErrorState, LoadingState } from '../../../components/states.js';
import { Button, buttonVariants } from '../../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import {
  createFileInputController,
  FileInput,
  relativePath,
} from '../../../components/ui/file-input.js';
import { downloadBlob, readFileBase64 } from '../../../lib/browser-files.js';
import { useFormBlocker } from '../../../lib/form.js';
import * as Q from '../../../lib/queries.js';
import { buildFilterChips } from '../../../lib/search.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import {
  DocumentDialog,
  ManualDocumentDialog,
  TagDialog,
  UrlImportDialog,
} from './document-dialogs.js';
import { DocumentViewer } from './document-viewer.js';
import {
  buildFolderFilterOptions,
  DocumentsFolderSidebar,
  DocumentsTable,
} from './documents-parts.js';

type DocumentSort = 'updated' | 'created' | 'title';
type BatchActionKind = 'move' | 'copy' | 'tag' | 'delete' | 'reprocess';
type DocumentSearchPatch = {
  q?: string | undefined;
  status?: KnowledgeDocument['status'] | undefined;
  tag?: string | undefined;
  sort?: DocumentSort | undefined;
  folder?: string | undefined;
};

const statusFilterOptions = [
  { value: 'all', label: '全部状态' },
  ...Object.entries(documentStatusLabel).map(([value, label]) => ({ value, label })),
];
const sortOptions = [
  { value: 'updated', label: '最近更新' },
  { value: 'created', label: '最近创建' },
  { value: 'title', label: '名称' },
];

function useDebouncedSearchQuery(
  query: string,
  onSearchChange: (patch: DocumentSearchPatch, replace?: boolean) => void,
) {
  const [queryDraft, setQueryDraft] = useState(query);
  const [composing, setComposing] = useState(false);
  const lastRef = useRef(query);
  const onChangeRef = useRef(onSearchChange);
  onChangeRef.current = onSearchChange;

  useEffect(() => {
    if (query === lastRef.current) return;
    lastRef.current = query;
    setQueryDraft(query);
  }, [query]);

  useEffect(() => {
    if (composing) return;
    const trimmed = queryDraft.trim();
    if (trimmed === lastRef.current) return;
    const timer = window.setTimeout(() => {
      lastRef.current = trimmed;
      onChangeRef.current({ q: trimmed === '' ? undefined : trimmed }, true);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [queryDraft, composing]);

  return {
    queryDraft,
    setQueryDraft,
    compositionProps: {
      onCompositionStart: () => setComposing(true),
      onCompositionEnd: () => setComposing(false),
    },
    resetDraft: () => {
      lastRef.current = '';
      setQueryDraft('');
    },
  };
}

export function DocumentsTab({
  baseId,
  baseSlug,
  caps,
  asrEnabled,
  folderId,
  onFolderChange,
  documentId,
  onDocumentChange,
  query,
  status,
  tag,
  sort,
  onSearchChange,
  onViewJobs,
}: {
  baseId: string;
  baseSlug: string | undefined;
  caps: KnowledgeCaps;
  asrEnabled: boolean;
  folderId: string | undefined;
  onFolderChange: (folderId: string | undefined) => void;
  documentId: string | undefined;
  onDocumentChange: (documentId: string | undefined) => void;
  query: string;
  status: 'all' | KnowledgeDocument['status'];
  tag: string;
  sort: DocumentSort | undefined;
  onSearchChange: (patch: DocumentSearchPatch, replace?: boolean) => void;
  onViewJobs: (documentId: string) => void;
}) {
  const { queryDraft, setQueryDraft, compositionProps, resetDraft } = useDebouncedSearchQuery(
    query,
    onSearchChange,
  );
  const settledQuery = query.trim();
  const folders = Q.useKnowledgeFolders(baseId);
  const tags = Q.useKnowledgeTags(baseId);
  const documents = Q.useKnowledgeDocuments(baseId, {
    ...(folderId === undefined ? {} : { folderId }),
    ...(status === 'all' ? {} : { status }),
    ...(tag === 'all' ? {} : { tag }),
    ...(settledQuery === '' ? {} : { q: settledQuery }),
    ...(sort === undefined ? {} : { sort, order: sort === 'title' ? 'asc' : 'desc' }),
  });
  const documentItems = documents.data?.pages.flatMap((p) => p.items) ?? [];
  const upload = Q.useUploadKnowledgeDocument(baseId);
  const downloadDocuments = Q.useDownloadKnowledgeDocuments(baseId);
  const [uploadController] = useState(createFileInputController);
  const [folderController] = useState(createFileInputController);
  const [editing, setEditing] = useState<KnowledgeDocument | null>(null);
  const [viewingSnapshot, setViewingSnapshot] = useState<KnowledgeDocument | null>(null);
  const listedDocument = documentItems.find((i) => i.id === documentId);
  const knownDocument =
    listedDocument ?? (viewingSnapshot?.id === documentId ? viewingSnapshot : undefined);
  const selectedDocument = Q.useKnowledgeDocument(documentId ?? null, knownDocument === undefined);
  const resolvedDocument = knownDocument ?? selectedDocument.data;
  useEffect(() => {
    if (listedDocument && listedDocument !== viewingSnapshot) setViewingSnapshot(listedDocument);
  }, [listedDocument, viewingSnapshot]);

  const [managingTags, setManagingTags] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [urlOpen, setUrlOpen] = useState(false);
  const {
    selectedIds,
    selectedItems: selectedDocuments,
    allSelected,
    toggleOne,
    toggleAll,
    clearSelection,
  } = useSelection(documentItems);
  const [batchAction, setBatchAction] = useState<BatchActionKind | null>(null);
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null);
  const [leaveCancelled, setLeaveCancelled] = useState(false);
  const uploadBlocker = useFormBlocker(false, uploading !== null);
  useEffect(() => {
    if (uploading === null && uploadBlocker.status === 'blocked' && !leaveCancelled)
      uploadBlocker.proceed();
  }, [uploading, uploadBlocker, leaveCancelled]);

  const candidate = resolvedDocument ?? knownDocument;
  const viewingDocument =
    documentId !== undefined && candidate?.baseId === baseId ? candidate : null;
  const viewerDocuments =
    viewingDocument !== null && !documentItems.some((i) => i.id === viewingDocument.id)
      ? [...documentItems, viewingDocument]
      : documentItems;
  const targetFolderId = folderId === undefined || folderId === 'null' ? null : folderId;
  const filtersActive =
    settledQuery !== '' || status !== 'all' || tag !== 'all' || folderId !== undefined;

  const onFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const failed: string[] = [];
    setUploading({ done: 0, total: files.length });
    for (const [idx, file] of files.entries()) {
      setUploading({ done: idx, total: files.length });
      if (isAudioUpload(file) && file.size > AUDIO_MAX_BYTES) {
        failed.push(`${file.name}（音频超过 25 MB）`);
        continue;
      }
      if (file.size > KNOWLEDGE_DOCUMENT_MAX_BYTES) {
        failed.push(`${file.name}（超过 32 MB）`);
        continue;
      }
      try {
        const dataBase64 = await readFileBase64(file);
        const path = relativePath(file);
        await upload.mutateAsync({
          filename: path,
          mimeType: file.type || 'application/octet-stream',
          dataBase64,
          folderId: targetFolderId,
          ...(path !== file.name ? { relativePath: path } : {}),
        });
      } catch {
        failed.push(file.name);
      }
    }
    setUploading(null);
    const uploaded = files.length - failed.length;
    if (uploaded > 0) toastSuccess(`已上传 ${uploaded} 个文件，正在解析`);
    if (failed.length > 0)
      toastError(new Error(`${failed.length} 个文件未上传：${failed.join('、')}`));
  };

  const downloadBatchZip = async () => {
    try {
      const blob = await downloadDocuments.mutateAsync(selectedDocuments.map((i) => i.id));
      downloadBlob(blob, baseSlug ? `${baseSlug}-documents.zip` : 'documents.zip');
      toastSuccess('已开始下载文档 ZIP');
      clearSelection();
    } catch (err) {
      toastError(err);
    }
  };

  const folderOpts = buildFolderFilterOptions(folders.data ?? []);
  const activeFilters = buildFilterChips([
    folderId !== undefined && {
      key: 'folder',
      label: '文件夹',
      value:
        folderOpts.find((o) => o.id === folderId)?.label ??
        (folderId === 'null' ? '未分类' : folderId),
      onRemove: () => onFolderChange(undefined),
    },
    status !== 'all' && {
      key: 'status',
      label: '状态',
      value: documentStatusLabel[status],
      onRemove: () => onSearchChange({ status: undefined }, true),
    },
    tag !== 'all' && {
      key: 'tag',
      label: '标签',
      value: tag,
      onRemove: () => onSearchChange({ tag: undefined }, true),
    },
    settledQuery !== '' && {
      key: 'q',
      label: '关键词',
      value: settledQuery,
      onRemove: () => {
        resetDraft();
        onSearchChange({ q: undefined }, true);
      },
    },
  ]);
  const emptyCfg = {
    specimen: 'documents' as const,
    title: '上传你的第一份文档',
    description: '支持文件上传、文件夹导入、手写文档或抓取网页。',
    action: caps.content ? (
      <Button onClick={() => uploadController.open()}>
        <Upload data-icon="inline-start" aria-hidden="true" /> 上传文件
      </Button>
    ) : undefined,
    secondaryAction: caps.content ? (
      <Button variant="outline" onClick={() => setManualOpen(true)}>
        手写文档
      </Button>
    ) : undefined,
    footer: caps.content ? undefined : '当前账户没有上传文档的权限。',
  };

  return (
    <SplitSidebarLayout
      sidebar={
        <DocumentsFolderSidebar
          baseId={baseId}
          folders={folders.data ?? []}
          isPending={folders.isPending}
          isError={folders.isError}
          onRetry={() => void folders.refetch()}
          folderId={folderId}
          canManage={caps.content}
          onFolderChange={onFolderChange}
        />
      }
    >
      <PageToolbar>
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <FilterSelect
            label="按状态筛选"
            value={status}
            onValueChange={(next) => {
              const v = parseKnowledgeDocumentStatusFilter(next);
              if (v !== undefined) onSearchChange({ status: v === 'all' ? undefined : v }, true);
            }}
            options={statusFilterOptions}
            className="w-36"
          />
          {tags.data && tags.data.length > 0 ? (
            <FilterSelect
              label="按标签筛选"
              value={tag}
              onValueChange={(n) => onSearchChange({ tag: n === 'all' ? undefined : n }, true)}
              options={[
                { value: 'all', label: '全部标签' },
                ...tags.data.map((i) => ({ value: i.name, label: i.name })),
              ]}
              className="w-36"
            />
          ) : null}
          <FilterSelect
            label="按排序展示文档"
            value={sort ?? 'created'}
            onValueChange={(n) =>
              onSearchChange({ sort: n === 'updated' || n === 'title' ? n : undefined }, true)
            }
            options={sortOptions}
            className="w-32"
          />
          {tags.isError ? (
            <Button variant="link" size="xs" onClick={() => void tags.refetch()}>
              标签没有加载出来，重试
            </Button>
          ) : null}
          {caps.content ? (
            <Button variant="ghost" size="sm" onClick={() => setManagingTags(true)}>
              <Tags data-icon="inline-start" aria-hidden="true" /> 管理标签
            </Button>
          ) : null}
          <span role="status" className="text-xs text-muted-foreground">
            {documents.isPending
              ? '加载中…'
              : documents.hasNextPage
                ? `已加载 ${documentItems.length} 个文档`
                : `共 ${documentItems.length} 个文档`}
          </span>
        </div>
        <div
          {...compositionProps}
          className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2"
        >
          <SearchInput
            label="搜索文档"
            placeholder="搜索文档…"
            value={queryDraft}
            onChange={setQueryDraft}
            className="min-w-40 flex-1 sm:w-56 sm:flex-none"
          />
          {caps.content ? (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button variant="outline" disabled={uploading !== null}>
                      导入 <ChevronDown data-icon="inline-end" aria-hidden="true" />
                    </Button>
                  }
                />
                <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                  <DropdownMenuGroup>
                    <DropdownMenuItem onSelect={() => folderController.open()}>
                      <FolderOpen /> 上传文件夹
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setManualOpen(true)}>
                      <FileText /> 手写文档
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setUrlOpen(true)}>
                      <Search /> 导入网址
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                disabled={uploading !== null}
                aria-busy={uploading !== null}
                onClick={() => uploadController.open()}
              >
                <Upload data-icon="inline-start" aria-hidden="true" />
                {uploading ? `上传中 ${uploading.done}/${uploading.total}` : '上传文件'}
              </Button>
              {(
                [
                  [uploadController, '上传文档文件', false],
                  [folderController, '上传文档文件夹', true],
                ] as const
              ).map(([controller, label, dir]) => (
                <FileInput
                  key={label}
                  controller={controller}
                  aria-label={label}
                  multiple={!dir}
                  directory={dir}
                  disabled={uploading !== null}
                  className="contents"
                  onValueChange={(files, details) => {
                    details.cancel();
                    void onFiles([...files]);
                  }}
                />
              ))}
            </>
          ) : null}
        </div>
      </PageToolbar>

      {caps.content ? (
        <p className="text-sm text-muted-foreground">
          音频支持 mp3、wav、m4a、flac、ogg，单个不超过 25 MB。
          {asrEnabled
            ? '上传后会调用已配置的转录模型，可能计费；失败重试可能再次计费。'
            : '先在知识库设置里绑定音频转录模型。'}
        </p>
      ) : null}

      {(caps.content || caps.execute) && selectedDocuments.length > 0 ? (
        <SelectionToolbar
          ariaLabel="批量操作"
          count={selectedDocuments.length}
          onClear={clearSelection}
        >
          {caps.content
            ? (
                [
                  ['move', '移动'],
                  ['copy', '复制'],
                  ['tag', '标签'],
                ] as const
              ).map(([action, label]) => (
                <ToolbarButton
                  key={action}
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  onClick={() => setBatchAction(action)}
                >
                  {label}
                </ToolbarButton>
              ))
            : null}
          {caps.execute ? (
            <ToolbarButton
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
              onClick={() => setBatchAction('reprocess')}
            >
              重新解析
            </ToolbarButton>
          ) : null}
          <ToolbarButton
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
            disabled={downloadDocuments.isPending || selectedDocuments.length > 200}
            aria-busy={downloadDocuments.isPending}
            title={selectedDocuments.length > 200 ? '一次最多下载 200 个文档' : undefined}
            onClick={() => void downloadBatchZip()}
          >
            <Download data-icon="inline-start" aria-hidden="true" />{' '}
            {downloadDocuments.isPending ? '下载中…' : '下载'}
          </ToolbarButton>
          {caps.content ? (
            <ToolbarButton
              className={buttonVariants({ variant: 'destructive', size: 'sm' })}
              onClick={() => setBatchAction('delete')}
            >
              删除
            </ToolbarButton>
          ) : null}
        </SelectionToolbar>
      ) : null}

      {documentItems.some((d) => d.status === 'pending' || d.status === 'processing') &&
      !Q.knowledgeShouldPoll(documentItems) ? (
        <StalePollingNote
          description="解析已超过 30 分钟仍未结束，可能已经卡住；刷新查看状态，或在任务页取消后重试。"
          onRefresh={() => void documents.refetch()}
        />
      ) : null}

      <ListStateBoundary
        {...queryStateProps(documents)}
        loadingRows={4}
        isEmpty={documents.isSuccess && documentItems.length === 0}
        isFiltered={filtersActive}
        activeFilters={activeFilters}
        onClearFilters={() => {
          resetDraft();
          onSearchChange(
            { q: undefined, status: undefined, tag: undefined, folder: undefined },
            true,
          );
        }}
        filteredEmpty={{ title: '没有匹配的文档' }}
        empty={emptyCfg}
      >
        <DocumentsTable
          baseId={baseId}
          caps={caps}
          documents={documentItems}
          selectedIds={selectedIds}
          allSelected={allSelected}
          onToggleAll={toggleAll}
          onToggleOne={toggleOne}
          onOpenDocument={onDocumentChange}
          onEdit={setEditing}
          onViewJobs={onViewJobs}
        />
      </ListStateBoundary>

      <CursorListFooter
        query={documents}
        label="文档"
        errorTitle="更多文档没有加载出来"
        className="justify-start"
      />

      {editing ? (
        <DocumentDialog
          baseId={baseId}
          document={editing}
          folders={folders.data ?? []}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {documentId && selectedDocument.isPending && !viewingDocument ? (
        <LoadingState rows={2} />
      ) : null}
      {documentId && selectedDocument.isError ? (
        <ErrorState
          error={selectedDocument.error}
          onRetry={() => void selectedDocument.refetch()}
        />
      ) : null}
      {viewingDocument ? (
        <DocumentViewer
          document={viewingDocument}
          documents={viewerDocuments}
          key={viewingDocument.id}
          canManage={caps.content}
          canPublish={caps.publish}
          onSelect={(doc) => onDocumentChange(doc.id)}
          onClose={() => onDocumentChange(undefined)}
          onEdit={() => {
            setEditing(viewingDocument);
            onDocumentChange(undefined);
          }}
        />
      ) : null}
      {batchAction ? (
        <BatchActionDialog
          baseId={baseId}
          action={batchAction}
          documentIds={selectedDocuments.map((i) => i.id)}
          titles={Object.fromEntries(selectedDocuments.map((i) => [i.id, i.title]))}
          folders={folders.data ?? []}
          onClose={() => {
            setBatchAction(null);
            clearSelection();
          }}
        />
      ) : null}
      {managingTags ? <TagDialog baseId={baseId} onClose={() => setManagingTags(false)} /> : null}
      {manualOpen ? (
        <ManualDocumentDialog
          baseId={baseId}
          folderId={targetFolderId}
          folders={folders.data ?? []}
          onClose={() => setManualOpen(false)}
        />
      ) : null}
      {urlOpen ? (
        <UrlImportDialog
          baseId={baseId}
          folderId={targetFolderId}
          folders={folders.data ?? []}
          onClose={() => setUrlOpen(false)}
        />
      ) : null}
      <ConfirmDialog
        open={uploadBlocker.status === 'blocked'}
        title="上传尚未完成"
        description="文件正在上传；批次结束前不能切换页签或离开知识库。"
        confirmLabel="继续离开"
        confirmDisabled={uploading !== null}
        onCancel={() => setLeaveCancelled(true)}
        onClose={() => {
          setLeaveCancelled(false);
          uploadBlocker.reset?.();
        }}
        onConfirm={async () => uploadBlocker.proceed()}
      />
    </SplitSidebarLayout>
  );
}
