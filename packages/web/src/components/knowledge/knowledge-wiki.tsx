import { useQueryClient } from '@tanstack/react-query';
import { BookOpen, FileText, GitCompare, History, Link2, Network, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { KnowledgeWikiVersion } from '../../lib/api.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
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
import { Markdown } from '../markdown.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../motion-collapsible.js';
import { PageNote, PageSection } from '../page.js';
import { ReaderToolbar } from '../reader-toolbar.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Progress, ProgressIndicator, ProgressTrack, ProgressValue } from '../ui/progress.js';
import {
  ErrorText,
  jobStatusLabel,
  LField,
  ModalDialog,
  pageStatusLabel,
  QueryView,
  TreeItemButton,
} from './knowledge-shared.js';
import {
  CreateWikiPageDialog,
  KnowledgeWikiGraph,
  WikiDiffDialog,
  WikiMarkdownDialog,
  WikiOrganizeDialog,
  type WikiPageSummary,
  wikiTreePages,
} from './knowledge-wiki-dialogs.js';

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
  const [creating, setCreating] = useState(false);
  const [createdPage, setCreatedPage] = useState<string | null>(null);
  const [graphOpen, setGraphOpen] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const graph = useKnowledgeWikiGraph(baseId, graphOpen);
  const pageItems = pages.data ?? [];

  useEffect(() => {
    if (!creating && createdPage) {
      setGraphOpen(false);
      onSelect(createdPage);
      setCreatedPage(null);
    }
  }, [createdPage, creating, onSelect]);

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
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={graphOpen}
              onClick={() => setGraphOpen((o) => !o)}
            >
              {graphOpen ? (
                <BookOpen data-icon="inline-start" aria-hidden="true" />
              ) : (
                <Network data-icon="inline-start" aria-hidden="true" />
              )}
              {graphOpen ? '页面' : '图谱'}
            </Button>
            {caps.content && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="新建 Wiki 页面"
                onClick={() => setCreating(true)}
              >
                <Plus />
              </Button>
            )}
          </div>
        </div>
        <QueryView
          pending={pages.isPending}
          error={pages.isError && !pages.isFetchNextPageError ? pages.error : null}
          onRetry={() => void pages.refetch()}
          empty={Boolean(pages.data) && !pageItems.length}
          emptyProps={{
            variant: 'idle',
            scale: 'inline',
            icon: <BookOpen aria-hidden="true" />,
            title: '还没有 Wiki 页面',
          }}
        >
          <ul ref={listRef} className="flex flex-col">
            {wikiTreePages(pageItems).map(({ page, depth }) => (
              <li key={page.id}>
                <TreeItemButton
                  active={page.id === pageId}
                  depth={depth}
                  dataPageId={page.id}
                  className="w-full flex-col gap-0.5"
                  onClick={() => {
                    setGraphOpen(false);
                    onSelect(page.id);
                  }}
                >
                  <span className="truncate">{page.title}</span>
                  <span className="truncate text-xs">{pageStatusLabel[page.status]}</span>
                </TreeItemButton>
              </li>
            ))}
          </ul>
        </QueryView>
        <CursorListFooter query={pages} autoDrain label="其余页面" className="justify-start" />
      </div>
      <div className="flex min-w-0 flex-col gap-4">
        {graphOpen ? (
          <QueryView
            pending={graph.isPending}
            error={graph.isError ? graph.error : null}
            errorTitle="图谱没有加载出来"
            onRetry={() => void graph.refetch()}
            rows={4}
          >
            {graph.data && (
              <KnowledgeWikiGraph
                graph={graph.data}
                onSelectPage={(id) => {
                  setGraphOpen(false);
                  onSelect(id);
                  setFocusId(id);
                }}
                onCreatePage={caps.content ? () => setCreating(true) : undefined}
              />
            )}
          </QueryView>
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
            action={
              caps.content ? (
                <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
                  新建页面
                </Button>
              ) : undefined
            }
          />
        )}
      </div>
      {creating && (
        <CreateWikiPageDialog
          baseId={baseId}
          pages={pageItems}
          onClose={() => setCreating(false)}
          onCreated={(p) => setCreatedPage(p.id)}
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
    | { kind: 'publish' | 'rollback'; ver: KnowledgeWikiVersion }
    | { kind: 'preview'; ver: KnowledgeWikiVersion }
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

  useEffect(() => {
    if (!genJob || !genJobId || settledRef.current === genJobId) return;
    if (
      genJob.status !== 'succeeded' &&
      genJob.status !== 'failed' &&
      genJob.status !== 'cancelled'
    )
      return;
    settledRef.current = genJobId;
    void client.invalidateQueries({ queryKey: knowledgeKeys.wikiPage(pageId) });
    void client.invalidateQueries({ queryKey: knowledgeKeys.wikiPages(baseId) });
    void client.invalidateQueries({ queryKey: knowledgeKeys.wikiLinks(pageId) });
  }, [baseId, client, genJob, genJobId, pageId]);

  useEffect(() => {
    if (!currentOutside || !nextCursor || loadOlder.isPending || loadOlder.isError) return;
    loadOlder.mutate(
      { pageId, cursor: nextCursor },
      {
        onSuccess: (r) => {
          setOlder((p) => [...p, ...r.items]);
          setOlderCursor(r.nextCursor);
        },
        onError: toastError,
      },
    );
  }, [currentOutside, loadOlder, nextCursor, pageId]);

  if (detail.isPending) return <LoadingState rows={4} />;
  if (!page)
    return detail.isError ? (
      <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
    ) : null;

  const confirmAct = sub?.kind === 'publish' || sub?.kind === 'rollback' ? sub : null;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {detail.isError && (
        <ErrorState
          title="Wiki 页面没有刷新成功"
          error={detail.error}
          onRetry={() => void detail.refetch()}
        />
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
              tone={
                page.status === 'published'
                  ? 'success'
                  : page.status === 'failed'
                    ? 'danger'
                    : 'outline'
              }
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
          ? {
              mode,
              onModeChange: setMode,
              copy: { value: displayVer.markdown, label: `复制 ${page.title}` },
            }
          : {})}
        actions={
          <>
            {caps.publish && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => setSub({ kind: 'organize' })}
                >
                  组织
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    setSub(
                      versions[0]
                        ? {
                            kind: 'edit',
                            versionId: versions[0].id,
                            markdown: versions[0].markdown,
                          }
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
      <LField id="wiki-instruction" label="生成指令">
        <Input
          id="wiki-instruction"
          value={instruction}
          disabled={pending}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder="可选，说明这次生成要补充什么"
        />
      </LField>
      {displayVer ? (
        mode === 'read' ? (
          <Markdown text={displayVer.markdown} />
        ) : (
          <CodeBlock code={displayVer.markdown} lineNumbers maxHeight="60vh" copyable={false} />
        )
      ) : currentOutside ? (
        <LoadingState rows={3} />
      ) : hasCurrent ? (
        <ErrorText size="xs">当前发布版本已不可读。</ErrorText>
      ) : (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<FileText aria-hidden="true" />}
          title="还没有正文"
        />
      )}
      <WikiLinks pageId={pageId} pages={pages} onSelect={onSelect} />
      <PageSection title="版本" divided>
        {!versions.length && !hasCurrent && (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<History aria-hidden="true" />}
            title="还没有版本"
          />
        )}
        <ul className="flex flex-col">
          {versions.map((v, i) => {
            const prev = versions[i + 1];
            const isCur = v.id === page.currentVersionId;
            return (
              <li
                key={v.id}
                className="flex flex-wrap items-center gap-2 border-b py-2 text-xs last:border-b-0"
              >
                <span className="font-mono text-fg">v{v.version}</span>
                <span className="text-muted-foreground">
                  {v.generatedBy === 'sdk' ? v.model : '人工编辑'}
                </span>
                <span className="text-muted-foreground">{formatDateTime(v.createdAt)}</span>
                <span className="text-2xs text-muted-foreground">
                  {v.sourceChunkIds.length} 个来源
                </span>
                <StatusBadge tone={isCur ? 'success' : 'outline'}>
                  {isCur ? '当前发布' : '未设为当前版本'}
                </StatusBadge>
                <div className="ml-auto flex flex-wrap items-center gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setSub({ kind: 'preview', ver: v })}
                  >
                    预览
                  </Button>
                  {!isCur && prev && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setSub({ kind: 'diff', from: prev.id, to: v.id })}
                    >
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
            onClick={() =>
              loadOlder.mutate(
                { pageId, cursor: nextCursor },
                {
                  onSuccess: (r) => {
                    setOlder((p) => [...p, ...r.items]);
                    setOlderCursor(r.nextCursor);
                  },
                  onError: toastError,
                },
              )
            }
          >
            {loadOlder.isPending ? '加载中…' : '加载更早版本'}
          </Button>
        )}
      </PageSection>
      <ConfirmDialog
        open={confirmAct !== null}
        title={confirmAct?.kind === 'publish' ? '发布 Wiki 版本' : '回退 Wiki 版本'}
        description={
          confirmAct
            ? confirmAct.kind === 'publish'
              ? `将 v${confirmAct.ver.version} 设为当前发布版本；当前版本与历史版本都保留。`
              : `将把 v${confirmAct.ver.version} 的内容复制成新的当前版本；历史版本保留。来源失效时不会回退。`
            : ''
        }
        confirmLabel={confirmAct?.kind === 'publish' ? '发布' : '回退'}
        confirmDisabled={pending}
        tone={confirmAct?.kind === 'publish' ? 'default' : 'danger'}
        onClose={() => setSub(null)}
        onConfirm={async () => {
          if (!confirmAct) return;
          if (confirmAct.kind === 'publish')
            await publish.mutateAsync({ pageId, versionId: confirmAct.ver.id });
          else await rollback.mutateAsync({ pageId, versionId: confirmAct.ver.id });
          void client.invalidateQueries({ queryKey: knowledgeKeys.wikiLinks(pageId) });
          toastSuccess(confirmAct.kind === 'publish' ? '已发布' : '已回退');
        }}
      />
      {sub?.kind === 'preview' && (
        <ModalDialog
          title={`预览 v${sub.ver.version}`}
          className="max-w-215 sm:max-w-215"
          onClose={() => setSub(null)}
        >
          <Markdown text={sub.ver.markdown} />
        </ModalDialog>
      )}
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
        <WikiOrganizeDialog
          baseId={baseId}
          page={page}
          pages={pages}
          onClose={() => setSub(null)}
        />
      )}
      {sub?.kind === 'diff' && (
        <WikiDiffDialog
          pageId={pageId}
          fromVersionId={sub.from}
          toVersionId={sub.to}
          onClose={() => setSub(null)}
        />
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
    return (
      <ErrorState
        title="链接没有加载出来"
        error={links.error}
        onRetry={() => void links.refetch()}
      />
    );
  if (!links.data || (!links.data.outgoing.length && !links.data.incoming.length)) return null;
  return (
    <Collapsible className="rounded-item border border-line px-3 py-2">
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-1 text-sm text-muted-foreground">
        <Link2 className="size-3.5" aria-hidden="true" /> 链接
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex flex-col gap-2">
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">出链</span>
          {!links.data.outgoing.length ? (
            <span className="text-sm text-muted-foreground">无</span>
          ) : (
            links.data.outgoing.map((l) =>
              l.targetPageId === null ? (
                <span key={`m:${l.anchor ?? ''}`} className="text-sm text-muted-foreground">
                  目标页不存在{l.anchor ? `#${l.anchor}` : ''}
                </span>
              ) : (
                <Button
                  key={`${l.targetPageId}:${l.anchor ?? ''}`}
                  variant="ghost"
                  size="sm"
                  className="justify-start"
                  onClick={() => onSelect(l.targetPageId ?? '')}
                >
                  {titleOf(l.targetPageId)}
                  {l.anchor && <span className="text-muted-foreground">#{l.anchor}</span>}
                </Button>
              ),
            )
          )}
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">入链</span>
          {!links.data.incoming.length ? (
            <span className="text-sm text-muted-foreground">无</span>
          ) : (
            links.data.incoming.map((l) => (
              <Button
                key={`${l.sourcePageId}:${l.anchor ?? ''}`}
                variant="ghost"
                size="sm"
                className="justify-start"
                onClick={() => onSelect(l.sourcePageId)}
              >
                {titleOf(l.sourcePageId)}
                {l.anchor && <span className="text-muted-foreground">#{l.anchor}</span>}
              </Button>
            ))
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
