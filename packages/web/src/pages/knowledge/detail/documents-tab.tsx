import { KNOWLEDGE_DOCUMENT_MAX_BYTES, type KnowledgeDocument } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { ChevronDown, Download, FileText, FolderOpen, RefreshCw, Search, Tags, Trash2, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import {
  mkChip,
  RowActionsMenu,
  RowActionTrigger,
  toOpts,
  useRowActionsMenu,
} from '../../../components/crud-collection.js';
import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import { FilterSelect } from '../../../components/filter-select.js';
import {
  AUDIO_MAX_BYTES,
  BatchBar,
  documentStatusLabel,
  documentStatusTone,
  isAudioUpload,
  type KnowledgeCaps,
  parseKnowledgeDocumentStatusFilter,
  treeFolders,
  useSelection,
} from '../../../components/knowledge/knowledge-common.js';
import { PageNote, PageToolbar } from '../../../components/page.js';
import { SearchInput } from '../../../components/search-input.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { Checkbox } from '../../../components/ui/checkbox.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput, relativePath } from '../../../components/ui/file-input.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table.js';
import { downloadBlob, readFileBase64 } from '../../../lib/browser-files.js';
import { useTriggerFocus } from '../../../lib/dialog-guard.js';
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

export function DocumentsTab(p: {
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
  const [queryDraft, setQueryDraft] = useState(p.query);
  const [composing, setComposing] = useState(false);
  const lastSynced = useRef(p.query);
  const onSearchRef = useRef(p.onSearchChange);
  onSearchRef.current = p.onSearchChange;

  useEffect(() => {
    if (p.query === lastSynced.current) return;
    lastSynced.current = p.query;
    setQueryDraft(p.query);
  }, [p.query]);
  useEffect(() => {
    const t = queryDraft.trim();
    if (composing || t === lastSynced.current) return;
    const id = window.setTimeout(() => {
      lastSynced.current = t;
      onSearchRef.current({ q: t || undefined }, true);
    }, 300);
    return () => window.clearTimeout(id);
  }, [queryDraft, composing]);

  const settledQuery = p.query.trim();
  const folders = useKnowledgeFolders(p.baseId);
  const tags = useKnowledgeTags(p.baseId);
  const documents = useKnowledgeDocuments(p.baseId, {
    ...(p.folderId !== undefined ? { folderId: p.folderId } : {}),
    ...(p.status !== 'all' ? { status: p.status } : {}),
    ...(p.tag !== 'all' ? { tag: p.tag } : {}),
    ...(settledQuery ? { q: settledQuery } : {}),
    ...(p.sort ? { sort: p.sort, order: p.sort === 'title' ? 'asc' : 'desc' } : {}),
  });
  const docItems = documents.data?.pages.flatMap((pg) => pg.items) ?? [];
  const sel = useSelection(docItems);
  const upload = useUploadKnowledgeDocument(p.baseId);
  const removeDoc = useDeleteKnowledgeDocument(p.baseId);
  const reprocessDoc = useReprocessKnowledgeDocument(p.baseId);
  const downloadDocs = useDownloadKnowledgeDocuments(p.baseId);
  const [uploadCtrl] = useState(createFileInputController);
  const [folderCtrl] = useState(createFileInputController);
  const docMenu = useRowActionsMenu<KnowledgeDocument>();
  const actionFocus = useTriggerFocus();

  const [modal, setModal] = useState<DocModal | null>(null);
  const [viewSnap, setViewSnap] = useState<KnowledgeDocument | null>(null);
  const listed = docItems.find((d) => d.id === p.documentId);
  const known = listed ?? (viewSnap?.id === p.documentId ? viewSnap : undefined);
  const selectedDoc = useKnowledgeDocument(p.documentId ?? null, known === undefined);
  useEffect(() => {
    if (listed && listed !== viewSnap) setViewSnap(listed);
  }, [listed, viewSnap]);

  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null);
  const [leaveCancelled, setLeaveCancelled] = useState(false);
  const uploadBlocker = useFormBlocker(false, uploading !== null);
  useEffect(() => {
    if (!uploading && uploadBlocker.status === 'blocked' && !leaveCancelled) uploadBlocker.proceed();
  }, [uploading, uploadBlocker, leaveCancelled]);

  const cand = known ?? selectedDoc.data;
  const viewingDoc = p.documentId && cand?.baseId === p.baseId ? cand : null;
  const viewerDocs = viewingDoc && !docItems.some((d) => d.id === viewingDoc.id) ? [...docItems, viewingDoc] : docItems;
  const targetFolderId = !p.folderId || p.folderId === 'null' ? null : p.folderId;
  const filtersActive = settledQuery !== '' || p.status !== 'all' || p.tag !== 'all' || p.folderId !== undefined;
  const clearSearch = (all: boolean) => {
    lastSynced.current = '';
    setQueryDraft('');
    p.onSearchChange(
      all ? { q: undefined, status: undefined, tag: undefined, folder: undefined } : { q: undefined },
      true,
    );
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
        const path = relativePath(file);
        await upload.mutateAsync({
          filename: path,
          mimeType: file.type || 'application/octet-stream',
          dataBase64: await readFileBase64(file),
          folderId: targetFolderId,
          ...(path !== file.name ? { relativePath: path } : {}),
        });
      } catch {
        failed.push(file.name);
      }
    }
    setUploading(null);
    if (files.length > failed.length) toastSuccess(`已上传 ${files.length - failed.length} 个文件，正在解析`);
    if (failed.length) toastError(new Error(`${failed.length} 个文件未上传：${failed.join('、')}`));
  };

  const folderLabel =
    p.folderId === undefined
      ? undefined
      : p.folderId === 'null'
        ? '未分类'
        : (treeFolders(folders.data ?? []).find((o) => o.id === p.folderId)?.label ?? p.folderId);
  const activeFilters = [
    ...mkChip('folder', '文件夹', folderLabel, () => p.onFolderChange(undefined)),
    ...mkChip('status', '状态', p.status !== 'all' ? documentStatusLabel[p.status] : undefined, () =>
      p.onSearchChange({ status: undefined }, true),
    ),
    ...mkChip('tag', '标签', p.tag !== 'all' ? p.tag : undefined, () => p.onSearchChange({ tag: undefined }, true)),
    ...mkChip('q', '关键词', settledQuery || undefined, () => clearSearch(false)),
  ];
  const closeModal = () => setModal(null);
  const canSelect = p.caps.content || p.caps.execute;

  return (
    <div className="grid min-w-0 gap-5 md:grid-cols-[220px_minmax(0,1fr)] md:items-start">
      <FolderSidebar
        baseId={p.baseId}
        folders={folders.data ?? []}
        isPending={folders.isPending}
        isError={folders.isError}
        onRetry={() => void folders.refetch()}
        folderId={p.folderId}
        onFolderChange={p.onFolderChange}
        canManage={p.caps.content}
      />
      <div className="flex min-w-0 flex-col gap-4">
        <PageToolbar>
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <FilterSelect
              label="按状态筛选"
              value={p.status}
              onValueChange={(n) => {
                const v = parseKnowledgeDocumentStatusFilter(n);
                if (v) p.onSearchChange({ status: v === 'all' ? undefined : v }, true);
              }}
              options={toOpts(documentStatusLabel, '全部状态')}
              className="w-36"
            />
            {(tags.data?.length ?? 0) > 0 && (
              <FilterSelect
                label="按标签筛选"
                value={p.tag}
                onValueChange={(n) => p.onSearchChange({ tag: n === 'all' ? undefined : n }, true)}
                options={[
                  { value: 'all', label: '全部标签' },
                  ...(tags.data ?? []).map((t) => ({ value: t.name, label: t.name })),
                ]}
                className="w-36"
              />
            )}
            <FilterSelect
              label="按排序展示文档"
              value={p.sort ?? 'created'}
              onValueChange={(n) => p.onSearchChange({ sort: n === 'updated' || n === 'title' ? n : undefined }, true)}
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
            {p.caps.content && (
              <Button variant="ghost" size="sm" onClick={() => setModal({ kind: 'tags' })}>
                <Tags data-icon="inline-start" aria-hidden="true" /> 管理标签
              </Button>
            )}
            <span role="status" className="text-xs text-muted-foreground">
              {documents.isPending ? '加载中…' : `${documents.hasNextPage ? '已加载' : '共'} ${docItems.length} 个文档`}
            </span>
          </div>
          <div
            className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2"
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
          >
            <SearchInput
              label="搜索文档"
              placeholder="搜索文档…"
              value={queryDraft}
              onChange={setQueryDraft}
              className="min-w-40 flex-1 sm:w-56 sm:flex-none"
            />
            {p.caps.content && (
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
                    <DropdownMenuItem onSelect={() => folderCtrl.open()}>
                      <FolderOpen aria-hidden="true" /> 上传文件夹
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setModal({ kind: 'manual' })}>
                      <FileText aria-hidden="true" /> 手写文档
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setModal({ kind: 'url' })}>
                      <Search aria-hidden="true" /> 导入网址
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button disabled={uploading !== null} aria-busy={uploading !== null} onClick={() => uploadCtrl.open()}>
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

        {p.caps.content && (
          <p className="text-sm text-muted-foreground">
            音频支持 mp3、wav、m4a、flac、ogg，单个不超过 25 MB。
            {p.asrEnabled
              ? '上传后会调用已配置的转录模型，可能计费；失败重试可能再次计费。'
              : '先在知识库设置里绑定音频转录模型。'}
          </p>
        )}

        {canSelect && sel.selected.length > 0 && (
          <BatchBar
            label="批量操作"
            count={sel.selected.length}
            onClear={sel.clear}
            actions={[
              { label: '移动', show: p.caps.content, onClick: () => setModal({ kind: 'batch', action: 'move' }) },
              { label: '复制', show: p.caps.content, onClick: () => setModal({ kind: 'batch', action: 'copy' }) },
              { label: '标签', show: p.caps.content, onClick: () => setModal({ kind: 'batch', action: 'tag' }) },
              {
                label: '重新解析',
                show: p.caps.execute,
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
                    downloadBlob(blob, p.baseSlug ? `${p.baseSlug}-documents.zip` : 'documents.zip');
                    toastSuccess('已开始下载文档 ZIP');
                    sel.clear();
                  }, toastError);
                },
              },
              {
                label: '删除',
                variant: 'destructive',
                show: p.caps.content,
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

        {documents.isPending ? (
          <LoadingState rows={4} />
        ) : documents.isError && !documents.isFetchNextPageError ? (
          <ErrorState error={documents.error} onRetry={() => void documents.refetch()} />
        ) : !docItems.length ? (
          filtersActive ? (
            <EmptyState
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
            <EmptyState
              variant="stage"
              scale="section"
              specimen="documents"
              title="上传你的第一份文档"
              description="支持文件上传、文件夹导入、手写文档或抓取网页。"
              action={
                p.caps.content ? (
                  <Button onClick={() => uploadCtrl.open()}>
                    <Upload data-icon="inline-start" aria-hidden="true" /> 上传文件
                  </Button>
                ) : undefined
              }
              secondaryAction={
                p.caps.content ? (
                  <Button variant="outline" onClick={() => setModal({ kind: 'manual' })}>
                    手写文档
                  </Button>
                ) : undefined
              }
              footer={p.caps.content ? undefined : '当前账户没有上传文档的权限。'}
            />
          )
        ) : (
          <Table aria-label="文档列表">
            <TableHeader>
              <TableRow>
                {canSelect && (
                  <TableHead className="w-10">
                    <Checkbox checked={sel.all} onCheckedChange={sel.setAll} aria-label="选择全部文档" />
                  </TableHead>
                )}
                <TableHead>标题</TableHead>
                <TableHead className="w-24">状态</TableHead>
                <TableHead className="w-40">更新</TableHead>
                <TableHead className="w-12">
                  <span className="sr-only">操作</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {docItems.map((doc) => {
                const hasMenu =
                  p.caps.content ||
                  (p.caps.execute &&
                    !doc.disabledReason &&
                    doc.status !== 'disabled' &&
                    doc.currentVersionId !== null) ||
                  (doc.status === 'failed' && !doc.currentVersionId);
                return (
                  <TableRow key={doc.id} data-selected={sel.ids.has(doc.id) || undefined}>
                    {canSelect && (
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
                          actionFocus.capture(null);
                          p.onDocumentChange(doc.id);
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
                      <StatusBadge tone={documentStatusTone[doc.status]}>{documentStatusLabel[doc.status]}</StatusBadge>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground" title={formatDateTime(doc.updatedAt)}>
                      {formatRelative(doc.updatedAt)}
                    </TableCell>
                    <TableCell>
                      {hasMenu && (
                        <RowActionTrigger
                          menu={docMenu}
                          row={doc}
                          label={`操作 ${doc.title}`}
                          onTrigger={actionFocus.capture}
                        />
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
        <CursorListFooter query={documents} label="文档" errorTitle="更多文档没有加载出来" className="justify-start" />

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
            finalFocus={actionFocus.finalFocus}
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
          <DocumentDialog baseId={p.baseId} document={modal.doc} folders={folders.data ?? []} onClose={closeModal} />
        )}
        {p.documentId && selectedDoc.isPending && !viewingDoc && <LoadingState rows={2} />}
        {p.documentId && selectedDoc.isError && (
          <ErrorState error={selectedDoc.error} onRetry={() => void selectedDoc.refetch()} />
        )}
        {viewingDoc && (
          <DocumentViewer
            key={viewingDoc.id}
            document={viewingDoc}
            documents={viewerDocs}
            canManage={p.caps.content}
            canPublish={p.caps.publish}
            onSelect={(d) => p.onDocumentChange(d.id)}
            onClose={() => p.onDocumentChange(undefined)}
            onEdit={() => {
              setModal({ kind: 'edit', doc: viewingDoc });
              p.onDocumentChange(undefined);
            }}
          />
        )}
        {modal?.kind === 'batch' && (
          <BatchActionDialog
            baseId={p.baseId}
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
        {modal?.kind === 'tags' && <TagDialog baseId={p.baseId} onClose={closeModal} />}
        {modal?.kind === 'manual' && (
          <ManualDocumentDialog
            baseId={p.baseId}
            folderId={targetFolderId}
            folders={folders.data ?? []}
            onClose={closeModal}
          />
        )}
        {modal?.kind === 'url' && (
          <UrlImportDialog
            baseId={p.baseId}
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
        <RowActionsMenu
          menu={docMenu}
          items={(doc) => [
            p.caps.content && {
              label: '移动 / 标注',
              icon: FolderOpen,
              onSelect: () => setModal({ kind: 'edit', doc }),
            },
            p.caps.execute &&
              !doc.disabledReason &&
              doc.status !== 'disabled' &&
              (doc.currentVersionId !== null || doc.status === 'failed') && {
                label: '重新解析',
                icon: RefreshCw,
                onSelect: () => setModal({ kind: 'reprocess', doc }),
              },
            doc.status === 'failed' &&
              !doc.currentVersionId && { label: '查看处理记录', icon: FileText, onSelect: () => p.onViewJobs(doc.id) },
            p.caps.content && {
              label: '删除',
              icon: Trash2,
              danger: true,
              onSelect: () => setModal({ kind: 'delete', doc }),
            },
          ]}
        />
      </div>
    </div>
  );
}
