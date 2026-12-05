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
import { CrudCollection } from '../../components/crud-collection.js';
import type { DataColumn } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { PageNote } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { RunErrorAlert, StepRowContent } from '../../components/run/run-steps.js';
import { type EmptyFilterChip, ErrorState, LoadingState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { defined } from '../../components/ui/part-class.js';
import { can } from '../../lib/access.js';
import { api, errorMessage, type RunListItem, type RunStatus } from '../../lib/api.js';
import { downloadBlob, downloadJson } from '../../lib/browser-files.js';
import { cn } from '../../lib/cn.js';
import { toCsv } from '../../lib/csv.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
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
import { meQuery, useAgents, useRun, useRuns } from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';

const MONO2 = 'shrink-0 font-mono text-2xs tabular-nums text-muted-foreground';
const DEL = <span className="text-muted-foreground">已删除的专家</span>;
const col = (
  id: string,
  header: string,
  width: string,
  cell: (r: RunListItem) => ReactNode,
  extra?: Partial<DataColumn<RunListItem>>,
): DataColumn<RunListItem> => ({ id, header, width, cell, ...extra });

function ExpandableError({ error }: { error: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <span
        title={open ? undefined : error}
        className={cn(
          'min-w-0 text-danger',
          open
            ? 'break-words whitespace-normal'
            : 'overflow-hidden text-ellipsis whitespace-nowrap',
        )}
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

function RunPreviewSheet(p: {
  runId: string;
  fallback?: RunListItem | undefined;
  backTo: string;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const sheet = useDialogClose(p.onClose);
  const run = useRun(p.runId);
  const d = run.data?.run;
  const conv = run.data?.conversation;
  const steps = run.data?.steps ?? [];
  const status = d?.status ?? p.fallback?.status;
  const recent = steps.slice(-5);
  const base = Math.max(0, steps.length - recent.length);
  const u = new URL(p.backTo, 'http://localhost');
  u.searchParams.delete('preview');
  const qs = u.searchParams.toString();
  const cleanBack = `${u.pathname}${qs ? `?${qs}` : ''}${u.hash}`;

  return (
    <InspectorSheet
      open={sheet.open}
      onOpenChange={(n) => !n && sheet.close()}
      onOpenChangeComplete={sheet.onOpenChangeComplete}
      size="md"
      title={`运行 ${shortId(p.runId)}`}
      eyebrow={status ? <RunStatusBadge status={status} /> : null}
      finalFocus={p.finalFocus}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Link
            to="/chat"
            search={conv ? { agent: conv.agentId, conversation: conv.id } : {}}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            打开对话
          </Link>
          <Link
            to="/runs/$runId"
            params={{ runId: p.runId }}
            search={{ backTo: cleanBack }}
            className={buttonVariants({ size: 'sm' })}
          >
            进入完整轨迹
          </Link>
        </div>
      }
    >
      {run.isPending ? (
        <LoadingState rows={4} />
      ) : !run.data ? (
        <ErrorState error={run.error} onRetry={() => void run.refetch()} />
      ) : (
        <div className="flex min-w-0 flex-col gap-5">
          <RecordRows
            rows={[
              { label: '专家', value: d?.agentName ?? DEL },
              { label: '状态', value: d ? runStatusLabel[d.status] : '—' },
              { label: '开始时间', mono: true, value: formatDateTime(d?.startedAt) },
              { label: '耗时', mono: true, value: formatDuration(d?.latencyMs) },
              { label: '轮次', mono: true, value: d?.turns ?? '—' },
              { label: '成本', mono: true, value: formatCost(d?.costUsd) },
              {
                label: 'Tokens',
                mono: true,
                value: `${formatTokens(d?.inputTokens)} / ${formatTokens(d?.outputTokens)}`,
              },
            ]}
          />
          {d?.error && <RunErrorAlert status={d.status} error={d.error} />}
          <section className="flex min-w-0 flex-col gap-2 border-t border-line pt-4">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-sm font-medium text-fg">步骤概览</h3>
              <span className={MONO2}>共 {steps.length} 步</span>
            </div>
            {!recent.length ? (
              <p className="text-xs text-muted-foreground">暂无执行步骤。</p>
            ) : (
              <ol className="flex min-w-0 flex-col divide-y divide-line rounded-item border border-line bg-surface">
                {recent.map((s, i) => {
                  const n = base + i + 1;
                  return (
                    <li
                      key={`${n}:${s.at}:${s.kind}`}
                      className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs"
                    >
                      <StepRowContent num={n} step={s} meta={formatDateTime(s.at)} />
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        </div>
      )}
    </InspectorSheet>
  );
}

export function RunsPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const me = useQuery(meQuery);
  const agents = useAgents();
  const search = useSearch({ from: '/_shell/runs/' });
  const agentId = search.agent ?? '';
  const status = search.status ?? '';
  const trigger = search.trigger ?? '';
  const range = search.range ?? 'all';
  const since = range === 'all' ? undefined : utcWindowStart(Number(range)).toISOString();
  const triggerRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef(search);
  searchRef.current = search;

  const setFilter = (patch: Partial<typeof search>, replace = false) =>
    void navigate({ to: '/runs', search: { ...search, ...patch }, replace });
  const clearAll = () =>
    setFilter({ agent: undefined, status: undefined, trigger: undefined, range: undefined });
  const openPreview = useCallback(
    (id: string, el: HTMLElement) => {
      triggerRef.current = el;
      void navigate({ to: '/runs', search: { ...searchRef.current, preview: id }, replace: true });
    },
    [navigate],
  );
  const closePreview = useCallback(
    () =>
      void navigate({
        to: '/runs',
        search: { ...searchRef.current, preview: undefined },
        replace: true,
      }),
    [navigate],
  );

  const q = defined({
    agentId: agentId || undefined,
    status: status || undefined,
    trigger: trigger || undefined,
    since,
  });
  const runs = useRuns(q);
  const [exporting, setExporting] = useState<'json' | 'csv' | null>(null);

  const exportAs = async (fmt: 'json' | 'csv') => {
    setExporting(fmt);
    try {
      const data = await api.exportRuns(q);
      if (fmt === 'json') downloadJson(data, 'runs.json');
      else {
        const rows = data.items.map((r) => [
          r.id,
          r.agentName ?? '已删除的专家',
          runStatusLabel[r.status],
          r.trigger ? runTriggerLabel[r.trigger] : '',
          formatDateTime(r.startedAt),
          r.latencyMs ?? '',
          r.costUsd ?? '',
          r.inputTokens,
          r.outputTokens,
        ]);
        const csv = toCsv(
          ['运行ID', '专家', '状态', '来源', '时间', '耗时ms', '成本USD', '输入Token', '输出Token'],
          rows,
        );
        downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'runs.csv');
      }
    } catch (err) {
      toastError(err);
    } finally {
      setExporting(null);
    }
  };

  const columns = useMemo(
    () => [
      col(
        'id',
        '运行 ID',
        '148px',
        (r) => (
          <code className="font-mono text-xs text-muted-foreground" title={r.id}>
            {shortId(r.id)}
          </code>
        ),
        { locked: true, sortValue: (r) => r.id },
      ),
      col(
        'agent',
        '专家',
        'minmax(140px,1fr)',
        (r) => <span className="truncate text-fg">{r.agentName ?? DEL}</span>,
        { locked: true, sortValue: (r) => r.agentName ?? '' },
      ),
      col('status', '状态', '104px', (r) => <RunStatusBadge status={r.status} />, {
        sortValue: (r) => r.status,
      }),
      col(
        'startedAt',
        '开始',
        '96px',
        (r) => (
          <span className="text-sm text-muted-foreground" title={formatDateTime(r.startedAt)}>
            {formatRelative(r.startedAt)}
          </span>
        ),
        { sortValue: (r) => r.startedAt },
      ),
      col('latency', '耗时', '80px', (r) => formatDuration(r.latencyMs), {
        numeric: true,
        sortValue: (r) => r.latencyMs ?? null,
      }),
      col('cost', '成本', '80px', (r) => formatCost(r.costUsd), {
        numeric: true,
        sortValue: (r) => r.costUsd ?? null,
      }),
      col('turns', '轮次', '64px', (r) => r.turns ?? '—', {
        numeric: true,
        hiddenByDefault: true,
        sortValue: (r) => r.turns ?? null,
      }),
      col(
        'tokens',
        'Tokens',
        '104px',
        (r) => (
          <span title={`输入 ${r.inputTokens ?? '—'} / 输出 ${r.outputTokens ?? '—'}`}>
            {formatTokens(r.inputTokens)} / {formatTokens(r.outputTokens)}
          </span>
        ),
        {
          numeric: true,
          hiddenByDefault: true,
          sortValue: (r) => (r.inputTokens ?? 0) + (r.outputTokens ?? 0),
        },
      ),
      col('trigger', '来源', '88px', (r) => (r.trigger ? runTriggerLabel[r.trigger] : '—'), {
        hiddenByDefault: true,
        sortValue: (r) => r.trigger ?? null,
      }),
      col('error', '错误', 'minmax(140px,1fr)', (r) =>
        r.error ? (
          <ExpandableError error={r.error} />
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
      ),
      col(
        'actions',
        '操作',
        '72px',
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
        { locked: true, align: 'end' },
      ),
    ],
    [openPreview],
  );

  const filterDefs = [
    {
      key: 'agent',
      chip: '专家',
      label: '按专家筛选',
      value: agentId,
      chipVal: agents.data?.find((a) => a.id === agentId)?.name ?? agentId,
      active: Boolean(agentId),
      options: [
        { value: '', label: '全部专家' },
        ...(agents.data ?? []).map((a) => ({ value: a.id, label: a.name })),
      ],
      set: (v: string) => setFilter({ agent: v || undefined }),
    },
    {
      key: 'status',
      chip: '状态',
      label: '按状态筛选',
      value: status,
      chipVal: status ? runStatusLabel[status] : '',
      active: Boolean(status),
      options: [
        { value: '', label: '全部状态' },
        ...runStatusSchema.options.map((v) => ({ value: v, label: runStatusLabel[v] })),
      ],
      set: (v: string) => setFilter({ status: (v || undefined) as RunStatus | undefined }),
    },
    {
      key: 'trigger',
      chip: '触发',
      label: '按触发筛选',
      value: trigger,
      chipVal: trigger ? runTriggerLabel[trigger] : '',
      active: Boolean(trigger),
      options: [
        { value: '', label: '全部触发' },
        ...runTriggerSchema.options.map((v) => ({ value: v, label: runTriggerLabel[v] })),
      ],
      set: (v: string) => setFilter({ trigger: (v || undefined) as RunTrigger | undefined }),
    },
    {
      key: 'range',
      chip: '时间范围',
      label: '按时间范围过滤',
      value: range,
      chipVal: timeRangeOptions.find((o) => o.value === range)?.label ?? range,
      active: range !== 'all',
      options: timeRangeOptions,
      set: (v: string) => setFilter({ range: v === 'all' ? undefined : (v as '7' | '30' | '90') }),
    },
  ];

  const items = runs.data?.pages.flatMap((p) => p.items) ?? [];
  const chips: EmptyFilterChip[] = filterDefs
    .filter((f) => f.active)
    .map((f) => ({
      key: f.key,
      label: f.chip,
      value: f.chipVal,
      onRemove: () => f.set(f.key === 'range' ? 'all' : ''),
    }));
  const refetch = () => void runs.refetch();

  return (
    <CrudCollection
      title="运行"
      description={`${chips.length ? '符合筛选条件的运行' : '全部运行'} · 排序仅作用于当前显示`}
      rows={items}
      rowKey={(r) => r.id}
      rowLabel={(r) =>
        `${r.agentName ?? '已删除的专家'} · ${formatDateTime(r.startedAt)} · ${shortId(r.id)}`
      }
      columns={columns}
      tableLabel="运行列表"
      storageKey="pace.runs.columns-v2"
      view={search.view ?? 'table'}
      onViewChange={(v) => setFilter({ view: v }, true)}
      onRowClick={(r) =>
        void navigate({
          to: '/runs/$runId',
          params: { runId: r.id },
          search: { backTo: location.href },
        })
      }
      status={
        runs.isPending ? 'pending' : runs.isError && runs.data === undefined ? 'error' : 'success'
      }
      error={runs.error}
      onRetry={refetch}
      countLabel="条运行"
      countPartial={runs.hasNextPage}
      loadingRows={3}
      activeFilterCount={chips.length}
      filterChips={chips}
      onClearFilters={clearAll}
      headerActions={
        <>
          <Button onClick={refetch} disabled={runs.isFetching}>
            <RefreshCw
              data-icon="inline-start"
              className={runs.isFetching ? 'animate-spin' : undefined}
              aria-hidden="true"
            />
            {runs.isFetching ? '刷新中…' : '刷新'}
          </Button>
          {can(me.data, 'runs.export') && (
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
                      disabled={exporting === fmt}
                      aria-busy={exporting === fmt}
                      onSelect={() => void exportAs(fmt)}
                    >
                      <Download aria-hidden="true" />
                      {exporting === fmt ? '导出中…' : label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </>
      }
      menuFilters={filterDefs.map((f) => (
        <FilterSelect
          key={f.key}
          value={f.value}
          onValueChange={f.set}
          options={f.options}
          label={f.label}
          className="w-full"
        />
      ))}
      beforeContent={
        <>
          {agents.isError && (
            <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />
          )}
          {runs.isError && runs.data !== undefined && (
            <PageNote
              tone="danger"
              title="刷新失败，保留上次运行记录"
              description={errorMessage(runs.error)}
              action={
                <Button variant="outline" size="sm" onClick={refetch}>
                  重试
                </Button>
              }
            />
          )}
        </>
      }
      empty={{
        variant: 'stage',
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
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: '没有匹配的运行记录',
        action: (
          <Button variant="outline" size="sm" onClick={clearAll}>
            清除全部筛选
          </Button>
        ),
      }}
      card={{
        title: (r) => (
          <Link
            to="/runs/$runId"
            params={{ runId: r.id }}
            search={{ backTo: location.href }}
            className="block truncate hover:underline"
          >
            {r.agentName ?? DEL}
          </Link>
        ),
        actions: (r) => <RunStatusBadge status={r.status} />,
        rows: (r) => {
          const hasTok = r.inputTokens != null || r.outputTokens != null;
          return [
            {
              label: '开始',
              value: (
                <span title={formatDateTime(r.startedAt)}>
                  {formatRelative(r.startedAt)}
                  {r.latencyMs != null ? ` · ${formatDuration(r.latencyMs)}` : ''}
                </span>
              ),
            },
            {
              label: '成本 / 轮次',
              ...defined({
                title: hasTok
                  ? `输入 ${r.inputTokens ?? '—'} / 输出 ${r.outputTokens ?? '—'}`
                  : undefined,
              }),
              value: `${formatCost(r.costUsd)}${r.turns != null ? ` · ${r.turns} 轮` : ''}`,
            },
            ...(hasTok
              ? [
                  {
                    label: 'Tokens',
                    mono: true,
                    value: `${formatTokens(r.inputTokens)} / ${formatTokens(r.outputTokens)}`,
                  },
                ]
              : []),
            ...(r.error ? [{ label: '错误', value: <ExpandableError error={r.error} /> }] : []),
          ];
        },
        footer: (r) => (
          <div className="flex w-full items-center justify-between gap-2">
            <code className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={r.id}>
              {shortId(r.id)}
            </code>
            <div className="flex shrink-0 items-center gap-1 -me-2.5">
              <Button
                variant="ghost"
                size="sm"
                aria-label={`速览运行 ${shortId(r.id)}`}
                onClick={(e) => openPreview(r.id, e.currentTarget)}
              >
                速览
              </Button>
              <Link
                to="/runs/$runId"
                params={{ runId: r.id }}
                search={{ backTo: location.href }}
                className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'shrink-0')}
              >
                查看详情
              </Link>
            </div>
          </div>
        ),
      }}
      cursorFooter={{
        className: 'pt-2',
        query: runs,
        errorVariant: 'note',
        errorTitle: '更多运行没有加载出来',
      }}
      extra={
        search.preview && (
          <RunPreviewSheet
            key={search.preview}
            runId={search.preview}
            fallback={items.find((i) => i.id === search.preview)}
            backTo={location.href}
            onClose={closePreview}
            finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
          />
        )
      }
    />
  );
}
