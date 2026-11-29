import { auditStatusSchema, utcWindowStart } from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Download, EllipsisVertical, RefreshCw, ScrollText, ShieldCheck } from 'lucide-react';
import { useRef, useState } from 'react';
import { CopyButton } from '../components/copy-button.js';
import { CursorListFooter } from '../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../components/data-table.js';
import { FilterPopover } from '../components/filter-popover.js';
import { FilterSelect } from '../components/filter-select.js';
import { DetailSheet, ListStateBoundary, MappedStatusBadge } from '../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from '../components/page.js';
import { SearchInput } from '../components/search-input.js';
import { ActiveFilterChips, EmptyState } from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button } from '../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { type AuditEntry, type AuditStatus, api } from '../lib/api.js';
import { downloadBlob, downloadJson } from '../lib/browser-files.js';
import { toCsv } from '../lib/csv.js';
import {
  auditStatusLabel,
  formatDateTime,
  formatDuration,
  timeRangeOptions,
} from '../lib/format.js';
import { useAudit } from '../lib/queries.js';
import { buildFilterChips, patchSearch, type SearchPatch } from '../lib/search.js';
import { col } from '../lib/table-columns.js';
import { toastError, toastPromise } from '../lib/toast.js';
import { useDebouncedValue } from '../lib/use-debounced-value.js';

const AUDIT_STATUS_MAP = {
  ok: { label: '成功', tone: 'success' },
  error: { label: '错误', tone: 'danger' },
  denied: { label: '拒绝', tone: 'warn' },
} as const;

const ACTOR_KIND_LABEL: Record<AuditEntry['actorKind'], string> = {
  user: '用户',
  service: '服务',
  anonymous: '匿名',
  agent: '智能体',
};

const statusOptions: Array<{ value: AuditStatus | 'all'; label: string }> = [
  { value: 'all', label: '全部状态' },
  ...auditStatusSchema.options.map((v) => ({ value: v, label: auditStatusLabel[v] })),
];

const actorKindOptions: Array<{ value: AuditEntry['actorKind'] | 'all'; label: string }> = [
  { value: 'all', label: '全部主体类型' },
  ...(['user', 'service', 'anonymous', 'agent'] as const).map((value) => ({
    value,
    label: ACTOR_KIND_LABEL[value],
  })),
];

const DETAIL_LABELS = new Map([
  ['toolName', '工具'],
  ['toolId', '工具 ID'],
  ['from', '变更前'],
  ['to', '变更后'],
]);
const DETAIL_ORDER = [...DETAIL_LABELS.keys()];
const detailRank = (key: string) => {
  const index = DETAIL_ORDER.indexOf(key);
  return index === -1 ? DETAIL_ORDER.length : index;
};

const auditColumns: DataColumn<AuditEntry>[] = [
  col.date('createdAt', '时间', (r) => r.createdAt, { locked: true, width: '132px' }),
  {
    id: 'actor',
    header: '操作者',
    locked: true,
    width: 'minmax(140px,1fr)',
    cell: (row) => (
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 max-w-[160px] truncate font-mono text-fg" title={row.actor}>
          {row.actor}
        </span>
        <StatusBadge className="shrink-0">{ACTOR_KIND_LABEL[row.actorKind]}</StatusBadge>
      </div>
    ),
  },
  col.mono('action', '动作', (r) => r.action, {
    locked: true,
    width: 'minmax(160px,1.2fr)',
    sortable: false,
  }),
  col.mono('target', '目标', (r) => r.target, {
    width: 'minmax(120px,180px)',
    sortable: false,
  }),
  col.status('status', '状态', (r) => r.status, AUDIT_STATUS_MAP, {
    width: '88px',
    sortable: false,
  }),
  {
    id: 'durationMs',
    header: '耗时',
    numeric: true,
    width: '76px',
    sortValue: (row) => row.durationMs,
    cell: (row) => formatDuration(row.durationMs),
  },
  col.mono('requestId', '请求 ID', (r) => r.requestId, {
    width: 'minmax(140px,1fr)',
    hiddenByDefault: true,
    sortable: false,
  }),
];

