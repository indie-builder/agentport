import { useQueryClient } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { BookOpen, FileText, GitCompare, History, Link2, Network, Plus } from 'lucide-react';
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import type { KnowledgeWikiVersion } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { useDialogClose } from '../../../lib/dialog-guard.js';
import { formatDateTime, formatRelative } from '../../../lib/format.js';
import * as Q from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { CodeBlock } from '../../code-block.js';
import { CursorListFooter } from '../../cursor-list-footer.js';
import { DialogShell } from '../../dialog-shell.js';
import {
  ActionConfirm,
  ListStateBoundary,
  MappedStatusBadge,
  SplitSidebarLayout,
  useActionConfirm,
} from '../../list-scaffold.js';
import { Markdown } from '../../markdown.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../motion-collapsible.js';
import { PageNote, PageSection } from '../../page.js';
import { ReaderToolbar } from '../../reader-toolbar.js';
import { EmptyState, ErrorState, LoadingState } from '../../states.js';
import { StatusBadge } from '../../status-badge.js';
import { Button } from '../../ui/button.js';
import { Dialog } from '../../ui/dialog.js';
import { Field, FieldLabel } from '../../ui/field.js';
import { Input } from '../../ui/input.js';
import { Progress, ProgressIndicator, ProgressTrack, ProgressValue } from '../../ui/progress.js';
import {
  jobStatusLabel,
  pageStatusLabel,
  pageStatusMap,
  queryStateProps,
  type WikiPageSummary,
  wikiTreePages,
} from '../knowledge-shared.js';
import {
  CreateWikiPageDialog,
  KnowledgeWikiGraph,
  WikiDiffDialog,
  WikiMarkdownDialog,
  WikiOrganizeDialog,
} from './wiki-dialogs.js';

type WikiCaps = { content: boolean; execute: boolean; publish: boolean };

