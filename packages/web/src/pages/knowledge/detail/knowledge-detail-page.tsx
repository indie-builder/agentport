import type { KnowledgeJob } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ArrowLeft, EllipsisVertical } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import type { DataColumn } from '../../../components/data-table.js';
import { BaseInfoDialog } from '../../../components/knowledge/knowledge-base-dialogs.js';
import { KnowledgeEvaluations } from '../../../components/knowledge/knowledge-evaluations.js';
import { FaqTab } from '../../../components/knowledge/knowledge-faq.js';
import { ImagesTab } from '../../../components/knowledge/knowledge-images.js';
import { KnowledgeOverview } from '../../../components/knowledge/knowledge-overview.js';
import { SearchTab } from '../../../components/knowledge/knowledge-search.js';
import { KnowledgeSettingsDialog } from '../../../components/knowledge/knowledge-settings.js';
import {
  baseStatusMap,
  connectedEl,
  jobStatusMap,
  jobTypeLabel,
  type KnowledgeCaps,
  onToast,
  StalePollingNote,
} from '../../../components/knowledge/knowledge-shared.js';
import { WikiTab } from '../../../components/knowledge/wiki/wiki-tab.js';
import { DataView as ListDataView, MappedStatusBadge } from '../../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageNote, PageTopbar } from '../../../components/page.js';
import { ErrorState, LoadingState } from '../../../components/states.js';
import { Button, buttonVariants } from '../../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import {
  Progress,
  ProgressIndicator,
  ProgressTrack,
  ProgressValue,
} from '../../../components/ui/progress.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs.js';
import { can } from '../../../lib/access.js';
import { knowledgeTabs as tabs } from '../../../lib/detail-tabs.js';
import { formatDuration } from '../../../lib/format.js';
import { knowledgeJobErrorText } from '../../../lib/knowledge-errors.js';
import * as Q from '../../../lib/queries.js';
import { buildFilterChips, patchSearch } from '../../../lib/search.js';
import { col } from '../../../lib/table-columns.js';
import type { knowledgeDetailSearchSchema } from '../../../routes/-search.js';
import { DocumentsTab } from './documents-tab.js';
import { SourcesTab } from './sources-tab.js';

