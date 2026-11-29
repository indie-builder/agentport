import type { CostGroupBy, CostSummary } from '@agentport/shared';
import { Activity, Coins, Cpu, Layers } from 'lucide-react';
import { useMemo } from 'react';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { MetricCard, MetricGrid } from '../../components/metric-card.js';
import { formatCost, formatDate, formatTokenCount, formatTokens } from '../../lib/format.js';
import { useCostSummary } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';

export const COST_GROUPS: readonly { value: CostGroupBy; label: string }[] = [
  { value: 'user', label: '按人' },
  { value: 'department', label: '按部门' },
  { value: 'model', label: '按模型' },
];

export const COST_WINDOWS = [7, 30, 90] as const;

type CostGroupRow = CostSummary['groups'][number];

function numCol(
  id: string,
  header: string,
  width: string,
  get: (row: CostGroupRow) => number,
  format: (v: number) => string,
  strong = false,
): DataColumn<CostGroupRow> {
  return {
    id,
    header,
    numeric: true,
    width,
    sortValue: get,
    cell: (g) => (strong ? <span className="text-fg">{format(get(g))}</span> : format(get(g))),
  };
}

export function CostSection({ days, groupBy }: { days: 7 | 30 | 90; groupBy: CostGroupBy }) {
  const summary = useCostSummary(days, groupBy);
  const groups = summary.data?.groups ?? [];

  const totals = useMemo(() => {
    let costUsd = 0;
    let runs = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    for (const g of groups) {
      costUsd += g.costUsd;
      runs += g.runs;
      inputTokens += g.inputTokens;
      outputTokens += g.outputTokens;
    }
    return { costUsd, runs, inputTokens, outputTokens };
  }, [groups]);

  const groupHeader = groupBy === 'user' ? '用户' : groupBy === 'department' ? '部门' : '模型';

  const columns: DataColumn<CostGroupRow>[] = [
    col.text('label', groupHeader, (g) => g.label, {
      locked: true,
      width: 'minmax(180px,1.6fr)',
      strong: true,
      fallback: '未记录',
      sortValue: (g) => g.label || g.key,
    }),
    numCol('runs', '运行数', '100px', (g) => g.runs, formatTokenCount),
    numCol('costUsd', '成本', '112px', (g) => g.costUsd, formatCost, true),
    numCol('inputTokens', '输入 token', '112px', (g) => g.inputTokens, formatTokens),
    numCol('outputTokens', '输出 token', '112px', (g) => g.outputTokens, formatTokens),
  ];

  return (
    <ListStateBoundary
      isLoading={summary.isPending}
      loadingRows={4}
      error={summary.isError && !summary.data ? summary.error : undefined}
      refreshError={summary.isError && summary.data ? summary.error : undefined}
      onRetry={() => void summary.refetch()}
      isEmpty={false}
    >
      <div className="flex min-w-0 flex-col gap-5">
        {summary.data ? (
          <MetricGrid columns={4}>
            <MetricCard
              label="总成本"
              value={formatCost(totals.costUsd)}
              hint={`${formatDate(summary.data.since)} 起`}
              icon={Coins}
            />
            <MetricCard
              label="运行次数"
              value={formatTokenCount(totals.runs)}
              hint={`近 ${days} 天`}
              icon={Activity}
            />
            <MetricCard
              label="Token 总量"
              value={formatTokens(totals.inputTokens + totals.outputTokens)}
              hint={`输入 ${formatTokens(totals.inputTokens)} · 输出 ${formatTokens(totals.outputTokens)}`}
              icon={Cpu}
            />
            <MetricCard
              label="统计对象数"
              value={formatTokenCount(groups.length)}
              hint={
                groupBy === 'user'
                  ? '按人统计'
                  : groupBy === 'department'
                    ? '按部门统计'
                    : '按模型统计'
              }
              icon={Layers}
            />
          </MetricGrid>
        ) : null}

        <ListStateBoundary
          isLoading={false}
          isEmpty={Boolean(summary.data) && groups.length === 0}
          empty={{
            variant: 'idle',
            scale: 'section',
            icon: <Coins className="size-5" aria-hidden="true" />,
            title: '当前窗口内没有产生运行成本',
            description: '专家运行后将按所选维度自动汇总。',
          }}
        >
          <DataTable
            rows={groups}
            columns={columns}
            rowKey={(g) => g.key}
            rowLabel={(g) => g.label || g.key}
            label="成本汇总"
            storageKey="pace.governance.cost-columns"
            initialSorting={[{ id: 'costUsd', desc: true }]}
            hideRowCount
          />
        </ListStateBoundary>
      </div>
    </ListStateBoundary>
  );
}
