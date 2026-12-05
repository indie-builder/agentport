import type { OverviewTimeseriesPoint } from '@agentport/shared';
import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { lazy, type ReactNode, Suspense, useMemo, useRef, useState } from 'react';
import { AttentionPanel } from '../components/attention-panel.js';
import { type DataColumn, DataTable } from '../components/data-table.js';
import { FilterSelect } from '../components/filter-select.js';
import { MetricCard, MetricGrid } from '../components/metric-card.js';
import * as MC from '../components/motion-collapsible.js';
import * as P from '../components/page.js';
import * as S from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button, buttonVariants } from '../components/ui/button.js';
import * as C from '../components/ui/card.js';
import { defined } from '../components/ui/part-class.js';
import * as T from '../components/ui/table.js';
import * as Tb from '../components/ui/tabs.js';
import { can } from '../lib/access.js';
import { errorMessage, type OverviewAgentRow } from '../lib/api.js';
import { downloadBlob } from '../lib/browser-files.js';
import { toCsv } from '../lib/csv.js';
import * as F from '../lib/format.js';
import { judgeQueue } from '../lib/health.js';
import * as Q from '../lib/queries.js';
import { HealthSection } from './operations/health-section.js';
import * as Obs from './operations/observability-section.js';
import { RetentionSheet } from './operations/retention-sheet.js';

const SECTIONS = [
  ['overview', '总览'],
  ['observability', 'SLO 与队列'],
  ['health', '系统健康'],
] as const;
type Section = (typeof SECTIONS)[number][0];
type Row = OverviewAgentRow;
type NumKey = 'runCount' | 'totalCost' | 'errorRate' | 'latencyP50' | 'latencyP99' | 'totalTokens';
const HEALTH_KEYS = new Set(['health-live', 'health-ready', 'health-metrics']);
const NAME_CLS = 'flex min-w-0 flex-wrap items-center gap-2 font-medium text-fg';
const LINK_CLS = 'text-muted-foreground underline-offset-2 hover:text-fg hover:underline';
const RunTrendChart = lazy(() =>
  import('./overview-trend-chart.js').then((m) => ({ default: m.RunTrendChart })),
);
const TREND_COLS: readonly [string, (p: OverviewTimeseriesPoint) => ReactNode][] = [
  ['运行', (p) => p.runs],
  ['失败', (p) => p.failed],
  ['成本', (p) => F.formatCost(p.costUsd)],
  ['Tokens', (p) => F.formatTokens(p.tokens)],
];
const CSV_HDR =
  '专家,标识,运行数,错误率,成本(USD),Token,P50延迟(ms),P99延迟(ms),最近运行,启用'.split(',');