async function downloadAuditExport(
  query: Parameters<typeof api.exportAudit>[0],
  asCsv: boolean,
): Promise<void> {
  const data = await api.exportAudit(query);
  if (!asCsv) {
    downloadJson(data, 'audit.json');
    return;
  }
  const csv = toCsv(
    ['时间', '动作', '目标', '状态', '操作者', '主体类型', '耗时ms', '请求ID', '变更明细'],
    data.items.map((r) => [
      formatDateTime(r.createdAt),
      r.action,
      r.target ?? '',
      auditStatusLabel[r.status],
      r.actor,
      ACTOR_KIND_LABEL[r.actorKind],
      r.durationMs ?? '',
      r.requestId ?? '',
      Object.entries(r.detail ?? {})
        .map(([k, v]) => `${k}=${v ?? ''}`)
        .join('; '),
    ]),
  );
  downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'audit.csv');
}

async function verifyAuditChain(): Promise<number> {
  let afterSeq: number | undefined;
  let checked = 0;
  for (let i = 0; i < 200; i += 1) {
    const result = await api.verifyAudit({
      limit: 5000,
      ...(afterSeq === undefined ? {} : { afterSeq }),
    });
    checked += result.checked;
    if (!result.ok) {
      throw new Error(
        `审计链校验失败：seq ${result.brokenSeq ?? '未知'} 处断链（已校验 ${checked} 条）`,
      );
    }
    if (result.complete || result.nextAfterSeq === null) return checked;
    afterSeq = result.nextAfterSeq;
  }
  throw new Error(`校验未完成，已校验 ${checked} 条，请重试`);
}

function CopyValue({ value, label }: { value: string | null | undefined; label: string }) {
  if (!value) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="inline-flex min-w-0 items-center justify-end gap-1.5">
      <span className="min-w-0 font-mono text-fg [overflow-wrap:anywhere]">{value}</span>
      <CopyButton value={value} label={label} className="-my-1 -mr-1.5 shrink-0" />
    </span>
  );
}

