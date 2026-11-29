import type { ModelProvider } from '@agentport/shared';
import type { MenuController } from '@ui-sdk/react/menu';
import { Activity, CirclePause, CirclePlay, EllipsisVertical, Pencil, Trash2 } from 'lucide-react';
import type { DataColumn } from '../../components/data-table.js';
import { MappedStatusBadge } from '../../components/list-scaffold.js';
import { RecordRows } from '../../components/record-rows.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../../components/ui/card.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { formatCost, formatTokens } from '../../lib/format.js';
import { col } from '../../lib/table-columns.js';
import {
  baseHost,
  ENABLED_STATUS_MAP,
  HEALTH_STATUS_MAP,
  providerCapabilityLabel,
} from './provider-inspector-sheet.js';

function ProviderMoreTrigger({
  provider,
  menu,
  onTrigger,
}: {
  provider: ModelProvider;
  menu: MenuController<ModelProvider>;
  onTrigger: (el: HTMLElement) => void;
}) {
  return (
    <DropdownMenuTrigger
      controller={menu}
      payload={provider}
      render={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`更多操作 ${provider.name}`}
          onFocus={(e) => onTrigger(e.currentTarget)}
          onPointerDown={(e) => onTrigger(e.currentTarget)}
          onClick={(e) => onTrigger(e.currentTarget)}
        >
          <EllipsisVertical aria-hidden="true" />
        </Button>
      }
    />
  );
}

export function buildProviderColumns({
  canManage,
  rowMenu,
  onInspect,
  onMenuTrigger,
}: {
  canManage: boolean;
  rowMenu: MenuController<ModelProvider>;
  onInspect: (p: ModelProvider, el: HTMLElement) => void;
  onMenuTrigger: (el: HTMLElement) => void;
}): DataColumn<ModelProvider>[] {
  return [
    {
      id: 'name',
      header: '名称',
      locked: true,
      width: 'minmax(180px,1.5fr)',
      sortValue: (p) => p.name,
      cell: (p) => (
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate font-medium text-fg" title={p.name}>
            {p.name}
          </span>
          <MappedStatusBadge
            value={p.enabled ? 'enabled' : 'disabled'}
            map={ENABLED_STATUS_MAP}
            className="shrink-0"
          />
        </div>
      ),
    },
    {
      id: 'capability',
      header: '能力/类型',
      width: 'minmax(140px,1fr)',
      sortValue: (p) => p.models.length,
      cell: (p) => (
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-xs text-fg">{providerCapabilityLabel(p.models)}</span>
          <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
            {p.models.length} 个模型
          </span>
        </div>
      ),
    },
    {
      id: 'priority',
      header: '优先级',
      numeric: true,
      width: '84px',
      sortValue: (p) => p.priority,
      cell: (p) => p.priority,
    },
    {
      id: 'monthlyBudget',
      header: '月预算',
      numeric: true,
      width: '108px',
      sortValue: (p) => p.monthlyBudgetUsd,
      cell: (p) =>
        p.monthlyBudgetUsd === null ? (
          <span className="text-muted-foreground">未设预算</span>
        ) : (
          <span className="tabular-nums text-fg">{formatCost(p.monthlyBudgetUsd)}</span>
        ),
    },
    {
      id: 'usage',
      header: '本月用量',
      numeric: true,
      width: '116px',
      sortValue: (p) => p.usage.costUsd,
      cell: (p) => (
        <span
          className="block truncate tabular-nums text-fg"
          title={`${p.usage.requests} 次请求 · ${formatTokens(p.usage.inputTokens)} 输入 / ${formatTokens(p.usage.outputTokens)} 输出`}
        >
          {formatCost(p.usage.costUsd)}
        </span>
      ),
    },
    col.mono('baseUrl', '端点地址', (p) => baseHost(p.baseUrl), {
      hiddenByDefault: true,
      width: 'minmax(160px,1fr)',
    }),
    col.mono('models', '支持模型', (p) => (p.models.length > 0 ? p.models.join(', ') : null), {
      hiddenByDefault: true,
      width: 'minmax(180px,1.2fr)',
    }),
    col.status('health', '健康状态', (p) => p.health.state, HEALTH_STATUS_MAP, {
      hiddenByDefault: true,
      width: '104px',
    }),
    col.text('lastError', '最近错误', (p) => p.lastError, {
      hiddenByDefault: true,
      muted: true,
      width: 'minmax(160px,1fr)',
    }),
    col.text('credential', '凭证状态', (p) => (p.hasCredential ? '已配置' : '未配置'), {
      hiddenByDefault: true,
      muted: true,
      width: '92px',
      sortValue: (p) => (p.hasCredential ? 1 : 0),
    }),
    {
      id: 'requests',
      header: '本月请求',
      hiddenByDefault: true,
      numeric: true,
      width: '92px',
      sortValue: (p) => p.usage.requests,
      cell: (p) => p.usage.requests,
    },
    col.date('updatedAt', '更新时间', (p) => p.updatedAt, {
      mode: 'relative',
      hiddenByDefault: true,
      width: '108px',
    }),
    col.actions(
      (p) => (
        <>
          <Button
            variant="ghost"
            size="sm"
            aria-label={`查看供应商 ${p.name} 详情`}
            onClick={(e) => onInspect(p, e.currentTarget)}
          >
            详情
          </Button>
          {canManage ? (
            <ProviderMoreTrigger provider={p} menu={rowMenu} onTrigger={onMenuTrigger} />
          ) : null}
        </>
      ),
      { width: canManage ? '116px' : '84px' },
    ),
  ];
}

