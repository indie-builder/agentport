import type { KnowledgeJob } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ArrowLeft, Clock, EllipsisVertical, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import { col, DataTable } from '../../../components/data-table.js';
import { InspectorSheet } from '../../../components/inspector-sheet.js';
import {
  jobStatusLabel,
  jobStatusTone,
  jobTypeLabel,
  type KnowledgeCaps,
  toastMut,
} from '../../../components/knowledge/knowledge-common.js';
import { FaqTab } from '../../../components/knowledge/knowledge-faq.js';
import { KnowledgeMembersDialog } from '../../../components/knowledge/knowledge-members-dialog.js';
import { ImagesTab, KnowledgeOverview } from '../../../components/knowledge/knowledge-overview.js';
import { KnowledgeEvaluations, SearchTab } from '../../../components/knowledge/knowledge-search.js';
import { BaseInfoDialog, KnowledgeSettingsDialog } from '../../../components/knowledge/knowledge-settings.js';
import { WikiTab } from '../../../components/knowledge/knowledge-wiki.js';
import { ProcessingTimeline } from '../../../components/knowledge/processing-timeline.js';
import { Page, PageBody, PageHeader, PageNote, PageTopbar } from '../../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button, buttonVariants } from '../../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import { Progress, ProgressIndicator, ProgressTrack, ProgressValue } from '../../../components/ui/progress.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs.js';
import { can } from '../../../lib/access.js';
import { knowledgeTabs as tabs } from '../../../lib/detail-tabs.js';
import { useTriggerFocus } from '../../../lib/dialog-guard.js';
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
type DetailSearch = ReturnType<(typeof knowledgeDetailSearchSchema)['parse']>;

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
  const canReadGrants = can(me.data, 'governance.read');
  const canManageGrants = can(me.data, 'governance.manage');
  const [modal, setModal] = useState<'edit' | 'settings' | 'members' | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const modalFocus = useTriggerFocus(moreRef);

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

  const go = (patch: Partial<DetailSearch>, replace = false, hash = '') => {
    const next = Object.fromEntries(
      Object.entries({ ...search, ...patch }).filter(([, v]) => v !== undefined),
    ) as DetailSearch;
    return navigate({ to: '/knowledge/$baseId', params: { baseId }, search: next, replace, hash });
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
              base.data && (caps.update || canReadAgents || canReadGrants) ? (
                <>
                  {canReadGrants && (
                    <Button
                      variant="outline"
                      onClick={(e) => {
                        modalFocus.capture(e.currentTarget);
                        setModal('members');
                      }}
                    >
                      <Users data-icon="inline-start" aria-hidden="true" /> 共享权限
                    </Button>
                  )}
                  {caps.update && (
                    <Button
                      onClick={(e) => {
                        modalFocus.capture(e.currentTarget);
                        setModal('edit');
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
                      {canReadAgents && (
                        <DropdownMenuItem
                          onSelect={() =>
                            void go(
                              { panel: 'overview', ...(tab === 'search' ? { q: undefined } : {}) },
                              tab === 'overview',
                              'knowledge-expert-usage',
                            )
                          }
                        >
                          使用此库的专家
                        </DropdownMenuItem>
                      )}
                      {caps.update && (
                        <DropdownMenuItem
                          onSelect={() => {
                            modalFocus.capture(moreRef.current);
                            setModal('settings');
                          }}
                        >
                          设置
                        </DropdownMenuItem>
                      )}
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
          {base.isPending ? (
            <LoadingState rows={2} />
          ) : base.isError && !base.data ? (
            <ErrorState error={base.error} onRetry={() => void base.refetch()} />
          ) : base.data ? (
            <>
              {base.isError && (
                <ErrorState title="知识库信息没有刷新成功" error={base.error} onRetry={() => void base.refetch()} />
              )}
              <TabsContent value="overview">
                <KnowledgeOverview
                  base={base.data}
                  canCreate={can(me.data, 'knowledge.create')}
                  canUpload={caps.content}
                  canReadAgents={canReadAgents}
                  canExecute={caps.execute}
                  canUpdate={caps.update}
                  onOpenJobs={() => go({ panel: 'jobs', document: undefined })}
                  onOpenDocuments={() => go({ panel: 'documents' })}
                  onOpenSearch={() => go({ panel: 'search', q: undefined })}
                  onSearchQuestion={(q) => void go({ panel: 'search', q })}
                  onDuplicated={(id) => void navigate({ to: '/knowledge/$baseId', params: { baseId: id }, search: {} })}
                />
              </TabsContent>
              <TabsContent value="documents">
                <DocumentsTab
                  baseId={baseId}
                  baseName={base.data.name}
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
                <ImagesTab
                  baseId={baseId}
                  base={base.data}
                  canManage={caps.content}
                  canExecute={caps.execute}
                  onOpenDocument={openDoc}
                />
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
                  base={base.data}
                  canExecute={caps.execute}
                  canUpdate={caps.update}
                  state={search}
                  onChange={(p, r) => go(p, r)}
                  onOpenDocument={openDoc}
                  onOpenEvaluations={() => void go({ panel: 'evaluations', q: undefined }, true)}
                />
              </TabsContent>
              <TabsContent value="evaluations">
                <KnowledgeEvaluations baseId={baseId} canExecute={caps.execute} />
              </TabsContent>
              <TabsContent value="faqs">
                <FaqTab baseId={baseId} caps={caps} />
              </TabsContent>
              <TabsContent value="wiki">
                <WikiTab baseId={baseId} caps={caps} pageId={search.page} onSelect={(page) => go({ page })} />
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
          ) : null}
        </PageBody>
        {base.data && modal === 'edit' && (
          <BaseInfoDialog base={base.data} finalFocus={modalFocus.finalFocus} onClose={() => setModal(null)} />
        )}
        {base.data && modal === 'settings' && (
          <KnowledgeSettingsDialog base={base.data} finalFocus={modalFocus.finalFocus} onClose={() => setModal(null)} />
        )}
        {base.data && modal === 'members' && (
          <KnowledgeMembersDialog
            baseId={base.data.id}
            baseName={base.data.name}
            canManage={canManageGrants}
            finalFocus={modalFocus.finalFocus}
            onClose={() => setModal(null)}
          />
        )}
      </Page>
    </Tabs>
  );
}

const jobTarget = (j: KnowledgeJob) => j.documentTitle ?? j.sourceName ?? j.documentId ?? j.sourceId ?? '整库';

function JobsTab(p: {
  baseId: string;
  canExecute: boolean;
  canUpload: boolean;
  documentId: string | undefined;
  onClearDocument: () => void;
  onGoDocuments: () => void;
  onOpenDocument: (id: string) => void;
  onOpenSource: (id: string) => void;
}) {
  const jobs = useKnowledgeJobs(p.baseId, p.documentId ? { documentId: p.documentId } : {});
  const retry = useRetryKnowledgeJob(p.baseId);
  const cancel = useCancelKnowledgeJob(p.baseId);
  const busy = retry.isPending || cancel.isPending;
  const rows = jobs.data ?? [];
  const isActive = (j: KnowledgeJob) => j.status === 'queued' || j.status === 'running';
  const hasActive = rows.some((j) => isActive(j) && j.startedAt);
  const [tickNow, setTickNow] = useState(0);
  const [inspectedJobId, setInspectedJobId] = useState<string | null>(null);
  const jobFocus = useTriggerFocus();
  useEffect(() => {
    if (!hasActive) return;
    const id = window.setInterval(() => setTickNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasActive]);
  const elapsedNow = Math.max(tickNow, jobs.dataUpdatedAt);
  const inspectedJob = inspectedJobId ? (rows.find((j) => j.id === inspectedJobId) ?? null) : null;

  const columns = [
    col<KnowledgeJob>('type', '类型', (j) => jobTypeLabel[j.type], { width: '120px' }),
    col<KnowledgeJob>(
      'target',
      '对象',
      (j) => {
        const tid = j.documentId ?? j.sourceId;
        return tid ? (
          <Button
            variant="link"
            size="none"
            title={tid}
            onClick={() => (j.documentId ? p.onOpenDocument(j.documentId) : j.sourceId && p.onOpenSource(j.sourceId))}
          >
            <span className="min-w-0 whitespace-normal text-left break-words">{jobTarget(j)}</span>
          </Button>
        ) : (
          <span className="block break-words text-sm text-fg">{jobTarget(j)}</span>
        );
      },
      { width: 'minmax(180px,1fr)' },
    ),
    col<KnowledgeJob>(
      'status',
      '状态',
      (j) => <StatusBadge tone={jobStatusTone[j.status]}>{jobStatusLabel[j.status]}</StatusBadge>,
      { width: '96px' },
    ),
    col<KnowledgeJob>(
      'step',
      '步骤',
      (j) => (
        <span className="block break-words text-sm text-muted-foreground" title={j.error ?? j.step ?? ''}>
          {knowledgeJobErrorText(j.error) ?? j.step ?? '—'}
        </span>
      ),
      { width: 'minmax(200px,1fr)' },
    ),
    col<KnowledgeJob>(
      'progress',
      '进度',
      (j) => (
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
      ),
      { width: '112px', align: 'end' },
    ),
    col<KnowledgeJob>(
      'created',
      '创建',
      (j) => (
        <span className="text-xs text-muted-foreground" title={formatDateTime(j.createdAt)}>
          {formatRelative(j.createdAt)}
        </span>
      ),
      { width: '110px' },
    ),
    col<KnowledgeJob>(
      'elapsed',
      '已运行',
      (j) => (
        <span className="text-xs text-muted-foreground">
          {isActive(j) && j.startedAt
            ? `已运行 ${formatDuration(Math.max(0, elapsedNow - new Date(j.startedAt).getTime()))}`
            : '—'}
        </span>
      ),
      { width: '110px' },
    ),
    col<KnowledgeJob>(
      'actions',
      '操作',
      (j) => (
        <div className="flex items-center justify-end gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={(e) => {
              e.stopPropagation();
              jobFocus.capture(e.currentTarget);
              setInspectedJobId(j.id);
            }}
          >
            <Clock data-icon="inline-start" aria-hidden="true" />
            {j.spans.length > 0 ? `耗时 (${j.spans.length})` : '详情'}
          </Button>
          {p.canExecute && isActive(j) && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation();
                cancel.mutate(j.id, toastMut('已请求取消'));
              }}
            >
              取消
            </Button>
          )}
          {p.canExecute && (j.status === 'failed' || j.status === 'cancelled') && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation();
                retry.mutate(j.id, toastMut('已重新提交任务'));
              }}
            >
              重试
            </Button>
          )}
        </div>
      ),
      { width: '160px', align: 'end' },
    ),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {p.documentId && (
        <PageNote
          title="只显示该文档的处理记录"
          action={
            <Button variant="outline" size="sm" onClick={p.onClearDocument}>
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
            : `${jobs.hasNextPage ? '已加载' : '共'} ${rows.length} 条处理记录`}
      </span>
      {rows.some(isActive) && !knowledgeShouldPoll(rows) && (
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
      {jobs.isPending ? (
        <LoadingState rows={4} />
      ) : jobs.isError && !jobs.data ? (
        <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />
      ) : !rows.length ? (
        p.documentId ? (
          <EmptyState
            variant="filter"
            scale="section"
            title="该文档还没有处理记录"
            description="它可能尚未上传成功，或任务已被清理。重新上传文档后会生成新的处理记录。"
            activeFilters={[{ key: 'document', label: '文档', value: p.documentId, onRemove: p.onClearDocument }]}
            action={
              <Button variant="outline" size="sm" onClick={p.onClearDocument}>
                查看全部处理记录
              </Button>
            }
            secondaryAction={
              p.canUpload ? (
                <Button variant="outline" size="sm" onClick={p.onGoDocuments}>
                  重新上传文档
                </Button>
              ) : undefined
            }
          />
        ) : (
          <EmptyState
            variant="stage"
            scale="section"
            specimen="runs"
            title="还没有后台处理任务"
            description="上传文档或同步来源后，处理任务会出现在这里。"
          />
        )
      ) : (
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(j) => j.id}
          label="知识库任务"
          hideRowCount
          onRowClick={(j, el) => {
            jobFocus.capture(el);
            setInspectedJobId(j.id);
          }}
        />
      )}
      <CursorListFooter query={jobs} label="处理记录" errorTitle="更多处理记录没有加载出来" className="justify-start" />
      <InspectorSheet
        open={inspectedJob !== null}
        onOpenChange={(open) => {
          if (!open) setInspectedJobId(null);
        }}
        title={inspectedJob ? `${jobTypeLabel[inspectedJob.type]} · ${jobTarget(inspectedJob)}` : '任务详情'}
        eyebrow={
          inspectedJob ? (
            <StatusBadge tone={jobStatusTone[inspectedJob.status]}>{jobStatusLabel[inspectedJob.status]}</StatusBadge>
          ) : undefined
        }
        description={
          inspectedJob
            ? `创建于 ${formatDateTime(inspectedJob.createdAt)} · 尝试 ${inspectedJob.attempts} 次 · 进度 ${inspectedJob.progress}%`
            : undefined
        }
        size="lg"
        finalFocus={jobFocus.finalFocus}
      >
        {inspectedJob && (
          <div className="flex min-w-0 flex-col gap-4">
            {inspectedJob.step && (
              <div className="flex flex-col gap-0.5 text-xs">
                <span className="text-muted-foreground">当前步骤</span>
                <span className="text-sm text-fg">{inspectedJob.step}</span>
              </div>
            )}
            {inspectedJob.error && (
              <div
                role="alert"
                className="rounded-item border border-line bg-danger-soft/50 px-3 py-2 text-xs text-danger"
              >
                {knowledgeJobErrorText(inspectedJob.error) ?? inspectedJob.error}
              </div>
            )}
            <div className="flex flex-col gap-2">
              <h3 className="text-sm font-medium text-fg">阶段耗时时间线</h3>
              <ProcessingTimeline spans={inspectedJob.spans} />
            </div>
          </div>
        )}
      </InspectorSheet>
    </div>
  );
}
