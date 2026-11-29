import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { createRovingFocus, definePrimitive, selects } from '@ui-sdk/core';
import { createParts } from '@ui-sdk/react/primitive';
import { createTooltipController } from '@ui-sdk/react/tooltip';
import { CircleAlert } from 'lucide-react';
import { type CSSProperties, useEffect, useState } from 'react';
import { errorMessage } from '../../lib/api.js';
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatTokens,
  runTriggerLabel,
} from '../../lib/format.js';
import { agentStatsQuery, useRuns } from '../../lib/queries.js';
import { PageSection } from '../page.js';
import { RunStatusBadge } from '../run/run-status-badge.js';
import { LoadingState } from '../states.js';
import { Button, buttonVariants } from '../ui/button.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';
import { SegmentedToggle } from '../view-toggle.js';

export function OverviewFailedRow({
  label,
  error,
  onRetry,
}: {
  label: string;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2.5 text-sm">
      <CircleAlert className="size-3.5 shrink-0 text-danger" aria-hidden="true" />
      <span className="text-danger">{label}没有加载出来</span>
      <span className="min-w-0 break-words text-muted-foreground">{errorMessage(error)}</span>
      <Button variant="link" size="xs" onClick={onRetry}>
        重试
      </Button>
    </div>
  );
}

const RECENT_RUN_LIMIT = 5;
type DailyPoint = { day: string; runs: number; cost: number };

