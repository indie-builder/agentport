import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { lazy, Suspense, useState } from 'react';
import type { DataColumn } from '../../components/data-table.js';
import { MappedStatusBadge } from '../../components/list-scaffold.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import { PageNote } from '../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card.js';
import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaScrollbar,
  ScrollAreaThumb,
  ScrollAreaViewport,
} from '../../components/ui/scroll-area.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table.js';
import { errorMessage, type OverviewAgentRow } from '../../lib/api.js';
import { toCsv } from '../../lib/csv.js';
import {
  formatCost,
  formatDuration,
  formatPercent,
  formatTokens,
  shortId,
} from '../../lib/format.js';
import { judgeQueue } from '../../lib/health.js';
import { healthMetricsQuery, useOverviewTimeseries } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';

const AGENT_ENABLED_MAP = {
  on: { label: '已启用', tone: 'success' },
  off: { label: '已停用', tone: 'default' },
} as const;

function numCol<T>(
  id: string,
  header: string,
  width: string,
  get: (row: T) => number | null,
  cell?: (row: T) => string,
  hiddenByDefault?: boolean,
): DataColumn<T> {
  return {
    id,
    header,
    numeric: true,
    width,
    sortValue: get,
    cell: cell ?? get,
    ...(hiddenByDefault ? { hiddenByDefault: true } : {}),
  };
}

export function toUsageCsv(agents: OverviewAgentRow[]) {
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
    const totalRuns = agents.reduce((s, a) => s + a.runCount, 0);
    const totalCost = Number(agents.reduce((s, a) => s + a.totalCost, 0).toFixed(4));
    const totalTokens = agents.reduce((s, a) => s + a.totalTokens, 0);
    rows.push(['合计', '', totalRuns, '', totalCost, totalTokens, '', '', '', '']);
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

export const buildAgentColumns = (canReadAgents: boolean): DataColumn<OverviewAgentRow>[] => [
  {
    id: 'name',
    header: '专家',
    locked: true,
    width: 'minmax(160px,1.4fr)',
    sortValue: (row) => row.name,
    cell: (row) => {
      const content = (
        <>
          <span className="min-w-0 [overflow-wrap:anywhere]">{row.name}</span>
          <MappedStatusBadge value={row.enabled ? 'on' : 'off'} map={AGENT_ENABLED_MAP} />
        </>
      );
      return canReadAgents ? (
        <Link
          to="/agents/$agentId"
          params={{ agentId: row.agentId }}
          className="flex min-w-0 flex-wrap items-center gap-2 font-medium text-fg hover:underline hover:underline-offset-4"
          onClick={(e) => e.stopPropagation()}
        >
          {content}
        </Link>
      ) : (
        <span className="flex min-w-0 flex-wrap items-center gap-2 font-medium text-fg">
          {content}
        </span>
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
  numCol(
    'latencyP50',
    'P50',
    '78px',
    (r) => r.latencyP50,
    (r) => formatDuration(r.latencyP50),
    true,
  ),
  numCol(
    'latencyP99',
    'P99',
    '78px',
    (r) => r.latencyP99,
    (r) => formatDuration(r.latencyP99),
    true,
  ),
  numCol(
    'totalTokens',
    'Tokens',
    '86px',
    (r) => r.totalTokens,
    (r) => formatTokens(r.totalTokens),
    true,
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

export function HealthLine() {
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

  if (!data) {
    return (
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted-foreground">
        <span>{isPending ? '健康指标加载中…' : '健康指标不可用'}</span>
        {isPending ? null : retry}
        {link}
      </div>
    );
  }
  const queue = judgeQueue(data.queue);
  const redisIssue = data.redis === null;
  const queueIssue = queue.condition !== 'ok' && queue.condition !== 'failed';
  if (!queueIssue && !redisIssue && !isError) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-warning">
      {queueIssue ? <span>{queue.message}</span> : null}
      {redisIssue ? <span>Redis 指标不可用</span> : null}
      {isError ? <span>健康指标刷新失败，显示上次结果</span> : null}
      {isError ? retry : null}
      {link}
    </div>
  );
}

const RunTrendChart = lazy(() =>
  import('../overview-trend-chart.js').then((module) => ({ default: module.RunTrendChart })),
);

export function RunTrendCard({ days, enabled = true }: { days: number; enabled?: boolean }) {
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
                                  {[
                                    ['runs', point.runs],
                                    ['failed', point.failed],
                                    ['cost', formatCost(point.costUsd)],
                                    ['tokens', formatTokens(point.tokens)],
                                  ].map(([k, val]) => (
                                    <TableCell
                                      key={k}
                                      className="text-right font-mono tabular-nums"
                                    >
                                      {val}
                                    </TableCell>
                                  ))}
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
