import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  Activity,
  Bot,
  Download,
  ListChecks,
  RefreshCw,
  Server,
  Settings2,
  Sparkles,
} from 'lucide-react';
import { lazy, Suspense, useMemo, useRef, useState } from 'react';
import { AttentionPanel } from '../components/attention-panel.js';
import { type DataColumn, DataTable } from '../components/data-table.js';
import { FilterSelect } from '../components/filter-select.js';
import { ListStateBoundary, MappedStatusBadge } from '../components/list-scaffold.js';
import { MetricCard, MetricGrid } from '../components/metric-card.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../components/motion-collapsible.js';
import {
  Page,
  PageBody,
  PageHeader,
  PageNote,
  PageSection,
  PageToolbar,
  PageTopbar,
} from '../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../components/states.js';
import { Button, buttonVariants } from '../components/ui/button.js';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card.js';
import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaScrollbar,
  ScrollAreaThumb,
  ScrollAreaViewport,
} from '../components/ui/scroll-area.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../components/ui/table.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.js';
import { can } from '../lib/access.js';
import { errorMessage, type OverviewAgentRow } from '../lib/api.js';
import { downloadBlob } from '../lib/browser-files.js';
import { toCsv } from '../lib/csv.js';
import { formatCost, formatDuration, formatPercent, formatTokens, shortId } from '../lib/format.js';
import { judgeQueue } from '../lib/health.js';
import {
  healthLiveQuery,
  healthMetricsQuery,
  healthReadyQuery,
  meQuery,
  useOverview,
  useOverviewTimeseries,
} from '../lib/queries.js';
import { col } from '../lib/table-columns.js';
import { HealthSection } from './operations/health-section.js';
import {
  OBSERVABILITY_WINDOW_OPTIONS,
  ObservabilitySection,
  type ObservabilityTab,
  type ObservabilityWindowMinutes,
} from './operations/observability-section.js';
import { RetentionSheet } from './operations/retention-sheet.js';

const SECTIONS = [
  { value: 'overview', label: '总览' },
  { value: 'observability', label: 'SLO 与队列' },
  { value: 'health', label: '系统健康' },
] as const;

type OperationsSection = (typeof SECTIONS)[number]['value'];

const AGENT_ENABLED_MAP = {
  on: { label: '已启用', tone: 'success' },
  off: { label: '已停用', tone: 'default' },
} as const;

const numCol = (
  id: string,
  header: string,
  width: string,
  get: (row: OverviewAgentRow) => number | null,
  cell?: (row: OverviewAgentRow) => string,
  hiddenByDefault?: boolean,
): DataColumn<OverviewAgentRow> => ({
  id,
  header,
  numeric: true,
  width,
  sortValue: get,
  cell: cell ?? get,
  ...(hiddenByDefault ? { hiddenByDefault: true } : {}),
});

function toUsageCsv(agents: OverviewAgentRow[]) {
  const sum = (f: (a: OverviewAgentRow) => number) => agents.reduce((s, a) => s + f(a), 0);
  const rows = agents.map((a) => [
    a.name,
    a.slug,
    a.runCount,
    `${(a.errorRate * 100).toFixed(1)}%`,
    a.totalCost,
    a.totalTokens,
    a.latencyP50 ?? '',
    a.latencyP99 ?? '',
    a.lastRunStartTime ?? '',
    a.enabled ? '是' : '否',
  ]);
  if (agents.length > 0) {
    rows.push([
      '合计',
      '',
      sum((a) => a.runCount),
      '',
      Number(sum((a) => a.totalCost).toFixed(4)),
      sum((a) => a.totalTokens),
      '',
      '',
      '',
      '',
    ]);
  }
  return toCsv(
    [
      '专家',
      '标识',
      '运行数',
      '错误率',
      '成本(USD)',
      'Token',
      'P50延迟(ms)',
      'P99延迟(ms)',
      '最近运行',
      '启用',
    ],
    rows,
  );
}

