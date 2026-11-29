import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Button as PrimitiveButton } from '@ui-sdk/react/button';
import { ChevronDown, Download, GitCompare, Play, Plus, Shuffle } from 'lucide-react';
import { useState } from 'react';
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts';
import { CodeBlock } from '../../components/code-block.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { PageNote } from '../../components/page.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardContent } from '../../components/ui/card.js';
import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from '../../components/ui/chart.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/ui/collapsible.js';
import { Meter, MeterIndicator, MeterTrack } from '../../components/ui/meter.js';
import { ApiError, api, type EvalResult, type EvalRun } from '../../lib/api.js';
import { downloadBlob, downloadJson } from '../../lib/browser-files.js';
import { cn } from '../../lib/cn.js';
import { toCsv } from '../../lib/csv.js';
import {
  evalStatusLabel,
  evalStatusVariant,
  formatDateTime,
  formatRelative,
  shortId,
} from '../../lib/format.js';
import { type useEvalCases, useEvalRun, type useEvalRuns } from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';

function EvalPassRateChart({ points }: { points: { label: string; ratePct: number }[] }) {
  if (points.length < 2) return null;
  const config = {
    ratePct: { label: '通过率', color: 'var(--color-chart-runs)' },
  } satisfies ChartConfig;
  return (
    <div aria-hidden="true">
      <ChartContainer config={config} className="aspect-auto h-24 w-full">
        <LineChart
          accessibilityLayer={false}
          data={points}
          margin={{ top: 4, right: 6, bottom: 0, left: 0 }}
        >
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="label"
            hide
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            minTickGap={24}
          />
          <YAxis
            domain={[0, 100]}
            ticks={[0, 50, 100]}
            allowDecimals={false}
            axisLine={false}
            tickLine={false}
            tickMargin={4}
            width={32}
            tickFormatter={(value: number) => `${value}%`}
          />
          <ChartTooltip cursor={false} content={<ChartTooltipContent indicator="line" />} />
          <Line
            dataKey="ratePct"
            type="monotone"
            stroke="var(--color-ratePct)"
            strokeWidth={1.5}
            dot={false}
            isAnimationActive={false}
          />
        </LineChart>
      </ChartContainer>
    </div>
  );
}

