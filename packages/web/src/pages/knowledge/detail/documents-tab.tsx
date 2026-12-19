import {
  KNOWLEDGE_DOCUMENT_MAX_BYTES,
  type KnowledgeDocument,
  type KnowledgeProcessOverrides,
} from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import * as L from 'lucide-react';
import { type CSSProperties, type DragEvent, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';

import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import * as CC from '../../../components/crud-collection.js';
import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import { FilterSelect } from '../../../components/filter-select.js';
import { MetadataFilterPopover } from '../../../components/knowledge/document-metadata-editor.js';
import * as Kc from '../../../components/knowledge/knowledge-common.js';
import { PageNote, PageToolbar } from '../../../components/page.js';
import { SearchInput } from '../../../components/search-input.js';
import * as St from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { Checkbox } from '../../../components/ui/checkbox.js';
import * as DM from '../../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput, relativePath } from '../../../components/ui/file-input.js';
import * as T from '../../../components/ui/table.js';
import { errorMessage } from '../../../lib/api.js';
import { downloadBlob, readFileBase64 } from '../../../lib/browser-files.js';
import { useTriggerFocus } from '../../../lib/dialog-guard.js';
import { formatDateTime, formatRelative } from '../../../lib/format.js';
import { rpc } from '../../../lib/orpc.js';
import * as Q from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useUploadTasksStore } from '../../../stores/upload-tasks.js';
import * as Dlg from './document-dialogs.js';
import { FolderSidebar, TagDialog } from './document-taxonomy.js';
import { DocumentViewer } from './document-viewer.js';
import { UploadConfirmDialog } from './upload-confirm-dialog.js';

type DocSort = 'updated' | 'created' | 'title';
type DocSearchPatch = {
  q?: string | undefined;
  status?: KnowledgeDocument['status'] | undefined;
  tag?: string | undefined;
  sort?: DocSort | undefined;
  folder?: string | undefined;
};
type DocModal =
  | { kind: 'reprocess' | 'delete' | 'edit' | 'moveSingle'; doc: KnowledgeDocument }
  | { kind: 'batch'; action: Dlg.BatchAction }
  | { kind: 'tags' | 'manual' | 'url' };

type UploadEntry = {
  taskId: string;
  file: File;
  folderId: string | null;
  tags: string[];
  overrides?: KnowledgeProcessOverrides | undefined;
};

