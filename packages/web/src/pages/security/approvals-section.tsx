import type { PolicyApproval, PolicyApprovalStatus } from '@agentport/shared';
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { ShieldCheck } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary, useEntitySnapshot } from '../../components/list-scaffold.js';
import { ActiveFilterChips, type EmptyFilterChip } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { shortId } from '../../lib/format.js';
import { useSecurityApprovals } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { ApprovalInspectorSheet } from './approval-sheet.js';
import {
  APPROVAL_STATUS_LABEL,
  APPROVAL_STATUS_MAP,
  APPROVAL_STATUS_OPTIONS,
  SOURCE_LABEL,
} from './shared.js';

export function ApprovalsSection({ canManage }: { canManage: boolean }) {
  const search = useSearch({ from: '/_shell/security' });
  const navigate = useNavigate({ from: '/security' });
  const location = useLocation();
  const status = search.approvalStatus ?? 'pending';
  const approvals = useSecurityApprovals(status);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const rows = approvals.data?.pages.flatMap((page) => page.items) ?? [];

  const liveApproval = selectedId ? (rows.find((row) => row.id === selectedId) ?? null) : null;
  const activeApproval = useEntitySnapshot(liveApproval);
  const backTo = `${location.pathname}${location.searchStr}`;

  const clearFilters = () =>
    void navigate({
      to: '/security',
      search: { ...search, approvalStatus: undefined },
      replace: true,
    });

  const activeFilters: EmptyFilterChip[] =
    status === 'pending'
      ? []
      : [
          {
            key: 'approvalStatus',
            label: '审批状态',
            value: APPROVAL_STATUS_LABEL[status],
            onRemove: clearFilters,
          },
        ];

  const isFilteredEmpty = Boolean(approvals.data) && rows.length === 0 && activeFilters.length > 0;

  const openInspector = useCallback((approval: PolicyApproval, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setSelectedId(approval.id);
  }, []);

  const columns = useMemo<DataColumn<PolicyApproval>[]>(
    () => [
      col.date('requestedAt', '请求时间', (a) => a.requestedAt, {
        locked: true,
        width: '112px',
        mode: 'relative',
      }),
      {
        id: 'policy',
        header: '策略',
        width: 'minmax(150px,1.3fr)',
        sortValue: (a) => a.policyName,
        cell: (a) => (
          <span className="flex min-w-0 flex-col">
            <span className="block truncate font-medium text-fg" title={a.policyName}>
              {a.policyName}
            </span>
            <span className="text-xs text-muted-foreground">v{a.policyVersion}</span>
          </span>
        ),
      },
      col.mono('requestedBy', '申请人', (a) => a.requestedBy, {
        width: 'minmax(110px,1fr)',
        sortable: false,
      }),
      col.text('destination', '目标', (a) => a.destination, {
        width: 'minmax(120px,1fr)',
        sortable: false,
        muted: true,
      }),
      col.status('status', '状态', (a) => a.status, APPROVAL_STATUS_MAP, {
        width: '88px',
        sortable: false,
      }),
      col.text('source', '来源', (a) => SOURCE_LABEL[a.sourceKind], {
        width: '96px',
        hiddenByDefault: true,
        sortable: false,
      }),
      col.date('expiresAt', '到期时间', (a) => a.expiresAt, {
        width: '112px',
        hiddenByDefault: true,
        mode: 'relative',
      }),
      col.mono('decidedBy', '决策人', (a) => a.decidedBy, {
        width: 'minmax(100px,1fr)',
        hiddenByDefault: true,
        sortable: false,
      }),
      col.mono('runId', '运行', (a) => a.runId, {
        width: '96px',
        hiddenByDefault: true,
        sortable: false,
        format: shortId,
      }),
      col.mono('payloadHash', '载荷哈希', (a) => a.payloadHash, {
        width: 'minmax(120px,1fr)',
        hiddenByDefault: true,
        sortable: false,
      }),
      col.actions(
        (a) => (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`查看审批 ${a.policyName} · ${a.requestedBy}`}
            onClick={(e) => openInspector(a, e.currentTarget)}
          >
            查看
          </Button>
        ),
        { width: '80px', locked: false },
      ),
    ],
    [openInspector],
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <FilterSelect
          value={status}
          onValueChange={(next) =>
            void navigate({
              to: '/security',
              search: {
                ...search,
                approvalStatus: next === 'pending' ? undefined : (next as PolicyApprovalStatus),
              },
              replace: true,
            })
          }
          options={APPROVAL_STATUS_OPTIONS}
          label="按审批状态筛选"
          className="w-36"
        />
        <span role="status" className="ml-auto text-xs tabular-nums text-muted-foreground">
          {approvals.isPending
            ? '加载中…'
            : approvals.isError
              ? '数量不可用'
              : approvals.hasNextPage
                ? `已加载 ${rows.length} 条审批`
                : `共 ${rows.length} 条审批`}
        </span>
      </div>

      {!isFilteredEmpty && activeFilters.length > 0 ? (
        <ActiveFilterChips filters={activeFilters} onClearAll={clearFilters} />
      ) : null}

      <ListStateBoundary
        isLoading={approvals.isPending}
        loadingRows={4}
        error={approvals.data === undefined ? approvals.error : undefined}
        errorTitle="审批列表没有加载出来"
        refreshError={
          approvals.data !== undefined && approvals.isError ? approvals.error : undefined
        }
        onRetry={() => void approvals.refetch()}
        isEmpty={rows.length === 0}
        isFiltered={status !== 'pending'}
        activeFilters={activeFilters}
        empty={{
          icon: <ShieldCheck className="size-5" aria-hidden="true" />,
          title: '没有待审批的外发内容',
          description: '命中人工审批策略的请求会在此排队。',
        }}
        filteredEmpty={{
          title: `没有${APPROVAL_STATUS_LABEL[status]}的外发审批`,
          action: (
            <Button variant="outline" size="sm" onClick={clearFilters}>
              查看待审批
            </Button>
          ),
        }}
      >
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(a) => a.id}
          rowLabel={(a) => `${a.policyName} · ${a.requestedBy}`}
          label="外发审批"
          storageKey="pace.security.approvals-columns"
          hideRowCount
          onRowClick={openInspector}
        />
        <CursorListFooter
          query={approvals}
          errorTitle="下一页加载失败，保留已加载的记录"
          showEndLabel
        />
      </ListStateBoundary>

      {selectedId && activeApproval ? (
        <ApprovalInspectorSheet
          key={selectedId}
          approval={activeApproval}
          canManage={canManage}
          backTo={backTo}
          finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
          onClosed={() => setSelectedId(null)}
        />
      ) : null}
    </div>
  );
}
