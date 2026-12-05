import type { KnowledgeJob } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ArrowLeft, EllipsisVertical } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import { FaqTab } from '../../../components/knowledge/knowledge-faq.js';
import { ImagesTab, KnowledgeOverview } from '../../../components/knowledge/knowledge-overview.js';
import { KnowledgeEvaluations, SearchTab } from '../../../components/knowledge/knowledge-search.js';
import {
  BaseInfoDialog,
  KnowledgeSettingsDialog,
} from '../../../components/knowledge/knowledge-settings.js';
import {
  focusOf,
  jobStatusLabel,
  jobStatusTone,
  jobTypeLabel,
  type KnowledgeCaps,
  MenuItems,
  QueryView,
  SimpleTable,
  toastMut,
} from '../../../components/knowledge/knowledge-shared.js';
import { WikiTab } from '../../../components/knowledge/knowledge-wiki.js';
import { Page, PageBody, PageHeader, PageNote, PageTopbar } from '../../../components/page.js';
import { ErrorState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button, buttonVariants } from '../../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import {
  Progress,
  ProgressIndicator,
  ProgressTrack,
  ProgressValue,
} from '../../../components/ui/progress.js';
import { TableCell, TableRow } from '../../../components/ui/table.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs.js';
import { can } from '../../../lib/access.js';
import { knowledgeTabs as tabs } from '../../../lib/detail-tabs.js';
import { formatDateTime, formatDuration, formatRelative } from '../../../lib/format.js';
import { knowledgeJobErrorText } from '../../../lib/knowledge-errors.js';
import {
  knowledgeShouldPoll,
  meQuery,
  useCancelKnowledgeJob,
  useKnowledgeBase,
  useKnowledgeJobs,
  useRetryKnowledgeJob,
} from '../../../lib/queries.js';
import type { knowledgeDetailSearchSchema } from '../../../routes/-search.js';
import { DocumentsTab } from './documents-tab.js';
import { SourcesTab } from './sources-tab.js';

type TabId = (typeof tabs)[number]['id'];
type DetailSearch = z.infer<typeof knowledgeDetailSearchSchema>;