export function AuditPage() {
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/audit' });
  const action = search.action ?? '';
  const status = search.status ?? 'all';
  const target = search.target ?? '';
  const actor = search.actor ?? '';
  const actorKind = search.actorKind ?? 'all';
  const range = search.range ?? 'all';
  const since = range === 'all' ? undefined : utcWindowStart(Number(range)).toISOString();

  const [exporting, setExporting] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  const trimmedAction = action.trim();
  const trimmedTarget = target.trim();
  const trimmedActor = actor.trim();
  const settledAction = useDebouncedValue(trimmedAction, 300);
  const settledTarget = useDebouncedValue(trimmedTarget, 300);
  const settledActor = useDebouncedValue(trimmedActor, 300);
  const query = {
    ...(settledAction ? { action: settledAction } : {}),
    ...(status === 'all' ? {} : { status }),
    ...(settledTarget ? { target: settledTarget } : {}),
    ...(settledActor ? { actor: settledActor } : {}),
    ...(actorKind === 'all' ? {} : { actorKind }),
    ...(since ? { since } : {}),
  };
  const audit = useAudit(query);

  const rows = audit.data?.pages.flatMap((p) => p.items) ?? [];
  const selectedRow = selectedId ? (rows.find((i) => i.id === selectedId) ?? null) : null;
  const clearFilters = () => void navigate({ to: '/audit', search: {}, replace: true });
  const updateSearch = (patch: SearchPatch<typeof search>, replace = false) =>
    void navigate({ to: '/audit', search: patchSearch(search, patch), replace });

  const filtered =
    Boolean(settledAction) ||
    status !== 'all' ||
    Boolean(settledTarget) ||
    Boolean(settledActor) ||
    actorKind !== 'all' ||
    range !== 'all';
  const searchPending =
    trimmedAction !== settledAction ||
    trimmedTarget !== settledTarget ||
    trimmedActor !== settledActor;
  const isFilteredEmpty = filtered && !audit.isPending && !searchPending && rows.length === 0;
  const activeFilterCount =
    (trimmedTarget ? 1 : 0) +
    (trimmedActor ? 1 : 0) +
    (actorKind !== 'all' ? 1 : 0) +
    (status !== 'all' ? 1 : 0) +
    (range !== 'all' ? 1 : 0);

  const activeFilters = buildFilterChips([
    trimmedAction && {
      key: 'action',
      label: '动作前缀',
      value: trimmedAction,
      onRemove: () => updateSearch({ action: undefined }, true),
    },
    trimmedTarget && {
      key: 'target',
      label: '目标',
      value: trimmedTarget,
      onRemove: () => updateSearch({ target: undefined }, true),
    },
    trimmedActor && {
      key: 'actor',
      label: '操作者',
      value: trimmedActor,
      onRemove: () => updateSearch({ actor: undefined }, true),
    },
    actorKind !== 'all' && {
      key: 'actorKind',
      label: '主体类型',
      value: ACTOR_KIND_LABEL[actorKind],
      onRemove: () => updateSearch({ actorKind: undefined }, true),
    },
    status !== 'all' && {
      key: 'status',
      label: '状态',
      value: auditStatusLabel[status],
      onRemove: () => updateSearch({ status: undefined }, true),
    },
    range !== 'all' && {
      key: 'range',
      label: '时间范围',
      value: timeRangeOptions.find((o) => o.value === range)?.label ?? range,
      onRemove: () => updateSearch({ range: undefined }, true),
    },
  ]);

  const runExport = async (asCsv: boolean): Promise<void> => {
    const setFlag = asCsv ? setExportingCsv : setExporting;
    setFlag(true);
    try {
      await downloadAuditExport(query, asCsv);
    } catch (error) {
      toastError(error);
    } finally {
      setFlag(false);
    }
  };

  const verifyChain = async (): Promise<void> => {
    if (verifying) return;
    setVerifying(true);
    try {
      await toastPromise(verifyAuditChain, {
        loading: '正在校验审计链完整性…',
        success: (checked) => `审计链完整，已校验 ${checked} 条记录`,
      });
    } catch {
      return;
    } finally {
      setVerifying(false);
    }
  };

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="审计"
          description="输入只保存摘要，不落原文。"
          actions={
            <>
              <Button onClick={() => void audit.refetch()} disabled={audit.isFetching}>
                <RefreshCw
                  data-icon="inline-start"
                  className={audit.isFetching ? 'animate-spin' : undefined}
                  aria-hidden="true"
                />
                {audit.isFetching ? '刷新中…' : '刷新'}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="更多操作"
                      aria-busy={verifying || exporting || exportingCsv}
                    >
                      <EllipsisVertical aria-hidden="true" />
                    </Button>
                  }
                />
                <DropdownMenuContent align="end" sideOffset={4} className="w-48">
                  <DropdownMenuGroup>
                    <DropdownMenuItem
                      disabled={verifying}
                      aria-busy={verifying}
                      onSelect={() => void verifyChain()}
                    >
                      <ShieldCheck aria-hidden="true" />
                      {verifying ? '校验中…' : '校验完整性'}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={exporting || searchPending}
                      aria-busy={exporting}
                      onSelect={() => void runExport(false)}
                    >
                      <Download aria-hidden="true" />
                      {exporting ? '导出中…' : searchPending ? '等待筛选…' : '导出审计 (JSON)'}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={exportingCsv || searchPending}
                      aria-busy={exportingCsv}
                      onSelect={() => void runExport(true)}
                    >
                      <Download aria-hidden="true" />
                      {exportingCsv ? '导出中…' : searchPending ? '等待筛选…' : '导出 CSV'}
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          }
        />

        <PageToolbar>
          <SearchInput
            label="按动作前缀过滤"
            placeholder="动作前缀，如 auth.login"
            value={action}
            onChange={(value) => updateSearch({ action: value || undefined }, true)}
            className="w-full sm:w-56"
          />
          <FilterPopover activeCount={activeFilterCount}>
            <SearchInput
              label="按目标精确筛选"
              placeholder="目标，如 agent:123"
              value={target}
              onChange={(value) => updateSearch({ target: value || undefined }, true)}
              className="w-full"
            />
            <SearchInput
              label="按操作者过滤"
              placeholder="操作者，如 alice"
              value={actor}
              onChange={(value) => updateSearch({ actor: value || undefined }, true)}
              className="w-full"
            />
            <FilterSelect
              value={actorKind}
              onValueChange={(next) =>
                updateSearch({
                  actorKind:
                    next === 'all' ? undefined : (next as Exclude<typeof actorKind, 'all'>),
                })
              }
              options={actorKindOptions}
              label="按主体类型过滤"
              className="w-full"
            />
            <FilterSelect
              value={status}
              onValueChange={(next) =>
                updateSearch({
                  status: next === 'all' ? undefined : (next as Exclude<typeof status, 'all'>),
                })
              }
              options={statusOptions}
              label="按状态过滤"
              className="w-full"
            />
            <FilterSelect
              value={range}
              onValueChange={(next) =>
                updateSearch({
                  range: next === 'all' ? undefined : (next as Exclude<typeof range, 'all'>),
                })
              }
              options={timeRangeOptions}
              label="按时间范围过滤"
              className="w-full"
            />
          </FilterPopover>
          <span role="status" className="ml-auto text-xs text-muted-foreground">
            {audit.isPending || searchPending
              ? '加载中…'
              : audit.isError && !audit.data
                ? '数量不可用'
                : audit.hasNextPage
                  ? `已加载 ${rows.length} 条记录`
                  : `共 ${rows.length} 条记录`}
          </span>
        </PageToolbar>
        {!isFilteredEmpty && activeFilters.length > 0 ? (
          <ActiveFilterChips filters={activeFilters} onClearAll={clearFilters} />
        ) : null}
      </PageTopbar>

      <PageBody>
        <ListStateBoundary
          isLoading={false}
          error={audit.isError && !audit.data ? audit.error : undefined}
          errorTitle="审计记录没有加载出来"
          refreshError={audit.isRefetchError ? audit.error : undefined}
          refreshErrorTitle="刷新失败，保留已加载的审计记录"
          onRetry={() => void audit.refetch()}
          isEmpty={isFilteredEmpty}
          isFiltered={isFilteredEmpty}
          activeFilters={activeFilters}
          onClearFilters={clearFilters}
          filteredEmpty={{ title: '没有符合条件的审计记录' }}
        >
          <DataTable
            rows={rows}
            columns={auditColumns}
            rowKey={(row) => row.id}
            rowLabel={(row) =>
              `${row.action}${row.target ? ` ${row.target}` : ''} · ${formatDateTime(row.createdAt)}`
            }
            label="审计事件"
            loading={audit.isPending || searchPending}
            storageKey="pace.audit.columns"
            hideRowCount
            empty={
              <EmptyState
                variant="idle"
                scale="section"
                icon={<ScrollText className="size-5" aria-hidden="true" />}
                title="还没有审计日志"
                description="账户登录、权限变更与关键配置修改会自动记录在这里。"
              />
            }
            onRowClick={(row, trigger) => {
              triggerRef.current = trigger;
              setSelectedId(row.id);
            }}
          />
          <CursorListFooter
            query={audit}
            errorTitle="下一页加载失败，保留已加载的审计记录"
            disabled={audit.isFetching || searchPending}
            showEndLabel={rows.length > 0}
          />
        </ListStateBoundary>
      </PageBody>

      <DetailSheet
        item={selectedRow}
        onClose={() => setSelectedId(null)}
        size="md"
        title={(r) => r.action}
        badge={(r) => <MappedStatusBadge value={r.status} map={AUDIT_STATUS_MAP} />}
        description={(r) => formatDateTime(r.createdAt)}
        finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
        sections={(row) => {
          const detailEntries = Object.entries(row.detail ?? {}).sort(
            ([a], [b]) => detailRank(a) - detailRank(b),
          );
          return [
            {
              title: '事件信息',
              rows: [
                { label: '操作者', value: row.actor, mono: true },
                { label: '主体类型', value: ACTOR_KIND_LABEL[row.actorKind] },
                { label: '目标', value: <CopyValue value={row.target} label="复制目标" /> },
                { label: '耗时', value: formatDuration(row.durationMs), mono: true },
                { label: '事件 ID', value: <CopyValue value={row.id} label="复制事件 ID" /> },
                {
                  label: '请求 ID',
                  value: <CopyValue value={row.requestId} label="复制请求 ID" />,
                },
                {
                  label: '输入摘要',
                  value: <CopyValue value={row.inputDigest} label="复制输入摘要" />,
                },
              ],
            },
            ...(detailEntries.length > 0
              ? [
                  {
                    title: '变更明细',
                    rows: detailEntries.map(([key, value]) => ({
                      label: DETAIL_LABELS.get(key) ?? key,
                      value: value ?? '—',
                      mono: true,
                    })),
                  },
                ]
              : []),
          ];
        }}
      />
    </Page>
  );
}