function toUsageCsv(agents: Row[]) {
  const rows: (string | number)[][] = agents.map((a) => [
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
  const sum = (k: 'runCount' | 'totalCost' | 'totalTokens') => agents.reduce((s, a) => s + a[k], 0);
  if (agents.length)
    rows.push([
      '合计',
      '',
      sum('runCount'),
      '',
      +sum('totalCost').toFixed(4),
      sum('totalTokens'),
      '',
      '',
      '',
      '',
    ]);
  return toCsv(CSV_HDR, rows);
}

const navBtn = (
  to: '/agents' | '/servers' | '/chat',
  label: string,
  variant?: 'default' | 'outline' | 'ghost',
  size?: 'default' | 'sm',
) => (
  <Link
    to={to}
    data-variant={variant}
    data-size={size}
    className={buttonVariants(defined({ variant, size }))}
  >
    {label}
  </Link>
);

const RetryNote = ({
  title,
  err,
  onRetry,
}: {
  title: string;
  err: unknown;
  onRetry: () => void;
}) => (
  <P.PageNote
    tone="danger"
    title={title}
    description={errorMessage(err)}
    action={
      <Button variant="outline" size="sm" onClick={onRetry}>
        重试
      </Button>
    }
  />
);

const numCol = <K extends NumKey>(
  id: K,
  header: string,
  width: string,
  fmt?: (v: Row[K], r: Row) => ReactNode,
  show = false,
): DataColumn<Row> => ({
  id,
  header,
  numeric: true,
  width,
  hiddenByDefault: !show,
  sortValue: (r) => r[id],
  cell: (r) => (fmt ? fmt(r[id], r) : r[id]),
});

const fmtErr = (v: number, r: Row) =>
  r.runCount ? (
    <span className={v > 0 ? 'text-danger' : undefined}>{F.formatPercent(v)}</span>
  ) : (
    <span className="text-muted-foreground">—</span>
  );

const buildAgentColumns = (canAg: boolean): DataColumn<Row>[] => [
  {
    id: 'name',
    header: '专家',
    locked: true,
    width: 'minmax(160px,1.4fr)',
    sortValue: (r) => r.name,
    cell: (r) => {
      const body = (
        <>
          <span className="min-w-0 [overflow-wrap:anywhere]">{r.name}</span>
          <StatusBadge tone={r.enabled ? 'success' : 'default'}>
            {r.enabled ? '已启用' : '已停用'}
          </StatusBadge>
        </>
      );
      return canAg ? (
        <Link
          to="/agents/$agentId"
          params={{ agentId: r.agentId }}
          onClick={(e) => e.stopPropagation()}
          className={`${NAME_CLS} hover:underline hover:underline-offset-4`}
        >
          {body}
        </Link>
      ) : (
        <span className={NAME_CLS}>{body}</span>
      );
    },
  },
  {
    id: 'lastRunStartTime',
    header: '最近运行',
    width: '110px',
    sortValue: (r) => r.lastRunStartTime,
    cell: (r) => (
      <span className="text-sm text-muted-foreground" title={F.formatDateTime(r.lastRunStartTime)}>
        {F.formatRelative(r.lastRunStartTime)}
      </span>
    ),
  },
  numCol('runCount', '运行次数', '90px', undefined, true),
  numCol('totalCost', '总成本', '90px', F.formatCost, true),
  numCol('errorRate', '错误率', '80px', fmtErr),
  numCol('latencyP50', 'P50', '78px', F.formatDuration),
  numCol('latencyP99', 'P99', '78px', F.formatDuration),
  numCol('totalTokens', 'Tokens', '86px', F.formatTokens),
  {
    id: 'createdAt',
    header: '创建时间',
    width: '100px',
    hiddenByDefault: true,
    sortValue: (r) => r.createdAt,
    cell: (r) => <span className="text-sm">{F.formatRelative(r.createdAt)}</span>,
  },
  {
    id: 'agentId',
    header: '专家 ID',
    width: '120px',
    hiddenByDefault: true,
    cell: (r) => (
      <code className="font-mono text-xs text-muted-foreground" title={r.agentId}>
        {F.shortId(r.agentId)}
      </code>
    ),
  },
];

function HealthLine() {
  const { data, isPending, isError, isFetching, refetch } = useQuery(Q.healthMetricsQuery);
  const q = data ? judgeQueue(data.queue) : null;
  const msgs = !data
    ? [isPending ? '健康指标加载中…' : '健康指标不可用']
    : [
        ...(q && q.condition !== 'ok' && q.condition !== 'failed' ? [q.message] : []),
        ...(data.redis === null ? ['Redis 指标不可用'] : []),
        ...(isError ? ['健康指标刷新失败，显示上次结果'] : []),
      ];
  if (!msgs.length) return null;
  const canRetry = (!data && !isPending) || (data && isError);
  return (
    <div
      className={`flex flex-wrap items-center gap-x-5 gap-y-1 text-xs ${data ? 'text-warning' : 'text-muted-foreground'}`}
    >
      {msgs.map((m) => (
        <span key={m}>{m}</span>
      ))}
      {canRetry && (
        <Button variant="plain" size="none" disabled={isFetching} onClick={() => void refetch()}>
          <span className="font-normal text-muted-foreground underline-offset-2 group-hover/button:text-fg group-hover/button:underline">
            重试
          </span>
        </Button>
      )}
      <Link to="/operations" search={{ section: 'health' }} className={LINK_CLS}>
        查看健康
      </Link>
    </div>
  );
}

function RunTrendCard({ days, enabled = true }: { days: number; enabled?: boolean }) {
  const { data, isPending, isError, error, refetch } = Q.useOverviewTimeseries(days, enabled);
  const [open, setOpen] = useState(false);
  const pts = data ?? [];
  const retry = () => void refetch();
  const body =
    isError && !data ? (
      <S.ErrorState error={error} onRetry={retry} />
    ) : isPending ? (
      <S.LoadingState rows={4} />
    ) : (
      <>
        {isError && <RetryNote title="刷新失败，保留上次趋势" err={error} onRetry={retry} />}
        {pts.some((p) => p.runs > 0) ? (
          <div className="flex min-w-0 flex-col gap-2">
            <div aria-hidden="true" className="min-w-0 overflow-hidden">
              <Suspense fallback={<div className="h-56 w-full" />}>
                <RunTrendChart points={pts} />
              </Suspense>
            </div>
            <MC.Collapsible open={open} onOpenChange={setOpen}>
              <MC.CollapsibleTrigger className="self-start" render={<Button variant="muted" />}>
                {open ? '收起趋势数据' : '查看趋势数据'}
              </MC.CollapsibleTrigger>
              <MC.CollapsibleContent animated className="pt-2">
                <section
                  // biome-ignore lint/a11y/noNoninteractiveTabindex: 滚动容器必须进入键盘序列才能滚动
                  tabIndex={0}
                  aria-label="趋势数据"
                  className="max-h-64 min-w-0 overflow-y-auto overscroll-contain"
                >
                  <T.Table>
                    <caption className="sr-only">最近 {days} 天运行趋势明细</caption>
                    <T.TableHeader>
                      <T.TableRow>
                        <T.TableHead className="text-xs text-muted-foreground">日期</T.TableHead>
                        {TREND_COLS.map(([h]) => (
                          <T.TableHead key={h} className="text-right text-xs text-muted-foreground">
                            {h}
                          </T.TableHead>
                        ))}
                      </T.TableRow>
                    </T.TableHeader>
                    <T.TableBody>
                      {pts.map((p) => (
                        <T.TableRow key={p.date} hover="none">
                          <T.TableHead
                            scope="row"
                            className="h-auto text-xs font-normal text-muted-foreground"
                          >
                            {p.date}
                          </T.TableHead>
                          {TREND_COLS.map(([h, fn]) => (
                            <T.TableCell key={h} className="text-right font-mono tabular-nums">
                              {fn(p)}
                            </T.TableCell>
                          ))}
                        </T.TableRow>
                      ))}
                    </T.TableBody>
                  </T.Table>
                </section>
              </MC.CollapsibleContent>
            </MC.Collapsible>
          </div>
        ) : (
          <S.EmptyState
            variant="idle"
            scale="section"
            specimen="trend"
            title={`发起对话后生成 ${days} 日趋势`}
            description="运行记录会自动按日汇总耗时、失败与成本。"
          />
        )}
      </>
    );
  return (
    <C.Card hover="static" className="min-w-0">
      <C.CardHeader>
        <C.CardTitle>运行趋势</C.CardTitle>
      </C.CardHeader>
      <C.CardContent className="min-w-0">{body}</C.CardContent>
    </C.Card>
  );
}

export function OverviewPage() {
  const navigate = useNavigate({ from: '/operations' });
  const qc = useQueryClient();
  const search = useSearch({ from: '/_shell/operations' });
  const section: Section = search.section ?? 'overview';
  const obsTab: Obs.ObservabilityTab = search.obsTab ?? 'slo';
  const win: Obs.ObservabilityWindowMinutes = search.windowMinutes ?? 60;
  const me = useQuery(Q.meQuery);
  const canOv = can(me.data, 'overview.read');
  const canSrv = can(me.data, 'servers.read');
  const canRun = can(me.data, 'runs.read');
  const canAg = can(me.data, 'agents.read');
  const canMgr = can(me.data, 'operations.manage');
  const cols = useMemo(() => buildAgentColumns(canAg), [canAg]);
  const ov = Q.useOverview(section === 'overview' && canOv);
  const data = canOv ? (ov.data ?? null) : null;
  const [retOpen, setRetOpen] = useState(false);
  const [sloOpen, setSloOpen] = useState(false);
  const [smokeOpen, setSmokeOpen] = useState(false);
  const [smokeTick, setSmokeTick] = useState(0);
  const retRef = useRef<HTMLButtonElement>(null);
  const sloRef = useRef<HTMLButtonElement>(null);
  const smokeRef = useRef<HTMLButtonElement>(null);
  const fetching = useIsFetching({ predicate: (q) => HEALTH_KEYS.has(String(q.queryKey[0])) }) > 0;

  const err = canOv && ov.isError ? ov.error : null;
  const loading = canOv && ov.isPending && !err;
  const c = data?.counts;
  const empty = Boolean(
    canOv &&
      !loading &&
      !err &&
      c &&
      !c.servers &&
      !c.agents &&
      !c.runs &&
      !c.running &&
      !data.agents.length,
  );
  const days = data?.window.days ?? 7;
  const patch = (p: Partial<typeof search>) =>
    void navigate({ to: '/operations', search: (prev) => ({ ...prev, ...p }), replace: true });
  const retryOv = () => void ov.refetch();
  const refreshHealth = () => {
    for (const q of [Q.healthLiveQuery, Q.healthReadyQuery, Q.healthMetricsQuery])
      void qc.refetchQueries({ queryKey: q.queryKey });
  };
  const exportCsv = () => {
    if (data?.agents.length)
      downloadBlob(
        new Blob([toUsageCsv(data.agents)], { type: 'text/csv;charset=utf-8' }),
        `overview-usage-${days}d.csv`,
      );
  };
  const desc =
    section === 'overview'
      ? data && !empty
        ? `最近 ${days} 天`
        : undefined
      : section === 'health'
        ? '运行指标每 10 秒自动刷新'
        : undefined;

  const actions =
    section === 'overview' ? (
      <Button ref={retRef} variant="outline" onClick={() => setRetOpen(true)}>
        数据保留
      </Button>
    ) : section === 'observability' ? (
      <>
        <FilterSelect
          value={String(win)}
          onValueChange={(v) =>
            patch({ windowMinutes: Number(v) as Obs.ObservabilityWindowMinutes })
          }
          options={Obs.OBSERVABILITY_WINDOW_OPTIONS}
          label="看板统计窗口"
          className="w-28"
        />
        {canMgr && (
          <Button ref={sloRef} onClick={() => setSloOpen(true)}>
            <I.Settings2 data-icon="inline-start" aria-hidden="true" /> SLO 设置
          </Button>
        )}
      </>
    ) : (
      <>
        <Button
          ref={smokeRef}
          variant="outline"
          onClick={() => {
            setSmokeOpen(true);
            setSmokeTick((n) => n + 1);
          }}
        >
          <I.ListChecks data-icon="inline-start" aria-hidden="true" /> 运行冒烟检查
        </Button>
        <Button variant="outline" onClick={refreshHealth} disabled={fetching}>
          <I.RefreshCw
            data-icon="inline-start"
            className={fetching ? 'animate-spin' : undefined}
            aria-hidden="true"
          />
          {fetching ? '刷新中…' : '刷新'}
        </Button>
      </>
    );

  const renderOverview = () => {
    if (!canOv)
      return (
        <>
          <HealthLine />
          <AttentionPanel layout="card" canOpenRuns={canRun} />
        </>
      );
    if (err && !data) return <S.ErrorState error={err} onRetry={retryOv} />;
    if (loading) return <S.LoadingState rows={3} />;
    if (empty) {
      return (
        <S.EmptyState
          variant="stage"
          scale="page"
          specimen="runs"
          title="还没有运行数据"
          description="创建专家并发起对话后，这里会展示 7 日运行趋势与汇总指标。"
          action={
            canAg
              ? navBtn('/agents', '前往找专家')
              : canSrv
                ? navBtn('/servers', '接入连接器')
                : navBtn('/chat', '开始对话')
          }
          secondaryAction={canAg || canSrv ? navBtn('/chat', '开始对话', 'outline') : undefined}
        />
      );
    }
    if (!data || !c) return null;
    const metrics: [string, ReactNode, string | null, I.LucideIcon][] = [
      ['运行次数', c.runs, c.failed > 0 ? `${c.failed} 次失败` : null, I.Activity],
      [
        '运行成本',
        F.formatCost(c.costUsd),
        c.tokens ? `${F.formatTokens(c.tokens)} tokens` : null,
        I.Sparkles,
      ],
      ['专家', c.agents, null, I.Bot],
      ['连接器', c.servers, null, I.Server],
    ];
    const hasAg = data.agents.length > 0;
    return (
      <>
        {err && <RetryNote title="刷新失败，已保留加载的内容" err={err} onRetry={retryOv} />}
        <HealthLine />
        <MetricGrid columns={4}>
          {metrics.map(([label, value, hint, icon]) => (
            <MetricCard key={label} label={label} value={value} hint={hint} icon={icon} />
          ))}
        </MetricGrid>
        <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <RunTrendCard days={days} enabled={canOv} />
          <AttentionPanel layout="card" canOpenRuns={canRun} />
        </div>
        <P.PageSection
          title="专家运行"
          divided={false}
          className="overflow-x-clip"
          actions={
            hasAg || canAg ? (
              <>
                {hasAg && (
                  <Button variant="outline" size="sm" onClick={exportCsv}>
                    <I.Download data-icon="inline-start" aria-hidden="true" /> 导出 CSV
                  </Button>
                )}
                {canAg && navBtn('/agents', '管理专家', 'ghost', 'sm')}
              </>
            ) : null
          }
        >
          {hasAg ? (
            <DataTable
              rows={data.agents}
              columns={cols}
              rowKey={(r) => r.agentId}
              label="专家指标"
              storageKey="pace.overview.agent-columns"
              className="max-h-96 overflow-y-auto"
              hideRowCount
            />
          ) : (
            <S.EmptyState
              variant="idle"
              scale="inline"
              icon={<I.Bot className="size-4" aria-hidden="true" />}
              title="创建专家后统计活跃表现"
              action={canAg ? navBtn('/agents', '去创建', 'outline', 'sm') : undefined}
            />
          )}
        </P.PageSection>
      </>
    );
  };

  return (
    <P.Page>
      <Tb.Tabs
        value={section}
        onValueChange={(next) => {
          if (next !== section && SECTIONS.some(([v]) => v === next))
            patch({ section: next as Section });
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <P.PageTopbar>
          <P.PageHeader title="概况" {...defined({ description: desc })} actions={actions} />
          <P.PageToolbar>
            <Tb.TabsList variant="line" aria-label="概况分区">
              {SECTIONS.map(([v, label]) => (
                <Tb.TabsTrigger key={v} value={v}>
                  {label}
                </Tb.TabsTrigger>
              ))}
            </Tb.TabsList>
          </P.PageToolbar>
        </P.PageTopbar>
        <P.PageBody className="pt-2">
          <Tb.TabsContent value={section} className="flex min-w-0 flex-col gap-6">
            {section === 'overview' && (
              <>
                {renderOverview()}
                <RetentionSheet
                  open={retOpen}
                  onOpenChange={setRetOpen}
                  canManage={canMgr}
                  finalFocus={() => (retRef.current?.isConnected ? retRef.current : null)}
                />
              </>
            )}
            {section === 'observability' && (
              <Obs.ObservabilitySection
                windowMinutes={win}
                obsTab={obsTab}
                onWindowChange={(v) => patch({ windowMinutes: v })}
                onObsTabChange={(v) => patch({ obsTab: v })}
                sloOpen={sloOpen}
                onSloOpenChange={setSloOpen}
                canManage={canMgr}
                sloButtonRef={sloRef}
              />
            )}
            {section === 'health' && (
              <HealthSection
                smokeOpen={smokeOpen}
                onSmokeOpenChange={setSmokeOpen}
                smokeRunTrigger={smokeTick}
                smokeButtonRef={smokeRef}
              />
            )}
          </Tb.TabsContent>
        </P.PageBody>
      </Tb.Tabs>
    </P.Page>
  );
}
