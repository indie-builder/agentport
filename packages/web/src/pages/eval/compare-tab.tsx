import { ArrowRight, ChevronDown, GitCompare } from 'lucide-react';
import { useState } from 'react';
import { CodeBlock } from '../../components/code-block.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary, type StatusTone } from '../../components/list-scaffold.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/ui/collapsible.js';
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from '../../components/ui/segmented-control.js';
import type { EvalResult, EvalRun } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import {
  evalComparisonStatusLabel,
  evalComparisonStatusVariant,
  evalStatusLabel,
  formatDateTime,
  shortId,
} from '../../lib/format.js';
import { useEvalComparison, type useEvalRuns } from '../../lib/queries.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';

type EvalDiffFilter = 'changed' | 'regressed' | 'all';
type EvalSearchPatch = {
  base?: string | undefined;
  head?: string | undefined;
  diff?: EvalDiffFilter | undefined;
};

function CompareSide({
  title,
  result,
  showPass,
  defaultInputsOpen = false,
}: {
  title: string;
  result: EvalResult | null;
  showPass: boolean;
  defaultInputsOpen?: boolean;
}) {
  const [inputsOpen, setInputsOpen] = useState(defaultInputsOpen);

  return (
    <div className="min-w-0">
      <div className="flex min-h-5 items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium text-fg">{title}</span>
        {showPass && result ? (
          <StatusBadge tone={result.passed ? 'success' : 'danger'}>
            {result.passed ? '通过' : '未通过'}
          </StatusBadge>
        ) : null}
      </div>
      {result ? (
        <div className="mt-2 flex flex-col gap-2">
          <div>
            <div className="text-xs text-muted-foreground">实际输出</div>
            <CodeBlock
              code={result.output || '（空）'}
              maxHeight="10rem"
              className="mt-1"
              copyLabel={`复制${title}输出`}
            />
          </div>
          {result.judgeReason ? (
            <div>
              <div className="text-xs text-muted-foreground">评判理由</div>
              <p
                className={cn(
                  'mt-0.5 whitespace-pre-wrap break-words text-xs',
                  result.passed ? 'text-muted-foreground' : 'text-danger',
                )}
              >
                {result.judgeReason}
              </p>
            </div>
          ) : null}
          <Collapsible open={inputsOpen} onOpenChange={setInputsOpen}>
            <CollapsibleTrigger className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  'transition-transform duration-150',
                  inputsOpen ? 'rotate-0' : '-rotate-90',
                )}
              />
              查看输入与期望
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="mt-1.5 flex flex-col gap-2 rounded-lg bg-sunken p-2.5 text-xs">
                <div>
                  <div className="text-muted-foreground">Prompt</div>
                  <p className="mt-0.5 whitespace-pre-wrap break-words text-fg">{result.prompt}</p>
                </div>
                <div>
                  <div className="text-muted-foreground">期望</div>
                  <p className="mt-0.5 whitespace-pre-wrap break-words text-fg">
                    {result.expectation || '（只要求有文本输出）'}
                  </p>
                </div>
              </div>
            </CollapsibleContent>
          </Collapsible>
        </div>
      ) : (
        <p className="mt-2 text-sm text-muted-foreground">
          这次运行没有记录结果，可能未执行或用例不在批次中。
        </p>
      )}
    </div>
  );
}

