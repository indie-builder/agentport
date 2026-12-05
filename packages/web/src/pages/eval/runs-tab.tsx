import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { ChevronDown, Download, GitCompare, Play, Plus, Shuffle } from 'lucide-react';
import { type RefObject, useState } from 'react';
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts';
import { CodeBlock } from '../../components/code-block.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { PageNote } from '../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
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
import { ApiError, api, type EvalCase, type EvalResult, type EvalRun } from '../../lib/api.js';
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

export type EvalTab = 'runs' | 'cases' | 'compare';
export type EvalDiffFilter = 'changed' | 'regressed' | 'all';
export type EvalCaseFilter = 'all' | 'llm' | 'contains' | 'tools';
export type EvalSearchPatch = {
  agent?: string | undefined;
  tab?: EvalTab | undefined;
  run?: string | undefined;
  failedOnly?: string | undefined;
  caseId?: string | undefined;
  base?: string | undefined;
  head?: string | undefined;
  diff?: EvalDiffFilter | undefined;
  q?: string | undefined;
  filter?: EvalCaseFilter | undefined;
};

export type EvalCtx = {
  runs: ReturnType<typeof useEvalRuns>;
  cases: ReturnType<typeof useEvalCases>;
  runItems: EvalRun[];
  caseItems: EvalCase[];
  canManage: boolean;
  canRead: boolean;
  canExecute: boolean;
  canReadRuns: boolean;
  createButtonRef: RefObject<HTMLButtonElement | null>;
  importPending: boolean;
  exporting: boolean;
  setSearch: (patch: EvalSearchPatch, replace?: boolean) => void;
  onImportFile: (file: File) => void;
  onExportJson: () => void;
  onCreateCase: (el: HTMLElement) => void;
  onSampleRuns: (el: HTMLElement) => void;
  onEditCase: (tc: EvalCase, el: HTMLElement) => void;
  onDeleteCase: (tc: EvalCase, el: HTMLElement) => void;
};

export const LabeledText = ({
  label,
  text,
  className,
  box,
}: {
  label: string;
  text: string;
  className?: string;
  box?: boolean;
}) => (
  <div>
    <div className="text-xs text-muted-foreground">{label}</div>
    <p
      className={cn(
        'whitespace-pre-wrap break-words',
        box ? 'mt-1 rounded-lg bg-sunken p-3 text-fg' : 'mt-0.5 text-fg',
        className,
      )}
    >
      {text}
    </p>
  </div>
);