function EvalResultRow({ result, backTo }: { result: EvalResult; backTo: string }) {
  const [open, setOpen] = useState(!result.passed);
  return (
    <Collapsible
      render={<li />}
      open={open}
      onOpenChange={setOpen}
      className="border-b py-2.5 last:border-b-0 last:pb-0"
    >
      <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors duration-150 ease-out-soft hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'shrink-0 text-muted-foreground transition-transform duration-150',
            open ? 'rotate-0' : '-rotate-90',
          )}
        />
        <StatusBadge tone={result.passed ? 'success' : 'danger'}>
          {result.passed ? '通过' : '未通过'}
        </StatusBadge>
        <span className="min-w-0 flex-1 text-sm font-medium text-fg [overflow-wrap:anywhere]">
          {result.name}
        </span>
        {!open && !result.passed && result.judgeReason ? (
          <span className="max-w-xs truncate text-xs text-danger">{result.judgeReason}</span>
        ) : null}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-2.5 rounded-lg bg-sunken p-3 text-sm">
          {result.judgeReason ? (
            <div className="mb-3">
              <div className="text-xs text-muted-foreground">评判理由</div>
              <p
                className={cn(
                  'mt-0.5 whitespace-pre-wrap break-words',
                  result.passed ? 'text-fg' : 'text-danger',
                )}
              >
                {result.judgeReason}
              </p>
            </div>
          ) : null}
          <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
            <div>
              <div className="text-xs text-muted-foreground">Prompt</div>
              <p className="mt-0.5 whitespace-pre-wrap break-words text-fg">{result.prompt}</p>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">期望</div>
              <p className="mt-0.5 whitespace-pre-wrap break-words text-fg">
                {result.expectation || '（只要求有文本输出）'}
              </p>
            </div>
          </div>
          <div className="mt-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">实际输出</span>
              {result.runId ? (
                <Link
                  to="/runs/$runId"
                  params={{ runId: result.runId }}
                  search={{ backTo }}
                  className="text-xs text-fg underline underline-offset-4"
                >
                  查看运行
                </Link>
              ) : null}
            </div>
            <CodeBlock
              code={result.output || '（空）'}
              maxHeight="12rem"
              className="mt-1"
              copyLabel="复制输出"
            />
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function EvalRunResults({ id, onClearSelection }: { id: string; onClearSelection?: () => void }) {
  const detail = useEvalRun(id);
  const location = useLocation();
  const search = useSearch({ from: '/_shell/eval' });
  const navigate = useNavigate();
  const [exportFormat, setExportFormat] = useState<'json' | 'csv' | null>(null);
  const onlyFailed = search.failedOnly === '1';

  if (detail.isPending) return <LoadingState rows={2} />;
  if (!detail.data) {
    const missing = detail.error instanceof ApiError && detail.error.status === 404;
    return (
      <div className="flex flex-col gap-3">
        <ErrorState
          error={detail.error}
          title={missing ? '这次评估运行不存在' : '内容没有加载出来'}
          onRetry={() => void detail.refetch()}
        />
        {missing && onClearSelection ? (
          <div className="flex justify-end">
            <Button variant="outline" size="sm" onClick={onClearSelection}>
              返回最近运行
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  const { results, evalRun } = detail.data;
  const failedCount = results.filter((r) => !r.passed).length;
  const visibleResults = onlyFailed ? results.filter((r) => !r.passed) : results;
  const running = evalRun.status === 'running';
  const executed = results.length;
  const pending = Math.max(0, evalRun.total - executed);
  const toggleFailed = () =>
    void navigate({ to: '/eval', search: { ...search, failedOnly: onlyFailed ? undefined : '1' } });

  const exportAs = async (format: 'json' | 'csv') => {
    setExportFormat(format);
    try {
      if (format === 'json') downloadJson(await api.exportEvalRun(id), 'eval-result.json');
      else {
        const csv = toCsv(
          ['用例名', '结果', 'Prompt', '期望', '输出', '运行ID'],
          visibleResults.map((r) => [
            r.name,
            r.passed ? '通过' : '未通过',
            r.prompt,
            r.expectation || '',
            r.output || '',
            r.runId ?? '',
          ]),
        );
        downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `eval-result-${id}.csv`);
      }
    } catch (error) {
      toastError(error);
    } finally {
      setExportFormat(null);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {detail.isError ? (
        <ErrorState
          error={detail.error}
          title="刷新失败，内容仍是上次结果"
          onRetry={() => void detail.refetch()}
        />
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-medium text-fg">运行明细</h2>
          <code className="font-mono text-xs text-muted-foreground" title={evalRun.id}>
            {shortId(evalRun.id)}
          </code>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {failedCount > 0 ? (
            <Button variant="outline" size="sm" aria-pressed={onlyFailed} onClick={toggleFailed}>
              {onlyFailed ? '显示全部' : `只看未通过（${failedCount}）`}
            </Button>
          ) : null}
          {results.length > 0 ? (
            <Button
              variant="outline"
              size="sm"
              disabled={exportFormat === 'csv'}
              aria-busy={exportFormat === 'csv'}
              onClick={() => void exportAs('csv')}
            >
              <Download data-icon="inline-start" aria-hidden="true" />
              {exportFormat === 'csv' ? '导出中…' : '导出 CSV'}
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            disabled={running || exportFormat === 'json'}
            aria-busy={exportFormat === 'json'}
            title={running ? '运行结束后可导出' : undefined}
            onClick={() => void exportAs('json')}
          >
            <Download data-icon="inline-start" aria-hidden="true" />
            {exportFormat === 'json' ? '导出中…' : '导出结果'}
          </Button>
        </div>
      </div>

      <div
        data-slot="eval-run-summary"
        aria-live="polite"
        className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b pb-3 text-sm"
      >
        <StatusBadge tone={evalStatusVariant[evalRun.status]}>
          {running ? <span className="size-1.5 rounded-full bg-fg" aria-hidden="true" /> : null}
          {evalStatusLabel[evalRun.status]}
        </StatusBadge>
        {[
          ['已记录', `${executed} / ${evalRun.total}`],
          ['无记录', pending],
          ['通过', evalRun.passed],
          ['未通过', failedCount],
        ].map(([label, val]) => (
          <span key={label} className="text-muted-foreground">
            {label} <span className="font-mono tabular-nums text-fg">{val}</span>
          </span>
        ))}
        <span className="ml-auto text-xs text-muted-foreground">
          导出已记录结果；专家配置未固定，文件不构成完整复现包。
        </span>
      </div>

      {evalRun.status === 'failed' && evalRun.error !== null ? (
        <PageNote
          tone="danger"
          title={results.length === 0 ? '评估失败，未生成结果' : '评估失败'}
          description={
            <span className="[overflow-wrap:anywhere]">{evalRun.error} 请检查后重新运行评估。</span>
          }
        />
      ) : null}
      {evalRun.status === 'cancelled' ? (
        <PageNote
          title="已停止后续用例"
          description={
            pending > 0
              ? `后续用例不会再开始；有 ${pending} 条用例没有结果记录，当前用例可能仍在执行。`
              : '后续用例不会再开始；已记录的结果保留。'
          }
        />
      ) : null}

      {results.length === 0 && evalRun.status === 'failed' ? null : (
        <ListStateBoundary
          isLoading={false}
          isEmpty={visibleResults.length === 0}
          isFiltered={onlyFailed && results.length > 0}
          filteredEmpty={{
            title: '本次评估全部用例均已通过',
            scale: 'inline',
            action: (
              <Button variant="outline" size="sm" onClick={toggleFailed}>
                显示全部
              </Button>
            ),
          }}
          empty={{
            scale: 'inline',
            icon: <Play aria-hidden="true" />,
            title: running
              ? '正在逐个执行用例…'
              : evalRun.status === 'cancelled'
                ? '后续用例已停止，没有结果记录'
                : '评估已完成，没有结果记录',
          }}
        >
          <ul>
            {visibleResults.map((result) => (
              <EvalResultRow
                key={result.caseId ?? `${result.name}\u0000${result.prompt}`}
                result={result}
                backTo={location.href}
              />
            ))}
          </ul>
        </ListStateBoundary>
      )}
    </div>
  );
}

export function EvalRunsTab(p: {
  runs: ReturnType<typeof useEvalRuns>;
  cases: ReturnType<typeof useEvalCases>;
  canManageEval: boolean;
  canExecuteEval: boolean;
  canReadRuns: boolean;
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
  onClearRunSelection: () => void;
  onCompareLatest: () => void;
  onOpenCreateCase: (trigger: HTMLElement) => void;
  onOpenSampleRuns: (trigger: HTMLElement) => void;
}) {
  const runItems = p.runs.data?.pages.flatMap((page) => page.items) ?? [];
  const caseItems = p.cases.data?.pages.flatMap((page) => page.items) ?? [];
  const casesEmpty = p.cases.isSuccess && caseItems.length === 0;
  const terminalRuns = runItems.filter((run) => run.status !== 'running');
  const [latestTerminal, prevTerminal] = terminalRuns;
  const rateOf = (r?: EvalRun) =>
    r && r.total > 0 ? Math.round((r.passed / r.total) * 100) : null;
  const latestRate = rateOf(latestTerminal);
  const prevRate = rateOf(prevTerminal);
  const delta = latestRate !== null && prevRate !== null ? latestRate - prevRate : null;
  const latestFailed = latestTerminal
    ? Math.max(0, latestTerminal.total - latestTerminal.passed)
    : null;
  const llmCount = caseItems.filter((item) => item.judgeMode === 'llm').length;
  const chartPoints = [...runItems]
    .filter((r) => r.status !== 'running' && r.total > 0)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((r) => ({
      label: formatDateTime(r.createdAt),
      ratePct: Math.round((r.passed / r.total) * 100),
    }));
  const effectiveRunId = p.selectedRunId ?? runItems[0]?.id ?? null;

  const kpiCards = [
    {
      label: '最近通过率',
      value: (
        <div className="flex items-baseline gap-2">
          <span className="font-mono text-2xl font-medium tabular-nums text-fg">
            {latestRate !== null ? `${latestRate}%` : '—'}
          </span>
          {delta !== null ? (
            <StatusBadge tone={delta > 0 ? 'success' : delta < 0 ? 'danger' : 'default'}>
              {delta > 0 ? `+${delta}%` : `${delta}%`}
            </StatusBadge>
          ) : null}
        </div>
      ),
      foot: latestTerminal
        ? `${latestTerminal.passed} / ${latestTerminal.total} 通过 · ${formatRelative(latestTerminal.createdAt)}`
        : '暂无已结束的运行',
    },
    {
      label: '最近失败项',
      value: (
        <span
          className={cn(
            'font-mono text-2xl font-medium tabular-nums',
            latestFailed !== null && latestFailed > 0 ? 'text-danger' : 'text-fg',
          )}
        >
          {latestFailed ?? '—'}
        </span>
      ),
      foot: latestTerminal ? evalStatusLabel[latestTerminal.status] : '等待首次运行结束',
    },
    {
      label: '用例覆盖',
      value: (
        <span className="font-mono text-2xl font-medium tabular-nums text-fg">
          {caseItems.length}
          {p.cases.hasNextPage ? '+' : ''}
        </span>
      ),
      foot: `${llmCount} LLM 评判 · ${caseItems.length - llmCount} 包含匹配`,
    },
  ];

  return (
    <ListStateBoundary
      isLoading={p.runs.isPending}
      error={p.runs.isError && !p.runs.isFetchNextPageError ? p.runs.error : undefined}
      onRetry={() => void p.runs.refetch()}
      loadingRows={3}
      isEmpty={p.runs.isSuccess && runItems.length === 0 && !p.selectedRunId}
      empty={{
        icon: <Play aria-hidden="true" />,
        title: '尚未执行过评估',
        description:
          p.cases.isSuccess && casesEmpty
            ? '先添加用例后再运行评估。'
            : p.cases.isSuccess && !casesEmpty && p.canExecuteEval
              ? '准备好用例后，点击右上角「运行评估」生成基线报告。'
              : !p.canExecuteEval
                ? '当前账户没有执行该专家评估的权限。'
                : undefined,
        action:
          p.cases.isSuccess && casesEmpty && p.canManageEval ? (
            <Button
              variant="outline"
              size="sm"
              onClick={(e) => p.onOpenCreateCase(e.currentTarget)}
            >
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建用例
            </Button>
          ) : undefined,
        secondaryAction:
          p.cases.isSuccess && casesEmpty && p.canManageEval && p.canReadRuns ? (
            <Button
              variant="outline"
              size="sm"
              onClick={(e) => p.onOpenSampleRuns(e.currentTarget)}
            >
              <Shuffle data-icon="inline-start" aria-hidden="true" /> 从运行抽样
            </Button>
          ) : undefined,
      }}
    >
      <div className="flex min-w-0 flex-col gap-5">
        {runItems.length > 0 ? (
          <div className="grid grid-cols-1 gap-3 pt-2 sm:grid-cols-2 xl:grid-cols-[repeat(3,minmax(0,1fr))_minmax(260px,1.5fr)]">
            {kpiCards.map((c) => (
              <Card key={c.label} hover="static" size="sm">
                <CardContent className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">{c.label}</span>
                  {c.value}
                  <span className="text-xs text-muted-foreground">{c.foot}</span>
                </CardContent>
              </Card>
            ))}
            <Card hover="static" size="sm">
              <CardContent className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">通过率走势</span>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={terminalRuns.length < 2}
                    title={terminalRuns.length < 2 ? '至少需要两次已结束的运行' : undefined}
                    onClick={p.onCompareLatest}
                    className="-mr-2.5"
                  >
                    <GitCompare data-icon="inline-start" aria-hidden="true" />
                    <span className="text-xs">对比最近两次</span>
                  </Button>
                </div>
                {chartPoints.length >= 2 ? (
                  <EvalPassRateChart points={chartPoints} />
                ) : (
                  <div className="flex h-24 items-center justify-center text-xs text-muted-foreground">
                    至少需要两次已结束的运行
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        ) : null}

        <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
          <div className="min-w-0 rounded-xl border bg-surface p-4">
            {effectiveRunId ? (
              <EvalRunResults
                key={effectiveRunId}
                id={effectiveRunId}
                {...(p.selectedRunId ? { onClearSelection: p.onClearRunSelection } : {})}
              />
            ) : null}
          </div>

          {runItems.length > 0 ? (
            <aside className="min-w-0 rounded-xl border bg-surface p-3 xl:sticky xl:top-0">
              <div className="flex items-center justify-between px-1 pb-2">
                <h2 className="text-sm font-medium text-fg">历史运行</h2>
                <span className="font-mono text-xs tabular-nums text-muted-foreground">
                  {runItems.length}
                  {p.runs.hasNextPage ? '+' : ''}
                </span>
              </div>
              <ul className="flex flex-col gap-1">
                {runItems.map((run) => {
                  const isSelected = run.id === effectiveRunId;
                  const passRatio =
                    run.total > 0 ? Math.min(100, Math.round((run.passed / run.total) * 100)) : 0;
                  return (
                    <li key={run.id}>
                      <PrimitiveButton
                        type="button"
                        data-row={run.id}
                        aria-label={`${formatDateTime(run.createdAt)} · ${shortId(run.id)}`}
                        aria-current={isSelected ? 'true' : undefined}
                        onClick={() => p.onSelectRun(run.id)}
                        className={cn(
                          'flex w-full flex-col gap-1.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150 ease-out-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          isSelected ? 'bg-selected text-selected-foreground' : 'hover:bg-hover',
                        )}
                      >
                        <div className="flex items-center gap-2">
                          <code className="font-mono text-xs text-muted-foreground" title={run.id}>
                            {shortId(run.id)}
                          </code>
                          <StatusBadge tone={evalStatusVariant[run.status]}>
                            {run.status === 'running' ? (
                              <span className="size-1.5 rounded-full bg-fg" aria-hidden="true" />
                            ) : null}
                            {evalStatusLabel[run.status]}
                          </StatusBadge>
                          <span
                            className="ml-auto text-xs text-muted-foreground"
                            title={formatDateTime(run.createdAt)}
                          >
                            {formatRelative(run.createdAt)}
                          </span>
                        </div>
                        <div className="flex items-center gap-2.5">
                          <Meter
                            value={passRatio}
                            min={0}
                            max={100}
                            aria-label={`通过率 ${run.passed} / ${run.total}`}
                            className="flex-1"
                          >
                            <MeterTrack>
                              <MeterIndicator
                                tone={
                                  run.status === 'failed'
                                    ? 'danger'
                                    : run.status === 'running'
                                      ? 'default'
                                      : 'success'
                                }
                              />
                            </MeterTrack>
                          </Meter>
                          <span className="font-mono text-xs tabular-nums text-fg">
                            {run.passed} / {run.total}
                          </span>
                        </div>
                      </PrimitiveButton>
                    </li>
                  );
                })}
              </ul>
              <CursorListFooter
                query={p.runs}
                errorTitle="下一页加载失败，保留已加载的运行记录"
                showEndLabel
                className="mt-3"
              />
            </aside>
          ) : null}
        </div>
      </div>
    </ListStateBoundary>
  );
}