export function EvalCompareTab(p: {
  runs: ReturnType<typeof useEvalRuns>;
  baseId: string | null;
  headId: string | null;
  diff: EvalDiffFilter;
  terminalRuns: EvalRun[];
  onChangeSearch: (patch: EvalSearchPatch) => void;
  onBackToRuns: () => void;
}) {
  const effectiveBaseId = p.baseId ?? p.terminalRuns[1]?.id ?? '';
  const effectiveHeadId = p.headId ?? p.terminalRuns[0]?.id ?? '';
  const hasValidPair =
    effectiveBaseId !== '' && effectiveHeadId !== '' && effectiveBaseId !== effectiveHeadId;
  const comparison = useEvalComparison(
    hasValidPair ? effectiveBaseId : '',
    hasValidPair ? effectiveHeadId : '',
  );
  const [optimisticDiff, commitDiff] = useOptimisticValue(p.diff);

  if (!hasValidPair) {
    if (p.runs.isPending) return <LoadingState rows={3} />;
    if (p.runs.isError && !p.runs.isFetchNextPageError) {
      return <ErrorState error={p.runs.error} onRetry={() => void p.runs.refetch()} />;
    }
    return (
      <EmptyState
        variant="idle"
        scale="section"
        icon={<GitCompare aria-hidden="true" />}
        title="至少需要两次已结束的运行才能比较"
        description="完成至少两次评估运行后，可在此逐条对比结果变化。"
        action={
          <Button variant="outline" size="sm" onClick={p.onBackToRuns}>
            返回评估运行
          </Button>
        }
      />
    );
  }

  const optionsFor = (excludeId: string, selectedId: string) => {
    const list = p.terminalRuns
      .filter((r) => r.id !== excludeId)
      .map((r) => ({
        value: r.id,
        label: `${shortId(r.id)} · ${evalStatusLabel[r.status]} · ${formatDateTime(r.createdAt)}`,
      }));
    return list.some((o) => o.value === selectedId)
      ? list
      : [{ value: selectedId, label: `${shortId(selectedId)} · 不在当前列表` }, ...list];
  };

  const rows = comparison.data?.rows ?? [];
  const countStatus = (status: string) => rows.filter((r) => r.status === status).length;
  const regressedCount = countStatus('regressed');
  const improvedCount = countStatus('improved');
  const changedCount = rows.filter((r) => r.status !== 'unchanged').length;
  const bothFailedCount = rows.filter(
    (r) => r.status === 'unchanged' && r.head?.passed === false,
  ).length;
  const bothPassedCount = rows.filter(
    (r) => r.status === 'unchanged' && r.head?.passed === true,
  ).length;
  const visibleRows = rows.filter((row) =>
    p.diff === 'regressed'
      ? row.status === 'regressed'
      : p.diff === 'changed'
        ? row.status !== 'unchanged'
        : true,
  );

  const summaryBadges: Array<[string, number, StatusTone, boolean?]> = [
    ['退化', regressedCount, regressedCount > 0 ? 'danger' : 'default', true],
    ['改善', improvedCount, improvedCount > 0 ? 'success' : 'default', true],
    ['持续未通过', bothFailedCount, bothFailedCount > 0 ? 'warn' : 'default', true],
    ['持续通过', bothPassedCount, 'default', true],
    ['输入已变更', countStatus('changed_inputs'), 'warn'],
    ['仅基准', countStatus('base_only'), 'outline'],
    ['仅对比', countStatus('head_only'), 'outline'],
    ['无法核对', countStatus('unverified'), 'warn'],
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <FilterSelect
            value={effectiveBaseId}
            onValueChange={(next) => p.onChangeSearch({ base: next, head: effectiveHeadId })}
            options={optionsFor(effectiveHeadId, effectiveBaseId)}
            label="基准运行"
            className="w-full sm:w-64"
          />
          <ArrowRight className="shrink-0 text-muted-foreground" aria-hidden="true" />
          <FilterSelect
            value={effectiveHeadId}
            onValueChange={(next) => p.onChangeSearch({ base: effectiveBaseId, head: next })}
            options={optionsFor(effectiveBaseId, effectiveHeadId)}
            label="对比运行"
            className="w-full sm:w-64"
          />
        </div>

        <SegmentedControl<EvalDiffFilter>
          size="sm"
          aria-label="筛选对比结果"
          value={optimisticDiff}
          onValueChange={(next) =>
            next !== null &&
            next !== optimisticDiff &&
            commitDiff(next, () => p.onChangeSearch({ diff: next }))
          }
        >
          <SegmentedControlIndicator />
          {[
            { value: 'changed' as const, label: `仅变化 (${changedCount})` },
            { value: 'regressed' as const, label: `仅退化 (${regressedCount})` },
            { value: 'all' as const, label: `全部 (${rows.length})` },
          ].map((option) => (
            <SegmentedControlItem key={option.value} value={option.value}>
              {option.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>

      {comparison.isSuccess ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {summaryBadges
            .filter(([, count, , always]) => always || count > 0)
            .map(([label, count, tone]) => (
              <StatusBadge key={label} tone={tone}>
                {label} {count}
              </StatusBadge>
            ))}
          <span className="ml-auto">
            只比较相同冻结输入的结果；专家配置未固定，不构成完整可复现结论。
          </span>
        </div>
      ) : null}

      <ListStateBoundary
        isLoading={comparison.isPending}
        error={comparison.error}
        onRetry={() => void comparison.refetch()}
        loadingRows={3}
        isEmpty={visibleRows.length === 0}
        isFiltered={rows.length > 0}
        filteredEmpty={{
          title: '当前筛选下无变化项',
          description: '可切换至「全部」查看两次运行的所有用例。',
          scale: 'inline',
          action: (
            <Button variant="outline" size="sm" onClick={() => p.onChangeSearch({ diff: 'all' })}>
              查看全部
            </Button>
          ),
        }}
        empty={{
          scale: 'inline',
          icon: <GitCompare aria-hidden="true" />,
          title: '两次运行都没有结果记录',
          description: '无法比较。',
        }}
      >
        <ul aria-label="对比结果列表" className="flex flex-col gap-3 pt-2">
          {visibleRows.map((row) => {
            const showPass = row.status !== 'changed_inputs' && row.status !== 'unverified';
            const defaultInputsOpen = row.status === 'changed_inputs';
            return (
              <li key={`${effectiveBaseId}:${effectiveHeadId}:${row.key}`}>
                <Card hover="static" size="sm">
                  <CardHeader bordered>
                    <CardTitle className="flex flex-wrap items-center gap-2">
                      <StatusBadge tone={evalComparisonStatusVariant[row.status]}>
                        {evalComparisonStatusLabel[row.status]}
                      </StatusBadge>
                      <span className="min-w-0 break-words text-fg">
                        {row.base?.name ?? row.head?.name ?? '—'}
                      </span>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                      <CompareSide
                        title="基准"
                        result={row.base}
                        showPass={showPass}
                        defaultInputsOpen={defaultInputsOpen}
                      />
                      <CompareSide
                        title="对比"
                        result={row.head}
                        showPass={showPass}
                        defaultInputsOpen={defaultInputsOpen}
                      />
                    </div>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      </ListStateBoundary>

      {comparison.isError ? (
        <div className="flex justify-end">
          <Button variant="outline" size="sm" onClick={p.onBackToRuns}>
            返回评估运行
          </Button>
        </div>
      ) : null}
    </div>
  );
}