type DetailSearch = z.infer<typeof knowledgeDetailSearchSchema>;
const jobTargetLabel = (j: KnowledgeJob) =>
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
  onOpenDocument: (documentId: string) => void;
  onOpenSource: (sourceId: string) => void;
}) {
  const jobs = Q.useKnowledgeJobs(baseId, documentId === undefined ? {} : { documentId });
  const retry = Q.useRetryKnowledgeJob(baseId);
  const cancel = Q.useCancelKnowledgeJob(baseId);
  const rows = jobs.data ?? [];
  const busy = retry.isPending || cancel.isPending;

  const columns: DataColumn<KnowledgeJob>[] = [
    col.text('type', '类型', (j) => jobTypeLabel[j.type], { width: '128px' }),
    {
      id: 'target',
      header: '对象',
      width: 'minmax(224px,1fr)',
      sortValue: jobTargetLabel,
      cell: (j) => {
        const targetId = j.documentId ?? j.sourceId ?? undefined;
        const label = jobTargetLabel(j);
        return targetId ? (
          <Button
            variant="link"
            size="none"
            title={targetId}
            onClick={() =>
              j.documentId ? onOpenDocument(j.documentId) : onOpenSource(j.sourceId ?? '')
            }
          >
            <span className="min-w-0 whitespace-normal text-left break-words">{label}</span>
          </Button>
        ) : (
          <span className="block break-words text-sm text-fg">{label}</span>
        );
      },
    },
    col.status('status', '状态', (j) => j.status, jobStatusMap, { width: '96px' }),
    col.text('step', '步骤', (j) => knowledgeJobErrorText(j.error) ?? j.step, {
      width: 'minmax(240px,1fr)',
      muted: true,
    }),
    {
      id: 'progress',
      header: '进度',
      align: 'end',
      width: '112px',
      sortValue: (j) => j.progress,
      cell: (j) => (
        <Progress
          value={j.progress}
          gap="md"
          aria-label={`${jobTypeLabel[j.type]} ${jobTargetLabel(j)} 进度`}
          className="grid-cols-[minmax(0,1fr)_auto]"
        >
          <ProgressTrack className="col-span-1">
            <ProgressIndicator />
          </ProgressTrack>
          <ProgressValue>{j.progress}%</ProgressValue>
        </Progress>
      ),
    },
    col.date('createdAt', '创建', (j) => j.createdAt, { mode: 'relative', width: '128px' }),
    col.text(
      'running',
      '已运行',
      (j) =>
        (j.status === 'queued' || j.status === 'running') && j.startedAt
          ? `已运行 ${formatDuration(Date.now() - new Date(j.startedAt).getTime())}`
          : null,
      { width: '128px', muted: true, sortable: false },
    ),
    col.actions(
      (j) => {
        if (!canExecute) return null;
        if (j.status === 'queued' || j.status === 'running')
          return (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => cancel.mutate(j.id, onToast('已请求取消'))}
            >
              取消
            </Button>
          );
        if (j.status === 'failed' || j.status === 'cancelled')
          return (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => retry.mutate(j.id, onToast('已重新提交任务'))}
            >
              重试
            </Button>
          );
        return null;
      },
      { width: '112px' },
    ),
  ];

  const filteredEmpty = {
    title: '该文档还没有处理记录',
    description: '它可能尚未上传成功，或任务已被清理。重新上传文档后会生成新的处理记录。',
    action: (
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="outline" size="sm" onClick={onClearDocument}>
          查看全部处理记录
        </Button>
        {canUpload ? (
          <Button variant="outline" size="sm" onClick={onGoDocuments}>
            重新上传文档
          </Button>
        ) : null}
      </div>
    ),
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {documentId ? (
        <PageNote
          title="只显示该文档的处理记录"
          action={
            <Button variant="outline" size="sm" onClick={onClearDocument}>
              查看全部处理记录
            </Button>
          }
        />
      ) : null}
      <span role="status" className="text-xs text-muted-foreground">
        {jobs.isPending
          ? '加载中…'
          : jobs.isError && jobs.data === undefined
            ? '数量不可用'
            : jobs.hasNextPage
              ? `已加载 ${rows.length} 条处理记录`
              : `共 ${rows.length} 条处理记录`}
      </span>
      {rows.some((j) => j.status === 'queued' || j.status === 'running') &&
      !Q.knowledgeShouldPoll(rows) ? (
        <StalePollingNote
          description="任务已超过其类型的最长执行时间仍未结束，可能已经卡住；刷新查看状态，或取消后重试。"
          onRefresh={() => void jobs.refetch()}
        />
      ) : null}
      <ListDataView
        view="table"
        items={rows}
        itemKey={(j) => j.id}
        label="知识库任务"
        hideRowCount
        columns={columns}
        renderCard={() => null}
        isLoading={jobs.isPending}
        error={jobs.data === undefined ? jobs.error : undefined}
        onRetry={() => void jobs.refetch()}
        loadingRows={4}
        isEmpty={jobs.data !== undefined && rows.length === 0}
        isFiltered={Boolean(documentId)}
        activeFilters={buildFilterChips([
          documentId && {
            key: 'document',
            label: '文档',
            value: documentId,
            onRemove: onClearDocument,
          },
        ])}
        empty={{
          specimen: 'runs',
          title: '还没有后台处理任务',
          description: '上传文档或同步来源后，处理任务会出现在这里。',
        }}
        filteredEmpty={filteredEmpty}
        pagination={{
          query: jobs,
          label: '处理记录',
          errorTitle: '更多处理记录没有加载出来',
          className: 'justify-start',
        }}
      />
    </div>
  );
}

