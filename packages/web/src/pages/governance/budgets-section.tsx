import type { BudgetMetric, BudgetStatus } from '@agentport/shared';
import { EllipsisVertical, Pencil, Trash2 } from 'lucide-react';
import { type RefObject, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { Progress, ProgressIndicator, ProgressTrack } from '../../components/ui/progress.js';
import { formatCost, formatPercent } from '../../lib/format.js';
import { useBudgets, useDeleteBudget } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import { BudgetSheet, METRIC_LABEL, SCOPE_KIND_LABEL } from './budget-sheet.js';

const ENABLED_MAP = {
  on: { label: '启用', tone: 'success' },
  off: { label: '停用', tone: 'default' },
} as const;

function formatMetric(metric: BudgetMetric, value: number): string {
  if (metric === 'cost_usd_month') return formatCost(value);
  if (metric === 'documents') return `${value} 篇`;
  return `${value} 次`;
}

export function BudgetsSection({
  canManage,
  creating,
  onCreatingChange,
  createButtonRef,
}: {
  canManage: boolean;
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
  createButtonRef?: RefObject<HTMLButtonElement | null> | undefined;
}) {
  const budgets = useBudgets();
  const remove = useDeleteBudget();
  const [editing, setEditing] = useState<BudgetStatus | null>(null);
  const [deleting, setDeleting] = useState<BudgetStatus | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const rows = budgets.data ?? [];

  const columns = useMemo<DataColumn<BudgetStatus>[]>(() => {
    const base: DataColumn<BudgetStatus>[] = [
      {
        id: 'scope',
        header: '范围',
        locked: true,
        width: 'minmax(180px,1.5fr)',
        sortValue: (b) => b.scopeName,
        cell: (b) => (
          <div className="min-w-0">
            <span className="block truncate font-medium text-fg" title={b.scopeName}>
              {b.scopeName}
            </span>
            <span className="block truncate text-xs text-muted-foreground">
              {SCOPE_KIND_LABEL[b.scopeKind]}
            </span>
          </div>
        ),
      },
      col.text('metric', '指标', (b) => METRIC_LABEL[b.metric], { width: '104px' }),
      {
        id: 'usage',
        header: '已用 / 上限',
        width: 'minmax(200px,1.5fr)',
        sortValue: (b) => (b.limitValue > 0 ? b.used / b.limitValue : b.used > 0 ? 1 : 0),
        cell: (b) => {
          const ratio = b.limitValue > 0 ? b.used / b.limitValue : 1;
          const percent = Math.min(100, Math.max(0, Math.round(ratio * 100)));
          const exceeded = b.enabled && b.used >= b.limitValue;
          const near = b.enabled && !exceeded && ratio >= b.alertRatio;
          return (
            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 truncate font-mono text-xs tabular-nums text-fg">
                  {formatMetric(b.metric, b.used)} / {formatMetric(b.metric, b.limitValue)}
                </span>
                {exceeded || near ? (
                  <StatusBadge tone={exceeded ? 'danger' : 'warn'} className="shrink-0">
                    {exceeded ? '已超限' : '接近阈值'}
                  </StatusBadge>
                ) : null}
              </div>
              <Progress value={percent} gap="none" aria-label={`${b.scopeName} 用量 ${percent}%`}>
                <ProgressTrack>
                  <ProgressIndicator tone={exceeded ? 'danger' : near ? 'warning' : 'default'} />
                </ProgressTrack>
              </Progress>
            </div>
          );
        },
      },
      {
        id: 'alertRatio',
        header: '提醒阈值',
        numeric: true,
        width: '92px',
        sortValue: (b) => b.alertRatio,
        cell: (b) => formatPercent(b.alertRatio),
      },
      col.status('enabled', '状态', (b) => (b.enabled ? 'on' : 'off'), ENABLED_MAP, {
        width: '84px',
        sortValue: (b) => (b.enabled ? 1 : 0),
      }),
      col.date('updatedAt', '更新时间', (b) => b.updatedAt, { width: '128px' }),
    ];

    if (canManage) {
      base.push(
        col.actions(
          (budget) => (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="更多操作"
                    onFocus={(e) => {
                      menuTriggerRef.current = e.currentTarget;
                    }}
                    onPointerDown={(e) => {
                      menuTriggerRef.current = e.currentTarget;
                    }}
                    onClick={(e) => {
                      menuTriggerRef.current = e.currentTarget;
                    }}
                  >
                    <EllipsisVertical aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => setEditing(budget)}>
                  <Pencil aria-hidden="true" />
                  编辑
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => setDeleting(budget)}>
                  <Trash2 aria-hidden="true" />
                  删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ),
          { width: '48px' },
        ),
      );
    }

    return base;
  }, [canManage]);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ListStateBoundary
        isLoading={budgets.isPending}
        loadingRows={4}
        error={budgets.data === undefined ? budgets.error : undefined}
        refreshError={budgets.data !== undefined && budgets.isError ? budgets.error : undefined}
        onRetry={() => void budgets.refetch()}
        isEmpty={rows.length === 0}
        empty={{
          specimen: 'governance',
          title: '设置成本预算与提醒',
          description: '为个人、部门、专家或知识库配置上限，接近阈值时自动通知。',
          action: canManage ? (
            <Button variant="outline" size="sm" onClick={() => onCreatingChange(true)}>
              新建预算
            </Button>
          ) : undefined,
        }}
      >
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(b) => b.id}
          rowLabel={(b) => b.scopeName}
          label="预算列表"
          storageKey="pace.governance.budgets-columns"
        />
      </ListStateBoundary>
      <CursorListFooter className="pt-2" query={budgets} label="预算" />

      {creating ? (
        <BudgetSheet
          onClose={() => onCreatingChange(false)}
          {...(createButtonRef
            ? {
                finalFocus: () =>
                  createButtonRef.current?.isConnected ? createButtonRef.current : null,
              }
            : {})}
        />
      ) : null}
      {editing ? (
        <BudgetSheet
          budget={editing}
          onClose={() => setEditing(null)}
          finalFocus={() => (menuTriggerRef.current?.isConnected ? menuTriggerRef.current : null)}
        />
      ) : null}
      {deleting ? (
        <ConfirmDialog
          open
          title="删除预算"
          description={`删除后「${deleting.scopeName}」不再按此上限提醒。`}
          finalFocus={() => (menuTriggerRef.current?.isConnected ? menuTriggerRef.current : null)}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await remove.mutateAsync(deleting.id);
            toastSuccess('预算已删除');
          }}
        />
      ) : null}
    </div>
  );
}