const buildAgentColumns = (canReadAgents: boolean): DataColumn<OverviewAgentRow>[] => [
  {
    id: 'name',
    header: '专家',
    locked: true,
    width: 'minmax(160px,1.4fr)',
    sortValue: (r) => r.name,
    cell: (row) => {
      const cls = 'flex min-w-0 flex-wrap items-center gap-2 font-medium text-fg';
      const inner = (
        <>
          <span className="min-w-0 [overflow-wrap:anywhere]">{row.name}</span>
          <MappedStatusBadge value={row.enabled ? 'on' : 'off'} map={AGENT_ENABLED_MAP} />
        </>
      );
      return canReadAgents ? (
        <Link
          to="/agents/$agentId"
          params={{ agentId: row.agentId }}
          className={`${cls} hover:underline hover:underline-offset-4`}
          onClick={(e) => e.stopPropagation()}
        >
          {inner}
        </Link>
      ) : (
        <span className={cls}>{inner}</span>
      );
    },
  },
  col.date('lastRunStartTime', '最近运行', (r) => r.lastRunStartTime, {
    width: '110px',
    mode: 'relative',
  }),
  numCol('runCount', '运行次数', '90px', (r) => r.runCount),
  numCol(
    'totalCost',
    '总成本',
    '90px',
    (r) => r.totalCost,
    (r) => formatCost(r.totalCost),
  ),
  {
    id: 'errorRate',
    header: '错误率',
    numeric: true,
    width: '80px',
    hiddenByDefault: true,
    sortValue: (r) => r.errorRate,
    cell: (r) =>
      r.runCount === 0 ? (
        <span className="text-muted-foreground">—</span>
      ) : (
        <span className={r.errorRate > 0 ? 'text-danger' : undefined}>
          {formatPercent(r.errorRate)}
        </span>
      ),
  },
  ...(
    [
      ['latencyP50', 'P50', '78px', 'latencyP50', formatDuration],
      ['latencyP99', 'P99', '78px', 'latencyP99', formatDuration],
      ['totalTokens', 'Tokens', '86px', 'totalTokens', formatTokens],
    ] as const
  ).map(([id, header, width, key, fmt]) =>
    numCol(
      id,
      header,
      width,
      (r) => r[key],
      (r) => fmt(r[key]),
      true,
    ),
  ),
  col.date('createdAt', '创建时间', (r) => r.createdAt, {
    width: '100px',
    hiddenByDefault: true,
    mode: 'relative',
  }),
  col.mono('agentId', '专家 ID', (r) => r.agentId, {
    width: '120px',
    hiddenByDefault: true,
    sortable: false,
    format: shortId,
  }),
];

function HealthLine() {
  const { data, isPending, isError, isFetching, refetch } = useQuery(healthMetricsQuery);
  const link = (
    <Link
      to="/operations"
      search={{ section: 'health' }}
      className="text-muted-foreground underline-offset-2 hover:text-fg hover:underline"
    >
      查看健康
    </Link>
  );
  const retry = (
    <Button variant="plain" size="none" disabled={isFetching} onClick={() => void refetch()}>
      <span className="font-normal text-muted-foreground underline-offset-2 group-hover/button:text-fg group-hover/button:underline">
        重试
      </span>
    </Button>
  );
  const queue = data ? judgeQueue(data.queue) : null;
  const redisIssue = data?.redis === null;
  const queueIssue = Boolean(queue && queue.condition !== 'ok' && queue.condition !== 'failed');
  if (data && !queueIssue && !redisIssue && !isError) return null;
  return (
    <div
      className={`flex flex-wrap items-center gap-x-5 gap-y-1 text-xs ${data ? 'text-warning' : 'text-muted-foreground'}`}
    >
      {!data ? <span>{isPending ? '健康指标加载中…' : '健康指标不可用'}</span> : null}
      {queueIssue && queue ? <span>{queue.message}</span> : null}
      {redisIssue ? <span>Redis 指标不可用</span> : null}
      {data && isError ? <span>健康指标刷新失败，显示上次结果</span> : null}
      {(!data && !isPending) || (data && isError) ? retry : null}
      {link}
    </div>
  );
}

const RunTrendChart = lazy(() =>
  import('./overview-trend-chart.js').then((module) => ({ default: module.RunTrendChart })),
);

