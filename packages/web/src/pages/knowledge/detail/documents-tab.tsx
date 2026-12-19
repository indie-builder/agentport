import type { KnowledgeDocument } from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import * as L from 'lucide-react';
import { type CSSProperties, type DragEvent, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';

import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import * as CC from '../../../components/crud-collection.js';
import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import * as Kc from '../../../components/knowledge/knowledge-common.js';
import { ImagesTab } from '../../../components/knowledge/knowledge-overview.js';
import { useMarqueeSelect } from '../../../components/knowledge/use-marquee-select.js';
import { PageNote } from '../../../components/page.js';
import * as St from '../../../components/states.js';
import { Button } from '../../../components/ui/button.js';
import { createFileInputController } from '../../../components/ui/file-input.js';
import { type ListView, SegmentedToggle } from '../../../components/view-toggle.js';
import { downloadBlob } from '../../../lib/browser-files.js';
import { cn } from '../../../lib/cn.js';
import { useTriggerFocus } from '../../../lib/dialog-guard.js';
import * as Q from '../../../lib/queries.js';
import { readStorage, writeStorage } from '../../../lib/storage.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import * as Dlg from './document-dialogs.js';
import {
  computeRecursiveFolderCounts,
  DOCS_DND_MIME,
  FolderBreadcrumbBar,
  FolderSidebar,
  TagDialog,
} from './document-taxonomy.js';
import { DocumentViewer } from './document-viewer.js';
import { DocumentsCardView, DocumentsTableView, DocumentsToolbar } from './documents-collection.js';
import { UploadConfirmDialog, useDocumentUploadQueue } from './upload-confirm-dialog.js';

type DocSort = 'updated' | 'created' | 'title';
type SubView = 'documents' | 'images';
type DocSearchPatch = {
  q?: string | undefined;
  status?: KnowledgeDocument['status'] | undefined;
  tag?: string | undefined;
  sort?: DocSort | undefined;
  folder?: string | undefined;
};
type DocModal =
  | { kind: 'reprocess' | 'delete' | 'edit' | 'moveSingle'; doc: KnowledgeDocument }
  | { kind: 'batch'; action: Dlg.BatchAction; moveScope?: 'folder' | 'base' }
  | { kind: 'tags' | 'manual' | 'url' };

const SUB_VIEW_OPTS = [
  { value: 'documents', label: '文档', icon: L.FileText },
  { value: 'images', label: '图片画廊', icon: L.Image },
] as const;
const VIEW_STORAGE_KEY = 'kb.documents.view';
const SIDEBAR_STORAGE_KEY = 'kb.documents.sidebarCollapsed';

function readInitialView(): ListView {
  return readStorage(VIEW_STORAGE_KEY) === 'cards' ? 'cards' : 'table';
}

export function DocumentsTab(p: {
  baseId: string;
  baseName: string;
  baseSlug: string | undefined;
  caps: Kc.KnowledgeCaps;
  asrEnabled: boolean;
  folderId: string | undefined;
  onFolderChange: (folderId: string | undefined) => void;
  documentId: string | undefined;
  onDocumentChange: (documentId: string | undefined) => void;
  query: string;
  status: 'all' | KnowledgeDocument['status'];
  tag: string;
  sort: DocSort | undefined;
  onSearchChange: (patch: DocSearchPatch, replace?: boolean) => void;
  onViewJobs: (documentId: string) => void;
}) {
  const location = useLocation();
  const initialSubView: SubView =
    new URLSearchParams(location.searchStr).get('panel') === 'images' ? 'images' : 'documents';
  const [subView, setSubView] = useState<SubView>(initialSubView);
  const [viewMode, setViewMode] = useState<ListView>(readInitialView);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readStorage(SIDEBAR_STORAGE_KEY) === '1');

  const [draftState, setDraftState] = useState<{ base: string; value: string } | null>(null);
  const queryDraft =
    draftState && (draftState.base === p.query || draftState.value.trim() === p.query) ? draftState.value : p.query;
  const setQueryDraft = (next: string) => setDraftState({ base: p.query, value: next });
  const [composing, setComposing] = useState(false);
  const commitSearch = useEffectEvent((q: string | undefined) => p.onSearchChange({ q }, true));

  useEffect(() => {
    const t = queryDraft.trim();
    if (composing || t === p.query.trim()) return;
    const id = window.setTimeout(() => commitSearch(t || undefined), 300);
    return () => window.clearTimeout(id);
  }, [queryDraft, composing, p.query]);

  const [metadataFilter, setMetadataFilter] = useState<{ key: string; value: string } | null>(null);
  const settledQuery = p.query.trim();
  const queryClient = useQueryClient();
  const [folders, tags] = [Q.useKnowledgeFolders(p.baseId), Q.useKnowledgeTags(p.baseId)];
  const documents = Q.useKnowledgeDocuments(p.baseId, {
    ...(p.folderId !== undefined ? { folderId: p.folderId } : {}),
    ...(p.status !== 'all' ? { status: p.status } : {}),
    ...(p.tag !== 'all' ? { tag: p.tag } : {}),
    ...(metadataFilter ? { metadataKey: metadataFilter.key } : {}),
    ...(metadataFilter && metadataFilter.value ? { metadataValue: metadataFilter.value } : {}),
    ...(settledQuery ? { q: settledQuery } : {}),
    ...(p.sort ? { sort: p.sort, order: p.sort === 'title' ? 'asc' : 'desc' } : {}),
  });
  const docItems = useMemo(() => documents.data?.pages.flatMap((pg) => pg.items) ?? [], [documents.data]);
  const docIds = useMemo(() => docItems.map((d) => d.id), [docItems]);
  const sel = Kc.useSelection(docItems);
  const canSelect = p.caps.content || p.caps.execute;
  const {
    containerRef: marqueeContainerRef,
    rect: marqueeRect,
    isDragging: marqueeDragging,
    onPointerDown: handleMarqueePointerDown,
    handleItemToggle,
  } = useMarqueeSelect({
    itemIds: docIds,
    selectedIds: sel.ids,
    onSelectIds: sel.setIds,
    onToggle: sel.toggle,
    enabled: canSelect,
  });

  const { uploading, startUpload } = useDocumentUploadQueue(p.baseId, p.baseName);
  const [removeDoc, reprocessDoc, downloadDocs, batchDocs] = [
    Q.useDeleteKnowledgeDocument(p.baseId),
    Q.useReprocessKnowledgeDocument(p.baseId),
    Q.useDownloadKnowledgeDocuments(p.baseId),
    Q.useBatchKnowledgeDocuments(p.baseId),
  ];

  const [uploadCtrl] = useState(createFileInputController);
  const [folderCtrl] = useState(createFileInputController);
  const docMenu = CC.useRowActionsMenu<KnowledgeDocument>();
  const actionFocus = useTriggerFocus();

  const [modal, setModal] = useState<DocModal | null>(null);
  const [viewSnap, setViewSnap] = useState<KnowledgeDocument | null>(null);
  const listed = docItems.find((d) => d.id === p.documentId);
  const known = listed ?? (viewSnap?.id === p.documentId ? viewSnap : undefined);
  const selectedDoc = Q.useKnowledgeDocument(p.documentId ?? null, known === undefined);

  const [pendingUploadFiles, setPendingUploadFiles] = useState<File[] | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepthRef = useRef(0);

  const folderList = useMemo(() => folders.data ?? [], [folders.data]);
  const tagNames = useMemo(() => (tags.data ?? []).map((t) => t.name), [tags.data]);
  const isUnfilteredRoot =
    p.folderId === undefined && settledQuery === '' && p.status === 'all' && p.tag === 'all' && metadataFilter === null;
  const cachedRootPages = queryClient.getQueryData<{ pages: Array<{ items: KnowledgeDocument[] }> }>([
    ...Q.knowledgeKeys.documents(p.baseId),
    {},
  ]);
  const folderCounts = useMemo(() => {
    if (isUnfilteredRoot) return computeRecursiveFolderCounts(folderList, docItems);
    const cachedDocs = cachedRootPages?.pages.flatMap((pg) => pg.items);
    return cachedDocs ? computeRecursiveFolderCounts(folderList, cachedDocs) : undefined;
  }, [isUnfilteredRoot, folderList, docItems, cachedRootPages]);

  const cand = known ?? selectedDoc.data;
  const viewingDoc = p.documentId && cand?.baseId === p.baseId ? cand : null;
  const viewerDocs = viewingDoc && !docItems.some((d) => d.id === viewingDoc.id) ? [...docItems, viewingDoc] : docItems;
  const targetFolderId = !p.folderId || p.folderId === 'null' ? null : p.folderId;
  const filtersActive =
    settledQuery !== '' || p.status !== 'all' || p.tag !== 'all' || p.folderId !== undefined || metadataFilter !== null;

  const clearSearch = (all: boolean) => {
    setDraftState(null);
    if (all) setMetadataFilter(null);
    p.onSearchChange(
      all ? { q: undefined, status: undefined, tag: undefined, folder: undefined } : { q: undefined },
      true,
    );
  };

  const onFiles = (files: File[]) => {
    if (files.length) setPendingUploadFiles(files);
  };

  const handleDropToFolder = (movedIds: string[], destFolderId: string | null) => {
    if (!p.caps.content || !movedIds.length) return;
    const destName =
      destFolderId === null ? '未分类' : (folderList.find((f) => f.id === destFolderId)?.name ?? '目标文件夹');
    batchDocs.mutate(
      { documentIds: movedIds, action: 'move', folderId: destFolderId },
      {
        onSuccess: (res) => {
          const ok = res.results.filter((r) => r.status === 'succeeded').length;
          if (ok > 0) toastSuccess(`已将 ${ok} 个文档移动到「${destName}」`);
          sel.clear();
        },
        onError: toastError,
      },
    );
  };

  const startDocDrag = (e: DragEvent, doc: KnowledgeDocument) => {
    if (!p.caps.content) return;
    const payload = sel.ids.has(doc.id) && sel.selected.length > 1 ? sel.selected.map((d) => d.id) : [doc.id];
    e.dataTransfer.setData(DOCS_DND_MIME, JSON.stringify(payload));
    e.dataTransfer.effectAllowed = 'move';
  };

  const hasDraggedFiles = (e: DragEvent<HTMLDivElement>) => Array.from(e.dataTransfer.types).includes('Files');
  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!p.caps.content || !hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };
  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!p.caps.content || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!p.caps.content || !hasDraggedFiles(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };
  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!p.caps.content || !hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length) onFiles(dropped);
  };

  const folderLabel =
    p.folderId === undefined
      ? undefined
      : p.folderId === 'null'
        ? '未分类'
        : (Kc.treeFolders(folderList).find((o) => o.id === p.folderId)?.label ?? p.folderId);
  const activeFilters = [
    ...CC.mkChip('folder', '文件夹', folderLabel, () => p.onFolderChange(undefined)),
    ...CC.mkChip('status', '状态', p.status !== 'all' ? Kc.documentStatusLabel[p.status] : undefined, () =>
      p.onSearchChange({ status: undefined }, true),
    ),
    ...CC.mkChip('tag', '标签', p.tag !== 'all' ? p.tag : undefined, () => p.onSearchChange({ tag: undefined }, true)),
    ...CC.mkChip(
      'metadata',
      '元数据',
      metadataFilter
        ? metadataFilter.value
          ? `${metadataFilter.key}=${metadataFilter.value}`
          : metadataFilter.key
        : undefined,
      () => setMetadataFilter(null),
    ),
    ...CC.mkChip('q', '关键词', settledQuery || undefined, () => clearSearch(false)),
  ];

  const closeModal = () => setModal(null);
  const sharedAddProps = { baseId: p.baseId, folderId: targetFolderId, folders: folderList, onClose: closeModal };
  const openViewer = (doc: KnowledgeDocument) => {
    actionFocus.capture(null);
    setViewSnap(doc);
    p.onDocumentChange(doc.id);
  };
  const toggleView = (next: ListView) => {
    setViewMode(next);
    writeStorage(VIEW_STORAGE_KEY, next);
  };
  const toggleSidebar = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      writeStorage(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
      return next;
    });
  };

  const collectionProps = {
    baseId: p.baseId,
    items: docItems,
    tagNames,
    caps: p.caps,
    canSelect,
    selectedIds: sel.ids,
    allSelected: sel.all,
    onSetAll: sel.setAll,
    onItemToggle: handleItemToggle,
    onStartDrag: startDocDrag,
    onOpenViewer: openViewer,
    onTagFilter: (tag: string) => p.onSearchChange({ tag }, true),
    docMenu,
    onActionTrigger: actionFocus.capture,
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <SegmentedToggle label="切换文档与图片画廊" value={subView} options={SUB_VIEW_OPTS} onChange={setSubView} />
        {subView === 'documents' && (
          <span role="status" className="text-xs tabular-nums text-muted-foreground">
            {documents.isPending ? '加载中…' : `${documents.hasNextPage ? '已加载' : '共'} ${docItems.length} 个文档`}
          </span>
        )}
      </div>

      {subView === 'images' ? (
        <ImagesTab
          baseId={p.baseId}
          canManage={p.caps.content}
          canExecute={p.caps.execute}
          onOpenDocument={(docId) => {
            setSubView('documents');
            p.onDocumentChange(docId);
          }}
        />
      ) : (
        <div
          className={cn(
            'grid min-w-0 gap-4 md:items-start',
            sidebarCollapsed ? 'md:grid-cols-[44px_minmax(0,1fr)]' : 'md:grid-cols-[220px_minmax(0,1fr)]',
          )}
        >
          <FolderSidebar
            baseId={p.baseId}
            folders={folderList}
            folderCounts={folderCounts}
            collapsed={sidebarCollapsed}
            onToggleCollapsed={toggleSidebar}
            isPending={folders.isPending}
            isError={folders.isError}
            onRetry={() => void folders.refetch()}
            folderId={p.folderId}
            onFolderChange={p.onFolderChange}
            onDropDocuments={handleDropToFolder}
            canManage={p.caps.content}
          />
          <div
            className="relative flex min-w-0 flex-col gap-3"
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            {dragging && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-card border-2 border-dashed border-line-strong bg-surface/90 text-sm font-medium text-fg"
              >
                松开鼠标上传文件到当前文件夹
              </div>
            )}

            <DocumentsToolbar
              sidebarCollapsed={sidebarCollapsed}
              onToggleSidebar={toggleSidebar}
              queryDraft={queryDraft}
              onQueryDraftChange={setQueryDraft}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              status={p.status}
              tag={p.tag}
              tagNames={tagNames}
              sort={p.sort}
              metadataFilter={metadataFilter}
              onStatusChange={(status) => p.onSearchChange({ status }, true)}
              onTagChange={(tag) => p.onSearchChange({ tag }, true)}
              onSortChange={(sort) => p.onSearchChange({ sort }, true)}
              onMetadataFilterChange={setMetadataFilter}
              filtersActive={filtersActive}
              onClearAllFilters={() => clearSearch(true)}
              viewMode={viewMode}
              onViewModeChange={toggleView}
              canManage={p.caps.content}
              uploading={uploading}
              uploadCtrl={uploadCtrl}
              folderCtrl={folderCtrl}
              onFiles={onFiles}
              onOpenUrl={() => setModal({ kind: 'url' })}
              onOpenManual={() => setModal({ kind: 'manual' })}
              onOpenTags={() => setModal({ kind: 'tags' })}
            />

            {activeFilters.length > 0 && (
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <St.ActiveFilterChips filters={activeFilters} />
                <Button type="button" variant="ghost" size="xs" onClick={() => clearSearch(true)}>
                  清除全部
                </Button>
              </div>
            )}

            <FolderBreadcrumbBar
              folders={folderList}
              folderId={p.folderId}
              folderCounts={folderCounts}
              canManage={p.caps.content}
              onFolderChange={p.onFolderChange}
              onDropDocuments={handleDropToFolder}
            />

            {uploading && (
              <div
                role="status"
                aria-live="polite"
                className="flex flex-col gap-1.5 rounded-card border border-line bg-surface px-3 py-2 text-xs text-fg"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">
                    正在上传 {uploading.done}/{uploading.total} 个文件
                    {uploading.failed > 0 ? `（失败 ${uploading.failed}）` : ''}
                  </span>
                  <span className="font-mono tabular-nums text-muted-foreground">
                    {Math.round((uploading.done / Math.max(1, uploading.total)) * 100)}%
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-sunken">
                  <div
                    className="h-full w-(--upload-pct) rounded-full bg-primary transition-[width] duration-150 ease-out-soft"
                    style={
                      {
                        '--upload-pct': `${Math.round((uploading.done / Math.max(1, uploading.total)) * 100)}%`,
                      } as CSSProperties
                    }
                  />
                </div>
              </div>
            )}

            {docItems.some((d) => d.status === 'pending' || d.status === 'processing') &&
              !Q.knowledgeShouldPoll(docItems) && (
                <PageNote
                  title="已停止自动刷新"
                  description="解析已超过 30 分钟仍未结束，可能已经卡住；刷新查看状态，或在任务页取消后重试。"
                  action={
                    <Button variant="outline" size="sm" onClick={() => void documents.refetch()}>
                      刷新
                    </Button>
                  }
                />
              )}

            {documents.isPending ? (
              <St.LoadingState rows={4} layout={viewMode === 'cards' ? 'cards' : 'rows'} />
            ) : documents.isError && !documents.isFetchNextPageError ? (
              <St.ErrorState error={documents.error} onRetry={() => void documents.refetch()} />
            ) : !docItems.length ? (
              filtersActive ? (
                <St.EmptyState
                  variant="filter"
                  scale="section"
                  title="没有匹配的文档"
                  activeFilters={activeFilters}
                  action={
                    <Button variant="outline" size="sm" onClick={() => clearSearch(true)}>
                      清除全部筛选
                    </Button>
                  }
                />
              ) : (
                <St.EmptyState
                  variant="stage"
                  scale="section"
                  specimen="documents"
                  title="上传你的第一份文档"
                  description="支持拖拽文件到此区域、文件夹导入、手工文档或抓取网页。"
                  action={
                    p.caps.content ? (
                      <Button onClick={() => uploadCtrl.open()}>
                        <L.Upload data-icon="inline-start" aria-hidden="true" /> 上传文件
                      </Button>
                    ) : undefined
                  }
                  secondaryAction={
                    p.caps.content ? (
                      <Button variant="outline" onClick={() => setModal({ kind: 'manual' })}>
                        手工文档
                      </Button>
                    ) : undefined
                  }
                  footer={p.caps.content ? undefined : '当前账户没有上传文档的权限。'}
                />
              )
            ) : (
              <div
                ref={marqueeContainerRef}
                onPointerDown={handleMarqueePointerDown}
                className={cn('relative min-w-0', marqueeDragging && 'select-none')}
              >
                {marqueeRect && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute top-(--mq-top) left-(--mq-left) z-30 h-(--mq-h) w-(--mq-w) rounded-tag border border-line-strong bg-selected/45"
                    style={
                      {
                        '--mq-left': `${marqueeRect.left}px`,
                        '--mq-top': `${marqueeRect.top}px`,
                        '--mq-w': `${marqueeRect.width}px`,
                        '--mq-h': `${marqueeRect.height}px`,
                      } as CSSProperties
                    }
                  />
                )}
                {viewMode === 'table' ? (
                  <DocumentsTableView {...collectionProps} />
                ) : (
                  <DocumentsCardView {...collectionProps} />
                )}
              </div>
            )}

            <CursorListFooter
              query={documents}
              label="文档"
              errorTitle="更多文档没有加载出来"
              className="justify-start"
            />

            {canSelect && sel.selected.length > 0 && (
              <Kc.BatchBar
                floating
                label="批量操作"
                count={sel.selected.length}
                onClear={sel.clear}
                actions={[
                  {
                    label: '移动',
                    icon: L.FolderOpen,
                    show: p.caps.content,
                    onClick: () => setModal({ kind: 'batch', action: 'move', moveScope: 'folder' }),
                  },
                  {
                    label: '跨库移动',
                    icon: L.ArrowRightLeft,
                    show: p.caps.content,
                    onClick: () => setModal({ kind: 'batch', action: 'move', moveScope: 'base' }),
                  },
                  {
                    label: '打标',
                    icon: L.Tags,
                    show: p.caps.content,
                    onClick: () => setModal({ kind: 'batch', action: 'tag' }),
                  },
                  {
                    label: '重解析',
                    icon: L.RefreshCw,
                    show: p.caps.execute,
                    onClick: () => setModal({ kind: 'batch', action: 'reprocess' }),
                  },
                  {
                    label: downloadDocs.isPending ? '打包中…' : '下载 ZIP',
                    icon: L.Download,
                    disabled: downloadDocs.isPending || sel.selected.length > 200,
                    busy: downloadDocs.isPending,
                    title: sel.selected.length > 200 ? '一次最多下载 200 个文档' : undefined,
                    onClick: () =>
                      void downloadDocs.mutateAsync(sel.selected.map((d) => d.id)).then((blob) => {
                        downloadBlob(blob, p.baseSlug ? `${p.baseSlug}-documents.zip` : 'documents.zip');
                        toastSuccess('已开始下载文档 ZIP');
                        sel.clear();
                      }, toastError),
                  },
                  {
                    label: '删除',
                    icon: L.Trash2,
                    variant: 'destructive',
                    show: p.caps.content,
                    onClick: () => setModal({ kind: 'batch', action: 'delete' }),
                  },
                ]}
              />
            )}
          </div>
        </div>
      )}

      {modal?.kind === 'reprocess' && (
        <UploadConfirmDialog
          mode="reprocess"
          document={modal.doc}
          pending={reprocessDoc.isPending}
          finalFocus={actionFocus.finalFocus}
          onConfirmReprocess={async (overrides) => {
            await reprocessDoc.mutateAsync({ documentId: modal.doc.id, overrides });
            toastSuccess('已提交重新解析任务');
          }}
          onClose={closeModal}
        />
      )}
      {modal?.kind === 'delete' && (
        <ConfirmDialog
          open
          title="删除文档"
          description={`将删除「${modal.doc.title}」及其分块。引用它的 Wiki 页面会标记为待刷新。`}
          finalFocus={actionFocus.finalFocus}
          onClose={closeModal}
          onConfirm={async () => {
            await removeDoc.mutateAsync(modal.doc.id);
            toastSuccess('文档已删除');
          }}
        />
      )}
      {modal?.kind === 'edit' && (
        <Dlg.DocumentDialog baseId={p.baseId} document={modal.doc} folders={folderList} onClose={closeModal} />
      )}
      {p.documentId && selectedDoc.isPending && !viewingDoc && <St.LoadingState rows={2} />}
      {p.documentId && selectedDoc.isError && (
        <St.ErrorState error={selectedDoc.error} onRetry={() => void selectedDoc.refetch()} />
      )}
      {viewingDoc && (
        <DocumentViewer
          key={viewingDoc.id}
          document={viewingDoc}
          documents={viewerDocs}
          canManage={p.caps.content}
          canPublish={p.caps.publish}
          canExecute={p.caps.execute}
          onSelect={(d) => {
            setViewSnap(d);
            p.onDocumentChange(d.id);
          }}
          onClose={() => p.onDocumentChange(undefined)}
          onEdit={() => (setModal({ kind: 'edit', doc: viewingDoc }), p.onDocumentChange(undefined))}
        />
      )}
      {modal?.kind === 'batch' && (
        <Dlg.BatchActionDialog
          baseId={p.baseId}
          action={modal.action}
          documentIds={sel.selected.map((d) => d.id)}
          titles={Object.fromEntries(sel.selected.map((d) => [d.id, d.title]))}
          folders={folderList}
          {...(modal.moveScope ? { initialMoveScope: modal.moveScope } : {})}
          onClose={() => (closeModal(), sel.clear())}
        />
      )}
      {modal?.kind === 'moveSingle' && (
        <Dlg.BatchActionDialog
          baseId={p.baseId}
          action="move"
          documentIds={[modal.doc.id]}
          titles={{ [modal.doc.id]: modal.doc.title }}
          folders={folderList}
          initialMoveScope="base"
          onClose={closeModal}
        />
      )}
      {pendingUploadFiles && (
        <UploadConfirmDialog
          files={pendingUploadFiles}
          folders={folderList}
          existingTags={tagNames}
          defaultFolderId={targetFolderId}
          asrEnabled={p.asrEnabled}
          onConfirm={startUpload}
          onClose={() => setPendingUploadFiles(null)}
        />
      )}
      {modal?.kind === 'tags' && <TagDialog baseId={p.baseId} onClose={closeModal} />}
      {modal?.kind === 'manual' && <Dlg.ManualDocumentDialog {...sharedAddProps} />}
      {modal?.kind === 'url' && <Dlg.UrlImportDialog {...sharedAddProps} />}
      <CC.RowActionsMenu
        menu={docMenu}
        items={(doc) => [
          p.caps.content && {
            label: '移动 / 标注',
            icon: L.FolderOpen,
            onSelect: () => setModal({ kind: 'edit', doc }),
          },
          p.caps.content && {
            label: '移动到其他知识库',
            icon: L.ArrowRightLeft,
            onSelect: () => setModal({ kind: 'moveSingle', doc }),
          },
          p.caps.execute &&
            !doc.disabledReason &&
            doc.status !== 'disabled' &&
            (doc.currentVersionId !== null || doc.status === 'failed') && {
              label: '重新解析',
              icon: L.RefreshCw,
              onSelect: () => setModal({ kind: 'reprocess', doc }),
            },
          doc.status === 'failed' &&
            !doc.currentVersionId && {
              label: '查看处理记录',
              icon: L.FileText,
              onSelect: () => p.onViewJobs(doc.id),
            },
          p.caps.content && {
            label: '删除',
            icon: L.Trash2,
            danger: true,
            onSelect: () => setModal({ kind: 'delete', doc }),
          },
        ]}
      />
    </div>
  );
}