const CHART_CFG = {
  ratePct: { label: '通过率', color: 'var(--color-chart-runs)' },
} satisfies ChartConfig;
const ROW_BTN =
  'flex w-full flex-col gap-1.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150 ease-out-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function EvalResultRow({ result: r, backTo }: { result: EvalResult; backTo: string }) {
  const [open, setOpen] = useState(!r.passed);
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
            !open && '-rotate-90',
          )}
        />
        <StatusBadge tone={r.passed ? 'success' : 'danger'}>
          {r.passed ? '通过' : '未通过'}
        </StatusBadge>
        <span className="min-w-0 flex-1 text-sm font-medium text-fg [overflow-wrap:anywhere]">
          {r.name}
        </span>
        {!open && !r.passed && r.judgeReason && (
          <span className="max-w-xs truncate text-xs text-danger">{r.judgeReason}</span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-2.5 flex flex-col gap-3 rounded-lg bg-sunken p-3 text-sm">
          {r.judgeReason && (
            <LabeledText
              label="评判理由"
              text={r.judgeReason}
              className={r.passed ? 'text-fg' : 'text-danger'}
            />
          )}
          <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
            <LabeledText label="Prompt" text={r.prompt} />
            <LabeledText label="期望" text={r.expectation || '（只要求有文本输出）'} />
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">实际输出</span>
              {r.runId && (
                <Link
                  to="/runs/$runId"
                  params={{ runId: r.runId }}
                  search={{ backTo }}
                  className="text-xs text-fg underline underline-offset-4"
                >
                  查看运行
                </Link>
              )}
            </div>
            <CodeBlock
              code={r.output || '（空）'}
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

function EvalRunResults({ id, onClear }: { id: string; onClear?: () => void }) {
  const detail = useEvalRun(id);
  const location = useLocation();
  const search = useSearch({ from: '/_shell/eval' });
  const navigate = useNavigate();
  const [exporting, setExporting] = useState<'json' | 'csv' | null>(null);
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
        {missing && onClear && (
          <div className="flex justify-end">
            <Button variant="outline" size="sm" onClick={onClear}>
              返回最近运行
            </Button>
          </div>
        )}
      </div>
    );
  }

  const { results, evalRun } = detail.data;
  const failedCount = results.filter((r) => !r.passed).length;
  const visible = onlyFailed ? results.filter((r) => !r.passed) : results;
  const running = evalRun.status === 'running';
  const pending = Math.max(0, evalRun.total - results.length);
  const toggleFailed = () =>
    void navigate({ to: '/eval', search: { ...search, failedOnly: onlyFailed ? undefined : '1' } });

  const exportAs = async (fmt: 'json' | 'csv') => {
    setExporting(fmt);
    try {
      if (fmt === 'json') downloadJson(await api.exportEvalRun(id), 'eval-result.json');
      else {
        const csv = toCsv(
          ['用例名', '结果', 'Prompt', '期望', '输出', '运行ID'],
          visible.map((r) => [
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
    } catch (err) {
      toastError(err);
    } finally {
      setExporting(null);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {detail.isError && (
        <ErrorState
          error={detail.error}
          title="刷新失败，内容仍是上次结果"
          onRetry={() => void detail.refetch()}
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-medium text-fg">运行明细</h2>
          <code className="font-mono text-xs text-muted-foreground" title={evalRun.id}>
            {shortId(evalRun.id)}
          </code>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {failedCount > 0 && (
            <Button variant="outline" size="sm" aria-pressed={onlyFailed} onClick={toggleFailed}>
              {onlyFailed ? '显示全部' : `只看未通过（${failedCount}）`}
            </Button>
          )}
          {results.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              disabled={exporting === 'csv'}
              aria-busy={exporting === 'csv'}
              onClick={() => void exportAs('csv')}
            >
              <Download data-icon="inline-start" aria-hidden="true" />
              {exporting === 'csv' ? '导出中…' : '导出 CSV'}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={running || exporting === 'json'}
            aria-busy={exporting === 'json'}
            title={running ? '运行结束后可导出' : undefined}
            onClick={() => void exportAs('json')}
          >
            <Download data-icon="inline-start" aria-hidden="true" />
            {exporting === 'json' ? '导出中…' : '导出结果'}
          </Button>
        </div>
      </div>

      <div
        data-slot="eval-run-summary"
        aria-live="polite"
        className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b pb-3 text-sm"
      >
        <StatusBadge tone={evalStatusVariant[evalRun.status]}>
          {running && <span className="size-1.5 rounded-full bg-fg" aria-hidden="true" />}
          {evalStatusLabel[evalRun.status]}
        </StatusBadge>
        {(
          [
            ['已记录', `${results.length} / ${evalRun.total}`],
            ['无记录', pending],
            ['通过', evalRun.passed],
            ['未通过', failedCount],
          ] as const
        ).map(([k, v]) => (
          <span key={k} className="text-muted-foreground">
            {k} <span className="font-mono tabular-nums text-fg">{v}</span>
          </span>
        ))}
        <span className="ml-auto text-xs text-muted-foreground">
          导出已记录结果；专家配置未固定，文件不构成完整复现包。
        </span>
      </div>

      {evalRun.status === 'failed' && evalRun.error !== null && (
        <PageNote
          tone="danger"
          title={results.length ? '评估失败' : '评估失败，未生成结果'}
          description={
            <span className="[overflow-wrap:anywhere]">{evalRun.error} 请检查后重新运行评估。</span>
          }
        />
      )}
      {evalRun.status === 'cancelled' && (
        <PageNote
          title="已停止后续用例"
          description={
            pending > 0
              ? `后续用例不会再开始；有 ${pending} 条用例没有结果记录，当前用例可能仍在执行。`
              : '后续用例不会再开始；已记录的结果保留。'
          }
        />
      )}
      {!results.length ? (
        evalRun.status !== 'failed' && (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<Play aria-hidden="true" />}
            title={
              running
                ? '正在逐个执行用例…'
                : evalRun.status === 'cancelled'
                  ? '后续用例已停止，没有结果记录'
                  : '评估已完成，没有结果记录'
            }
          />
        )
      ) : onlyFailed && !visible.length ? (
        <EmptyState
          variant="clear"
          scale="inline"
          title="本次评估全部用例均已通过"
          action={
            <Button variant="outline" size="sm" onClick={toggleFailed}>
              显示全部
            </Button>
          }
        />
      ) : (
        <ul>
          {visible.map((r) => (
            <EvalResultRow
              key={r.caseId ?? `${r.name}\u0000${r.prompt}`}
              result={r}
              backTo={location.href}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

export function EvalRunsTab({
  ctx,
  selectedRunId,
}: {
  ctx: EvalCtx;
  selectedRunId: string | null;
}) {
  const { runs, cases, runItems, caseItems } = ctx;
  if (runs.isPending) return <LoadingState rows={3} />;
  if (runs.isError && !runs.isFetchNextPageError)
    return <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />;

  const casesEmpty = cases.isSuccess && !caseItems.length;
  if (runs.isSuccess && !runItems.length && !selectedRunId) {
    return (
      <EmptyState
        variant="idle"
        scale="section"
        icon={<Play aria-hidden="true" />}
        title="尚未执行过评估"
        description={
          casesEmpty
            ? '先添加用例后再运行评估。'
            : cases.isSuccess && ctx.canExecute
              ? '准备好用例后，点击右上角「运行评估」生成基线报告。'
              : !ctx.canExecute
                ? '当前账户没有执行该专家评估的权限。'
                : undefined
        }
        action={
          casesEmpty && ctx.canManage ? (
            <Button variant="outline" size="sm" onClick={(e) => ctx.onCreateCase(e.currentTarget)}>
              <Plus data-icon="inline-start" aria-hidden="true" />
              新建用例
            </Button>
          ) : undefined
        }
        secondaryAction={
          casesEmpty && ctx.canManage && ctx.canReadRuns ? (
            <Button variant="outline" size="sm" onClick={(e) => ctx.onSampleRuns(e.currentTarget)}>
              <Shuffle data-icon="inline-start" aria-hidden="true" />
              从运行抽样
            </Button>
          ) : undefined
        }
      />
    );
  }

  const terminal = runItems.filter((r) => r.status !== 'running');
  const [latest, prev] = terminal;
  const pct = (r?: EvalRun) => (r && r.total > 0 ? Math.round((r.passed / r.total) * 100) : null);
  const lr = pct(latest);
  const pr = pct(prev);
  const delta = lr !== null && pr !== null ? lr - pr : null;
  const failed = latest ? Math.max(0, latest.total - latest.passed) : null;
  const llmCount = caseItems.filter((i) => i.judgeMode === 'llm').length;
  const points = terminal
    .filter((r) => r.total > 0)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((r) => ({
      label: formatDateTime(r.createdAt),
      ratePct: Math.round((r.passed / r.total) * 100),
    }));
  const activeId = selectedRunId ?? runItems[0]?.id ?? null;

  const stats = [
    {
      label: '最近通过率',
      value: lr !== null ? `${lr}%` : '—',
      badge: delta !== null && (
        <StatusBadge tone={delta > 0 ? 'success' : delta < 0 ? 'danger' : 'default'}>
          {delta > 0 ? `+${delta}%` : `${delta}%`}
        </StatusBadge>
      ),
      hint: latest
        ? `${latest.passed} / ${latest.total} 通过 · ${formatRelative(latest.createdAt)}`
        : '暂无已结束的运行',
    },
    {
      label: '最近失败项',
      value: failed ?? '—',
      danger: Boolean(failed),
      hint: latest ? evalStatusLabel[latest.status] : '等待首次运行结束',
    },
    {
      label: '用例覆盖',
      value: `${caseItems.length}${cases.hasNextPage ? '+' : ''}`,
      hint: `${llmCount} LLM 评判 · ${caseItems.length - llmCount} 包含匹配`,
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {runItems.length > 0 && (
        <div className="grid grid-cols-1 gap-3 pt-2 sm:grid-cols-2 xl:grid-cols-[repeat(3,minmax(0,1fr))_minmax(260px,1.5fr)]">
          {stats.map((s) => (
            <Card key={s.label} hover="static" size="sm">
              <CardContent className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">{s.label}</span>
                <div className="flex items-baseline gap-2">
                  <span
                    className={cn(
                      'font-mono text-2xl font-medium tabular-nums',
                      s.danger ? 'text-danger' : 'text-fg',
                    )}
                  >
                    {s.value}
                  </span>
                  {s.badge}
                </div>
                <span className="text-xs text-muted-foreground">{s.hint}</span>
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
                  disabled={terminal.length < 2}
                  title={terminal.length < 2 ? '至少需要两次已结束的运行' : undefined}
                  onClick={() =>
                    latest &&
                    prev &&
                    ctx.setSearch({ tab: 'compare', base: prev.id, head: latest.id })
                  }
                  className="-mr-2.5"
                >
                  <GitCompare data-icon="inline-start" aria-hidden="true" />
                  <span className="text-xs">对比最近两次</span>
                </Button>
              </div>
              {points.length >= 2 ? (
                <div aria-hidden="true">
                  <ChartContainer config={CHART_CFG} className="aspect-auto h-24 w-full">
                    <LineChart
                      accessibilityLayer={false}
                      data={points}
                      margin={{ top: 4, right: 6, bottom: 0, left: 0 }}
                    >
                      <CartesianGrid vertical={false} />
                      <XAxis dataKey="label" hide />
                      <YAxis
                        domain={[0, 100]}
                        ticks={[0, 50, 100]}
                        allowDecimals={false}
                        axisLine={false}
                        tickLine={false}
                        tickMargin={4}
                        width={32}
                        tickFormatter={(v: number) => `${v}%`}
                      />
                      <ChartTooltip
                        cursor={false}
                        content={<ChartTooltipContent indicator="line" />}
                      />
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
              ) : (
                <div className="flex h-24 items-center justify-center text-xs text-muted-foreground">
                  至少需要两次已结束的运行
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 rounded-xl border bg-surface p-4">
          {activeId && (
            <EvalRunResults
              key={activeId}
              id={activeId}
              {...(selectedRunId
                ? { onClear: () => ctx.setSearch({ run: undefined, failedOnly: undefined }) }
                : {})}
            />
          )}
        </div>
        {runItems.length > 0 && (
          <aside className="min-w-0 rounded-xl border bg-surface p-3 xl:sticky xl:top-0">
            <div className="flex items-center justify-between px-1 pb-2">
              <h2 className="text-sm font-medium text-fg">历史运行</h2>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {runItems.length}
                {runs.hasNextPage ? '+' : ''}
              </span>
            </div>
            <ul className="flex flex-col gap-1">
              {runItems.map((r) => {
                const sel = r.id === activeId;
                const ratio =
                  r.total > 0 ? Math.min(100, Math.round((r.passed / r.total) * 100)) : 0;
                return (
                  <li key={r.id}>
                    <ButtonPrimitive
                      type="button"
                      data-row={r.id}
                      aria-label={`${formatDateTime(r.createdAt)} · ${shortId(r.id)}`}
                      aria-current={sel ? 'true' : undefined}
                      onClick={() => ctx.setSearch({ run: r.id, failedOnly: undefined })}
                      className={cn(
                        ROW_BTN,
                        sel ? 'bg-selected text-selected-foreground' : 'hover:bg-hover',
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <code className="font-mono text-xs text-muted-foreground" title={r.id}>
                          {shortId(r.id)}
                        </code>
                        <StatusBadge tone={evalStatusVariant[r.status]}>
                          {r.status === 'running' && (
                            <span className="size-1.5 rounded-full bg-fg" aria-hidden="true" />
                          )}
                          {evalStatusLabel[r.status]}
                        </StatusBadge>
                        <span
                          className="ml-auto text-xs text-muted-foreground"
                          title={formatDateTime(r.createdAt)}
                        >
                          {formatRelative(r.createdAt)}
                        </span>
                      </div>
                      <div className="flex items-center gap-2.5">
                        <Meter
                          value={ratio}
                          min={0}
                          max={100}
                          aria-label={`通过率 ${r.passed} / ${r.total}`}
                          className="flex-1"
                        >
                          <MeterTrack>
                            <MeterIndicator
                              tone={
                                r.status === 'failed'
                                  ? 'danger'
                                  : r.status === 'running'
                                    ? 'default'
                                    : 'success'
                              }
                            />
                          </MeterTrack>
                        </Meter>
                        <span className="font-mono text-xs tabular-nums text-fg">
                          {r.passed} / {r.total}
                        </span>
                      </div>
                    </ButtonPrimitive>
                  </li>
                );
              })}
            </ul>
            <CursorListFooter
              query={runs}
              errorTitle="下一页加载失败，保留已加载的运行记录"
              showEndLabel
              className="mt-3"
            />
          </aside>
        )}
      </div>
    </div>
  );
}
