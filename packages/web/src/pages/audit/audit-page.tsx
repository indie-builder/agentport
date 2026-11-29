import { utcWindowStart } from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Download, EllipsisVertical, RefreshCw, ScrollText, ShieldCheck } from 'lucide-react';
import { useRef, useState } from 'react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { DataTable } from '../../components/data-table.js';
import { FilterPopover } from '../../components/filter-popover.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary, useEntitySnapshot } from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import { ActiveFilterChips, type EmptyFilterChip, EmptyState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { auditStatusLabel, formatDateTime, timeRangeOptions } from '../../lib/format.js';
import { useAudit } from '../../lib/queries.js';
import { toastError, toastPromise } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import {
  auditActorKindOptions,
  auditColumns,
  auditStatusOptions,
  downloadAuditExport,
  verifyAuditChain,
} from './audit-helpers.js';
import { ACTOR_KIND_LABEL, AuditDetailSheet } from './audit-sheet.js';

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
  const displayedRow = useEntitySnapshot(selectedRow);
  const sheet = useDialogClose(() => setSelectedId(null), selectedRow !== null);
  const clearFilters = () => void navigate({ to: '/audit', search: {}, replace: true });
  const patchSearch = (patch: Record<string, unknown>, replace = false) =>
    void navigate({ to: '/audit', search: { ...search, ...patch }, replace });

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

  const activeFilters: EmptyFilterChip[] = [
    ...(trimmedAction
      ? [
          {
            key: 'action',
            label: '动作前缀',
            value: trimmedAction,
            onRemove: () => patchSearch({ action: undefined }, true),
          },
        ]
      : []),
    ...(trimmedTarget
      ? [
          {
            key: 'target',
            label: '目标',
            value: trimmedTarget,
            onRemove: () => patchSearch({ target: undefined }, true),
          },
        ]
      : []),
    ...(trimmedActor
      ? [
          {
            key: 'actor',
            label: '操作者',
            value: trimmedActor,
            onRemove: () => patchSearch({ actor: undefined }, true),
          },
        ]
      : []),
    ...(actorKind !== 'all'
      ? [
          {
            key: 'actorKind',
            label: '主体类型',
            value: ACTOR_KIND_LABEL[actorKind],
            onRemove: () => patchSearch({ actorKind: undefined }, true),
          },
        ]
      : []),
    ...(status !== 'all'
      ? [
          {
            key: 'status',
            label: '状态',
            value: auditStatusLabel[status],
            onRemove: () => patchSearch({ status: undefined }, true),
          },
        ]
      : []),
    ...(range !== 'all'
      ? [
          {
            key: 'range',
            label: '时间范围',
            value: timeRangeOptions.find((o) => o.value === range)?.label ?? range,
            onRemove: () => patchSearch({ range: undefined }, true),
          },
        ]
      : []),
  ];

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
            onChange={(value) => patchSearch({ action: value || undefined }, true)}
            className="w-full sm:w-56"
          />
          <FilterPopover activeCount={activeFilterCount}>
            <SearchInput
              label="按目标精确筛选"
              placeholder="目标，如 agent:123"
              value={target}
              onChange={(value) => patchSearch({ target: value || undefined }, true)}
              className="w-full"
            />
            <SearchInput
              label="按操作者过滤"
              placeholder="操作者，如 alice"
              value={actor}
              onChange={(value) => patchSearch({ actor: value || undefined }, true)}
              className="w-full"
            />
            <FilterSelect
              value={actorKind}
              onValueChange={(next) =>
                patchSearch({ actorKind: next === 'all' ? undefined : next })
              }
              options={auditActorKindOptions}
              label="按主体类型过滤"
              className="w-full"
            />
            <FilterSelect
              value={status}
              onValueChange={(next) => patchSearch({ status: next === 'all' ? undefined : next })}
              options={auditStatusOptions}
              label="按状态过滤"
              className="w-full"
            />
            <FilterSelect
              value={range}
              onValueChange={(next) => patchSearch({ range: next === 'all' ? undefined : next })}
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

      <AuditDetailSheet
        open={sheet.open}
        onClose={sheet.close}
        onOpenChangeComplete={sheet.onOpenChangeComplete}
        row={displayedRow}
        finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
      />
    </Page>
  );
}
