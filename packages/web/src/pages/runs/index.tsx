import { type RunTrigger, utcWindowStart } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Download, Eye, RefreshCw } from 'lucide-react';
import { type ReactNode, useCallback, useMemo, useState } from 'react';

import {
  col,
  CrudCollection,
  RowActionsMenu,
  RowActionTrigger,
  toOpts,
  useRowActionsMenu,
} from '../../components/crud-collection.js';
import { InspectorSection } from '../../components/detail-inspector.js';
import { FilterSelect } from '../../components/filter-select.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { PageNote } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { RunErrorAlert, StepRowContent } from '../../components/run/run-steps.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { defined } from '../../components/ui/part-class.js';
import { can } from '../../lib/access.js';
import { api, errorMessage, type RunListItem, type RunStatus } from '../../lib/api.js';
import { downloadBlob, downloadJson } from '../../lib/browser-files.js';
import { cn } from '../../lib/cn.js';
import { toCsv } from '../../lib/csv.js';
import { useDialogClose, useTriggerFocus } from '../../lib/dialog-guard.js';
import * as F from '../../lib/format.js';
import { meQuery, useAgents, useRun, useRuns } from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';

const DEL = <span className="text-muted-foreground">已删除的专家</span>;
const STATUS_OPTS = toOpts(F.runStatusLabel, { value: '', label: '全部状态' });
const TRIGGER_OPTS = toOpts(F.runTriggerLabel, { value: '', label: '全部触发' });
const CSV_COLS = ['运行ID', '专家', '状态', '来源', '时间', '耗时ms', '成本USD', '输入Token', '输出Token'];
const CARD_COLS = new Set(['startedAt', 'latency', 'cost']);

// Flags: l=locked, n=numeric, h=hiddenByDefault, e=align end
const rc = (
  id: string,
  header: string,
  width: string,
  cell: (r: RunListItem) => ReactNode,
  sortValue?: (r: RunListItem) => string | number | null,
  f = '',
) =>
  col(id, header, cell, {
    width,
    ...defined({ sortValue }),
    ...(f.includes('l') ? { locked: true } : {}),
    ...(f.includes('n') ? { numeric: true } : {}),
    ...(f.includes('h') ? { hiddenByDefault: true } : {}),
    ...(f.includes('e') ? { align: 'end' as const } : {}),
  });

function ExpandableError({ error }: { error: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <span
        title={open ? undefined : error}
        className={cn('min-w-0 text-danger', open ? 'break-words whitespace-normal' : 'truncate')}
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
  const [d, conv, steps] = [run.data?.run, run.data?.conversation, run.data?.steps ?? []];
  const status = d?.status ?? p.fallback?.status;
  const recent = steps.slice(-5);
  const base = Math.max(0, steps.length - recent.length);
  const u = new URL(p.backTo, 'http://localhost');
  u.searchParams.delete('preview');

  return (
    <InspectorSheet
      open={sheet.open}
      onOpenChange={(n) => !n && sheet.close()}
      onOpenChangeComplete={sheet.onOpenChangeComplete}
      size="md"
      title={`运行 ${F.shortId(p.runId)}`}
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
            search={{ backTo: `${u.pathname}${u.search}${u.hash}` }}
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
              { label: '状态', value: d ? F.runStatusLabel[d.status] : '—' },
              { label: '开始时间', mono: true, value: F.formatDateTime(d?.startedAt) },
              { label: '耗时', mono: true, value: F.formatDuration(d?.latencyMs) },
              { label: '轮次', mono: true, value: d?.turns ?? '—' },
              { label: '成本', mono: true, value: F.formatCost(d?.costUsd) },
              {
                label: 'Tokens',
                mono: true,
                value: `${F.formatTokens(d?.inputTokens)} / ${F.formatTokens(d?.outputTokens)}`,
              },
            ]}
          />
          {d?.error && <RunErrorAlert status={d.status} error={d.error} />}
          <InspectorSection
            title="步骤概览"
            badge={
              <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                共 {steps.length} 步
              </span>
            }
          >
            {!recent.length ? (
              <p className="text-xs text-muted-foreground">暂无执行步骤。</p>
            ) : (
              <ol className="flex min-w-0 flex-col divide-y divide-line rounded-item border border-line bg-surface">
                {recent.map((s, i) => (
                  <li
                    key={`${base + i + 1}:${s.at}:${s.kind}`}
                    className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs"
                  >
                    <StepRowContent num={base + i + 1} step={s} meta={F.formatDateTime(s.at)} />
                  </li>
                ))}
              </ol>
            )}
          </InspectorSection>
        </div>
      )}
    </InspectorSheet>
  );
}

