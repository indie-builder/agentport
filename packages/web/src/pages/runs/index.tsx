import {
  type RunTrigger,
  runStatusSchema,
  runTriggerSchema,
  utcWindowStart,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Download, EllipsisVertical, RefreshCw } from 'lucide-react';
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import type { DataColumn } from '../../components/data-table.js';
import { FilterPopover } from '../../components/filter-popover.js';
import { FilterSelect } from '../../components/filter-select.js';
import { EntityCard, DataView as ListDataView } from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { ActiveFilterChips, ErrorState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { api, type RunListItem, type RunStatus } from '../../lib/api.js';
import { downloadBlob, downloadJson } from '../../lib/browser-files.js';
import { cn } from '../../lib/cn.js';
import { toCsv } from '../../lib/csv.js';
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatRelative,
  formatTokens,
  runStatusLabel,
  runTriggerLabel,
  shortId,
  timeRangeOptions,
} from '../../lib/format.js';
import { meQuery, useAgents, useRuns } from '../../lib/queries.js';
import { buildFilterChips, patchSearch, type SearchPatch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastError } from '../../lib/toast.js';
import { RunPreviewSheet } from './run-panels.js';

const numCol = (
  id: string,
  header: string,
  width: string,
  sortValue: (r: RunListItem) => number | null,
  cell: (r: RunListItem) => ReactNode,
  hiddenByDefault = false,
): DataColumn<RunListItem> => ({
  id,
  header,
  numeric: true,
  width,
  hiddenByDefault,
  sortValue,
  cell,
});

function ExpandableError({ error }: { error: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <span
        className={cn(
          'min-w-0 text-danger',
          open
            ? 'whitespace-normal break-words'
            : 'overflow-hidden text-ellipsis whitespace-nowrap',
        )}
        title={open ? undefined : error}
      >
        {error}
      </span>
      <ButtonPrimitive
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className="shrink-0 text-xs text-muted-foreground underline underline-offset-2 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {open ? '收起' : '展开全文'}
      </ButtonPrimitive>
    </div>
  );
}

function RunCard({
  run,
  onPreview,
}: {
  run: RunListItem;
  onPreview: (runId: string, trigger: HTMLElement) => void;
}) {
  const backTo = useLocation().href;
  const agentName = run.agentName ?? '已删除的专家';
  const detailLink = { to: '/runs/$runId' as const, params: { runId: run.id }, search: { backTo } };
  const hasTokens = run.inputTokens != null || run.outputTokens != null;
  return (
    <EntityCard
      titleAttr={agentName}
      title={
        <h2 className="min-w-0">
          <Link {...detailLink} className="block truncate hover:underline">
            {run.agentName ?? <span className="text-muted-foreground">已删除的专家</span>}
          </Link>
        </h2>
      }
      badge={<RunStatusBadge status={run.status} />}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="shrink-0 text-xs text-muted-foreground">运行 ID</span>
            <code
              className="min-w-0 truncate font-mono text-xs text-muted-foreground"
              title={run.id}
            >
              {shortId(run.id)}
            </code>
          </span>
          <div className="-me-2.5 flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              aria-label={`速览运行 ${shortId(run.id)}`}
              onClick={(e) => onPreview(run.id, e.currentTarget)}
            >
              速览
            </Button>
            <Link
              {...detailLink}
              data-variant="ghost"
              data-size="sm"
              aria-label={`查看 ${agentName} 运行 ${shortId(run.id)} 详情`}
              className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'shrink-0')}
            >
              查看详情
            </Link>
          </div>
        </div>
      }
    >
      <RecordRows
        rows={[
          {
            label: '开始',
            value: (
              <span title={formatDateTime(run.startedAt)}>
                {formatRelative(run.startedAt)}
                {run.latencyMs != null ? ` · ${formatDuration(run.latencyMs)}` : ''}
              </span>
            ),
          },
          {
            label: '成本 / 轮次',
            ...(hasTokens
              ? { title: `输入 ${run.inputTokens ?? '—'} / 输出 ${run.outputTokens ?? '—'}` }
              : {}),
            value: `${formatCost(run.costUsd)}${run.turns != null ? ` · ${run.turns} 轮` : ''}`,
          },
          ...(hasTokens
            ? [
                {
                  label: 'Tokens',
                  mono: true,
                  value: `${formatTokens(run.inputTokens)} / ${formatTokens(run.outputTokens)}`,
                },
              ]
            : []),
        ]}
      />
      {run.error ? (
        <div className="flex min-w-0 flex-col gap-0.5 text-xs">
          <span className="text-xs text-muted-foreground">错误</span>
          <ExpandableError error={run.error} />
        </div>
      ) : null}
    </EntityCard>
  );
}