export function KnowledgeDetailPage() {
  const { baseId } = useParams({ from: '/_shell/knowledge/$baseId' });
  const search = useSearch({ from: '/_shell/knowledge/$baseId' });
  const location = useLocation();
  const navigate = useNavigate();
  const base = useKnowledgeBase(baseId);
  const me = useQuery(meQuery);
  const tab: TabId = search.panel ?? 'documents';
  const caps: KnowledgeCaps = {
    content: can(me.data, 'knowledge.content.manage'),
    sources: can(me.data, 'knowledge.sources.manage'),
    execute: can(me.data, 'knowledge.execute'),
    publish: can(me.data, 'knowledge.publish'),
    update: can(me.data, 'knowledge.update'),
    import: can(me.data, 'knowledge.import'),
    export: can(me.data, 'knowledge.export'),
  };
  const canReadAgents = can(me.data, 'agents.read');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTrigger, setSettingsTrigger] = useState<HTMLElement | null>(null);
  const [editingOpen, setEditingOpen] = useState(false);
  const [editTrigger, setEditTrigger] = useState<HTMLElement | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (tab !== 'overview' || location.hash.replace(/^#/, '') !== 'knowledge-expert-usage') return;
    const el = document.getElementById('knowledge-expert-usage');
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: 'start' });
    void navigate({
      to: '/knowledge/$baseId',
      params: { baseId },
      search: { ...search, panel: 'overview' },
      hash: '',
      replace: true,
    });
  }, [tab, location.hash, baseId, navigate, search]);

  const go = (patch: Partial<DetailSearch>, replace = false, hash?: string) => {
    const next = Object.fromEntries(
      Object.entries({ ...search, ...patch }).filter(([, v]) => v !== undefined),
    ) as DetailSearch;
    return navigate({
      to: '/knowledge/$baseId',
      params: { baseId },
      search: next,
      replace,
      hash: hash ?? '',
    });
  };
  const openDoc = (document: string) =>
    go({ panel: 'documents', source: undefined, folder: undefined, document }, true);

  return (
    <Tabs
      key={baseId}
      value={tab}
      onValueChange={(next, details) => {
        details.cancel();
        if (next === tab) return;
        void go(
          {
            panel: next === 'documents' ? undefined : next,
            ...(next === 'jobs' ? {} : { document: undefined }),
            ...(tab === 'search' || next === 'search' ? { q: undefined } : {}),
          },
          true,
        );
      }}
      className="h-full min-h-0"
    >
      <Page>
        <PageTopbar>
          <PageHeader
            title={base.data?.name ?? '知识库'}
            className="min-w-0"
            leading={
              <Link
                to="/knowledge"
                aria-label="返回知识库列表"
                className={buttonVariants({ variant: 'outline', size: 'icon' })}
              >
                <ArrowLeft />
              </Link>
            }
            eyebrow={
              base.data ? (
                <StatusBadge tone={base.data.status === 'active' ? 'success' : 'outline'}>
                  {base.data.status === 'active' ? '启用' : '已停用'}
                </StatusBadge>
              ) : undefined
            }
            actions={
              base.data && (caps.update || canReadAgents) ? (
                <>
                  {caps.update && (
                    <Button
                      onClick={(e) => {
                        setEditTrigger(e.currentTarget);
                        setEditingOpen(true);
                      }}
                    >
                      编辑信息
                    </Button>
                  )}
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button ref={moreRef} variant="ghost" size="icon" aria-label="更多操作">
                          <EllipsisVertical aria-hidden="true" />
                        </Button>
                      }
                    />
                    <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                      <MenuItems
                        items={[
                          {
                            label: '使用此库的专家',
                            show: canReadAgents,
                            onSelect: () =>
                              void go(
                                {
                                  panel: 'overview',
                                  ...(tab === 'search' ? { q: undefined } : {}),
                                },
                                tab === 'overview',
                                'knowledge-expert-usage',
                              ),
                          },
                          {
                            label: '设置',
                            show: caps.update,
                            onSelect: () => {
                              setSettingsTrigger(moreRef.current);
                              setSettingsOpen(true);
                            },
                          },
                        ]}
                      />
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              ) : undefined
            }
          />
          {base.data && (
            <TabsList variant="line" bordered aria-label="知识库分区">
              {tabs.map((t) => (
                <TabsTrigger key={t.id} value={t.id}>
                  {t.label}
                </TabsTrigger>
              ))}
            </TabsList>
          )}
        </PageTopbar>
        <PageBody>
          <QueryView
            pending={base.isPending}
            error={base.isError && !base.data ? base.error : null}
            onRetry={() => void base.refetch()}
            rows={2}
          >
            {base.data && (
              <>
                {base.isError && (
                  <ErrorState
                    title="知识库信息没有刷新成功"
                    error={base.error}
                    onRetry={() => void base.refetch()}
                  />
                )}
                <TabsContent value="overview">
                  <KnowledgeOverview
                    base={base.data}
                    canCreate={can(me.data, 'knowledge.create')}
                    canUpload={caps.content}
                    canReadAgents={canReadAgents}
                    onOpenJobs={() => go({ panel: 'jobs', document: undefined })}
                    onOpenDocuments={() => go({ panel: 'documents' })}
                    onOpenSearch={() => go({ panel: 'search', q: undefined })}
                    onDuplicated={(id) =>
                      void navigate({
                        to: '/knowledge/$baseId',
                        params: { baseId: id },
                        search: {},
                      })
                    }
                  />
                </TabsContent>
                <TabsContent value="documents">
                  <DocumentsTab
                    baseId={baseId}
                    baseSlug={base.data.slug}
                    caps={caps}
                    asrEnabled={base.data.asrProfileId != null}
                    folderId={search.folder}
                    onFolderChange={(folder) => go({ folder }, true)}
                    documentId={search.document}
                    onDocumentChange={(document) => go({ document }, true)}
                    query={search.q ?? ''}
                    status={search.status ?? 'all'}
                    tag={search.tag ?? 'all'}
                    sort={search.sort}
                    onSearchChange={(p, r = true) => go(p, r)}
                    onViewJobs={(document) => go({ panel: 'jobs', document })}
                  />
                </TabsContent>
                <TabsContent value="images">
                  <ImagesTab baseId={baseId} onOpenDocument={openDoc} />
                </TabsContent>
                <TabsContent value="sources">
                  <SourcesTab
                    baseId={baseId}
                    caps={caps}
                    sourceId={search.source}
                    onSelectSource={(source) => go({ source })}
                    onOpenDocument={openDoc}
                  />
                </TabsContent>
                <TabsContent value="search">
                  <SearchTab
                    baseId={baseId}
                    canExecute={caps.execute}
                    state={search}
                    onChange={(p, r) => go(p, r)}
                  />
                </TabsContent>
                <TabsContent value="evaluations">
                  <KnowledgeEvaluations baseId={baseId} canExecute={caps.execute} />
                </TabsContent>
                <TabsContent value="faqs">
                  <FaqTab baseId={baseId} caps={caps} />
                </TabsContent>
                <TabsContent value="wiki">
                  <WikiTab
                    baseId={baseId}
                    caps={caps}
                    pageId={search.page}
                    onSelect={(page) => go({ page })}
                  />
                </TabsContent>
                <TabsContent value="jobs">
                  <JobsTab
                    baseId={baseId}
                    canExecute={caps.execute}
                    canUpload={caps.content}
                    documentId={search.document}
                    onClearDocument={() => go({ document: undefined }, true)}
                    onGoDocuments={() => go({ panel: undefined, document: undefined })}
                    onOpenDocument={openDoc}
                    onOpenSource={(source) => go({ panel: 'sources', source, document: undefined })}
                  />
                </TabsContent>
              </>
            )}
          </QueryView>
        </PageBody>
        {base.data && editingOpen && (
          <BaseInfoDialog
            base={base.data}
            finalFocus={focusOf(editTrigger)}
            onClose={() => setEditingOpen(false)}
          />
        )}
        {base.data && settingsOpen && (
          <KnowledgeSettingsDialog
            base={base.data}
            finalFocus={focusOf(settingsTrigger)}
            onClose={() => setSettingsOpen(false)}
          />
        )}
      </Page>
    </Tabs>
  );
}

