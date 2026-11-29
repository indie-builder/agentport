import { KNOWLEDGE_DOCUMENT_MAX_BYTES, type KnowledgeDocument } from '@agentport/shared';
import { Upload } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import { BatchActionDialog } from '../../../components/knowledge/knowledge-documents.js';
import { AUDIO_MAX_BYTES, isAudioUpload } from '../../../components/knowledge/knowledge-shared.js';
import { ListStateBoundary, SplitSidebarLayout } from '../../../components/list-scaffold.js';
import { PageNote } from '../../../components/page.js';
import { ErrorState, LoadingState } from '../../../components/states.js';
import { Button } from '../../../components/ui/button.js';
import { createFileInputController, relativePath } from '../../../components/ui/file-input.js';
import { downloadBlob, readFileBase64 } from '../../../lib/browser-files.js';
import { useFormBlocker } from '../../../lib/form.js';
import {
  knowledgeShouldPoll,
  useDownloadKnowledgeDocuments,
  useKnowledgeDocument,
  useKnowledgeDocuments,
  useKnowledgeFolders,
  useKnowledgeTags,
  useUploadKnowledgeDocument,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { DocumentDialog, TagDialog } from './document-dialogs.js';
import { ManualDocumentDialog, UrlImportDialog } from './document-imports.js';
import { DocumentViewer } from './document-viewer.js';
import { type BatchActionKind, DocumentsBatchBar } from './documents-batch-bar.js';
import { buildFolderFilterOptions, DocumentsFolderSidebar } from './documents-folder-sidebar.js';
import { DocumentsTable } from './documents-table.js';
import {
  buildDocumentActiveFilters,
  type DocumentSearchPatch,
  type DocumentSort,
  DocumentsToolbar,
  useDebouncedSearchQuery,
} from './documents-toolbar.js';
import type { KnowledgeCaps } from './shared.js';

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
  const { queryDraft, setQueryDraft, searchBoxRef, resetDraft } = useDebouncedSearchQuery(
    query,
    onSearchChange,
  );
  const settledQuery = query.trim();
  const folders = useKnowledgeFolders(baseId);
  const tags = useKnowledgeTags(baseId);
  const documents = useKnowledgeDocuments(baseId, {
    ...(folderId === undefined ? {} : { folderId }),
    ...(status === 'all' ? {} : { status }),
    ...(tag === 'all' ? {} : { tag }),
    ...(settledQuery === '' ? {} : { q: settledQuery }),
    ...(sort === undefined ? {} : { sort, order: sort === 'title' ? 'asc' : 'desc' }),
  });
  const documentItems = documents.data?.pages.flatMap((page) => page.items) ?? [];
  const upload = useUploadKnowledgeDocument(baseId);
  const downloadDocuments = useDownloadKnowledgeDocuments(baseId);
  const [uploadController] = useState(createFileInputController);
  const [folderController] = useState(createFileInputController);
  const [editing, setEditing] = useState<KnowledgeDocument | null>(null);
  const [viewingSnapshot, setViewingSnapshot] = useState<KnowledgeDocument | null>(null);
  const listedDocument = documentItems.find((item) => item.id === documentId);
  const knownDocument =
    listedDocument ?? (viewingSnapshot?.id === documentId ? viewingSnapshot : undefined);
  const selectedDocument = useKnowledgeDocument(documentId ?? null, knownDocument === undefined);
  const resolvedDocument = knownDocument ?? selectedDocument.data;
  useEffect(() => {
    if (listedDocument && listedDocument !== viewingSnapshot) setViewingSnapshot(listedDocument);
  }, [listedDocument, viewingSnapshot]);

  const [managingTags, setManagingTags] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [urlOpen, setUrlOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchAction, setBatchAction] = useState<BatchActionKind | null>(null);
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null);
  const [leaveCancelled, setLeaveCancelled] = useState(false);
  const uploadBlocker = useFormBlocker(false, uploading !== null);
  useEffect(() => {
    if (uploading === null && uploadBlocker.status === 'blocked' && !leaveCancelled) {
      uploadBlocker.proceed();
    }
  }, [uploading, uploadBlocker, leaveCancelled]);

  const candidateDocument = resolvedDocument ?? knownDocument;
  const viewingDocument =
    documentId !== undefined && candidateDocument?.baseId === baseId ? candidateDocument : null;
  useEffect(() => {
    const visibleIds = new Set(documentItems.map((item) => item.id));
    setSelectedIds((prev) => {
      const next = new Set([...prev].filter((id) => visibleIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [documentItems]);
  const selectedDocuments = documentItems.filter((item) => selectedIds.has(item.id));
  const allSelected =
    documentItems.length > 0 && documentItems.every((item) => selectedIds.has(item.id));
  const toggleSelected = (id: string) =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const viewerDocuments =
    viewingDocument !== null && !documentItems.some((item) => item.id === viewingDocument.id)
      ? [...documentItems, viewingDocument]
      : documentItems;

  const targetFolderId = folderId === undefined || folderId === 'null' ? null : folderId;
  const filtersActive =
    settledQuery !== '' || status !== 'all' || tag !== 'all' || folderId !== undefined;

  const onFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const failed: string[] = [];
    setUploading({ done: 0, total: files.length });
    for (const [index, file] of files.entries()) {
      setUploading({ done: index, total: files.length });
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
    if (failed.length > 0) {
      toastError(new Error(`${failed.length} 个文件未上传：${failed.join('、')}`));
    }
  };

  const activeFilters = buildDocumentActiveFilters({
    folderId,
    folderOptions: buildFolderFilterOptions(folders.data ?? []),
    status,
    tag,
    settledQuery,
    onFolderChange,
    onSearchChange,
    onClearQuery: () => {
      resetDraft();
      onSearchChange({ q: undefined }, true);
    },
  });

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
      <DocumentsToolbar
        caps={caps}
        status={status}
        tag={tag}
        sort={sort}
        tags={tags.data}
        tagsError={tags.isError}
        onRetryTags={() => void tags.refetch()}
        documentCount={documentItems.length}
        documentsPending={documents.isPending}
        hasNextPage={documents.hasNextPage}
        queryDraft={queryDraft}
        onQueryDraftChange={setQueryDraft}
        searchBoxRef={searchBoxRef}
        uploading={uploading}
        uploadController={uploadController}
        folderController={folderController}
        onFiles={(files) => void onFiles(files)}
        onSearchChange={onSearchChange}
        onManageTags={() => setManagingTags(true)}
        onOpenManual={() => setManualOpen(true)}
        onOpenUrl={() => setUrlOpen(true)}
      />

      {caps.content ? (
        <p className="text-sm text-muted-foreground">
          音频支持 mp3、wav、m4a、flac、ogg，单个不超过 25 MB。
          {asrEnabled
            ? '上传后会调用已配置的转录模型，可能计费；失败重试可能再次计费。'
            : '先在知识库设置里绑定音频转录模型。'}
        </p>
      ) : null}

      {(caps.content || caps.execute) && selectedDocuments.length > 0 ? (
        <DocumentsBatchBar
          caps={caps}
          count={selectedDocuments.length}
          downloadPending={downloadDocuments.isPending}
          onAction={setBatchAction}
          onClear={() => setSelectedIds(new Set())}
          onDownload={async () => {
            try {
              const blob = await downloadDocuments.mutateAsync(
                selectedDocuments.map((item) => item.id),
              );
              downloadBlob(blob, baseSlug ? `${baseSlug}-documents.zip` : 'documents.zip');
              toastSuccess('已开始下载文档 ZIP');
              setSelectedIds(new Set());
            } catch (err) {
              toastError(err);
            }
          }}
        />
      ) : null}

      {documentItems.some((d) => d.status === 'pending' || d.status === 'processing') &&
      !knowledgeShouldPoll(documentItems) ? (
        <PageNote
          title="已停止自动刷新"
          description="解析已超过 30 分钟仍未结束，可能已经卡住；刷新查看状态，或在任务页取消后重试。"
          action={
            <Button variant="outline" size="sm" onClick={() => void documents.refetch()}>
              刷新
            </Button>
          }
        />
      ) : null}

      <ListStateBoundary
        isLoading={documents.isPending}
        error={documents.isError && !documents.data ? documents.error : undefined}
        refreshError={
          documents.isError && documents.data && !documents.isFetchNextPageError
            ? documents.error
            : undefined
        }
        onRetry={() => void documents.refetch()}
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
        empty={{
          specimen: 'documents',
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
        }}
      >
        <DocumentsTable
          baseId={baseId}
          caps={caps}
          documents={documentItems}
          selectedIds={selectedIds}
          allSelected={allSelected}
          onToggleAll={(checked) =>
            setSelectedIds(checked ? new Set(documentItems.map((i) => i.id)) : new Set())
          }
          onToggleOne={toggleSelected}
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
          documentIds={selectedDocuments.map((item) => item.id)}
          titles={Object.fromEntries(selectedDocuments.map((item) => [item.id, item.title]))}
          folders={folders.data ?? []}
          onClose={() => {
            setBatchAction(null);
            setSelectedIds(new Set());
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