export function RunsPage() {
  const navigate = useNavigate({ from: '/runs/' });
  const location = useLocation();
  const me = useQuery(meQuery);
  const agents = useAgents();
  const search = useSearch({ from: '/_shell/runs/' });
  const agentId = search.agent ?? '';
  const status = search.status ?? '';
  const trigger = search.trigger ?? '';
  const range = search.range ?? 'all';
  const since = range === 'all' ? undefined : utcWindowStart(Number(range)).toISOString();
  const focus = useTriggerFocus();
  const exportMenu = useRowActionsMenu<true>();
  const cardMenu = useRowActionsMenu<RunListItem>();
  const setFilter = (patch: Partial<typeof search>, replace = false) =>
    navigate({ to: '/runs', search: { ...search, ...patch }, replace });
  const clearAll = () => setFilter({ agent: undefined, status: undefined, trigger: undefined, range: undefined });
  const openPreview = useCallback(
    (id: string, el: HTMLElement) => {
      focus.capture(el);
      void navigate({ to: '/runs', search: (prev) => ({ ...prev, preview: id }), replace: true });
    },
    [focus, navigate],
  );
  const closePreview = useCallback(
    () => void navigate({ to: '/runs', search: (prev) => ({ ...prev, preview: undefined }), replace: true }),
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
        const csv = toCsv(
          CSV_COLS,
          data.items.map((r) => [
            r.id,
            r.agentName ?? '已删除的专家',
            F.runStatusLabel[r.status],
            r.trigger ? F.runTriggerLabel[r.trigger] : '',
            F.formatDateTime(r.startedAt),
            r.latencyMs ?? '',
            r.costUsd ?? '',
            r.inputTokens,
            r.outputTokens,
          ]),
        );
        downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'runs.csv');
      }
    } catch (err) {
      toastError(err);
    } finally {
      setExporting(null);
    }
  };

  const previewBtn = useCallback(
    (r: RunListItem, stop = false) => (
      <Button
        variant="ghost"
        size="sm"
        aria-label={`速览运行 ${F.shortId(r.id)}`}
        onClick={(e) => {
          if (stop) e.stopPropagation();
          openPreview(r.id, e.currentTarget);
        }}
      >
        速览
      </Button>
    ),
    [openPreview],
  );

  const columns = useMemo(
    () => [
      rc(
        'id',
        '运行 ID',
        '148px',
        (r) => (
          <code className="font-mono text-xs text-muted-foreground" title={r.id}>
            {F.shortId(r.id)}
          </code>
        ),
        (r) => r.id,
        'l',
      ),
      rc(
        'agent',
        '专家',
        'minmax(140px,1fr)',
        (r) => <span className="truncate text-fg">{r.agentName ?? DEL}</span>,
        (r) => r.agentName ?? '',
        'l',
      ),
      rc(
        'status',
        '状态',
        '104px',
        (r) => <RunStatusBadge status={r.status} />,
        (r) => r.status,
      ),
      rc(
        'startedAt',
        '开始',
        '96px',
        (r) => (
          <span className="text-sm text-muted-foreground" title={F.formatDateTime(r.startedAt)}>
            {F.formatRelative(r.startedAt)}
          </span>
        ),
        (r) => r.startedAt,
      ),
      rc(
        'latency',
        '耗时',
        '80px',
        (r) => F.formatDuration(r.latencyMs),
        (r) => r.latencyMs ?? null,
        'n',
      ),
      rc(
        'cost',
        '成本',
        '80px',
        (r) => F.formatCost(r.costUsd),
        (r) => r.costUsd ?? null,
        'n',
      ),
      rc(
        'turns',
        '轮次',
        '64px',
        (r) => r.turns ?? '—',
        (r) => r.turns ?? null,
        'nh',
      ),
      rc(
        'tokens',
        'Tokens',
        '104px',
        (r) => (
          <span title={`输入 ${r.inputTokens ?? '—'} / 输出 ${r.outputTokens ?? '—'}`}>
            {F.formatTokens(r.inputTokens)} / {F.formatTokens(r.outputTokens)}
          </span>
        ),
        (r) => (r.inputTokens ?? 0) + (r.outputTokens ?? 0),
        'nh',
      ),
      rc(
        'trigger',
        '来源',
        '88px',
        (r) => (r.trigger ? F.runTriggerLabel[r.trigger] : '—'),
        (r) => r.trigger ?? null,
        'h',
      ),
      rc('error', '错误', 'minmax(140px,1fr)', (r) =>
        r.error ? <ExpandableError error={r.error} /> : <span className="text-muted-foreground">—</span>,
      ),
      rc('actions', '操作', '72px', (r) => previewBtn(r, true), undefined, 'le'),
    ],
    [previewBtn],
  );

  const filterSpecs = [
    [
      'agent',
      '专家',
      '按专家筛选',
      agentId,
      agentId ? (agents.data?.find((a) => a.id === agentId)?.name ?? agentId) : '',
      [{ value: '', label: '全部专家' }, ...(agents.data ?? []).map((a) => ({ value: a.id, label: a.name }))],
      (v: string) => setFilter({ agent: v || undefined }),
    ],
    [
      'status',
      '状态',
      '按状态筛选',
      status,
      status ? F.runStatusLabel[status] : '',
      STATUS_OPTS,
      (v: string) => setFilter({ status: (v || undefined) as RunStatus | undefined }),
    ],
    [
      'trigger',
      '触发',
      '按触发筛选',
      trigger,
      trigger ? F.runTriggerLabel[trigger] : '',
      TRIGGER_OPTS,
      (v: string) => setFilter({ trigger: (v || undefined) as RunTrigger | undefined }),
    ],
    [
      'range',
      '时间范围',
      '按时间范围过滤',
      range,
      range !== 'all' ? (F.timeRangeOptions.find((o) => o.value === range)?.label ?? range) : '',
      F.timeRangeOptions,
      (v: string) => setFilter({ range: v === 'all' ? undefined : (v as '7' | '30' | '90') }),
    ],
  ] as const;

  const items = runs.data?.pages.flatMap((p) => p.items) ?? [];
  const chips = filterSpecs
    .filter(([, , , , v]) => Boolean(v))
    .map(([key, label, , , value, , set]) => ({
      key,
      label,
      value,
      onRemove: () => set(key === 'range' ? 'all' : ''),
    }));
  const refetch = () => void runs.refetch();
  const runLink = (r: RunListItem, children: ReactNode, className: string) => (
    <Link to="/runs/$runId" params={{ runId: r.id }} search={{ backTo: location.href }} className={className}>
      {children}
    </Link>
  );

  return (
    <CrudCollection
      title="运行"
      rows={items}
      rowKey={(r) => r.id}
      rowLabel={(r) => `${r.agentName ?? '已删除的专家'} · ${F.formatDateTime(r.startedAt)} · ${F.shortId(r.id)}`}
      columns={columns}
      tableLabel="运行列表"
      storageKey="pace.runs.columns-v2"
      view={search.view ?? 'table'}
      onViewChange={(v) => setFilter({ view: v }, true)}
      onRowClick={(r) =>
        void navigate({ to: '/runs/$runId', params: { runId: r.id }, search: { backTo: location.href } })
      }
      status={runs.isPending ? 'pending' : runs.isError && runs.data === undefined ? 'error' : 'success'}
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
          <Button variant="outline" onClick={refetch} disabled={runs.isFetching}>
            <RefreshCw
              data-icon="inline-start"
              className={runs.isFetching ? 'animate-spin' : undefined}
              aria-hidden="true"
            />
            {runs.isFetching ? '刷新中…' : '刷新'}
          </Button>
          {can(me.data, 'runs.export') && <RowActionTrigger menu={exportMenu} row={true} label="更多操作" />}
        </>
      }
      menuFilters={filterSpecs.map(([key, , label, value, , options, set]) => (
        <FilterSelect key={key} value={value} onValueChange={set} options={options} label={label} className="w-full" />
      ))}
      beforeContent={
        <>
          {agents.isError && <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />}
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
        title: (r) => runLink(r, r.agentName ?? DEL, 'block truncate hover:underline'),
        actions: (r) => <RunStatusBadge status={r.status} />,
        rows: (r) =>
          columns
            .filter((c) => CARD_COLS.has(c.id))
            .map((c) => ({ label: c.header, value: c.cell?.(r) ?? '—', mono: Boolean(c.numeric) })),
        footer: (r) => (
          <div className="flex w-full items-center justify-between gap-2">
            <code className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={r.id}>
              {F.shortId(r.id)}
            </code>
            <div className="flex shrink-0 items-center gap-1 -me-1.5">
              {runLink(r, '查看详情', cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'shrink-0'))}
              <RowActionTrigger
                menu={cardMenu}
                row={r}
                label={`操作运行 ${F.shortId(r.id)}`}
                onTrigger={focus.capture}
              />
            </div>
          </div>
        ),
      }}
      cursorFooter={{ className: 'pt-2', query: runs, errorVariant: 'note', errorTitle: '更多运行没有加载出来' }}
      extra={
        <>
          <RowActionsMenu
            menu={exportMenu}
            items={() =>
              (
                [
                  ['json', '导出运行 (JSON)'],
                  ['csv', '导出 CSV'],
                ] as const
              ).map(([fmt, label]) => ({
                key: fmt,
                icon: Download,
                disabled: exporting === fmt,
                label: exporting === fmt ? '导出中…' : label,
                onSelect: () => void exportAs(fmt),
              }))
            }
          />
          <RowActionsMenu
            menu={cardMenu}
            items={(r) => [
              {
                key: 'preview',
                icon: Eye,
                label: '速览',
                onSelect: () => {
                  const el = focus.ref.current;
                  if (el) openPreview(r.id, el);
                  else void navigate({ to: '/runs', search: (prev) => ({ ...prev, preview: r.id }), replace: true });
                },
              },
            ]}
          />
          {search.preview && (
            <RunPreviewSheet
              key={search.preview}
              runId={search.preview}
              fallback={items.find((i) => i.id === search.preview)}
              backTo={location.href}
              onClose={closePreview}
              finalFocus={focus.finalFocus}
            />
          )}
        </>
      }
    />
  );
}