export function ProviderCardsGrid({
  providers,
  canManage,
  testingId,
  rowMenu,
  onInspect,
  onTest,
  onMenuTrigger,
}: {
  providers: readonly ModelProvider[];
  canManage: boolean;
  testingId: string | undefined;
  rowMenu: MenuController<ModelProvider>;
  onInspect: (p: ModelProvider, el: HTMLElement) => void;
  onTest: (p: ModelProvider) => void;
  onMenuTrigger: (el: HTMLElement) => void;
}) {
  return (
    <ul
      aria-label="模型供应商列表"
      className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-4 pt-2"
    >
      {providers.map((p) => (
        <li key={p.id} className="min-w-0">
          <Card size="sm" hover="shadow" className="h-full">
            <CardHeader className="grid-cols-[minmax(0,1fr)_auto]! items-center">
              <CardTitle className="min-w-0 truncate" title={p.name}>
                {p.name}
              </CardTitle>
              <CardAction className="col-start-2 row-start-1 flex items-center gap-1 self-center">
                <MappedStatusBadge
                  value={p.enabled ? 'enabled' : 'disabled'}
                  map={ENABLED_STATUS_MAP}
                />
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-1 flex-col gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {p.models.length > 0 ? (
                  <>
                    {p.models.slice(0, 3).map((m) => (
                      <StatusBadge key={m} tone="mono" title={m} className="max-w-full">
                        <span className="truncate">{m}</span>
                      </StatusBadge>
                    ))}
                    {p.models.length > 3 ? (
                      <StatusBadge tone="outline">+{p.models.length - 3}</StatusBadge>
                    ) : null}
                  </>
                ) : (
                  <span className="text-xs text-muted-foreground">未配置模型</span>
                )}
              </div>
              <RecordRows
                rows={[
                  {
                    label: '健康 · 优先级',
                    value: (
                      <span className="inline-flex items-center gap-2">
                        <MappedStatusBadge value={p.health.state} map={HEALTH_STATUS_MAP} />
                        <span className="font-mono text-xs text-muted-foreground tabular-nums">
                          #{p.priority}
                        </span>
                      </span>
                    ),
                  },
                  {
                    label: '本月用量 / 预算',
                    value: (
                      <span className="tabular-nums">
                        {formatCost(p.usage.costUsd)}
                        <span className="text-muted-foreground">
                          {' '}
                          /{' '}
                          {p.monthlyBudgetUsd === null
                            ? '未设预算'
                            : formatCost(p.monthlyBudgetUsd)}
                        </span>
                      </span>
                    ),
                  },
                ]}
              />
            </CardContent>
            <CardFooter className="justify-end gap-1">
              <Button
                variant="ghost"
                size="sm"
                aria-label={`查看供应商 ${p.name} 详情`}
                onClick={(e) => onInspect(p, e.currentTarget)}
              >
                详情
              </Button>
              {canManage ? (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`测试供应商 ${p.name} 连通性`}
                    disabled={testingId === p.id}
                    onClick={() => onTest(p)}
                  >
                    测试连通
                  </Button>
                  <ProviderMoreTrigger provider={p} menu={rowMenu} onTrigger={onMenuTrigger} />
                </>
              ) : null}
            </CardFooter>
          </Card>
        </li>
      ))}
    </ul>
  );
}

export function ProviderRowDropdown({
  controller,
  canManage,
  testingId,
  togglingId,
  onTest,
  onEdit,
  onToggleEnabled,
  onDelete,
}: {
  controller: MenuController<ModelProvider>;
  canManage: boolean;
  testingId: string | undefined;
  togglingId: string | undefined;
  onTest: (p: ModelProvider) => void;
  onEdit: (p: ModelProvider) => void;
  onToggleEnabled: (p: ModelProvider) => void;
  onDelete: (p: ModelProvider) => void;
}) {
  return (
    <DropdownMenu controller={controller}>
      <DropdownMenuContent align="end" sideOffset={4} className="w-36">
        {(state) => {
          const p = state.payload as ModelProvider | undefined;
          if (!p || !canManage) return null;
          return (
            <>
              <DropdownMenuGroup>
                <DropdownMenuItem disabled={testingId === p.id} onSelect={() => onTest(p)}>
                  <Activity aria-hidden="true" /> 测试连通
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => onEdit(p)}>
                  <Pencil aria-hidden="true" /> 编辑
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={togglingId === p.id}
                  onSelect={() => onToggleEnabled(p)}
                >
                  {p.enabled ? (
                    <CirclePause aria-hidden="true" />
                  ) : (
                    <CirclePlay aria-hidden="true" />
                  )}
                  {p.enabled ? '停用' : '启用'}
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => onDelete(p)}>
                <Trash2 aria-hidden="true" /> 删除
              </DropdownMenuItem>
            </>
          );
        }}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
