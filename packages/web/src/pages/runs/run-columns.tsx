import type { DataColumn } from '../../components/data-table.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { Button } from '../../components/ui/button.js';
import type { RunListItem } from '../../lib/api.js';
import {
  formatCost,
  formatDuration,
  formatTokens,
  runTriggerLabel,
  shortId,
} from '../../lib/format.js';
import { col } from '../../lib/table-columns.js';
import { ExpandableError } from './run-card.js';

export function createRunColumns(
  onPreview: (runId: string, trigger: HTMLElement) => void,
): DataColumn<RunListItem>[] {
  return [
    col.mono('id', '运行 ID', (run) => run.id, {
      locked: true,
      width: '148px',
      format: shortId,
    }),
    col.text('agent', '专家', (run) => run.agentName, {
      locked: true,
      width: 'minmax(140px,1fr)',
      fallback: '已删除的专家',
    }),
    {
      id: 'status',
      header: '状态',
      width: '104px',
      sortValue: (run) => run.status,
      cell: (run) => <RunStatusBadge status={run.status} />,
    },
    col.date('startedAt', '开始', (run) => run.startedAt, { mode: 'relative', width: '96px' }),
    {
      id: 'latency',
      header: '耗时',
      numeric: true,
      width: '80px',
      sortValue: (run) => run.latencyMs ?? null,
      cell: (run) => formatDuration(run.latencyMs),
    },
    {
      id: 'cost',
      header: '成本',
      numeric: true,
      width: '80px',
      sortValue: (run) => run.costUsd ?? null,
      cell: (run) => formatCost(run.costUsd),
    },
    {
      id: 'turns',
      header: '轮次',
      numeric: true,
      hiddenByDefault: true,
      width: '64px',
      sortValue: (run) => run.turns ?? null,
      cell: (run) => run.turns ?? '—',
    },
    {
      id: 'tokens',
      header: 'Tokens',
      numeric: true,
      hiddenByDefault: true,
      width: '104px',
      sortValue: (run) => (run.inputTokens ?? 0) + (run.outputTokens ?? 0),
      cell: (run) => (
        <span title={`输入 ${run.inputTokens ?? '—'} / 输出 ${run.outputTokens ?? '—'}`}>
          {formatTokens(run.inputTokens)} / {formatTokens(run.outputTokens)}
        </span>
      ),
    },
    col.text('trigger', '来源', (run) => (run.trigger ? runTriggerLabel[run.trigger] : null), {
      hiddenByDefault: true,
      width: '88px',
    }),
    {
      id: 'error',
      header: '错误',
      width: 'minmax(140px,1fr)',
      cell: (run) =>
        run.error ? (
          <ExpandableError error={run.error} />
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    col.actions(
      (run) => (
        <Button
          variant="ghost"
          size="sm"
          aria-label={`速览运行 ${shortId(run.id)}`}
          onClick={(event) => {
            event.stopPropagation();
            onPreview(run.id, event.currentTarget);
          }}
        >
          速览
        </Button>
      ),
      { width: '72px' },
    ),
  ];
}
