import { KNOWLEDGE_DOCUMENT_MAX_BYTES, type KnowledgeDocument } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { createMenuController } from '@ui-sdk/react/menu';
import {
  ChevronDown,
  Download,
  EllipsisVertical,
  FileText,
  FolderOpen,
  RefreshCw,
  Search,
  Tags,
  Trash2,
  Upload,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import { FilterSelect } from '../../../components/filter-select.js';
import {
  AUDIO_MAX_BYTES,
  BatchBar,
  documentStatusLabel,
  documentStatusTone,
  focusOf,
  isAudioUpload,
  type KnowledgeCaps,
  MenuItems,
  parseKnowledgeDocumentStatusFilter,
  QueryView,
  SimpleTable,
  treeFolders,
  useSelection,
} from '../../../components/knowledge/knowledge-shared.js';
import { PageNote, PageToolbar } from '../../../components/page.js';
import { SearchInput } from '../../../components/search-input.js';
import { type EmptyFilterChip, ErrorState, LoadingState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { Checkbox } from '../../../components/ui/checkbox.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import {
  createFileInputController,
  FileInput,
  relativePath,
} from '../../../components/ui/file-input.js';
import { TableCell, TableRow } from '../../../components/ui/table.js';
import { downloadBlob, readFileBase64 } from '../../../lib/browser-files.js';
import { useFormBlocker } from '../../../lib/form.js';
import { formatDateTime, formatRelative } from '../../../lib/format.js';
import {
  knowledgeShouldPoll,
  useDeleteKnowledgeDocument,
  useDownloadKnowledgeDocuments,
  useKnowledgeDocument,
  useKnowledgeDocuments,
  useKnowledgeFolders,
  useKnowledgeTags,
  useReprocessKnowledgeDocument,
  useUploadKnowledgeDocument,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import {
  type BatchAction,
  BatchActionDialog,
  DocumentDialog,
  ManualDocumentDialog,
  UrlImportDialog,
} from './document-dialogs.js';
import { FolderSidebar, TagDialog } from './document-taxonomy.js';
import { DocumentViewer } from './document-viewer.js';

type DocSort = 'updated' | 'created' | 'title';
type DocSearchPatch = {
  q?: string | undefined;
  status?: KnowledgeDocument['status'] | undefined;
  tag?: string | undefined;
  sort?: DocSort | undefined;
  folder?: string | undefined;
};
type DocModal =
  | { kind: 'reprocess' | 'delete' | 'edit'; doc: KnowledgeDocument }
  | { kind: 'batch'; action: BatchAction }
  | { kind: 'tags' | 'manual' | 'url' };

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
  sort: DocSort | undefined;
  onSearchChange: (patch: DocSearchPatch, replace?: boolean) => void;
  onViewJobs: (documentId: string) => void;
}) {
  const [queryDraft, setQueryDraft] = useState(query);
  const [composing, setComposing] = useState(false);
  const lastSynced = useRef(query);
  const searchBoxRef = useRef<HTMLDivElement>(null);
  const onSearchRef = useRef(onSearchChange);
  onSearchRef.current = onSearchChange;

  useEffect(() => {
    const node = searchBoxRef.current;
    if (!node) return;
    const onS = () => setComposing(true);
    const onE = () => setComposing(false);
    node.addEventListener('compositionstart', onS);
    node.addEventListener('compositionend', onE);
    return () => {
      node.removeEventListener('compositionstart', onS);
      node.removeEventListener('compositionend', onE);
    };
  }, []);
  useEffect(() => {
    if (query === lastSynced.current) return;
    lastSynced.current = query;
    setQueryDraft(query);
  }, [query]);
  useEffect(() => {
    const t = queryDraft.trim();
    if (composing || t === lastSynced.current) return;
    const id = window.setTimeout(() => {
      lastSynced.current = t;
      onSearchRef.current({ q: t || undefined }, true);
    }, 300);
    return () => window.clearTimeout(id);
  }, [queryDraft, composing]);

  const settledQuery = query.trim();
  const folders = useKnowledgeFolders(baseId);
  const tags = useKnowledgeTags(baseId);
  const documents = useKnowledgeDocuments(baseId, {
    ...(folderId !== undefined ? { folderId } : {}),
    ...(status !== 'all' ? { status } : {}),
    ...(tag !== 'all' ? { tag } : {}),
    ...(settledQuery ? { q: settledQuery } : {}),
    ...(sort ? { sort, order: sort === 'title' ? 'asc' : 'desc' } : {}),
  });
  const docItems = documents.data?.pages.flatMap((p) => p.items) ?? [];
  const sel = useSelection(docItems);
  const upload = useUploadKnowledgeDocument(baseId);
  const removeDoc = useDeleteKnowledgeDocument(baseId);
  const reprocessDoc = useReprocessKnowledgeDocument(baseId);
  const downloadDocs = useDownloadKnowledgeDocuments(baseId);
  const [uploadCtrl] = useState(createFileInputController);
  const [folderCtrl] = useState(createFileInputController);
  const [docMenu] = useState(() => createMenuController<KnowledgeDocument>());
  const actionRef = useRef<HTMLElement | null>(null);

  const [modal, setModal] = useState<DocModal | null>(null);
  const [viewSnap, setViewSnap] = useState<KnowledgeDocument | null>(null);
  const listed = docItems.find((d) => d.id === documentId);
  const known = listed ?? (viewSnap?.id === documentId ? viewSnap : undefined);
  const selectedDoc = useKnowledgeDocument(documentId ?? null, known === undefined);
  useEffect(() => {
    if (listed && listed !== viewSnap) setViewSnap(listed);
  }, [listed, viewSnap]);

  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null);
  const [leaveCancelled, setLeaveCancelled] = useState(false);
  const uploadBlocker = useFormBlocker(false, uploading !== null);
  useEffect(() => {
    if (!uploading && uploadBlocker.status === 'blocked' && !leaveCancelled)
      uploadBlocker.proceed();
  }, [uploading, uploadBlocker, leaveCancelled]);

  const cand = known ?? selectedDoc.data;
  const viewingDoc = documentId && cand?.baseId === baseId ? cand : null;
  const viewerDocs =
    viewingDoc && !docItems.some((d) => d.id === viewingDoc.id)
      ? [...docItems, viewingDoc]
      : docItems;
  const targetFolderId = !folderId || folderId === 'null' ? null : folderId;
  const filtersActive =
    settledQuery !== '' || status !== 'all' || tag !== 'all' || folderId !== undefined;
  const clearFilters = () => {
    lastSynced.current = '';
    setQueryDraft('');
    onSearchChange({ q: undefined, status: undefined, tag: undefined, folder: undefined }, true);
  };

  const onFiles = async (files: File[]) => {
    if (!files.length) return;
    const failed: string[] = [];
    setUploading({ done: 0, total: files.length });
    for (const [i, file] of files.entries()) {
      setUploading({ done: i, total: files.length });
      const over =
        isAudioUpload(file) && file.size > AUDIO_MAX_BYTES
          ? '音频超过 25 MB'
          : file.size > KNOWLEDGE_DOCUMENT_MAX_BYTES
            ? '超过 32 MB'
            : null;
      if (over) {
        failed.push(`${file.name}（${over}）`);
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
    const ok = files.length - failed.length;
    if (ok > 0) toastSuccess(`已上传 ${ok} 个文件，正在解析`);
    if (failed.length) toastError(new Error(`${failed.length} 个文件未上传：${failed.join('、')}`));
  };

  const folderRows = [
    { id: 'all', label: '全部文档', depth: 0 },
    { id: 'null', label: '未分类', depth: 0 },
    ...treeFolders(folders.data ?? []),
  ];
  const markAction = (e: { currentTarget: HTMLElement }) => {
    actionRef.current = e.currentTarget;
  };
  const clearQuery = () => {
    lastSynced.current = '';
    setQueryDraft('');
    onSearchChange({ q: undefined }, true);
  };
  const activeFilters: EmptyFilterChip[] = [];
  if (folderId !== undefined)
    activeFilters.push({
      key: 'folder',
      label: '文件夹',
      value:
        folderRows.find((o) => o.id === folderId)?.label ??
        (folderId === 'null' ? '未分类' : folderId),
      onRemove: () => onFolderChange(undefined),
    });
  if (status !== 'all')
    activeFilters.push({
      key: 'status',
      label: '状态',
      value: documentStatusLabel[status],
      onRemove: () => onSearchChange({ status: undefined }, true),
    });
  if (tag !== 'all')
    activeFilters.push({
      key: 'tag',
      label: '标签',
      value: tag,
      onRemove: () => onSearchChange({ tag: undefined }, true),
    });
  if (settledQuery)
    activeFilters.push({ key: 'q', label: '关键词', value: settledQuery, onRemove: clearQuery });
  const closeModal = () => setModal(null);

  return (
    <div className="grid min-w-0 gap-5 md:grid-cols-[220px_minmax(0,1fr)] md:items-start">
      <FolderSidebar
        baseId={baseId}
        folders={folders.data ?? []}
        isPending={folders.isPending}
        isError={folders.isError}
        onRetry={() => void folders.refetch()}
        folderId={folderId}
        onFolderChange={onFolderChange}
        canManage={caps.content}
      />
      <div className="flex min-w-0 flex-col gap-4">
        <PageToolbar>
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <FilterSelect
              label="按状态筛选"
              value={status}
              onValueChange={(n) => {
                const v = parseKnowledgeDocumentStatusFilter(n);
                if (v) onSearchChange({ status: v === 'all' ? undefined : v }, true);
              }}
              options={[
                { value: 'all', label: '全部状态' },
                ...Object.entries(documentStatusLabel).map(([value, label]) => ({ value, label })),
              ]}
              className="w-36"
            />
            {(tags.data?.length ?? 0) > 0 && (
              <FilterSelect
                label="按标签筛选"
                value={tag}
                onValueChange={(n) => onSearchChange({ tag: n === 'all' ? undefined : n }, true)}
                options={[
                  { value: 'all', label: '全部标签' },
                  ...(tags.data ?? []).map((t) => ({ value: t.name, label: t.name })),
                ]}
                className="w-36"
              />
            )}
            <FilterSelect
              label="按排序展示文档"
              value={sort ?? 'created'}
              onValueChange={(n) =>
                onSearchChange({ sort: n === 'updated' || n === 'title' ? n : undefined }, true)
              }
              options={[
                { value: 'updated', label: '最近更新' },
                { value: 'created', label: '最近创建' },
                { value: 'title', label: '名称' },
              ]}
              className="w-32"
            />
            {tags.isError && (
              <Button variant="link" size="xs" onClick={() => void tags.refetch()}>
                标签没有加载出来，重试
              </Button>
            )}
            {caps.content && (
              <Button variant="ghost" size="sm" onClick={() => setModal({ kind: 'tags' })}>
                <Tags data-icon="inline-start" aria-hidden="true" /> 管理标签
              </Button>
            )}
            <span role="status" className="text-xs text-muted-foreground">
              {documents.isPending
                ? '加载中…'
                : documents.hasNextPage
                  ? `已加载 ${docItems.length} 个文档`
                  : `共 ${docItems.length} 个文档`}
            </span>
          </div>
          <div
            ref={searchBoxRef}
            className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2"
          >
            <SearchInput
              label="搜索文档"
              placeholder="搜索文档…"
              value={queryDraft}
              onChange={setQueryDraft}
              className="min-w-40 flex-1 sm:w-56 sm:flex-none"
            />
            {caps.content && (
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
                    <MenuItems
                      items={[
                        {
                          label: '上传文件夹',
                          icon: FolderOpen,
                          onSelect: () => folderCtrl.open(),
                        },
                        {
                          label: '手写文档',
                          icon: FileText,
                          onSelect: () => setModal({ kind: 'manual' }),
                        },
                        {
                          label: '导入网址',
                          icon: Search,
                          onSelect: () => setModal({ kind: 'url' }),
                        },
                      ]}
                    />
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button
                  disabled={uploading !== null}
                  aria-busy={uploading !== null}
                  onClick={() => uploadCtrl.open()}
                >
                  <Upload data-icon="inline-start" aria-hidden="true" />
                  {uploading ? `上传中 ${uploading.done}/${uploading.total}` : '上传文件'}
                </Button>
                {(
                  [
                    [uploadCtrl, '上传文档文件', { multiple: true }],
                    [folderCtrl, '上传文档文件夹', { directory: true }],
                  ] as const
                ).map(([ctrl, label, extra]) => (
                  <FileInput
                    key={label}
                    controller={ctrl}
                    aria-label={label}
                    {...extra}
                    disabled={uploading !== null}
                    className="contents"
                    onValueChange={(f, d) => {
                      d.cancel();
                      void onFiles([...f]);
                    }}
                  />
                ))}
              </>
            )}
          </div>
        </PageToolbar>

        {caps.content && (
          <p className="text-sm text-muted-foreground">
            音频支持 mp3、wav、m4a、flac、ogg，单个不超过 25 MB。
            {asrEnabled
              ? '上传后会调用已配置的转录模型，可能计费；失败重试可能再次计费。'
              : '先在知识库设置里绑定音频转录模型。'}
          </p>
        )}

        {(caps.content || caps.execute) && sel.selected.length > 0 && (
          <BatchBar
            label="批量操作"
            count={sel.selected.length}
            onClear={sel.clear}
            actions={[
              {
                label: '移动',
                show: caps.content,
                onClick: () => setModal({ kind: 'batch', action: 'move' }),
              },
              {
                label: '复制',
                show: caps.content,
                onClick: () => setModal({ kind: 'batch', action: 'copy' }),
              },
              {
                label: '标签',
                show: caps.content,
                onClick: () => setModal({ kind: 'batch', action: 'tag' }),
              },
              {
                label: '重新解析',
                show: caps.execute,
                onClick: () => setModal({ kind: 'batch', action: 'reprocess' }),
              },
              {
                label: downloadDocs.isPending ? '下载中…' : '下载',
                icon: Download,
                disabled: downloadDocs.isPending || sel.selected.length > 200,
                busy: downloadDocs.isPending,
                title: sel.selected.length > 200 ? '一次最多下载 200 个文档' : undefined,
                onClick: () => {
                  void downloadDocs.mutateAsync(sel.selected.map((d) => d.id)).then((blob) => {
                    downloadBlob(blob, baseSlug ? `${baseSlug}-documents.zip` : 'documents.zip');
                    toastSuccess('已开始下载文档 ZIP');
                    sel.clear();
                  }, toastError);
                },
              },
              {
                label: '删除',
                variant: 'destructive',
                show: caps.content,
                onClick: () => setModal({ kind: 'batch', action: 'delete' }),
              },
            ]}
          />
        )}

        {docItems.some((d) => d.status === 'pending' || d.status === 'processing') &&
          !knowledgeShouldPoll(docItems) && (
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

        <QueryView
          pending={documents.isPending}
          error={documents.isError && !documents.isFetchNextPageError ? documents.error : null}
          onRetry={() => void documents.refetch()}
          rows={4}
          empty={documents.isSuccess && !docItems.length}
          emptyProps={
            filtersActive
              ? {
                  variant: 'filter',
                  scale: 'section',
                  title: '没有匹配的文档',
                  activeFilters,
                  action: (
                    <Button variant="outline" size="sm" onClick={clearFilters}>
                      清除全部筛选
                    </Button>
                  ),
                }
              : {
                  variant: 'stage',
                  scale: 'section',
                  specimen: 'documents',
                  title: '上传你的第一份文档',
                  description: '支持文件上传、文件夹导入、手写文档或抓取网页。',
                  action: caps.content ? (
                    <Button onClick={() => uploadCtrl.open()}>
                      <Upload data-icon="inline-start" aria-hidden="true" /> 上传文件
                    </Button>
                  ) : undefined,
                  secondaryAction: caps.content ? (
                    <Button variant="outline" onClick={() => setModal({ kind: 'manual' })}>
                      手写文档
                    </Button>
                  ) : undefined,
                  footer: caps.content ? undefined : '当前账户没有上传文档的权限。',
                }
          }
        >
          <SimpleTable
            label="文档列表"
            headers={[
              ...(caps.content || caps.execute
                ? [
                    {
                      key: 'sel',
                      label: (
                        <Checkbox
                          checked={sel.all}
                          onCheckedChange={sel.setAll}
                          aria-label="选择全部文档"
                        />
                      ),
                      className: 'w-10',
                    },
                  ]
                : []),
              { label: '标题' },
              { label: '状态', className: 'w-24' },
              { label: '更新', className: 'w-40' },
              { key: 'act', label: <span className="sr-only">操作</span>, className: 'w-12' },
            ]}
          >
            {docItems.map((doc) => {
              const hasMenu =
                caps.content ||
                (caps.execute &&
                  !doc.disabledReason &&
                  doc.status !== 'disabled' &&
                  doc.currentVersionId !== null) ||
                (doc.status === 'failed' && !doc.currentVersionId);
              return (
                <TableRow key={doc.id} data-selected={sel.ids.has(doc.id) || undefined}>
                  {(caps.content || caps.execute) && (
                    <TableCell>
                      <Checkbox
                        checked={sel.ids.has(doc.id)}
                        onCheckedChange={() => sel.toggle(doc.id)}
                        aria-label={`选择 ${doc.title}`}
                      />
                    </TableCell>
                  )}
                  <TableCell className="max-w-0">
                    <ButtonPrimitive
                      className="block w-full truncate text-left text-fg hover:underline"
                      title={doc.title}
                      onClick={() => {
                        actionRef.current = null;
                        onDocumentChange(doc.id);
                      }}
                    >
                      {doc.title}
                    </ButtonPrimitive>
                    {doc.tags.length > 0 && (
                      <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                        {doc.tags.join(' · ')}
                      </span>
                    )}
                  </TableCell>
                  <TableCell>
                    <StatusBadge tone={documentStatusTone[doc.status]}>
                      {documentStatusLabel[doc.status]}
                    </StatusBadge>
                  </TableCell>
                  <TableCell
                    className="text-xs text-muted-foreground"
                    title={formatDateTime(doc.updatedAt)}
                  >
                    {formatRelative(doc.updatedAt)}
                  </TableCell>
                  <TableCell>
                    {hasMenu && (
                      <DropdownMenuTrigger
                        controller={docMenu}
                        payload={doc}
                        render={
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`操作 ${doc.title}`}
                            onFocus={markAction}
                            onPointerDown={markAction}
                            onClick={markAction}
                          >
                            <EllipsisVertical />
                          </Button>
                        }
                      />
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </SimpleTable>
        </QueryView>
        <CursorListFooter
          query={documents}
          label="文档"
          errorTitle="更多文档没有加载出来"
          className="justify-start"
        />

        {(modal?.kind === 'reprocess' || modal?.kind === 'delete') && (
          <ConfirmDialog
            open
            title={modal.kind === 'reprocess' ? '重新解析文档' : '删除文档'}
            description={
              modal.kind === 'reprocess'
                ? `将重新解析「${modal.doc.title}」并生成新版本；人工编辑过的分块会被丢弃。`
                : `将删除「${modal.doc.title}」及其分块。引用它的 Wiki 页面会标记为待刷新。`
            }
            {...(modal.kind === 'reprocess' ? { confirmLabel: '重新解析' } : {})}
            finalFocus={focusOf(actionRef.current)}
            onClose={closeModal}
            onConfirm={async () => {
              if (modal.kind === 'reprocess') {
                await reprocessDoc.mutateAsync(modal.doc.id);
                toastSuccess('已提交重新解析任务');
              } else {
                await removeDoc.mutateAsync(modal.doc.id);
                toastSuccess('文档已删除');
              }
            }}
          />
        )}
        {modal?.kind === 'edit' && (
          <DocumentDialog
            baseId={baseId}
            document={modal.doc}
            folders={folders.data ?? []}
            onClose={closeModal}
          />
        )}
        {documentId && selectedDoc.isPending && !viewingDoc && <LoadingState rows={2} />}
        {documentId && selectedDoc.isError && (
          <ErrorState error={selectedDoc.error} onRetry={() => void selectedDoc.refetch()} />
        )}
        {viewingDoc && (
          <DocumentViewer
            key={viewingDoc.id}
            document={viewingDoc}
            documents={viewerDocs}
            canManage={caps.content}
            canPublish={caps.publish}
            onSelect={(d) => onDocumentChange(d.id)}
            onClose={() => onDocumentChange(undefined)}
            onEdit={() => {
              setModal({ kind: 'edit', doc: viewingDoc });
              onDocumentChange(undefined);
            }}
          />
        )}
        {modal?.kind === 'batch' && (
          <BatchActionDialog
            baseId={baseId}
            action={modal.action}
            documentIds={sel.selected.map((d) => d.id)}
            titles={Object.fromEntries(sel.selected.map((d) => [d.id, d.title]))}
            folders={folders.data ?? []}
            onClose={() => {
              closeModal();
              sel.clear();
            }}
          />
        )}
        {modal?.kind === 'tags' && <TagDialog baseId={baseId} onClose={closeModal} />}
        {modal?.kind === 'manual' && (
          <ManualDocumentDialog
            baseId={baseId}
            folderId={targetFolderId}
            folders={folders.data ?? []}
            onClose={closeModal}
          />
        )}
        {modal?.kind === 'url' && (
          <UrlImportDialog
            baseId={baseId}
            folderId={targetFolderId}
            folders={folders.data ?? []}
            onClose={closeModal}
          />
        )}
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
        <DropdownMenu controller={docMenu}>
          <DropdownMenuContent align="end" sideOffset={4} className="w-44">
            {(s) => {
              const doc = s.payload as KnowledgeDocument | undefined;
              return doc ? (
                <MenuItems
                  items={[
                    {
                      label: '移动 / 标注',
                      icon: FolderOpen,
                      show: caps.content,
                      onSelect: () => setModal({ kind: 'edit', doc }),
                    },
                    {
                      label: '重新解析',
                      icon: RefreshCw,
                      show:
                        caps.execute &&
                        !doc.disabledReason &&
                        doc.status !== 'disabled' &&
                        (doc.currentVersionId !== null || doc.status === 'failed'),
                      onSelect: () => setModal({ kind: 'reprocess', doc }),
                    },
                    {
                      label: '查看处理记录',
                      icon: FileText,
                      show: doc.status === 'failed' && !doc.currentVersionId,
                      onSelect: () => onViewJobs(doc.id),
                    },
                    {
                      label: '删除',
                      icon: Trash2,
                      variant: 'destructive',
                      show: caps.content,
                      onSelect: () => setModal({ kind: 'delete', doc }),
                    },
                  ]}
                />
              ) : null;
            }}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
