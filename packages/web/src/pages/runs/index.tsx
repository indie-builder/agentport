import {
  type RunTrigger,
  runStatusSchema,
  runTriggerSchema,
  utcWindowStart,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Download, EllipsisVertical, RefreshCw } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { DataTable } from '../../components/data-table.js';
import { FilterPopover } from '../../components/filter-popover.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from '../../components/page.js';
import { ActiveFilterChips, type EmptyFilterChip, ErrorState } from '../../components/states.js';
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
import { api, type RunStatus } from '../../lib/api.js';
import { downloadBlob, downloadJson } from '../../lib/browser-files.js';
import { toCsv } from '../../lib/csv.js';
import {
  formatDateTime,
  runStatusLabel,
  runTriggerLabel,
  shortId,
  timeRangeOptions,
} from '../../lib/format.js';
import { meQuery, useAgents, useRuns } from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';
import { RunCard } from './run-card.js';
import { createRunColumns } from './run-columns.js';
import { RunPreviewSheet } from './run-preview-sheet.js';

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

  const setFilter = (patch: {
    agent?: string | undefined;
    status?: RunStatus | undefined;
    trigger?: RunTrigger | undefined;
    range?: '7' | '30' | '90' | undefined;
  }): void => {
    void navigate({ to: '/runs', search: { ...search, ...patch } });
  };
  const clearAllFilters = (): void =>
    setFilter({ agent: undefined, status: undefined, trigger: undefined, range: undefined });
  const openPreview = useCallback(
    (runId: string, triggerElement: HTMLElement): void => {
      previewTriggerRef.current = triggerElement;
      void navigate({
        to: '/runs',
        search: { ...searchRef.current, preview: runId },
        replace: true,
      });
    },
    [navigate],
  );
  const closePreview = useCallback((): void => {
    void navigate({
      to: '/runs',
      search: { ...searchRef.current, preview: undefined },
      replace: true,
    });
  }, [navigate]);
  const columns = useMemo(() => createRunColumns(openPreview), [openPreview]);

  const filterParams = {
    ...(agentId ? { agentId } : {}),
    ...(status ? { status } : {}),
    ...(trigger ? { trigger } : {}),
    ...(since ? { since } : {}),
  };
  const runs = useRuns(filterParams);
  const [exportFormat, setExportFormat] = useState<'json' | 'csv' | null>(null);

  const exportAs = async (format: 'json' | 'csv'): Promise<void> => {
    setExportFormat(format);
    try {
      const data = await api.exportRuns(filterParams);
      if (format === 'json') {
        downloadJson(data, 'runs.json');
      } else {
        const csv = toCsv(
          ['运行ID', '专家', '状态', '来源', '时间', '耗时ms', '成本USD', '输入Token', '输出Token'],
          data.items.map((run) => [
            run.id,
            run.agentName ?? '已删除的专家',
            runStatusLabel[run.status],
            run.trigger ? runTriggerLabel[run.trigger] : '',
            formatDateTime(run.startedAt),
            run.latencyMs ?? '',
            run.costUsd ?? '',
            run.inputTokens,
            run.outputTokens,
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
  const filtered = Boolean(agentId || status || trigger || range !== 'all');
  const activeFilterCount =
    (agentId ? 1 : 0) + (status ? 1 : 0) + (trigger ? 1 : 0) + (range !== 'all' ? 1 : 0);

  const activeFilters: EmptyFilterChip[] = [
    ...(agentId
      ? [
          {
            key: 'agent',
            label: '专家',
            value: agents.data?.find((agent) => agent.id === agentId)?.name ?? agentId,
            onRemove: () => setFilter({ agent: undefined }),
          },
        ]
      : []),
    ...(status
      ? [
          {
            key: 'status',
            label: '状态',
            value: runStatusLabel[status],
            onRemove: () => setFilter({ status: undefined }),
          },
        ]
      : []),
    ...(trigger
      ? [
          {
            key: 'trigger',
            label: '触发',
            value: runTriggerLabel[trigger],
            onRemove: () => setFilter({ trigger: undefined }),
          },
        ]
      : []),
    ...(range !== 'all'
      ? [
          {
            key: 'range',
            label: '时间范围',
            value: timeRangeOptions.find((option) => option.value === range)?.label ?? range,
            onRemove: () => setFilter({ range: undefined }),
          },
        ]
      : []),
  ];

  const agentOptions = [
    { value: '', label: '全部专家' },
    ...(agents.data ?? []).map((agent) => ({ value: agent.id, label: agent.name })),
  ];
  const statusOptions = [
    { value: '', label: '全部状态' },
    ...runStatusSchema.options.map((value) => ({ value, label: runStatusLabel[value] })),
  ];
  const triggerOptions = [
    { value: '', label: '全部触发' },
    ...runTriggerSchema.options.map((value) => ({ value, label: runTriggerLabel[value] })),
  ];

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="运行"
          description={`${filtered ? '符合筛选条件的运行' : '全部运行'} · 排序仅作用于当前显示`}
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
                      <DropdownMenuItem
                        disabled={exportFormat === 'json'}
                        aria-busy={exportFormat === 'json'}
                        onSelect={() => void exportAs('json')}
                      >
                        <Download aria-hidden="true" />
                        {exportFormat === 'json' ? '导出中…' : '导出运行 (JSON)'}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={exportFormat === 'csv'}
                        aria-busy={exportFormat === 'csv'}
                        onSelect={() => void exportAs('csv')}
                      >
                        <Download aria-hidden="true" />
                        {exportFormat === 'csv' ? '导出中…' : '导出 CSV'}
                      </DropdownMenuItem>
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </>
          }
        />

        <PageToolbar>
          <FilterPopover activeCount={activeFilterCount}>
            <FilterSelect
              value={agentId}
              onValueChange={(next) => setFilter({ agent: next || undefined })}
              options={agentOptions}
              label="按专家筛选"
              className="w-full"
            />
            <FilterSelect
              value={status}
              onValueChange={(next) =>
                setFilter({ status: (next || undefined) as RunStatus | undefined })
              }
              options={statusOptions}
              label="按状态筛选"
              className="w-full"
            />
            <FilterSelect
              value={trigger}
              onValueChange={(next) =>
                setFilter({ trigger: (next || undefined) as RunTrigger | undefined })
              }
              options={triggerOptions}
              label="按触发筛选"
              className="w-full"
            />
            <FilterSelect
              value={range}
              onValueChange={(next) =>
                setFilter({ range: next === 'all' ? undefined : (next as '7' | '30' | '90') })
              }
              options={timeRangeOptions}
              label="按时间范围过滤"
              className="w-full"
            />
          </FilterPopover>
          {!empty && activeFilters.length > 0 ? (
            <ActiveFilterChips filters={activeFilters} onClearAll={clearAllFilters} />
          ) : null}
          <span className="sr-only">
            {`时间范围：${timeRangeOptions.find((option) => option.value === range)?.label ?? '全部时间'}`}
          </span>
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
            <span role="status" className="text-xs text-muted-foreground">
              {runs.isPending
                ? '加载中…'
                : firstLoadFailed
                  ? '数量不可用'
                  : runs.hasNextPage
                    ? `已加载 ${items.length} 条运行`
                    : `共 ${items.length} 条运行`}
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

        <ListStateBoundary
          isLoading={runs.isPending}
          error={firstLoadFailed ? runs.error : undefined}
          refreshError={!firstLoadFailed && runs.isError ? runs.error : undefined}
          refreshErrorTitle="刷新失败，保留上次运行记录"
          onRetry={() => void runs.refetch()}
          loadingRows={3}
          loadingLayout={view === 'cards' ? 'cards' : 'rows'}
          isEmpty={empty}
          isFiltered={filtered}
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
        >
          {view === 'cards' ? (
            <ul
              aria-label="运行列表"
              className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2"
            >
              {items.map((run) => (
                <li key={run.id} className="min-w-0">
                  <RunCard run={run} onPreview={openPreview} />
                </li>
              ))}
            </ul>
          ) : (
            <DataTable
              rows={items}
              columns={columns}
              rowKey={(run) => run.id}
              rowLabel={(run) =>
                `${run.agentName ?? '已删除的专家'} · ${formatDateTime(run.startedAt)} · ${shortId(run.id)}`
              }
              label="运行列表"
              loading={runs.isPending}
              hideRowCount
              storageKey="pace.runs.columns-v2"
              initialSorting={[{ id: 'startedAt', desc: true }]}
              empty="没有匹配的运行"
              onRowClick={(run) =>
                void navigate({
                  to: '/runs/$runId',
                  params: { runId: run.id },
                  search: { backTo: location.href },
                })
              }
            />
          )}
        </ListStateBoundary>

        <CursorListFooter
          className="pt-2"
          query={runs}
          errorVariant="note"
          errorTitle="更多运行没有加载出来"
        />
      </PageBody>

      {previewId ? (
        <RunPreviewSheet
          key={previewId}
          runId={previewId}
          fallback={items.find((item) => item.id === previewId)}
          backTo={location.href}
          onClose={closePreview}
          finalFocus={() =>
            previewTriggerRef.current?.isConnected ? previewTriggerRef.current : null
          }
        />
      ) : null}
    </Page>
  );
}
