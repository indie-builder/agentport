import { useQueryClient } from '@tanstack/react-query';
import {
  BookOpen,
  Columns2,
  FileText,
  GripVertical,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
} from 'lucide-react';
import { type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { errorMessage, type KnowledgeWikiVersion } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatRelative } from '../../lib/format.js';
import {
  knowledgeKeys,
  useDrainPages,
  useGenerateKnowledgeWikiPage,
  useKnowledgeJobs,
  useKnowledgeWikiGraph,
  useKnowledgeWikiPage,
  useKnowledgeWikiPages,
  useLoadOlderKnowledgeWikiVersions,
  useSaveKnowledgeWikiPage,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { CodeBlock } from '../code-block.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { CursorListFooter } from '../cursor-list-footer.js';
import { LazyMarkdown as Markdown } from '../lazy-markdown.js';
import { PageNote } from '../page.js';
import { ReaderToolbar } from '../reader-toolbar.js';
import { SearchInput } from '../search-input.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { FieldLabel } from '../ui/field.js';
import { Progress, ProgressIndicator, ProgressTrack, ProgressValue } from '../ui/progress.js';
import { Textarea } from '../ui/textarea.js';
import { SegmentedToggle } from '../view-toggle.js';
import { jobStatusLabel, pageStatusLabel, TreeItemButton } from './knowledge-common.js';
import {
  CreateWikiPageDialog,
  filterWikiTreeRows,
  isWikiDescendant,
  KnowledgeWikiGraph,
  WikiGeneratePopover,
  WikiLinks,
  type WikiPageSummary,
  wikiTreePages,
  WikiVersionSection,
} from './knowledge-wiki-dialogs.js';
import { WikiHealthPanel } from './wiki-health-panel.js';

const WIKI_VIEWS = [
  { value: 'page', label: '文档', icon: FileText },
  { value: 'graph', label: '图谱', icon: Network },
  { value: 'health', label: '健康巡检', icon: ShieldCheck },
] as const;

type DropPlacement = 'before' | 'inside' | 'after';
type DropTarget = { id: string; placement: DropPlacement };

export function WikiTab({
  baseId,
  caps,
  pageId,
  onSelect,
}: {
  baseId: string;
  caps: { content: boolean; execute: boolean; publish: boolean };
  pageId: string | undefined;
  onSelect: (pageId: string) => void;
}) {
  const pages = useKnowledgeWikiPages(baseId);
  useDrainPages(pages);
  const saveStructure = useSaveKnowledgeWikiPage(baseId);
  const [creating, setCreating] = useState(false);
  const createdPageRef = useRef<string | null>(null);
  const [viewMode, setViewMode] = useState<'page' | 'graph' | 'health'>('page');
  const [treeFilter, setTreeFilter] = useState('');
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [dropRoot, setDropRoot] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const graph = useKnowledgeWikiGraph(baseId, viewMode === 'graph');
  const pageItems = useMemo(() => pages.data ?? [], [pages.data]);

  const treeRows = useMemo(() => wikiTreePages(pageItems), [pageItems]);
  const visibleRows = useMemo(() => filterWikiTreeRows(treeRows, treeFilter), [treeRows, treeFilter]);

  useEffect(() => {
    if (!focusId || !pageItems.length) return;
    const item = listRef.current?.querySelector<HTMLButtonElement>(`[data-page-id="${focusId}"]`);
    if (item) {
      item.focus();
      setFocusId(null);
    }
  }, [focusId, pageItems.length]);

  const applyDrop = async (sourceId: string, targetParentId: string | null, insertIndex: number) => {
    const siblings = pageItems
      .filter((p) => (p.parentId ?? null) === targetParentId && p.id !== sourceId)
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || a.title.localeCompare(b.title));
    const clampedIdx = Math.max(0, Math.min(insertIndex, siblings.length));
    const ordered = [...siblings.slice(0, clampedIdx), { id: sourceId }, ...siblings.slice(clampedIdx)];
    const updates: Array<{ pageId: string; parentId: string | null; position: number }> = [];
    ordered.forEach((item, idx) => {
      const orig = pageItems.find((p) => p.id === item.id);
      if (!orig) return;
      const origParent = orig.parentId ?? null;
      if (item.id === sourceId || origParent !== targetParentId || (orig.position ?? 0) !== idx) {
        updates.push({ pageId: item.id, parentId: targetParentId, position: idx });
      }
    });
    if (!updates.length) return;
    setReordering(true);
    try {
      for (const u of updates) {
        await saveStructure.mutateAsync({
          pageId: u.pageId,
          patch: { parentId: u.parentId, position: u.position },
        });
      }
      toastSuccess('Wiki 页面层级与排序已更新');
    } catch (err) {
      toastError(err);
    } finally {
      setReordering(false);
    }
  };

  const handleNodeDrop = (e: DragEvent<HTMLLIElement>, targetPage: WikiPageSummary) => {
    e.preventDefault();
    const sourceId = dragId;
    const target = dropTarget;
    setDragId(null);
    setDropTarget(null);
    setDropRoot(false);
    if (!sourceId || !target || target.id !== targetPage.id) return;
    if (sourceId === targetPage.id || isWikiDescendant(pageItems, sourceId, targetPage.id)) return;

    if (target.placement === 'inside') {
      const childCount = pageItems.filter((p) => (p.parentId ?? null) === targetPage.id && p.id !== sourceId).length;
      void applyDrop(sourceId, targetPage.id, childCount);
      return;
    }

    const parentId = targetPage.parentId ?? null;
    const siblings = pageItems
      .filter((p) => (p.parentId ?? null) === parentId && p.id !== sourceId)
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || a.title.localeCompare(b.title));
    const targetIdx = siblings.findIndex((p) => p.id === targetPage.id);
    if (targetIdx < 0) return;
    void applyDrop(sourceId, parentId, target.placement === 'before' ? targetIdx : targetIdx + 1);
  };

  const handleRootDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const sourceId = dragId;
    setDragId(null);
    setDropTarget(null);
    setDropRoot(false);
    if (!sourceId) return;
    const rootCount = pageItems.filter((p) => (p.parentId ?? null) === null && p.id !== sourceId).length;
    void applyDrop(sourceId, null, rootCount);
  };

  const isZeroPages = !pages.isPending && !pages.isError && pageItems.length === 0;
  const draggedPage = dragId ? pageItems.find((p) => p.id === dragId) : null;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedToggle label="Wiki 视图" value={viewMode} options={WIKI_VIEWS} onChange={setViewMode} />
        {caps.content && (
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus data-icon="inline-start" aria-hidden="true" />
            新建页面
          </Button>
        )}
      </div>

      {viewMode === 'health' ? (
        <WikiHealthPanel
          baseId={baseId}
          canManage={caps.content}
          canExecute={caps.execute}
          onSelectPage={(id) => {
            setViewMode('page');
            onSelect(id);
            setFocusId(id);
          }}
        />
      ) : viewMode === 'graph' ? (
        graph.isPending ? (
          <LoadingState rows={4} />
        ) : graph.isError ? (
          <ErrorState error={graph.error} title="图谱没有加载出来" onRetry={() => void graph.refetch()} />
        ) : (
          graph.data && (
            <KnowledgeWikiGraph
              graph={graph.data}
              onSelectPage={(id) => {
                setViewMode('page');
                onSelect(id);
                setFocusId(id);
              }}
              onCreatePage={caps.content ? () => setCreating(true) : undefined}
            />
          )
        )
      ) : isZeroPages ? (
        <EmptyState
          variant="stage"
          scale="section"
          icon={<BookOpen aria-hidden="true" />}
          title="创建第一篇 Wiki 页面"
          description="用结构化 Wiki 沉淀知识库结论，支持 AI 生成、行内编辑、双向链接图谱与健康巡检。"
          {...(caps.content
            ? {
                action: (
                  <Button onClick={() => setCreating(true)}>
                    <Plus data-icon="inline-start" aria-hidden="true" />
                    新建页面
                  </Button>
                ),
              }
            : { footer: '当前账户没有维护 Wiki 页面的权限。' })}
        />
      ) : (
        <div className="grid min-w-0 gap-5 md:grid-cols-[240px_minmax(0,1fr)] md:items-start">
          <aside aria-label="Wiki 页面目录" className="flex min-w-0 flex-col gap-2">
            <SearchInput
              label="搜索 Wiki 页面"
              placeholder="搜索页面…"
              value={treeFilter}
              onChange={setTreeFilter}
              className="w-full"
            />
            {caps.publish && pageItems.length > 1 && (
              <span className="px-1 text-2xs text-muted-foreground">拖拽页面可调整排序或嵌套层级</span>
            )}
            {pages.isPending ? (
              <LoadingState rows={3} />
            ) : pages.isError && !pages.isFetchNextPageError ? (
              <ErrorState error={pages.error} onRetry={() => void pages.refetch()} />
            ) : visibleRows.length === 0 ? (
              <EmptyState
                variant="filter"
                scale="inline"
                title="没有匹配的页面"
                action={
                  <Button variant="outline" size="xs" onClick={() => setTreeFilter('')}>
                    清除筛选
                  </Button>
                }
              />
            ) : (
              <ul ref={listRef} role="tree" aria-label="Wiki 页面树" className="flex flex-col gap-0.5">
                {visibleRows.map(({ page, depth }) => {
                  const canDrag = caps.publish && !reordering && treeFilter.trim() === '';
                  const isDragging = dragId === page.id;
                  const targetPlacement = dropTarget?.id === page.id ? dropTarget.placement : null;
                  return (
                    <li
                      key={page.id}
                      role="treeitem"
                      aria-selected={page.id === pageId}
                      draggable={canDrag}
                      onDragStart={(e) => {
                        if (!canDrag) return;
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', page.id);
                        setDragId(page.id);
                      }}
                      onDragEnd={() => {
                        setDragId(null);
                        setDropTarget(null);
                        setDropRoot(false);
                      }}
                      onDragOver={(e) => {
                        if (!dragId || dragId === page.id || isWikiDescendant(pageItems, dragId, page.id)) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                        const rect = e.currentTarget.getBoundingClientRect();
                        const ratio = (e.clientY - rect.top) / Math.max(rect.height, 1);
                        const placement: DropPlacement = ratio < 0.25 ? 'before' : ratio > 0.75 ? 'after' : 'inside';
                        setDropRoot(false);
                        setDropTarget((prev) =>
                          prev?.id === page.id && prev.placement === placement ? prev : { id: page.id, placement },
                        );
                      }}
                      onDragLeave={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          setDropTarget((prev) => (prev?.id === page.id ? null : prev));
                        }
                      }}
                      onDrop={(e) => handleNodeDrop(e, page)}
                      className={cn(
                        'relative rounded-item transition-colors duration-150 ease-out-soft',
                        isDragging && 'opacity-40',
                        targetPlacement === 'before' && 'border-t-2 border-primary',
                        targetPlacement === 'after' && 'border-b-2 border-primary',
                        targetPlacement === 'inside' && 'bg-selected/70 ring-1 ring-line-strong',
                      )}
                    >
                      <TreeItemButton
                        active={page.id === pageId}
                        depth={depth}
                        dataPageId={page.id}
                        className="group w-full items-center gap-1.5"
                        onClick={() => onSelect(page.id)}
                      >
                        {canDrag && (
                          <GripVertical
                            className="size-3 shrink-0 text-subtle opacity-0 transition-opacity group-hover:opacity-100"
                            aria-hidden="true"
                          />
                        )}
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate">{page.title}</span>
                          <span className="truncate text-2xs text-muted-foreground">
                            {pageStatusLabel[page.status]}
                          </span>
                        </span>
                      </TreeItemButton>
                    </li>
                  );
                })}
              </ul>
            )}
            {draggedPage && draggedPage.parentId !== null && (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  setDropTarget(null);
                  setDropRoot(true);
                }}
                onDragLeave={() => setDropRoot(false)}
                onDrop={handleRootDrop}
                className={cn(
                  'rounded-item border border-dashed px-2 py-2 text-center text-xs transition-colors duration-150 ease-out-soft',
                  dropRoot
                    ? 'border-primary bg-selected text-fg'
                    : 'border-line-strong bg-sunken/50 text-muted-foreground',
                )}
              >
                拖放到此处移至顶层
              </div>
            )}
            <CursorListFooter query={pages} autoDrain label="其余页面" className="justify-start" />
          </aside>

          <div className="flex min-w-0 flex-col gap-4">
            {pageId ? (
              <WikiPageEditor
                key={pageId}
                baseId={baseId}
                caps={caps}
                pageId={pageId}
                pages={pageItems}
                onSelect={onSelect}
              />
            ) : (
              <EmptyState
                variant="idle"
                scale="panel"
                icon={<BookOpen aria-hidden="true" />}
                title="选择左侧页面开始阅读或编辑"
              />
            )}
          </div>
        </div>
      )}

      {creating && (
        <CreateWikiPageDialog
          baseId={baseId}
          pages={pageItems}
          onClose={() => {
            setCreating(false);
            const id = createdPageRef.current;
            createdPageRef.current = null;
            if (id) {
              setViewMode('page');
              onSelect(id);
            }
          }}
          onCreated={(p) => {
            createdPageRef.current = p.id;
          }}
        />
      )}
    </div>
  );
}