function WikiLinks({
  pageId,
  pages,
  onSelect,
}: {
  pageId: string;
  pages: WikiPageSummary[];
  onSelect: (id: string) => void;
}) {
  const links = Q.useKnowledgeWikiLinks(pageId);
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
  if (!links.data || (links.data.outgoing.length === 0 && links.data.incoming.length === 0))
    return null;

  const groups = [
    [
      '出链',
      links.data.outgoing.map((l) => ({
        key: `${l.targetPageId ?? 'missing'}:${l.anchor ?? ''}`,
        id: l.targetPageId,
        anchor: l.anchor,
      })),
    ],
    [
      '入链',
      links.data.incoming.map((l) => ({
        key: `${l.sourcePageId}:${l.anchor ?? ''}`,
        id: l.sourcePageId,
        anchor: l.anchor,
      })),
    ],
  ] as const;

  return (
    <Collapsible className="rounded-item border border-line px-3 py-2">
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-1 text-sm text-muted-foreground">
        <Link2 className="size-3.5" aria-hidden="true" /> 链接
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex flex-col gap-2">
        {groups.map(([label, entries]) => (
          <div key={label} className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{label}</span>
            {entries.length === 0 ? (
              <span className="text-sm text-muted-foreground">无</span>
            ) : (
              entries.map((e) =>
                e.id === null ? (
                  <span key={e.key} className="text-sm text-muted-foreground">
                    目标页不存在{e.anchor ? `#${e.anchor}` : ''}
                  </span>
                ) : (
                  <Button
                    key={e.key}
                    variant="ghost"
                    size="sm"
                    className="justify-start"
                    onClick={() => onSelect(e.id ?? '')}
                  >
                    {titleOf(e.id)}
                    {e.anchor ? <span className="text-muted-foreground">#{e.anchor}</span> : null}
                  </Button>
                ),
              )
            )}
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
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
  caps: WikiCaps;
  pageId: string;
  pages: WikiPageSummary[];
  onSelect: (pageId: string) => void;
}) {
  const detail = Q.useKnowledgeWikiPage(pageId);
  const generate = Q.useGenerateKnowledgeWikiPage();
  const publish = Q.usePublishKnowledgeWikiVersion(baseId);
  const rollback = Q.useRollbackKnowledgeWikiPage(baseId);
  const loadOlder = Q.useLoadOlderKnowledgeWikiVersions();
  const jobs = Q.useKnowledgeJobs(baseId);
  const qc = useQueryClient();
  const [instruction, setInstruction] = useState('');
  const [mode, setMode] = useState<'read' | 'source'>('read');
  const [generateJobId, setGenerateJobId] = useState<string | null>(null);
  const settledJobRef = useRef<string | null>(null);
  const versionConfirm = useActionConfirm<{
    kind: 'publish' | 'rollback';
    version: KnowledgeWikiVersion;
  }>(async (a) => {
    await (a.kind === 'publish' ? publish : rollback).mutateAsync({
      pageId,
      versionId: a.version.id,
    });
    toastSuccess(a.kind === 'publish' ? '已发布' : '已回退');
    void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.wikiLinks(pageId) });
  });
  const [previewing, setPreviewing] = useState<KnowledgeWikiVersion | null>(null);
  const previewDialog = useDialogClose(() => setPreviewing(null), previewing !== null);
  const [editing, setEditing] = useState<{ versionId: string | null; markdown: string } | null>(
    null,
  );
  const [organizing, setOrganizing] = useState(false);
  const [diffPair, setDiffPair] = useState<{ from: string; to: string } | null>(null);
  const [olderVersions, setOlderVersions] = useState<KnowledgeWikiVersion[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(undefined);
  const pending = generate.isPending || publish.isPending || rollback.isPending;
  const page = detail.data;
  const versions = [...(page?.versions ?? []), ...olderVersions];
  const currentVersion = versions.find((v) => v.id === page?.currentVersionId);
  const hasCurrent = page?.currentVersionId != null;
  const displayVersion = currentVersion ?? (hasCurrent ? undefined : versions[0]);
  const nextCursor = olderCursor === undefined ? page?.nextCursor : olderCursor;
  const currentOutsidePage = hasCurrent && currentVersion === undefined && nextCursor != null;
  const generateJob = generateJobId ? jobs.data?.find((j) => j.id === generateJobId) : undefined;

  useEffect(() => {
    if (!generateJob || !generateJobId || settledJobRef.current === generateJobId) return;
    if (
      generateJob.status !== 'succeeded' &&
      generateJob.status !== 'failed' &&
      generateJob.status !== 'cancelled'
    )
      return;
    settledJobRef.current = generateJobId;
    void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.wikiPage(pageId) });
    void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.wikiPages(baseId) });
    void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.wikiLinks(pageId) });
  }, [baseId, qc, generateJob, generateJobId, pageId]);

  const fetchOlder = () => {
    if (nextCursor == null || loadOlder.isPending) return;
    loadOlder.mutate(
      { pageId, cursor: nextCursor },
      {
        onSuccess: (r) => {
          setOlderVersions((p) => [...p, ...r.items]);
          setOlderCursor(r.nextCursor);
        },
        onError: toastError,
      },
    );
  };
  useEffect(() => {
    if (currentOutsidePage && !loadOlder.isError) fetchOlder();
  });

  if (detail.isPending) return <LoadingState rows={4} />;
  if (!page)
    return detail.isError ? (
      <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
    ) : null;

  const toolbarActions = (
    <>
      {caps.publish ? (
        <>
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => setOrganizing(true)}
          >
            组织
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() =>
              setEditing(
                versions[0]
                  ? { versionId: versions[0].id, markdown: versions[0].markdown }
                  : { versionId: null, markdown: '' },
              )
            }
          >
            编辑正文
          </Button>
        </>
      ) : null}
      {caps.execute ? (
        <Button
          size="sm"
          disabled={pending}
          aria-busy={generate.isPending}
          onClick={() =>
            generate.mutate(
              { pageId, ...(instruction.trim() ? { instruction: instruction.trim() } : {}) },
              {
                onSuccess: (r) => {
                  setGenerateJobId(r.jobId);
                  void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.jobs(baseId) });
                  toastSuccess('已提交生成任务');
                },
                onError: toastError,
              },
            )
          }
        >
          {hasCurrent ? '重新生成' : '生成草稿'}
        </Button>
      ) : null}
    </>
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {detail.isError ? (
        <ErrorState
          title="Wiki 页面没有刷新成功"
          error={detail.error}
          onRetry={() => void detail.refetch()}
        />
      ) : null}
      <ReaderToolbar
        identity={
          <span className="block truncate" title={page.title}>
            {page.title}
          </span>
        }
        meta={
          <>
            <MappedStatusBadge value={page.status} map={pageStatusMap} />
            {hasCurrent ? null : <StatusBadge tone="warn">草稿预览</StatusBadge>}
            {hasCurrent && versions[0] && versions[0].id !== page.currentVersionId ? (
              <StatusBadge tone="outline">有版本未设为当前</StatusBadge>
            ) : null}
            <span>{formatRelative(page.updatedAt)}</span>
          </>
        }
        {...(displayVersion
          ? {
              mode,
              onModeChange: setMode,
              copy: { value: displayVersion.markdown, label: `复制 ${page.title}` },
            }
          : {})}
        actions={toolbarActions}
      />
      {generateJob ? (
        <PageNote
          title={`生成任务 ${jobStatusLabel[generateJob.status]}`}
          {...(generateJob.step ? { description: generateJob.step } : {})}
          action={
            <Progress
              value={generateJob.progress}
              gap="md"
              aria-label="生成任务进度"
              className="w-44 grid-cols-[minmax(0,1fr)_auto] items-center"
            >
              <ProgressTrack className="col-span-1">
                <ProgressIndicator />
              </ProgressTrack>
              <ProgressValue>进度 {generateJob.progress}%</ProgressValue>
            </Progress>
          }
        />
      ) : null}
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
      {displayVersion ? (
        mode === 'read' ? (
          <Markdown text={displayVersion.markdown} />
        ) : (
          <CodeBlock code={displayVersion.markdown} lineNumbers maxHeight="60vh" copyable={false} />
        )
      ) : currentOutsidePage ? (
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
        />
      )}
      <WikiLinks pageId={pageId} pages={pages} onSelect={onSelect} />
      <PageSection title="版本" divided>
        {versions.length === 0 && !hasCurrent ? (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<History aria-hidden="true" />}
            title="还没有版本"
          />
        ) : null}
        <ul className="flex flex-col">
          {versions.map((v, i) => {
            const older = versions[i + 1];
            const isCurrent = v.id === page.currentVersionId;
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
                <StatusBadge tone={isCurrent ? 'success' : 'outline'}>
                  {isCurrent ? '当前发布' : '未设为当前版本'}
                </StatusBadge>
                <div className="ml-auto flex flex-wrap items-center gap-1">
                  <Button variant="ghost" size="sm" onClick={() => setPreviewing(v)}>
                    预览
                  </Button>
                  {!isCurrent && older ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setDiffPair({ from: older.id, to: v.id })}
                    >
                      <GitCompare data-icon="inline-start" aria-hidden="true" /> 对比上一版
                    </Button>
                  ) : null}
                  {!isCurrent && caps.publish ? (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        onClick={() => versionConfirm.ask({ kind: 'publish', version: v })}
                      >
                        发布此版本
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        onClick={() => versionConfirm.ask({ kind: 'rollback', version: v })}
                      >
                        回退到此版本
                      </Button>
                    </>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
        {nextCursor ? (
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            disabled={loadOlder.isPending}
            aria-busy={loadOlder.isPending}
            onClick={fetchOlder}
          >
            {loadOlder.isPending ? '加载中…' : '加载更早版本'}
          </Button>
        ) : null}
      </PageSection>
      <ActionConfirm
        state={versionConfirm}
        title={(a) => (a.kind === 'publish' ? '发布 Wiki 版本' : '回退 Wiki 版本')}
        description={(a) =>
          a.kind === 'publish'
            ? `将 v${a.version.version} 设为当前发布版本；当前版本与历史版本都保留。`
            : `将把 v${a.version.version} 的内容复制成新的当前版本；历史版本保留。来源失效时不会回退。`
        }
        confirmLabel={versionConfirm.target?.kind === 'publish' ? '发布' : '回退'}
        tone={versionConfirm.target?.kind === 'publish' ? 'default' : 'danger'}
      />
      {previewing ? (
        <Dialog
          open={previewDialog.open}
          onOpenChange={(next) => (next ? undefined : previewDialog.close())}
          onOpenChangeComplete={previewDialog.onOpenChangeComplete}
        >
          <DialogShell title={`预览 v${previewing.version}`} className="max-w-215 sm:max-w-215">
            <Markdown text={previewing.markdown} />
          </DialogShell>
        </Dialog>
      ) : null}
      {editing ? (
        <WikiMarkdownDialog
          baseId={baseId}
          pageId={pageId}
          expectedVersion={editing.versionId}
          markdown={editing.markdown}
          onClose={() => setEditing(null)}
          onReload={async () => {
            await detail.refetch({ throwOnError: true });
          }}
        />
      ) : null}
      {organizing ? (
        <WikiOrganizeDialog
          baseId={baseId}
          page={page}
          pages={pages}
          onClose={() => setOrganizing(false)}
        />
      ) : null}
      {diffPair ? (
        <WikiDiffDialog
          pageId={pageId}
          fromVersionId={diffPair.from}
          toVersionId={diffPair.to}
          onClose={() => setDiffPair(null)}
        />
      ) : null}
    </div>
  );
}

export function WikiTab({
  baseId,
  caps,
  pageId,
  onSelect,
}: {
  baseId: string;
  caps: WikiCaps;
  pageId: string | undefined;
  onSelect: (pageId: string) => void;
}) {
  const pages = Q.useKnowledgeWikiPages(baseId);
  Q.useDrainPages(pages);
  const [creating, setCreating] = useState(false);
  const [createdPage, setCreatedPage] = useState<string | null>(null);
  const [graphOpen, setGraphOpen] = useState(false);
  const [focusPageId, setFocusPageId] = useState<string | null>(null);
  const pageListRef = useRef<HTMLUListElement>(null);
  const graph = Q.useKnowledgeWikiGraph(baseId, graphOpen);

  useEffect(() => {
    if (creating || createdPage === null) return;
    setGraphOpen(false);
    onSelect(createdPage);
    setCreatedPage(null);
  }, [createdPage, creating, onSelect]);

  const pageItems = pages.data ?? [];
  useEffect(() => {
    if (focusPageId === null || pageItems.length === 0) return;
    const item = pageListRef.current?.querySelector<HTMLButtonElement>(
      `[data-page-id="${focusPageId}"]`,
    );
    if (!item) return;
    item.focus();
    setFocusPageId(null);
  }, [focusPageId, pageItems.length]);

  const sidebar = (
    <>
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
          {caps.content ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="新建 Wiki 页面"
              onClick={() => setCreating(true)}
            >
              <Plus />
            </Button>
          ) : null}
        </div>
      </div>
      <ListStateBoundary
        {...queryStateProps(pages)}
        loadingRows={3}
        isEmpty={pageItems.length === 0}
        empty={{
          scale: 'inline',
          icon: <BookOpen aria-hidden="true" />,
          title: '还没有 Wiki 页面',
        }}
      >
        <ul ref={pageListRef} className="flex flex-col">
          {wikiTreePages(pageItems).map(({ page, depth }) => (
            <li key={page.id}>
              <ButtonPrimitive
                data-page-id={page.id}
                aria-current={page.id === pageId ? 'true' : undefined}
                onClick={() => {
                  setGraphOpen(false);
                  onSelect(page.id);
                }}
                style={{ '--tree-indent': `${8 + depth * 12}px` } as CSSProperties}
                className={cn(
                  'flex w-full flex-col gap-0.5 rounded-item py-1.5 pr-2 pl-(--tree-indent) text-left text-sm transition-colors duration-150 ease-out-soft',
                  page.id === pageId
                    ? 'bg-selected font-medium text-selected-foreground'
                    : 'text-muted-foreground hover:bg-hover hover:text-fg',
                )}
              >
                <span className="truncate">{page.title}</span>
                <span className="truncate text-xs">{pageStatusLabel[page.status]}</span>
              </ButtonPrimitive>
            </li>
          ))}
        </ul>
      </ListStateBoundary>
      <CursorListFooter query={pages} autoDrain label="其余页面" className="justify-start" />
    </>
  );

  return (
    <>
      <SplitSidebarLayout sidebar={sidebar}>
        {graphOpen ? (
          graph.isPending ? (
            <LoadingState rows={4} />
          ) : graph.isError ? (
            <ErrorState
              title="图谱没有加载出来"
              error={graph.error}
              onRetry={() => void graph.refetch()}
            />
          ) : graph.data ? (
            <KnowledgeWikiGraph
              graph={graph.data}
              onSelectPage={(id) => {
                setGraphOpen(false);
                onSelect(id);
                setFocusPageId(id);
              }}
              onCreatePage={caps.content ? () => setCreating(true) : undefined}
            />
          ) : null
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
      </SplitSidebarLayout>
      {creating ? (
        <CreateWikiPageDialog
          baseId={baseId}
          pages={pageItems}
          initialParentId={null}
          onClose={() => setCreating(false)}
          onCreated={(p) => setCreatedPage(p.id)}
        />
      ) : null}
    </>
  );
}