const dailyChart = definePrimitive({
  name: 'daily-chart',
  state: () => ({ focused: null as string | null }),
  api: (context) => ({
    roving: createRovingFocus(context, {
      slot: 'bar',
      key: 'focused',
      orientation: () => 'horizontal',
    }),
  }),
  slots: (slot) => ({
    root: slot({ role: 'group' }),
    bar: slot<{ value: string }>({
      role: 'img',
      focus: 'roving',
      props: { value: 'string' },
      selects: selects({ focused: ({ key }) => [key, null] }),
      attrs: (state, part) => ({ tabindex: part.api.roving.tabIndex(state, part) }),
      on: { keydown: (event, { el, api }) => el && api.roving.keydown(event, el) },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
  }),
});

const { Root: DailyChart, Bar: DailyChartBar } = createParts(dailyChart, {
  root: 'div',
  bar: 'div',
});

function fillDailyGaps(daily: DailyPoint[]): DailyPoint[] {
  const first = daily[0];
  const last = daily.at(-1);
  if (!first || !last) return [];
  const start = new Date(`${first.day}T00:00:00Z`).getTime();
  const end = new Date(`${last.day}T00:00:00Z`).getTime();
  const byDay = new Map(daily.map((item) => [item.day, item]));
  return Array.from({ length: (end - start) / 86_400_000 + 1 }, (_, index) => {
    const day = new Date(start + index * 86_400_000).toISOString().slice(0, 10);
    return byDay.get(day) ?? { day, runs: 0, cost: 0 };
  });
}

export function AgentUsageSection({
  agentId,
  usageDays,
  onUsageDaysChange,
}: {
  agentId: string;
  usageDays?: number | undefined;
  onUsageDaysChange: (days: 7 | 30 | 90) => void;
}) {
  const [tooltip] = useState(() => createTooltipController<DailyPoint>());
  const [days, setDays] = useState<7 | 30 | 90>(
    usageDays === 7 || usageDays === 30 || usageDays === 90 ? usageDays : 30,
  );
  useEffect(() => {
    if (usageDays === 7 || usageDays === 30 || usageDays === 90) setDays(usageDays);
  }, [usageDays]);

  const stats = useQuery(agentStatsQuery(agentId, days));
  const runs = useRuns({ agentId, limit: RECENT_RUN_LIMIT }, true);
  const daily = fillDailyGaps(stats.data?.daily ?? []);
  const maxDailyRuns = Math.max(1, ...daily.map((day) => day.runs));
  const recentRuns = runs.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <>
      <PageSection
        title="用量趋势"
        actions={
          <SegmentedToggle
            label="用量统计窗口"
            value={String(days)}
            options={[
              { value: '7', label: '近 7 天' },
              { value: '30', label: '近 30 天' },
              { value: '90', label: '近 90 天' },
            ]}
            onChange={(next) => {
              const window = Number(next) as 7 | 30 | 90;
              setDays(window);
              onUsageDaysChange(window);
            }}
          />
        }
      >
        {stats.isPending ? <LoadingState rows={3} /> : null}
        {stats.isError ? (
          <OverviewFailedRow
            label="用量趋势"
            error={stats.error}
            onRetry={() => void stats.refetch()}
          />
        ) : null}
        {stats.data ? (
          stats.data.runCount === 0 ? (
            <p className="text-sm text-muted-foreground">近 {days} 天没有运行记录。</p>
          ) : (
            <div className="flex min-w-0 flex-col gap-4">
              <dl className="grid grid-cols-[repeat(auto-fit,minmax(120px,1fr))] gap-4">
                {[
                  ['运行数', stats.data.runCount.toLocaleString()],
                  ['错误率', formatPercent(stats.data.errorRate)],
                  ['累计成本', formatCost(stats.data.totalCost)],
                  ['累计 Token', formatTokens(stats.data.totalTokens)],
                  ['P50 延迟', formatDuration(stats.data.latencyP50)],
                  ['P99 延迟', formatDuration(stats.data.latencyP99)],
                ].map(([label, value]) => (
                  <div key={label} className="flex flex-col gap-1">
                    <dt className="text-xs text-muted-foreground">{label}</dt>
                    <dd className="text-base font-medium text-fg">{value}</dd>
                  </div>
                ))}
              </dl>
              {daily.length > 0 ? (
                <div className="flex min-w-0 flex-col gap-3">
                  <h3 className="text-sm font-medium text-fg">每日运行量</h3>
                  <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
                    <div
                      className="flex h-28 flex-col justify-between text-xs tabular-nums text-muted-foreground"
                      aria-hidden="true"
                    >
                      <span>{maxDailyRuns}</span>
                      <span>0</span>
                    </div>
                    <DailyChart
                      aria-label="每日运行量"
                      className="flex h-28 min-w-0 items-end gap-0.5 border-b border-line"
                    >
                      {daily.map((day) => (
                        <TooltipTrigger
                          key={day.day}
                          controller={tooltip}
                          payload={day}
                          render={<DailyChartBar value={day.day} />}
                          aria-label={`${day.day}：${day.runs} 次运行，成本 ${formatCost(day.cost)}`}
                          className="group flex h-full min-w-0 flex-1 items-end justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <div
                            className="h-(--bar-h) w-full max-w-6 rounded-t-sm bg-chart-runs group-hover:opacity-80 group-focus-visible:opacity-80 forced-colors:bg-[CanvasText]"
                            style={
                              { '--bar-h': `${(day.runs / maxDailyRuns) * 100}%` } as CSSProperties
                            }
                          />
                        </TooltipTrigger>
                      ))}
                    </DailyChart>
                    <Tooltip controller={tooltip}>
                      <TooltipContent<DailyPoint>>
                        {(state) =>
                          state.payload
                            ? `${state.payload.day} · ${state.payload.runs} 次运行 · ${formatCost(state.payload.cost)}`
                            : null
                        }
                      </TooltipContent>
                    </Tooltip>
                    <div aria-hidden="true" />
                    <div
                      className="flex justify-between text-xs text-muted-foreground"
                      aria-hidden="true"
                    >
                      <span>{daily[0]?.day.slice(5)}</span>
                      <span>{daily.at(-1)?.day.slice(5)}</span>
                    </div>
                  </div>
                  <Collapsible>
                    <CollapsibleTrigger
                      className={buttonVariants({ variant: 'ghost', size: 'sm' })}
                    >
                      查看每日数据
                    </CollapsibleTrigger>
                    <CollapsibleContent className="pt-2">
                      <Table>
                        <TableHeader>
                          <TableRow hover="none">
                            <TableHead>日期</TableHead>
                            <TableHead>运行数</TableHead>
                            <TableHead>成本</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {daily.map((day) => (
                            <TableRow key={day.day} hover="none">
                              <TableCell>{day.day}</TableCell>
                              <TableCell>{day.runs}</TableCell>
                              <TableCell>{formatCost(day.cost)}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </CollapsibleContent>
                  </Collapsible>
                </div>
              ) : null}
            </div>
          )
        ) : null}
      </PageSection>

      <PageSection title="最近运行">
        {runs.isPending ? <LoadingState rows={3} /> : null}
        {!runs.isPending && runs.data === undefined ? (
          <OverviewFailedRow
            label="最近运行"
            error={runs.error}
            onRetry={() => void runs.refetch()}
          />
        ) : null}
        {runs.data ? (
          recentRuns.length === 0 ? (
            <p className="text-sm text-muted-foreground">这个专家还没有运行记录。</p>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow hover="none">
                    <TableHead>时间</TableHead>
                    <TableHead>触发方式</TableHead>
                    <TableHead>状态</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {recentRuns.map((run) => (
                    <TableRow key={run.id} hover="none">
                      <TableCell
                        className="text-muted-foreground"
                        title={run.startedAt ? formatDateTime(run.startedAt) : undefined}
                      >
                        {formatDateTime(run.startedAt)}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {run.trigger ? runTriggerLabel[run.trigger] : '—'}
                      </TableCell>
                      <TableCell>
                        <RunStatusBadge status={run.status} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <div className="flex justify-end">
                <Link
                  to="/runs"
                  search={{ agent: agentId }}
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                >
                  查看全部运行
                </Link>
              </div>
            </>
          )
        ) : null}
      </PageSection>
    </>
  );
}