export function RunsPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const me = useQuery(meQuery);
  const canExport = can(me.data, 'runs.export');
  const agents = useAgents();
  const search = useSearch({ from: '/_shell/runs/' });
  const agentId = search.agent ?? '';
  const status = search.status ?? '';
  const trigger = search.trigger ?? '';
  const range = search.range ?? 'all';
  const since = range === 'all' ? undefined : utcWindowStart(Number(range)).toISOString();
  const view: ListView = search.view ?? 'table';
  const previewId = search.preview;
  const previewTriggerRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef(search);
  searchRef.current = search;

  const setFilter = (patch: SearchPatch<typeof search>) =>
    void navigate({ to: '/runs', search: patchSearch(search, patch) });
  const clearAllFilters = () =>
    setFilter({ agent: undefined, status: undefined, trigger: undefined, range: undefined });
  const setPreview = useCallback(
    (runId: string | undefined, el?: HTMLElement) => {
      if (el) previewTriggerRef.current = el;
      void navigate({
        to: '/runs',
        search: { ...searchRef.current, preview: runId },
        replace: true,
      });
    },
    [navigate],
  );
  const openPreview = useCallback(
    (id: string, el: HTMLElement) => setPreview(id, el),
    [setPreview],
  );

  const columns = useMemo<DataColumn<RunListItem>[]>(
    () => [
      col.mono('id', '运行 ID', (r) => r.id, { locked: true, width: '148px', format: shortId }),
      col.text('agent', '专家', (r) => r.agentName, {
        locked: true,
        width: 'minmax(140px,1fr)',
        fallback: '已删除的专家',
      }),
      {
        id: 'status',
        header: '状态',
        width: '104px',
        sortValue: (r) => r.status,
        cell: (r) => <RunStatusBadge status={r.status} />,
      },
      col.date('startedAt', '开始', (r) => r.startedAt, { mode: 'relative', width: '96px' }),
      numCol(
        'latency',
        '耗时',
        '80px',
        (r) => r.latencyMs ?? null,
        (r) => formatDuration(r.latencyMs),
      ),
      numCol(
        'cost',
        '成本',
        '80px',
        (r) => (r.costUsd === null ? null : Number(r.costUsd)),
        (r) => formatCost(r.costUsd),
      ),
      numCol(
        'turns',
        '轮次',
        '64px',
        (r) => r.turns ?? null,
        (r) => r.turns ?? '—',
        true,
      ),
      numCol(
        'tokens',
        'Tokens',
        '104px',
        (r) => (r.inputTokens ?? 0) + (r.outputTokens ?? 0),
        (r) => (
          <span title={`输入 ${r.inputTokens ?? '—'} / 输出 ${r.outputTokens ?? '—'}`}>
            {formatTokens(r.inputTokens)} / {formatTokens(r.outputTokens)}
          </span>
        ),
        true,
      ),
      col.text('trigger', '来源', (r) => (r.trigger ? runTriggerLabel[r.trigger] : null), {
        hiddenByDefault: true,
        width: '88px',
      }),
      {
        id: 'error',
        header: '错误',
        width: 'minmax(140px,1fr)',
        cell: (r) =>
          r.error ? (
            <ExpandableError error={r.error} />
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      col.actions(
        (r) => (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`速览运行 ${shortId(r.id)}`}
            onClick={(e) => {
              e.stopPropagation();
              openPreview(r.id, e.currentTarget);
            }}
          >
            速览
          </Button>
        ),
        { width: '72px' },
      ),
    ],
    [openPreview],
  );

  const filterParams = {
    ...(agentId ? { agentId } : {}),
    ...(status ? { status } : {}),
    ...(trigger ? { trigger } : {}),
    ...(since ? { since } : {}),
  };
  const runs = useRuns(filterParams);
  const [exportFormat, setExportFormat] = useState<'json' | 'csv' | null>(null);

  const exportAs = async (format: 'json' | 'csv') => {
    setExportFormat(format);
    try {
      const data = await api.exportRuns(filterParams);
      if (format === 'json') {
        downloadJson(data, 'runs.json');
      } else {
        const csv = toCsv(
          ['运行ID', '专家', '状态', '来源', '时间', '耗时ms', '成本USD', '输入Token', '输出Token'],
          data.items.map((r) => [
            r.id,
            r.agentName ?? '已删除的专家',
            runStatusLabel[r.status],
            r.trigger ? runTriggerLabel[r.trigger] : '',
            formatDateTime(r.startedAt),
            r.latencyMs ?? '',
            r.costUsd ?? '',
            r.inputTokens,
            r.outputTokens,
          ]),
        );
        downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'runs.csv');
      }
    } catch (error) {
      toastError(error);
    } finally {
      setExportFormat(null);
    }
  };

  const items = runs.data?.pages.flatMap((page) => page.items) ?? [];
  const firstLoadFailed = runs.isError && runs.data === undefined;
  const empty = !runs.isPending && !firstLoadFailed && items.length === 0;
  const activeFilters = buildFilterChips([
    agentId
      ? {
          key: 'agent',
          label: '专家',
          value: agents.data?.find((a) => a.id === agentId)?.name ?? agentId,
          onRemove: () => setFilter({ agent: undefined }),
        }
      : null,
    status
      ? {
          key: 'status',
          label: '状态',
          value: runStatusLabel[status],
          onRemove: () => setFilter({ status: undefined }),
        }
      : null,
    trigger
      ? {
          key: 'trigger',
          label: '触发',
          value: runTriggerLabel[trigger],
          onRemove: () => setFilter({ trigger: undefined }),
        }
      : null,
    range !== 'all'
      ? {
          key: 'range',
          label: '时间范围',
          value: timeRangeOptions.find((o) => o.value === range)?.label ?? range,
          onRemove: () => setFilter({ range: undefined }),
        }
      : null,
  ]);
  const activeFilterCount = activeFilters.length;

  const filterSelects = [
    {
      label: '按专家筛选',
      value: agentId,
      options: [
        { value: '', label: '全部专家' },
        ...(agents.data ?? []).map((a) => ({ value: a.id, label: a.name })),
      ],
      onChange: (next: string) => setFilter({ agent: next || undefined }),
    },
    {
      label: '按状态筛选',
      value: status,
      options: [
        { value: '', label: '全部状态' },
        ...runStatusSchema.options.map((v) => ({ value: v, label: runStatusLabel[v] })),
      ],
      onChange: (next: string) =>
        setFilter({ status: (next || undefined) as RunStatus | undefined }),
    },
    {
      label: '按触发筛选',
      value: trigger,
      options: [
        { value: '', label: '全部触发' },
        ...runTriggerSchema.options.map((v) => ({ value: v, label: runTriggerLabel[v] })),
      ],
      onChange: (next: string) =>
        setFilter({ trigger: (next || undefined) as RunTrigger | undefined }),
    },
    {
      label: '按时间范围过滤',
      value: range,
      options: timeRangeOptions,
      onChange: (next: string) =>
        setFilter({ range: next === 'all' ? undefined : (next as '7' | '30' | '90') }),
    },
  ];

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="运行"
          description={`${activeFilterCount > 0 ? '符合筛选条件的运行' : '全部运行'} · 排序仅作用于当前显示`}
          actions={
            <>
              <Button onClick={() => void runs.refetch()} disabled={runs.isFetching}>
                <RefreshCw
                  data-icon="inline-start"
                  className={runs.isFetching ? 'animate-spin' : undefined}
                  aria-hidden="true"
                />
                {runs.isFetching ? '刷新中…' : '刷新'}
              </Button>
              {canExport ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button variant="ghost" size="icon" aria-label="更多操作">
                        <EllipsisVertical aria-hidden="true" />
                      </Button>
                    }
                  />
                  <DropdownMenuContent align="end" sideOffset={4} className="w-48">
                    <DropdownMenuGroup>
                      {(
                        [
                          ['json', '导出运行 (JSON)'],
                          ['csv', '导出 CSV'],
                        ] as const
                      ).map(([fmt, label]) => (
                        <DropdownMenuItem
                          key={fmt}
                          disabled={exportFormat === fmt}
                          aria-busy={exportFormat === fmt}
                          onSelect={() => void exportAs(fmt)}
                        >
                          <Download aria-hidden="true" />
                          {exportFormat === fmt ? '导出中…' : label}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </>
          }
        />

        <PageToolbar>
          <FilterPopover activeCount={activeFilterCount}>
            {filterSelects.map((f) => (
              <FilterSelect
                key={f.label}
                value={f.value}
                onValueChange={f.onChange}
                options={f.options}
                label={f.label}
                className="w-full"
              />
            ))}
          </FilterPopover>
          {!empty && activeFilters.length > 0 ? (
            <ActiveFilterChips filters={activeFilters} onClearAll={clearAllFilters} />
          ) : null}
          <span className="sr-only">{`时间范围：${timeRangeOptions.find((o) => o.value === range)?.label ?? '全部时间'}`}</span>
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
            <span role="status" className="text-xs text-muted-foreground">
              {runs.isPending
                ? '加载中…'
                : firstLoadFailed
                  ? '数量不可用'
                  : `${runs.hasNextPage ? '已加载' : '共'} ${items.length} 条运行`}
            </span>
            <ViewToggle
              value={view}
              onChange={(next) =>
                void navigate({ to: '/runs', search: { ...search, view: next }, replace: true })
              }
            />
          </div>
        </PageToolbar>
      </PageTopbar>

      <PageBody>
        {agents.isError ? (
          <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />
        ) : null}
        <ListDataView
          view={view}
          items={items}
          itemKey={(run) => run.id}
          rowLabel={(run) =>
            `${run.agentName ?? '已删除的专家'} · ${formatDateTime(run.startedAt)} · ${shortId(run.id)}`
          }
          label="运行列表"
          hideRowCount
          storageKey="pace.runs.columns-v2"
          initialSorting={[{ id: 'startedAt', desc: true }]}
          isLoading={runs.isPending}
          error={firstLoadFailed ? runs.error : undefined}
          refreshError={!firstLoadFailed && runs.isError ? runs.error : undefined}
          refreshErrorTitle="刷新失败，保留上次运行记录"
          onRetry={() => void runs.refetch()}
          loadingRows={3}
          isEmpty={empty}
          isFiltered={activeFilterCount > 0}
          activeFilters={activeFilters}
          onClearFilters={clearAllFilters}
          filteredEmpty={{ title: '没有匹配的运行记录' }}
          empty={{
            scale: 'page',
            specimen: 'runs',
            title: '等待首次运行',
            description: '在对话、频道或定时任务中调用专家后，每次执行的耗时与成本都会记录在这里。',
            action: (
              <Link to="/chat" className={buttonVariants({ size: 'sm' })}>
                新建对话
              </Link>
            ),
          }}
          columns={columns}
          onRowClick={(run) =>
            void navigate({
              to: '/runs/$runId',
              params: { runId: run.id },
              search: { backTo: location.href },
            })
          }
          pagination={{
            className: 'pt-2',
            query: runs,
            errorVariant: 'note',
            errorTitle: '更多运行没有加载出来',
          }}
          renderCard={(run) => <RunCard run={run} onPreview={openPreview} />}
        />
      </PageBody>

      {previewId ? (
        <RunPreviewSheet
          key={previewId}
          runId={previewId}
          fallback={items.find((item) => item.id === previewId)}
          backTo={location.href}
          onClose={() => setPreview(undefined)}
          finalFocus={() =>
            previewTriggerRef.current?.isConnected ? previewTriggerRef.current : null
          }
        />
      ) : null}
    </Page>
  );
}