const jobTarget = (j: KnowledgeJob) =>
  j.documentTitle ?? j.sourceName ?? j.documentId ?? j.sourceId ?? '整库';

function JobsTab({
  baseId,
  canExecute,
  canUpload,
  documentId,
  onClearDocument,
  onGoDocuments,
  onOpenDocument,
  onOpenSource,
}: {
  baseId: string;
  canExecute: boolean;
  canUpload: boolean;
  documentId: string | undefined;
  onClearDocument: () => void;
  onGoDocuments: () => void;
  onOpenDocument: (id: string) => void;
  onOpenSource: (id: string) => void;
}) {
  const jobs = useKnowledgeJobs(baseId, documentId ? { documentId } : {});
  const retry = useRetryKnowledgeJob(baseId);
  const cancel = useCancelKnowledgeJob(baseId);
  const busy = retry.isPending || cancel.isPending;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {documentId && (
        <PageNote
          title="只显示该文档的处理记录"
          action={
            <Button variant="outline" size="sm" onClick={onClearDocument}>
              查看全部处理记录
            </Button>
          }
        />
      )}
      <span role="status" className="text-xs text-muted-foreground">
        {jobs.isPending
          ? '加载中…'
          : jobs.isError && !jobs.data
            ? '数量不可用'
            : jobs.hasNextPage
              ? `已加载 ${jobs.data?.length ?? 0} 条处理记录`
              : `共 ${jobs.data?.length ?? 0} 条处理记录`}
      </span>
      {jobs.data?.some((j) => j.status === 'queued' || j.status === 'running') &&
        !knowledgeShouldPoll(jobs.data) && (
          <PageNote
            title="已停止自动刷新"
            description="任务已超过其类型的最长执行时间仍未结束，可能已经卡住；刷新查看状态，或取消后重试。"
            action={
              <Button variant="outline" size="sm" onClick={() => void jobs.refetch()}>
                刷新
              </Button>
            }
          />
        )}
      <QueryView
        pending={jobs.isPending}
        error={jobs.isError && !jobs.data ? jobs.error : null}
        onRetry={() => void jobs.refetch()}
        rows={4}
        empty={Boolean(jobs.data && !jobs.data.length)}
        emptyProps={
          documentId
            ? {
                variant: 'filter',
                scale: 'section',
                title: '该文档还没有处理记录',
                description:
                  '它可能尚未上传成功，或任务已被清理。重新上传文档后会生成新的处理记录。',
                activeFilters: [
                  { key: 'document', label: '文档', value: documentId, onRemove: onClearDocument },
                ],
                action: (
                  <Button variant="outline" size="sm" onClick={onClearDocument}>
                    查看全部处理记录
                  </Button>
                ),
                secondaryAction: canUpload ? (
                  <Button variant="outline" size="sm" onClick={onGoDocuments}>
                    重新上传文档
                  </Button>
                ) : undefined,
              }
            : {
                variant: 'stage',
                scale: 'section',
                specimen: 'runs',
                title: '还没有后台处理任务',
                description: '上传文档或同步来源后，处理任务会出现在这里。',
              }
        }
      >
        <SimpleTable
          label="知识库任务"
          className="min-w-5xl"
          headers={[
            { label: '类型', className: 'w-32' },
            { label: '对象', className: 'min-w-56' },
            { label: '状态', className: 'w-24' },
            { label: '步骤', className: 'min-w-60' },
            { label: '进度', className: 'w-28 text-end' },
            { label: '创建', className: 'w-32' },
            { label: '已运行', className: 'w-32' },
            { label: <span className="sr-only">操作</span>, className: 'w-28' },
          ]}
        >
          {(jobs.data ?? []).map((j) => {
            const active = j.status === 'queued' || j.status === 'running';
            const ms = j.startedAt ? Date.now() - new Date(j.startedAt).getTime() : null;
            const tid = j.documentId ?? j.sourceId ?? undefined;
            return (
              <TableRow key={j.id}>
                <TableCell className="text-sm">{jobTypeLabel[j.type]}</TableCell>
                <TableCell className="whitespace-normal">
                  {tid ? (
                    <Button
                      variant="link"
                      size="none"
                      title={tid}
                      onClick={() =>
                        j.documentId
                          ? onOpenDocument(j.documentId)
                          : j.sourceId && onOpenSource(j.sourceId)
                      }
                    >
                      <span className="min-w-0 whitespace-normal text-left break-words">
                        {jobTarget(j)}
                      </span>
                    </Button>
                  ) : (
                    <span className="block break-words text-sm text-fg">{jobTarget(j)}</span>
                  )}
                </TableCell>
                <TableCell>
                  <StatusBadge tone={jobStatusTone[j.status]}>
                    {jobStatusLabel[j.status]}
                  </StatusBadge>
                </TableCell>
                <TableCell className="whitespace-normal">
                  <span
                    className="block break-words text-sm text-muted-foreground"
                    title={j.error ?? j.step ?? ''}
                  >
                    {knowledgeJobErrorText(j.error) ?? j.step ?? '—'}
                  </span>
                </TableCell>
                <TableCell className="text-end">
                  <Progress
                    value={j.progress}
                    gap="md"
                    aria-label={`${jobTypeLabel[j.type]} ${jobTarget(j)} 进度`}
                    className="grid-cols-[minmax(0,1fr)_auto]"
                  >
                    <ProgressTrack className="col-span-1">
                      <ProgressIndicator />
                    </ProgressTrack>
                    <ProgressValue>{j.progress}%</ProgressValue>
                  </Progress>
                </TableCell>
                <TableCell
                  className="text-xs text-muted-foreground"
                  title={formatDateTime(j.createdAt)}
                >
                  {formatRelative(j.createdAt)}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {active && ms !== null ? `已运行 ${formatDuration(ms)}` : '—'}
                </TableCell>
                <TableCell>
                  {canExecute &&
                    (active ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => cancel.mutate(j.id, toastMut('已请求取消'))}
                      >
                        取消
                      </Button>
                    ) : j.status === 'failed' || j.status === 'cancelled' ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => retry.mutate(j.id, toastMut('已重新提交任务'))}
                      >
                        重试
                      </Button>
                    ) : null)}
                </TableCell>
              </TableRow>
            );
          })}
        </SimpleTable>
      </QueryView>
      <CursorListFooter
        query={jobs}
        label="处理记录"
        errorTitle="更多处理记录没有加载出来"
        className="justify-start"
      />
    </div>
  );
}