const SORT_OPTS = [
  { value: 'updated', label: '最近更新' },
  { value: 'created', label: '最近创建' },
  { value: 'title', label: '名称' },
] as const;
const STATUS_OPTS = CC.toOpts(Kc.documentStatusLabel, '全部状态');
const UPLOAD_CONCURRENCY = 4;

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
  const sel = Kc.useSelection(docItems);
  const [upload, removeDoc, reprocessDoc, downloadDocs] = [
    Q.useUploadKnowledgeDocument(p.baseId),
    Q.useDeleteKnowledgeDocument(p.baseId),
    Q.useReprocessKnowledgeDocument(p.baseId),
    Q.useDownloadKnowledgeDocuments(p.baseId),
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

  const [uploading, setUploading] = useState<{ done: number; total: number; failed: number } | null>(null);
  const [pendingUploadFiles, setPendingUploadFiles] = useState<File[] | null>(null);
  const [dragging, setDragging] = useState(false);
  const mountedRef = useRef(true);
  const dragDepthRef = useRef(0);
  const uploadQueueRef = useRef<UploadEntry[]>([]);
  const uploadBatchRef = useRef({ total: 0, done: 0, failed: [] as string[], active: 0 });
  const enqueueTasks = useUploadTasksStore((s) => s.enqueueTasks);
  const updateTask = useUploadTasksStore((s) => s.updateTask);
  const setPanelExpanded = useUploadTasksStore((s) => s.setExpanded);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  const syncUploadState = () => {
    if (!mountedRef.current) return;
    const b = uploadBatchRef.current;
    setUploading(
      b.active > 0 || uploadQueueRef.current.length > 0
        ? { done: b.done, total: b.total, failed: b.failed.length }
        : null,
    );
  };

  const uploadSingleEntry = async ({ taskId, file, folderId, tags: batchTags, overrides }: UploadEntry) => {
    const over =
      Kc.isAudioUpload(file) && file.size > Kc.AUDIO_MAX_BYTES
        ? '音频超过 25 MB'
        : file.size > KNOWLEDGE_DOCUMENT_MAX_BYTES
          ? '超过 32 MB'
          : null;
    if (over) {
      updateTask(taskId, { phase: 'failed', error: over });
      return { ok: false as const, label: `${file.name}（${over}）` };
    }
    updateTask(taskId, { phase: 'uploading', progress: 15, error: undefined });
    try {
      const path = relativePath(file);
      const dataBase64 = await readFileBase64(file);
      updateTask(taskId, { progress: 45 });
      const res = await upload.mutateAsync({
        filename: path,
        mimeType: file.type || 'application/octet-stream',
        dataBase64,
        folderId,
        ...(path !== file.name ? { relativePath: path } : {}),
        ...(overrides ? { overrides } : {}),
      });
      if (batchTags.length > 0) {
        await rpc.knowledge.documents
          .update({ params: { documentId: res.documentId }, body: { tags: batchTags } })
          .catch(() => undefined);
      }
      updateTask(taskId, {
        phase: 'processing',
        progress: 60,
        documentId: res.documentId,
        jobId: res.jobId,
        step: '排队解析',
      });
      return { ok: true as const };
    } catch (err) {
      updateTask(taskId, { phase: 'failed', error: errorMessage(err) });
      return { ok: false as const, label: file.name };
    }
  };

  const pumpUploadQueue = () => {
    const batch = uploadBatchRef.current;
    const runNext = async () => {
      while (uploadQueueRef.current.length > 0) {
        const entry = uploadQueueRef.current.shift();
        if (!entry) break;
        const outcome = await uploadSingleEntry(entry);
        if (!outcome.ok) batch.failed.push(outcome.label);
        batch.done += 1;
        syncUploadState();
      }
      batch.active -= 1;
      if (batch.active === 0 && uploadQueueRef.current.length === 0) {
        const { total, failed } = batch;
        batch.total = 0;
        batch.done = 0;
        batch.failed = [];
        if (mountedRef.current) setUploading(null);
        if (total > failed.length) toastSuccess(`已上传 ${total - failed.length} 个文件，正在后台解析`);
        if (failed.length) toastError(new Error(`${failed.length} 个文件未上传：${failed.join('、')}`));
      }
    };
    while (batch.active < UPLOAD_CONCURRENCY && uploadQueueRef.current.length > 0) {
      batch.active += 1;
      void runNext();
    }
    syncUploadState();
  };

  const onFiles = (files: File[]) => {
    if (!files.length) return;
    setPendingUploadFiles(files);
  };

  const startConfirmedUpload = ({
    files,
    folderId,
    tags: batchTags,
    overrides,
  }: {
    files: File[];
    folderId: string | null;
    tags: string[];
    overrides?: KnowledgeProcessOverrides | undefined;
  }) => {
    if (!files.length) return;
    const taskIds = enqueueTasks(
      files.map((file) => {
        const id = `ut_${crypto.randomUUID()}`;
        return {
          id,
          baseId: p.baseId,
          baseName: p.baseName,
          filename: relativePath(file),
          sizeBytes: file.size,
          folderId,
          tags: batchTags,
          phase: 'queued' as const,
          progress: 0,
          retryUpload: async () => {
            await uploadSingleEntry({ taskId: id, file, folderId, tags: batchTags, overrides });
          },
        };
      }),
    );
    setPanelExpanded(true);
    files.forEach((file, i) => {
      const taskId = taskIds[i];
      if (taskId) uploadQueueRef.current.push({ taskId, file, folderId, tags: batchTags, overrides });
    });
    uploadBatchRef.current.total += files.length;
    pumpUploadQueue();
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
        : (Kc.treeFolders(folders.data ?? []).find((o) => o.id === p.folderId)?.label ?? p.folderId);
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
  const canSelect = p.caps.content || p.caps.execute;
  const folderList = folders.data ?? [];
  const tagOpts = [
    { value: 'all', label: '全部标签' },
    ...(tags.data ?? []).map((t) => ({ value: t.name, label: t.name })),
  ];
  const sharedAddProps = { baseId: p.baseId, folderId: targetFolderId, folders: folderList, onClose: closeModal };
  const batchAct = (label: string, action: Dlg.BatchAction, show: boolean, variant?: 'destructive') => ({
    label,
    show,
    ...(variant ? { variant } : {}),
    onClick: () => setModal({ kind: 'batch', action }),
  });

  return (
    <div className="grid min-w-0 gap-5 md:grid-cols-[220px_minmax(0,1fr)] md:items-start">
      <FolderSidebar
        baseId={p.baseId}
        folders={folderList}
        isPending={folders.isPending}
        isError={folders.isError}
        onRetry={() => void folders.refetch()}
        folderId={p.folderId}
        onFolderChange={p.onFolderChange}
        canManage={p.caps.content}
      />
      <div
        className="relative flex min-w-0 flex-col gap-4"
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
        <PageToolbar>
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <FilterSelect
              label="按状态筛选"
              value={p.status}
              options={STATUS_OPTS}
              className="w-36"
              onValueChange={(n) => {
                const v = Kc.parseKnowledgeDocumentStatusFilter(n);
                if (v) p.onSearchChange({ status: v === 'all' ? undefined : v }, true);
              }}
            />
            {(tags.data?.length ?? 0) > 0 && (
              <FilterSelect
                label="按标签筛选"
                value={p.tag}
                options={tagOpts}
                className="w-36"
                onValueChange={(n) => p.onSearchChange({ tag: n === 'all' ? undefined : n }, true)}
              />
            )}
            <FilterSelect
              label="按排序展示文档"
              value={p.sort ?? 'created'}
              options={SORT_OPTS}
              className="w-32"
              onValueChange={(n) => p.onSearchChange({ sort: n === 'updated' || n === 'title' ? n : undefined }, true)}
            />
            <MetadataFilterPopover value={metadataFilter} onChange={setMetadataFilter} />
            {tags.isError && (
              <Button variant="link" size="xs" onClick={() => void tags.refetch()}>
                标签没有加载出来，重试
              </Button>
            )}
            {p.caps.content && (
              <Button variant="ghost" size="sm" onClick={() => setModal({ kind: 'tags' })}>
                <L.Tags data-icon="inline-start" aria-hidden="true" /> 管理标签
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
                <DM.DropdownMenu>
                  <DM.DropdownMenuTrigger
                    render={
                      <Button variant="outline">
                        导入 <L.ChevronDown data-icon="inline-end" aria-hidden="true" />
                      </Button>
                    }
                  />
                  <DM.DropdownMenuContent align="end" sideOffset={4} className="w-44">
                    {(
                      [
                        [L.FolderOpen, '上传文件夹', () => folderCtrl.open()],
                        [L.FileText, '手写文档', () => setModal({ kind: 'manual' })],
                        [L.Search, '导入网址', () => setModal({ kind: 'url' })],
                      ] as const
                    ).map(([Icon, lbl, fn]) => (
                      <DM.DropdownMenuItem key={lbl} onSelect={fn}>
                        <Icon aria-hidden="true" /> {lbl}
                      </DM.DropdownMenuItem>
                    ))}
                  </DM.DropdownMenuContent>
                </DM.DropdownMenu>
                <Button aria-busy={uploading !== null} onClick={() => uploadCtrl.open()}>
                  <L.Upload data-icon="inline-start" aria-hidden="true" />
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
                    className="contents"
                    onValueChange={(f, d) => (d.cancel(), onFiles([...f]))}
                  />
                ))}
              </>
            )}
          </div>
        </PageToolbar>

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

        {p.caps.content && (
          <p className="text-sm text-muted-foreground">
            支持拖拽文件到此区域；音频支持 mp3、wav、m4a、flac、ogg，单个不超过 25 MB。
            {p.asrEnabled
              ? '上传后会调用已配置的转录模型，可能计费；失败重试可能再次计费。'
              : '先在知识库设置里绑定音频转录模型。'}
          </p>
        )}

        {canSelect && sel.selected.length > 0 && (
          <Kc.BatchBar
            label="批量操作"
            count={sel.selected.length}
            onClear={sel.clear}
            actions={[
              batchAct('移动', 'move', p.caps.content),
              batchAct('复制', 'copy', p.caps.content),
              batchAct('标签', 'tag', p.caps.content),
              batchAct('重新解析', 'reprocess', p.caps.execute),
              {
                label: downloadDocs.isPending ? '下载中…' : '下载',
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
              batchAct('删除', 'delete', p.caps.content, 'destructive'),
            ]}
          />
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
          <St.LoadingState rows={4} />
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
              description="支持文件上传、文件夹导入、手写文档或抓取网页。"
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
                    手写文档
                  </Button>
                ) : undefined
              }
              footer={p.caps.content ? undefined : '当前账户没有上传文档的权限。'}
            />
          )
        ) : (
          <T.Table aria-label="文档列表">
            <T.TableHeader>
              <T.TableRow>
                {canSelect && (
                  <T.TableHead className="w-10">
                    <Checkbox checked={sel.all} onCheckedChange={sel.setAll} aria-label="选择全部文档" />
                  </T.TableHead>
                )}
                <T.TableHead>标题</T.TableHead>
                <T.TableHead className="w-24">状态</T.TableHead>
                <T.TableHead className="w-40">更新</T.TableHead>
                <T.TableHead className="w-12">
                  <span className="sr-only">操作</span>
                </T.TableHead>
              </T.TableRow>
            </T.TableHeader>
            <T.TableBody>
              {docItems.map((doc) => {
                const hasMenu =
                  p.caps.content ||
                  (p.caps.execute &&
                    !doc.disabledReason &&
                    doc.status !== 'disabled' &&
                    doc.currentVersionId !== null) ||
                  (doc.status === 'failed' && !doc.currentVersionId);
                return (
                  <T.TableRow key={doc.id} data-selected={sel.ids.has(doc.id) || undefined}>
                    {canSelect && (
                      <T.TableCell>
                        <Checkbox
                          checked={sel.ids.has(doc.id)}
                          onCheckedChange={() => sel.toggle(doc.id)}
                          aria-label={`选择 ${doc.title}`}
                        />
                      </T.TableCell>
                    )}
                    <T.TableCell className="max-w-0">
                      <ButtonPrimitive
                        className="block w-full truncate text-left text-fg hover:underline"
                        title={doc.title}
                        onClick={() => {
                          actionFocus.capture(null);
                          setViewSnap(doc);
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
                    </T.TableCell>
                    <T.TableCell>
                      <StatusBadge tone={Kc.documentStatusTone[doc.status]}>
                        {Kc.documentStatusLabel[doc.status]}
                      </StatusBadge>
                    </T.TableCell>
                    <T.TableCell className="text-xs text-muted-foreground" title={formatDateTime(doc.updatedAt)}>
                      {formatRelative(doc.updatedAt)}
                    </T.TableCell>
                    <T.TableCell>
                      {hasMenu && (
                        <CC.RowActionTrigger
                          menu={docMenu}
                          row={doc}
                          label={`操作 ${doc.title}`}
                          onTrigger={actionFocus.capture}
                        />
                      )}
                    </T.TableCell>
                  </T.TableRow>
                );
              })}
            </T.TableBody>
          </T.Table>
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
            existingTags={(tags.data ?? []).map((t) => t.name)}
            defaultFolderId={targetFolderId}
            onConfirm={startConfirmedUpload}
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
    </div>
  );
}