function RunTrendCard({ days, enabled = true }: { days: number; enabled?: boolean }) {
  const { data, isPending, isError, error, refetch } = useOverviewTimeseries(days, enabled);
  const [open, setOpen] = useState(false);
  const points = data ?? [];
  const hasRuns = points.some((p) => p.runs > 0);

  return (
    <Card hover="static" className="min-w-0">
      <CardHeader>
        <CardTitle>运行趋势</CardTitle>
      </CardHeader>
      <CardContent className="min-w-0">
        {isError && data === undefined ? (
          <ErrorState error={error} onRetry={() => void refetch()} />
        ) : isPending ? (
          <LoadingState rows={4} />
        ) : (
          <>
            {isError ? (
              <PageNote
                tone="danger"
                title="刷新失败，保留上次趋势"
                description={errorMessage(error)}
                action={
                  <Button variant="outline" size="sm" onClick={() => void refetch()}>
                    重试
                  </Button>
                }
              />
            ) : null}
            {hasRuns ? (
              <div className="flex min-w-0 flex-col gap-2">
                <div aria-hidden="true" className="min-w-0 overflow-hidden">
                  <Suspense fallback={<div className="h-56 w-full" />}>
                    <RunTrendChart points={points} />
                  </Suspense>
                </div>
                <Collapsible open={open} onOpenChange={setOpen}>
                  <CollapsibleTrigger className="self-start" render={<Button variant="muted" />}>
                    {open ? '收起趋势数据' : '查看趋势数据'}
                  </CollapsibleTrigger>
                  <CollapsibleContent animated className="pt-2">
                    <ScrollArea className="max-h-64 min-w-0">
                      <ScrollAreaViewport
                        role="region"
                        aria-label="趋势数据"
                        tabIndex={0}
                        className="max-h-64 overscroll-contain"
                      >
                        <ScrollAreaContent>
                          <Table>
                            <caption className="sr-only">最近 {days} 天运行趋势明细</caption>
                            <TableHeader>
                              <TableRow>
                                <TableHead className="text-xs text-muted-foreground">
                                  日期
                                </TableHead>
                                {['运行', '失败', '成本', 'Tokens'].map((h) => (
                                  <TableHead
                                    key={h}
                                    className="text-right text-xs text-muted-foreground"
                                  >
                                    {h}
                                  </TableHead>
                                ))}
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {points.map((point) => (
                                <TableRow key={point.date} hover="none">
                                  <TableHead
                                    scope="row"
                                    className="h-auto text-xs font-normal text-muted-foreground"
                                  >
                                    {point.date}
                                  </TableHead>
                                  <TableCell className="text-right font-mono tabular-nums">
                                    {point.runs}
                                  </TableCell>
                                  <TableCell className="text-right font-mono tabular-nums">
                                    {point.failed}
                                  </TableCell>
                                  <TableCell className="text-right font-mono tabular-nums">
                                    {formatCost(point.costUsd)}
                                  </TableCell>
                                  <TableCell className="text-right font-mono tabular-nums">
                                    {formatTokens(point.tokens)}
                                  </TableCell>
                                </TableRow>
                              ))}
                            </TableBody>
                          </Table>
                        </ScrollAreaContent>
                      </ScrollAreaViewport>
                      <ScrollAreaScrollbar orientation="vertical">
                        <ScrollAreaThumb />
                      </ScrollAreaScrollbar>
                    </ScrollArea>
                  </CollapsibleContent>
                </Collapsible>
              </div>
            ) : (
              <EmptyState
                variant="idle"
                scale="section"
                specimen="trend"
                title={`发起对话后生成 ${days} 日趋势`}
                description="运行记录会自动按日汇总耗时、失败与成本。"
              />
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function OverviewPage() {
  const navigate = useNavigate({ from: '/operations' });
  const queryClient = useQueryClient();
  const search = useSearch({ from: '/_shell/operations' });
  const section: OperationsSection = search.section ?? 'overview';
  const obsTab: ObservabilityTab = search.obsTab ?? 'slo';
  const windowMinutes: ObservabilityWindowMinutes = search.windowMinutes ?? 60;
  const me = useQuery(meQuery);
  const canReadOverview = can(me.data, 'overview.read');
  const canReadServers = can(me.data, 'servers.read');
  const canReadRuns = can(me.data, 'runs.read');
  const canReadAgents = can(me.data, 'agents.read');
  const canManage = can(me.data, 'operations.manage');
  const agentColumns = useMemo(() => buildAgentColumns(canReadAgents), [canReadAgents]);
  const overview = useOverview(section === 'overview' && canReadOverview);
  const data = canReadOverview ? (overview.data ?? null) : null;

  const [retentionOpen, setRetentionOpen] = useState(false);
  const retentionButtonRef = useRef<HTMLButtonElement>(null);
  const [sloOpen, setSloOpen] = useState(false);
  const sloButtonRef = useRef<HTMLButtonElement>(null);
  const [smokeOpen, setSmokeOpen] = useState(false);
  const [smokeRunTrigger, setSmokeRunTrigger] = useState(0);
  const smokeButtonRef = useRef<HTMLButtonElement>(null);

  const healthFetching =
    useIsFetching({
      predicate: (q) =>
        ['health-live', 'health-ready', 'health-metrics'].includes(String(q.queryKey[0])),
    }) > 0;

  const error = canReadOverview && overview.isError ? overview.error : null;
  const loading = canReadOverview && overview.isPending && !error;
  const empty =
    canReadOverview &&
    !loading &&
    !error &&
    data !== null &&
    data.counts.servers + data.counts.agents + data.counts.runs + data.counts.running === 0 &&
    data.agents.length === 0;

  const days = data?.window.days ?? 7;
  const headerDescription =
    section === 'overview'
      ? data && !empty
        ? `最近 ${days} 天`
        : undefined
      : section === 'health'
        ? '运行指标每 10 秒自动刷新'
        : undefined;

  const patchOpSearch = (patch: Partial<typeof search>) =>
    void navigate({ to: '/operations', search: (prev) => ({ ...prev, ...patch }), replace: true });

  const headerActions =
    section === 'overview' ? (
      <Button ref={retentionButtonRef} variant="outline" onClick={() => setRetentionOpen(true)}>
        数据保留
      </Button>
    ) : section === 'observability' ? (
      <>
        <FilterSelect
          value={String(windowMinutes)}
          onValueChange={(next) =>
            patchOpSearch({ windowMinutes: Number(next) as ObservabilityWindowMinutes })
          }
          options={OBSERVABILITY_WINDOW_OPTIONS}
          label="看板统计窗口"
          className="w-28"
        />
        {canManage ? (
          <Button ref={sloButtonRef} onClick={() => setSloOpen(true)}>
            <Settings2 data-icon="inline-start" aria-hidden="true" /> SLO 设置
          </Button>
        ) : null}
      </>
    ) : (
      <>
        <Button
          ref={smokeButtonRef}
          variant="outline"
          onClick={() => {
            setSmokeOpen(true);
            setSmokeRunTrigger((c) => c + 1);
          }}
        >
          <ListChecks data-icon="inline-start" aria-hidden="true" /> 运行冒烟检查
        </Button>
        <Button
          variant="outline"
          disabled={healthFetching}
          onClick={() => {
            for (const q of [healthLiveQuery, healthReadyQuery, healthMetricsQuery]) {
              void queryClient.refetchQueries({ queryKey: q.queryKey });
            }
          }}
        >
          <RefreshCw
            data-icon="inline-start"
            className={healthFetching ? 'animate-spin' : undefined}
            aria-hidden="true"
          />
          {healthFetching ? '刷新中…' : '刷新'}
        </Button>
      </>
    );

  const primaryEmptyLink = canReadAgents
    ? { to: '/agents' as const, label: '前往找专家' }
    : canReadServers
      ? { to: '/servers' as const, label: '接入连接器' }
      : { to: '/chat' as const, label: '开始对话' };

  const refFocus = (ref: { current: HTMLButtonElement | null }) => () =>
    ref.current?.isConnected ? ref.current : null;

  const metricItems = data
    ? [
        {
          label: '运行次数',
          value: data.counts.runs,
          hint: data.counts.failed > 0 ? `${data.counts.failed} 次失败` : null,
          icon: Activity,
        },
        {
          label: '运行成本',
          value: formatCost(data.counts.costUsd),
          hint: data.counts.tokens === 0 ? null : `${formatTokens(data.counts.tokens)} tokens`,
          icon: Sparkles,
        },
        { label: '专家', value: data.counts.agents, icon: Bot },
        { label: '连接器', value: data.counts.servers, icon: Server },
      ]
    : [];

  return (
    <Page>
      <Tabs
        value={section}
        onValueChange={(next) => {
          if (next !== section && SECTIONS.some((i) => i.value === next)) {
            patchOpSearch({ section: next as OperationsSection });
          }
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <PageTopbar>
          <PageHeader
            title="概况"
            {...(headerDescription ? { description: headerDescription } : {})}
            actions={headerActions}
          />
          <PageToolbar>
            <TabsList variant="line" aria-label="概况分区">
              {SECTIONS.map((item) => (
                <TabsTrigger key={item.value} value={item.value}>
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </PageToolbar>
        </PageTopbar>

        <PageBody className="pt-2">
          <TabsContent value={section} className="flex min-w-0 flex-col gap-6">
            {section === 'overview' ? (
              <>
                {canReadOverview ? (
                  <ListStateBoundary
                    isLoading={loading}
                    loadingRows={3}
                    error={error && !data ? error : undefined}
                    refreshError={error && data ? error : undefined}
                    refreshErrorTitle="刷新失败，已保留加载的内容"
                    onRetry={() => void overview.refetch()}
                    isEmpty={empty}
                    empty={{
                      scale: 'page',
                      specimen: 'runs',
                      title: '还没有运行数据',
                      description: '创建专家并发起对话后，这里会展示 7 日运行趋势与汇总指标。',
                      action: (
                        <Link to={primaryEmptyLink.to} className={buttonVariants()}>
                          {primaryEmptyLink.label}
                        </Link>
                      ),
                      secondaryAction:
                        canReadAgents || canReadServers ? (
                          <Link to="/chat" className={buttonVariants({ variant: 'outline' })}>
                            开始对话
                          </Link>
                        ) : undefined,
                    }}
                  >
                    {data ? (
                      <>
                        <HealthLine />
                        <MetricGrid columns={4}>
                          {metricItems.map((m) => (
                            <MetricCard key={m.label} {...m} />
                          ))}
                        </MetricGrid>

                        <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                          <RunTrendCard days={days} enabled={canReadOverview} />
                          <AttentionPanel layout="card" canOpenRuns={canReadRuns} />
                        </div>

                        <PageSection
                          title="专家运行"
                          divided={false}
                          className="overflow-x-clip"
                          actions={
                            data.agents.length > 0 || canReadAgents ? (
                              <>
                                {data.agents.length > 0 ? (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() =>
                                      downloadBlob(
                                        new Blob([toUsageCsv(data.agents)], {
                                          type: 'text/csv;charset=utf-8',
                                        }),
                                        `overview-usage-${days}d.csv`,
                                      )
                                    }
                                  >
                                    <Download data-icon="inline-start" aria-hidden="true" /> 导出
                                    CSV
                                  </Button>
                                ) : null}
                                {canReadAgents ? (
                                  <Link
                                    to="/agents"
                                    data-variant="ghost"
                                    data-size="sm"
                                    className={buttonVariants({ variant: 'ghost', size: 'sm' })}
                                  >
                                    管理专家
                                  </Link>
                                ) : null}
                              </>
                            ) : null
                          }
                        >
                          {data.agents.length > 0 ? (
                            <DataTable
                              rows={data.agents}
                              columns={agentColumns}
                              rowKey={(row) => row.agentId}
                              label="专家指标"
                              storageKey="pace.overview.agent-columns"
                              className="max-h-96 overflow-y-auto"
                              hideRowCount
                            />
                          ) : (
                            <EmptyState
                              variant="idle"
                              scale="inline"
                              icon={<Bot className="size-4" aria-hidden="true" />}
                              title="创建专家后统计活跃表现"
                              action={
                                canReadAgents ? (
                                  <Link
                                    to="/agents"
                                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                                  >
                                    去创建
                                  </Link>
                                ) : undefined
                              }
                            />
                          )}
                        </PageSection>
                      </>
                    ) : null}
                  </ListStateBoundary>
                ) : (
                  <>
                    <HealthLine />
                    <AttentionPanel layout="card" canOpenRuns={canReadRuns} />
                  </>
                )}

                <RetentionSheet
                  open={retentionOpen}
                  onOpenChange={setRetentionOpen}
                  canManage={canManage}
                  finalFocus={refFocus(retentionButtonRef)}
                />
              </>
            ) : null}

            {section === 'observability' ? (
              <ObservabilitySection
                windowMinutes={windowMinutes}
                obsTab={obsTab}
                onObsTabChange={(next) => patchOpSearch({ obsTab: next })}
                sloOpen={sloOpen}
                onSloOpenChange={setSloOpen}
                canManage={canManage}
                sloButtonRef={sloButtonRef}
              />
            ) : null}

            {section === 'health' ? (
              <HealthSection
                smokeOpen={smokeOpen}
                onSmokeOpenChange={setSmokeOpen}
                smokeRunTrigger={smokeRunTrigger}
                smokeButtonRef={smokeButtonRef}
              />
            ) : null}
          </TabsContent>
        </PageBody>
      </Tabs>
    </Page>
  );
}