export function KnowledgeDetailPage() {
  const { baseId } = useParams({ from: '/_shell/knowledge/$baseId' });
  const search = useSearch({ from: '/_shell/knowledge/$baseId' });
  const location = useLocation();
  const navigate = useNavigate();
  const base = Q.useKnowledgeBase(baseId);
  const me = useQuery(Q.meQuery);
  const tab = search.panel ?? 'documents';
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
  const moreTrigger = useRef<HTMLButtonElement>(null);
  const [editingOpen, setEditingOpen] = useState(false);
  const [editTrigger, setEditTrigger] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (tab !== 'overview' || location.hash.replace(/^#/, '') !== 'knowledge-expert-usage') return;
    const target = document.getElementById('knowledge-expert-usage');
    if (!target) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: 'start' });
    void navigate({
      to: '/knowledge/$baseId',
      params: { baseId },
      search: { ...search, panel: 'overview' },
      hash: '',
      replace: true,
    });
  }, [tab, location.hash, baseId, navigate, search]);

  const go = (patch: Partial<DetailSearch>, replace = false, hash = '') =>
    navigate({
      to: '/knowledge/$baseId',
      params: { baseId },
      search: patchSearch(search, patch),
      replace,
      hash,
    });
  const openDoc = (document: string, replace = false) =>
    go({ panel: 'documents', source: undefined, folder: undefined, document }, replace);

  const panels = base.data
    ? ([
        [
          'overview',
          <KnowledgeOverview
            key="overview"
            base={base.data}
            canCreate={can(me.data, 'knowledge.create')}
            canUpload={caps.content}
            canReadAgents={canReadAgents}
            onOpenJobs={() => go({ panel: 'jobs', document: undefined })}
            onOpenDocuments={() => go({ panel: 'documents' })}
            onOpenSearch={() => go({ panel: 'search', q: undefined })}
            onDuplicated={(id) =>
              void navigate({ to: '/knowledge/$baseId', params: { baseId: id }, search: {} })
            }
          />,
        ],
        [
          'documents',
          <DocumentsTab
            key="documents"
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
            onSearchChange={(patch, replace = true) => go(patch, replace)}
            onViewJobs={(document) => go({ panel: 'jobs', document })}
          />,
        ],
        [
          'images',
          <ImagesTab key="images" baseId={baseId} onOpenDocument={(id) => openDoc(id, true)} />,
        ],
        [
          'sources',
          <SourcesTab
            key="sources"
            baseId={baseId}
            caps={caps}
            sourceId={search.source}
            onSelectSource={(source) => go({ source })}
            onOpenDocument={openDoc}
          />,
        ],
        [
          'search',
          <SearchTab
            key="search"
            baseId={baseId}
            canExecute={caps.execute}
            state={search}
            onChange={(patch, replace) => go(patch, replace)}
          />,
        ],
        [
          'evaluations',
          <KnowledgeEvaluations key="evaluations" baseId={baseId} canExecute={caps.execute} />,
        ],
        ['faqs', <FaqTab key="faqs" baseId={baseId} caps={caps} />],
        [
          'wiki',
          <WikiTab
            key="wiki"
            baseId={baseId}
            caps={caps}
            pageId={search.page}
            onSelect={(page) => go({ page })}
          />,
        ],
        [
          'jobs',
          <JobsTab
            key="jobs"
            baseId={baseId}
            canExecute={caps.execute}
            canUpload={caps.content}
            documentId={search.document}
            onClearDocument={() => go({ document: undefined }, true)}
            onGoDocuments={() => go({ panel: undefined, document: undefined })}
            onOpenDocument={openDoc}
            onOpenSource={(source) => go({ panel: 'sources', source, document: undefined })}
          />,
        ],
      ] as const)
    : [];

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
                <MappedStatusBadge value={base.data.status} map={baseStatusMap} />
              ) : undefined
            }
            actions={
              base.data && (caps.update || canReadAgents) ? (
                <>
                  {caps.update ? (
                    <Button
                      onClick={(e) => {
                        setEditTrigger(e.currentTarget);
                        setEditingOpen(true);
                      }}
                    >
                      编辑信息
                    </Button>
                  ) : null}
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button ref={moreTrigger} variant="ghost" size="icon" aria-label="更多操作">
                          <EllipsisVertical aria-hidden="true" />
                        </Button>
                      }
                    />
                    <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                      <DropdownMenuGroup>
                        {canReadAgents ? (
                          <DropdownMenuItem
                            onSelect={() =>
                              go(
                                {
                                  panel: 'overview',
                                  ...(tab === 'search' ? { q: undefined } : {}),
                                },
                                tab === 'overview',
                                'knowledge-expert-usage',
                              )
                            }
                          >
                            使用此库的专家
                          </DropdownMenuItem>
                        ) : null}
                        {caps.update ? (
                          <DropdownMenuItem
                            onSelect={() => {
                              setSettingsTrigger(moreTrigger.current);
                              setSettingsOpen(true);
                            }}
                          >
                            设置
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenuGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              ) : undefined
            }
            className="min-w-0"
          />
          {base.data !== undefined ? (
            <TabsList variant="line" bordered aria-label="知识库分区">
              {tabs.map((item) => (
                <TabsTrigger key={item.id} value={item.id}>
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>
          ) : null}
        </PageTopbar>
        <PageBody>
          {base.isPending ? <LoadingState rows={2} /> : null}
          {base.isError && base.data === undefined ? (
            <ErrorState error={base.error} onRetry={() => void base.refetch()} />
          ) : null}
          {base.data !== undefined ? (
            <>
              {base.isError ? (
                <ErrorState
                  title="知识库信息没有刷新成功"
                  error={base.error}
                  onRetry={() => void base.refetch()}
                />
              ) : null}
              {panels.map(([k, node]) => (
                <TabsContent key={k} value={k}>
                  {node}
                </TabsContent>
              ))}
            </>
          ) : null}
        </PageBody>
        {base.data && editingOpen ? (
          <BaseInfoDialog
            base={base.data}
            finalFocus={() => connectedEl(editTrigger)}
            onClose={() => setEditingOpen(false)}
          />
        ) : null}
        {base.data && settingsOpen ? (
          <KnowledgeSettingsDialog
            base={base.data}
            finalFocus={() => connectedEl(settingsTrigger)}
            onClose={() => setSettingsOpen(false)}
          />
        ) : null}
      </Page>
    </Tabs>
  );
}