function WikiPageEditor({
  baseId,
  caps,
  pageId,
  pages,
  onSelect,
}: {
  baseId: string;
  caps: { content: boolean; execute: boolean; publish: boolean };
  pageId: string;
  pages: WikiPageSummary[];
  onSelect: (pageId: string) => void;
}) {
  const detail = useKnowledgeWikiPage(pageId);
  const generate = useGenerateKnowledgeWikiPage();
  const saveWiki = useSaveKnowledgeWikiPage(baseId);
  const loadOlder = useLoadOlderKnowledgeWikiVersions();
  const jobs = useKnowledgeJobs(baseId);
  const client = useQueryClient();
  const [instruction, setInstruction] = useState('');
  const [genPopoverOpen, setGenPopoverOpen] = useState(false);
  const [mode, setMode] = useState<'read' | 'source'>('read');
  const [genJobId, setGenJobId] = useState<string | null>(null);
  const settledRef = useRef<string | null>(null);

  // Inline Markdown editing state
  const [inlineEdit, setInlineEdit] = useState<{
    expectedVersion: string | null;
    initial: string;
    draft: string;
    split: boolean;
    error: string | null;
  } | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);

  const [older, setOlder] = useState<KnowledgeWikiVersion[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(undefined);
  const pending = generate.isPending || saveWiki.isPending;
  const page = detail.data;
  const versions = [...(page?.versions ?? []), ...older];
  const curVer = versions.find((v) => v.id === page?.currentVersionId);
  const hasCurrent = page?.currentVersionId != null;
  const displayVer = curVer ?? (hasCurrent ? undefined : versions[0]);
  const nextCursor = olderCursor === undefined ? page?.nextCursor : olderCursor;
  const currentOutside = hasCurrent && !curVer && nextCursor != null;
  const genJob = genJobId ? jobs.data?.find((j) => j.id === genJobId) : undefined;

  const fetchOlder = useCallback(
    (cursor: string) =>
      loadOlder.mutate(
        { pageId, cursor },
        {
          onSuccess: (r) => {
            setOlder((p) => [...p, ...r.items]);
            setOlderCursor(r.nextCursor);
          },
          onError: toastError,
        },
      ),
    [loadOlder, pageId],
  );

  useEffect(() => {
    if (!genJob || !genJobId || settledRef.current === genJobId) return;
    if (genJob.status !== 'succeeded' && genJob.status !== 'failed' && genJob.status !== 'cancelled') return;
    settledRef.current = genJobId;
    void client.invalidateQueries({ queryKey: knowledgeKeys.wikiPage(pageId) });
    void client.invalidateQueries({ queryKey: knowledgeKeys.wikiPages(baseId) });
    void client.invalidateQueries({ queryKey: knowledgeKeys.wikiLinks(pageId) });
  }, [baseId, client, genJob, genJobId, pageId]);

  useEffect(() => {
    if (currentOutside && nextCursor && !loadOlder.isPending && !loadOlder.isError) fetchOlder(nextCursor);
  }, [currentOutside, fetchOlder, loadOlder.isError, loadOlder.isPending, nextCursor]);

  if (detail.isPending) return <LoadingState rows={4} />;
  if (!page) return detail.isError ? <ErrorState error={detail.error} onRetry={() => void detail.refetch()} /> : null;

  const editDirty = inlineEdit !== null && inlineEdit.draft !== inlineEdit.initial;

  const startInlineEdit = () => {
    const latest = versions[0];
    const baseMarkdown = latest?.markdown ?? '';
    setInlineEdit({
      expectedVersion: latest?.id ?? null,
      initial: baseMarkdown,
      draft: baseMarkdown,
      split: true,
      error: null,
    });
  };

  const requestCancelEdit = () => {
    if (editDirty) setConfirmDiscard(true);
    else setInlineEdit(null);
  };

  const handleSaveInline = async () => {
    if (!inlineEdit) return;
    const trimmed = inlineEdit.draft.trim();
    if (!trimmed) {
      setInlineEdit((prev) => (prev ? { ...prev, error: '正文不能为空' } : null));
      return;
    }
    setInlineEdit((prev) => (prev ? { ...prev, error: null } : null));
    try {
      await saveWiki.mutateAsync({
        pageId,
        patch: { markdown: inlineEdit.draft, expectedVersion: inlineEdit.expectedVersion },
      });
      void client.invalidateQueries({ queryKey: knowledgeKeys.wikiLinks(pageId) });
      toastSuccess('Wiki 草稿已保存，发布后才会上线');
      setInlineEdit(null);
    } catch (err) {
      setInlineEdit((prev) => (prev ? { ...prev, error: errorMessage(err) } : null));
    }
  };

  const handleTriggerGenerate = () => {
    generate.mutate(
      { pageId, ...(instruction.trim() ? { instruction: instruction.trim() } : {}) },
      {
        onSuccess: (r) => {
          setGenJobId(r.jobId);
          setGenPopoverOpen(false);
          void client.invalidateQueries({ queryKey: knowledgeKeys.jobs(baseId) });
          toastSuccess('已提交生成任务');
        },
        onError: toastError,
      },
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {detail.isError && (
        <ErrorState title="Wiki 页面没有刷新成功" error={detail.error} onRetry={() => void detail.refetch()} />
      )}
      <ReaderToolbar
        identity={
          <span className="block truncate" title={page.title}>
            {page.title}
          </span>
        }
        meta={
          <>
            <StatusBadge
              tone={page.status === 'published' ? 'success' : page.status === 'failed' ? 'danger' : 'outline'}
            >
              {pageStatusLabel[page.status]}
            </StatusBadge>
            {!hasCurrent && <StatusBadge tone="warn">草稿预览</StatusBadge>}
            {hasCurrent && versions[0] && versions[0].id !== page.currentVersionId && (
              <StatusBadge tone="outline">有版本未设为当前</StatusBadge>
            )}
            <span>{formatRelative(page.updatedAt)}</span>
          </>
        }
        {...(displayVer && !inlineEdit
          ? { mode, onModeChange: setMode, copy: { value: displayVer.markdown, label: `复制 ${page.title}` } }
          : {})}
        actions={
          inlineEdit ? (
            <>
              <Button
                type="button"
                variant={inlineEdit.split ? 'secondary' : 'outline'}
                size="sm"
                onClick={() => setInlineEdit((prev) => (prev ? { ...prev, split: !prev.split } : null))}
              >
                <Columns2 data-icon="inline-start" aria-hidden="true" />
                {inlineEdit.split ? '单栏编辑' : '分屏预览'}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saveWiki.isPending}
                onClick={requestCancelEdit}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={saveWiki.isPending || !inlineEdit.draft.trim()}
                aria-busy={saveWiki.isPending}
                onClick={() => void handleSaveInline()}
              >
                <Save data-icon="inline-start" aria-hidden="true" />
                {saveWiki.isPending ? '保存中…' : '保存草稿'}
              </Button>
            </>
          ) : (
            <>
              {caps.publish && (
                <Button variant="outline" size="sm" disabled={pending} onClick={startInlineEdit}>
                  <Pencil data-icon="inline-start" aria-hidden="true" />
                  编辑正文
                </Button>
              )}
              {caps.execute && (
                <WikiGeneratePopover
                  open={genPopoverOpen}
                  onOpenChange={setGenPopoverOpen}
                  instruction={instruction}
                  onInstructionChange={setInstruction}
                  hasCurrent={hasCurrent}
                  disabled={pending}
                  generating={generate.isPending}
                  onGenerate={handleTriggerGenerate}
                />
              )}
            </>
          )
        }
      />

      {genJob && (
        <PageNote
          title={`生成任务 ${jobStatusLabel[genJob.status]}`}
          {...(genJob.step ? { description: genJob.step } : {})}
          action={
            <Progress
              value={genJob.progress}
              gap="md"
              aria-label="生成任务进度"
              className="w-44 grid-cols-[minmax(0,1fr)_auto] items-center"
            >
              <ProgressTrack className="col-span-1">
                <ProgressIndicator />
              </ProgressTrack>
              <ProgressValue>进度 {genJob.progress}%</ProgressValue>
            </Progress>
          }
        />
      )}

      {inlineEdit ? (
        <div className="flex min-w-0 flex-col gap-3">
          {inlineEdit.error && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-item border border-line bg-danger-soft/50 px-3 py-2 text-xs text-danger"
            >
              <span className="min-w-0 flex-1">保存失败（若提示版本冲突请重新加载最新正文）：{inlineEdit.error}</span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={detail.isFetching}
                onClick={() => setConfirmReload(true)}
              >
                <RefreshCw data-icon="inline-start" aria-hidden="true" />
                重新加载最新版本
              </Button>
            </div>
          )}
          <div className={cn('grid min-w-0 gap-4', inlineEdit.split ? 'lg:grid-cols-2' : 'grid-cols-1')}>
            <div className="flex min-w-0 flex-col gap-1.5">
              <FieldLabel htmlFor="wiki-inline-markdown">Markdown 正文</FieldLabel>
              <Textarea
                id="wiki-inline-markdown"
                value={inlineEdit.draft}
                rows={18}
                disabled={saveWiki.isPending}
                className="min-h-80 font-mono text-xs leading-relaxed"
                onChange={(e) => setInlineEdit((prev) => (prev ? { ...prev, draft: e.target.value } : null))}
              />
            </div>
            {inlineEdit.split && (
              <div className="flex min-w-0 flex-col gap-1.5">
                <span className="text-sm font-medium text-fg">实时预览</span>
                <div className="min-h-80 max-h-[60vh] overflow-y-auto rounded-item border border-line bg-surface p-4">
                  {inlineEdit.draft.trim() ? (
                    <Markdown text={inlineEdit.draft} />
                  ) : (
                    <p className="text-xs text-muted-foreground">输入 Markdown 内容即可实时预览…</p>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : displayVer ? (
        mode === 'read' ? (
          <Markdown text={displayVer.markdown} />
        ) : (
          <CodeBlock code={displayVer.markdown} lineNumbers maxHeight="60vh" copyable={false} />
        )
      ) : currentOutside ? (
        <LoadingState rows={3} />
      ) : hasCurrent ? (
        <p role="alert" className="text-xs text-danger">
          当前发布版本已不可读。
        </p>
      ) : (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<FileText aria-hidden="true" />}
          title="还没有正文"
          {...(caps.publish
            ? {
                action: (
                  <Button variant="outline" size="sm" onClick={startInlineEdit}>
                    开始编写正文
                  </Button>
                ),
              }
            : {})}
        />
      )}

      <WikiLinks pageId={pageId} pages={pages} onSelect={onSelect} />

      <WikiVersionSection
        baseId={baseId}
        pageId={pageId}
        currentVersionId={page.currentVersionId}
        versions={versions}
        hasCurrent={hasCurrent}
        nextCursor={nextCursor}
        loadingOlder={loadOlder.isPending}
        canPublish={caps.publish}
        disabled={pending}
        onLoadOlder={fetchOlder}
      />

      <ConfirmDialog
        open={confirmDiscard || confirmReload}
        title={confirmReload ? '重新加载最新正文？' : '放弃未保存的正文修改？'}
        description={
          confirmReload
            ? '将放弃当前编辑草稿，并拉取服务器上的最新版本内容。'
            : '当前行内编辑的草稿尚未保存，关闭编辑后改动将会丢失。'
        }
        confirmLabel={confirmReload ? '重新加载' : '放弃修改'}
        confirmDisabled={confirmReload && detail.isFetching}
        tone={confirmReload ? 'default' : 'danger'}
        onClose={() => {
          setConfirmDiscard(false);
          setConfirmReload(false);
        }}
        onConfirm={async () => {
          if (confirmReload) {
            const res = await detail.refetch({ throwOnError: true });
            const md = res.data?.versions[0]?.markdown ?? '';
            setConfirmReload(false);
            setInlineEdit({
              expectedVersion: res.data?.versions[0]?.id ?? null,
              initial: md,
              draft: md,
              split: inlineEdit?.split ?? true,
              error: null,
            });
            toastSuccess('已重新加载最新版本');
            return;
          }
          setConfirmDiscard(false);
          setInlineEdit(null);
        }}
      />
    </div>
  );
}
