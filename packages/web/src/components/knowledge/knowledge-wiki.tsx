import { useMutation, useQueryClient } from '@tanstack/react-query';
import { BookOpen, FileText, GitCompare, History, Link2, Network, Plus, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { KnowledgeWikiVersion } from '../../lib/api.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import {
  knowledgeKeys,
  useDrainPages,
  useGenerateKnowledgeWikiPage,
  useKnowledgeJobs,
  useKnowledgeWikiGraph,
  useKnowledgeWikiLinks,
  useKnowledgeWikiPage,
  useKnowledgeWikiPages,
  useLoadOlderKnowledgeWikiVersions,
  usePublishKnowledgeWikiVersion,
  useRollbackKnowledgeWikiPage,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { CodeBlock } from '../code-block.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { CursorListFooter } from '../cursor-list-footer.js';
import { DialogShell } from '../dialog-shell.js';
import { Markdown } from '../markdown.js';
import { PageNote, PageSection } from '../page.js';
import { ReaderToolbar } from '../reader-toolbar.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
import { Field, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Progress, ProgressIndicator, ProgressTrack, ProgressValue } from '../ui/progress.js';
import { Disclosure, jobStatusLabel, pageStatusLabel, TreeItemButton } from './knowledge-common.js';
import {
  CreateWikiPageDialog,
  KnowledgeWikiGraph,
  WikiDiffDialog,
  WikiMarkdownDialog,
  WikiOrganizeDialog,
  type WikiPageSummary,
  wikiTreePages,
} from './knowledge-wiki-dialogs.js';
import { WikiHealthPanel } from './wiki-health-panel.js';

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
  const queryClient = useQueryClient();
  const pages = useKnowledgeWikiPages(baseId);
  useDrainPages(pages);
  const [creating, setCreating] = useState(false);
  const createdPageRef = useRef<string | null>(null);
  const [viewMode, setViewMode] = useState<'page' | 'graph' | 'health'>('page');
  const [focusId, setFocusId] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const graph = useKnowledgeWikiGraph(baseId, viewMode === 'graph');
  const pageItems = pages.data ?? [];

  const rebuildLinks = useMutation({
    mutationFn: () => rpc.knowledge.wiki.rebuildLinks({ params: { baseId } }),
    onSuccess: (res) => {
      const brokenNote = res.brokenLinks > 0 ? `（发现 ${res.brokenLinks} 条断链）` : '';
      toastSuccess(`已更新 ${res.updatedPages} 页，共 ${res.totalLinks} 条链接${brokenNote}`);
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'wiki-lint', baseId] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'wiki-graph', baseId] });
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.wikiPages(baseId) });
    },
    onError: toastError,
  });

  useEffect(() => {
    if (!focusId || !pageItems.length) return;
    const item = listRef.current?.querySelector<HTMLButtonElement>(`[data-page-id="${focusId}"]`);
    if (item) {
      item.focus();
      setFocusId(null);
    }
  }, [focusId, pageItems.length]);

  return (
    <div className="grid min-w-0 gap-5 md:grid-cols-[220px_minmax(0,1fr)] md:items-start">
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-medium text-fg">页面</h2>
          {caps.content && (
            <Button variant="ghost" size="icon-sm" aria-label="新建 Wiki 页面" onClick={() => setCreating(true)}>
              <Plus />
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            variant={viewMode === 'graph' ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={viewMode === 'graph'}
            onClick={() => setViewMode((m) => (m === 'graph' ? 'page' : 'graph'))}
          >
            <Network data-icon="inline-start" aria-hidden="true" />
            图谱
          </Button>
          <Button
            variant={viewMode === 'health' ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={viewMode === 'health'}
            onClick={() => setViewMode((m) => (m === 'health' ? 'page' : 'health'))}
          >
            <ShieldCheck data-icon="inline-start" aria-hidden="true" />
            健康巡检
          </Button>
          {caps.content && (
            <Button
              variant="ghost"
              size="sm"
              disabled={rebuildLinks.isPending}
              aria-busy={rebuildLinks.isPending}
              onClick={() => rebuildLinks.mutate()}
            >
              <Link2 data-icon="inline-start" aria-hidden="true" />
              {rebuildLinks.isPending ? '重建中…' : '重建链接'}
            </Button>
          )}
        </div>
        {pages.isPending ? (
          <LoadingState rows={3} />
        ) : pages.isError && !pages.isFetchNextPageError ? (
          <ErrorState error={pages.error} onRetry={() => void pages.refetch()} />
        ) : pages.data && !pageItems.length ? (
          <EmptyState variant="idle" scale="inline" icon={<BookOpen aria-hidden="true" />} title="还没有 Wiki 页面" />
        ) : (
          <ul ref={listRef} className="flex flex-col">
            {wikiTreePages(pageItems).map(({ page, depth }) => (
              <li key={page.id}>
                <TreeItemButton
                  active={page.id === pageId}
                  depth={depth}
                  dataPageId={page.id}
                  className="w-full flex-col gap-0.5"
                  onClick={() => {
                    setViewMode('page');
                    onSelect(page.id);
                  }}
                >
                  <span className="truncate">{page.title}</span>
                  <span className="truncate text-xs">{pageStatusLabel[page.status]}</span>
                </TreeItemButton>
              </li>
            ))}
          </ul>
        )}
        <CursorListFooter query={pages} autoDrain label="其余页面" className="justify-start" />
      </div>
      <div className="flex min-w-0 flex-col gap-4">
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
        ) : pageId ? (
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
            title={pageItems.length === 0 ? '创建第一篇 Wiki 页面' : '选择左侧页面开始编辑'}
            {...(caps.content
              ? {
                  action: (
                    <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
                      新建页面
                    </Button>
                  ),
                }
              : {})}
          />
        )}
      </div>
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

function WikiPreviewDialog({ ver, onClose }: { ver: KnowledgeWikiVersion; onClose: () => void }) {
  const dialog = useDialogClose(onClose);
  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(false, dialog.close)}
    >
      <DialogShell title={`预览 v${ver.version}`} className="max-w-215 sm:max-w-215">
        <Markdown text={ver.markdown} />
      </DialogShell>
    </Dialog>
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
  const publish = usePublishKnowledgeWikiVersion(baseId);
  const rollback = useRollbackKnowledgeWikiPage(baseId);
  const loadOlder = useLoadOlderKnowledgeWikiVersions();
  const jobs = useKnowledgeJobs(baseId);
  const client = useQueryClient();
  const [instruction, setInstruction] = useState('');
  const [mode, setMode] = useState<'read' | 'source'>('read');
  const [genJobId, setGenJobId] = useState<string | null>(null);
  const settledRef = useRef<string | null>(null);
  const [sub, setSub] = useState<
    | { kind: 'publish' | 'rollback' | 'preview'; ver: KnowledgeWikiVersion }
    | { kind: 'edit'; versionId: string | null; markdown: string }
    | { kind: 'organize' }
    | { kind: 'diff'; from: string; to: string }
    | null
  >(null);
  const [older, setOlder] = useState<KnowledgeWikiVersion[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(undefined);
  const pending = generate.isPending || publish.isPending || rollback.isPending;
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

  const confirmAct = sub?.kind === 'publish' || sub?.kind === 'rollback' ? sub : null;
  const isPub = confirmAct?.kind === 'publish';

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
        {...(displayVer
          ? { mode, onModeChange: setMode, copy: { value: displayVer.markdown, label: `复制 ${page.title}` } }
          : {})}
        actions={
          <>
            {caps.publish && (
              <>
                <Button variant="outline" size="sm" disabled={pending} onClick={() => setSub({ kind: 'organize' })}>
                  组织
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    setSub(
                      versions[0]
                        ? { kind: 'edit', versionId: versions[0].id, markdown: versions[0].markdown }
                        : { kind: 'edit', versionId: null, markdown: '' },
                    )
                  }
                >
                  编辑正文
                </Button>
              </>
            )}
            {caps.execute && (
              <Button
                size="sm"
                disabled={pending}
                aria-busy={generate.isPending}
                onClick={() =>
                  generate.mutate(
                    { pageId, ...(instruction.trim() ? { instruction: instruction.trim() } : {}) },
                    {
                      onSuccess: (r) => {
                        setGenJobId(r.jobId);
                        void client.invalidateQueries({ queryKey: knowledgeKeys.jobs(baseId) });
                        toastSuccess('已提交生成任务');
                      },
                      onError: toastError,
                    },
                  )
                }
              >
                {hasCurrent ? '重新生成' : '生成草稿'}
              </Button>
            )}
          </>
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
      <Field className="gap-1.5">
        <FieldLabel htmlFor="wiki-instruction">生成指令</FieldLabel>
        <Input
          id="wiki-instruction"
          value={instruction}
          disabled={pending}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder="可选，说明这次生成要补充什么"
        />
      </Field>
      {displayVer ? (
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
        <EmptyState variant="idle" scale="inline" icon={<FileText aria-hidden="true" />} title="还没有正文" />
      )}
      <WikiLinks pageId={pageId} pages={pages} onSelect={onSelect} />
      <PageSection title="版本" divided>
        {!versions.length && !hasCurrent && (
          <EmptyState variant="idle" scale="inline" icon={<History aria-hidden="true" />} title="还没有版本" />
        )}
        <ul className="flex flex-col">
          {versions.map((v, i) => {
            const prev = versions[i + 1];
            const isCur = v.id === page.currentVersionId;
            return (
              <li key={v.id} className="flex flex-wrap items-center gap-2 border-b py-2 text-xs last:border-b-0">
                <span className="font-mono text-fg">v{v.version}</span>
                <span className="text-muted-foreground">{v.generatedBy === 'sdk' ? v.model : '人工编辑'}</span>
                <span className="text-muted-foreground">{formatDateTime(v.createdAt)}</span>
                <span className="text-2xs text-muted-foreground">{v.sourceChunkIds.length} 个来源</span>
                <StatusBadge tone={isCur ? 'success' : 'outline'}>{isCur ? '当前发布' : '未设为当前版本'}</StatusBadge>
                <div className="ml-auto flex flex-wrap items-center gap-1">
                  <Button variant="ghost" size="sm" onClick={() => setSub({ kind: 'preview', ver: v })}>
                    预览
                  </Button>
                  {!isCur && prev && (
                    <Button variant="ghost" size="sm" onClick={() => setSub({ kind: 'diff', from: prev.id, to: v.id })}>
                      <GitCompare data-icon="inline-start" aria-hidden="true" /> 对比上一版
                    </Button>
                  )}
                  {!isCur && caps.publish && (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        onClick={() => setSub({ kind: 'publish', ver: v })}
                      >
                        发布此版本
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        onClick={() => setSub({ kind: 'rollback', ver: v })}
                      >
                        回退到此版本
                      </Button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {nextCursor && (
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            disabled={loadOlder.isPending}
            aria-busy={loadOlder.isPending}
            onClick={() => fetchOlder(nextCursor)}
          >
            {loadOlder.isPending ? '加载中…' : '加载更早版本'}
          </Button>
        )}
      </PageSection>
      <ConfirmDialog
        open={confirmAct !== null}
        title={isPub ? '发布 Wiki 版本' : '回退 Wiki 版本'}
        description={
          confirmAct
            ? isPub
              ? `将 v${confirmAct.ver.version} 设为当前发布版本；当前版本与历史版本都保留。`
              : `将把 v${confirmAct.ver.version} 的内容复制成新的当前版本；历史版本保留。来源失效时不会回退。`
            : ''
        }
        confirmLabel={isPub ? '发布' : '回退'}
        confirmDisabled={pending}
        tone={isPub ? 'default' : 'danger'}
        onClose={() => setSub(null)}
        onConfirm={async () => {
          if (!confirmAct) return;
          await (isPub ? publish : rollback).mutateAsync({ pageId, versionId: confirmAct.ver.id });
          void client.invalidateQueries({ queryKey: knowledgeKeys.wikiLinks(pageId) });
          toastSuccess(isPub ? '已发布' : '已回退');
        }}
      />
      {sub?.kind === 'preview' && <WikiPreviewDialog ver={sub.ver} onClose={() => setSub(null)} />}
      {sub?.kind === 'edit' && (
        <WikiMarkdownDialog
          baseId={baseId}
          pageId={pageId}
          expectedVersion={sub.versionId}
          markdown={sub.markdown}
          onClose={() => setSub(null)}
          onReload={async () => {
            await detail.refetch({ throwOnError: true });
          }}
        />
      )}
      {sub?.kind === 'organize' && (
        <WikiOrganizeDialog baseId={baseId} page={page} pages={pages} onClose={() => setSub(null)} />
      )}
      {sub?.kind === 'diff' && (
        <WikiDiffDialog pageId={pageId} fromVersionId={sub.from} toVersionId={sub.to} onClose={() => setSub(null)} />
      )}
    </div>
  );
}

function WikiLinks({
  pageId,
  pages,
  onSelect,
}: {
  pageId: string;
  pages: WikiPageSummary[];
  onSelect: (id: string) => void;
}) {
  const links = useKnowledgeWikiLinks(pageId);
  const titleOf = (id: string) => pages.find((p) => p.id === id)?.title ?? id;
  if (links.isPending) return null;
  if (links.isError)
    return <ErrorState title="链接没有加载出来" error={links.error} onRetry={() => void links.refetch()} />;
  if (!links.data || (!links.data.outgoing.length && !links.data.incoming.length)) return null;
  const groups = [
    { label: '出链', items: links.data.outgoing.map((l) => ({ id: l.targetPageId, anchor: l.anchor })) },
    { label: '入链', items: links.data.incoming.map((l) => ({ id: l.sourcePageId, anchor: l.anchor })) },
  ];
  return (
    <Disclosure
      label={
        <>
          <Link2 className="size-3.5" aria-hidden="true" /> 链接
        </>
      }
      className="rounded-item border border-line px-3 py-2"
      triggerClassName="text-sm"
    >
      <div className="mt-2 flex flex-col gap-2">
        {groups.map((g) => (
          <div key={g.label} className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{g.label}</span>
            {!g.items.length ? (
              <span className="text-sm text-muted-foreground">无</span>
            ) : (
              g.items.map((l) => {
                const targetId = l.id;
                return targetId === null ? (
                  <span key={`m:${l.anchor ?? ''}`} className="text-sm text-muted-foreground">
                    目标页不存在{l.anchor ? `#${l.anchor}` : ''}
                  </span>
                ) : (
                  <Button
                    key={`${targetId}:${l.anchor ?? ''}`}
                    variant="ghost"
                    size="sm"
                    className="justify-start"
                    onClick={() => onSelect(targetId)}
                  >
                    {titleOf(targetId)}
                    {l.anchor && <span className="text-muted-foreground">#{l.anchor}</span>}
                  </Button>
                );
              })
            )}
          </div>
        ))}
      </div>
    </Disclosure>
  );
}
