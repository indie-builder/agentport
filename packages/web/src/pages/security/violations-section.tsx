import type { ViolationCase, ViolationCaseStatus } from '@agentport/shared';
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
import { useSecurityViolations } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import {
  SEVERITY_MAP,
  SUBJECT_LABEL,
  VIOLATION_STATUS_LABEL,
  VIOLATION_STATUS_MAP,
  VIOLATION_STATUS_OPTIONS,
} from './shared.js';
import { ViolationInspectorSheet } from './violation-sheet.js';

export function ViolationsSection({ canManage }: { canManage: boolean }) {
  const search = useSearch({ from: '/_shell/security' });
  const navigate = useNavigate({ from: '/security' });
  const location = useLocation();
  const status = search.violationStatus ?? 'all';
  const violations = useSecurityViolations(status);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const rows = violations.data?.pages.flatMap((page) => page.items) ?? [];

  const liveViolation = selectedId ? (rows.find((row) => row.id === selectedId) ?? null) : null;
  const activeViolation = useEntitySnapshot(liveViolation);
  const backTo = `${location.pathname}${location.searchStr}`;

  const clearFilters = () =>
    void navigate({
      to: '/security',
      search: { ...search, violationStatus: undefined },
      replace: true,
    });

  const activeFilters: EmptyFilterChip[] =
    status === 'all'
      ? []
      : [
          {
            key: 'violationStatus',
            label: '处置状态',
            value: VIOLATION_STATUS_LABEL[status],
            onRemove: clearFilters,
          },
        ];

  const isFilteredEmpty = Boolean(violations.data) && rows.length === 0 && activeFilters.length > 0;

  const openInspector = useCallback((violation: ViolationCase, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setSelectedId(violation.id);
  }, []);

  const columns = useMemo<DataColumn<ViolationCase>[]>(
    () => [
      col.date('createdAt', '时间', (v) => v.createdAt, {
        locked: true,
        width: '112px',
        mode: 'relative',
      }),
      col.text('policy', '策略', (v) => v.policyName, {
        width: 'minmax(140px,1.2fr)',
        strong: true,
      }),
      {
        id: 'subject',
        header: '主体',
        width: 'minmax(120px,1fr)',
        cell: (v) => (
          <span className="flex min-w-0 flex-col">
            <span className="text-fg">{SUBJECT_LABEL[v.subjectKind]}</span>
            <span
              className="block truncate font-mono text-xs text-muted-foreground"
              title={v.subjectId}
            >
              {v.subjectId}
            </span>
          </span>
        ),
      },
      col.status('severity', '严重度', (v) => v.severity, SEVERITY_MAP, {
        width: '76px',
        sortValue: (v) => v.severity,
      }),
      col.status('status', '状态', (v) => v.status, VIOLATION_STATUS_MAP, {
        width: '88px',
        sortable: false,
      }),
      col.mono('assignee', '负责人', (v) => v.assigneeBusinessId, {
        width: 'minmax(100px,1fr)',
        hiddenByDefault: true,
        sortable: false,
        fallback: '未指派',
      }),
      col.text('summary', '摘要', (v) => v.summary, {
        width: 'minmax(160px,1.4fr)',
        hiddenByDefault: true,
        sortable: false,
        muted: true,
      }),
      col.text('resolution', '处置说明', (v) => v.resolution, {
        width: 'minmax(160px,1.4fr)',
        hiddenByDefault: true,
        sortable: false,
        muted: true,
      }),
      col.mono('runId', '运行', (v) => v.runId, {
        width: '96px',
        hiddenByDefault: true,
        sortable: false,
        format: shortId,
      }),
      col.date('updatedAt', '更新时间', (v) => v.updatedAt, {
        width: '112px',
        hiddenByDefault: true,
        mode: 'relative',
      }),
      col.actions(
        (v) => (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`查看违规 ${v.policyName} · ${v.subjectId}`}
            onClick={(e) => openInspector(v, e.currentTarget)}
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
                violationStatus: next === 'all' ? undefined : (next as ViolationCaseStatus),
              },
              replace: true,
            })
          }
          options={VIOLATION_STATUS_OPTIONS}
          label="按处置状态筛选"
          className="w-36"
        />
        <span role="status" className="ml-auto text-xs tabular-nums text-muted-foreground">
          {violations.isPending
            ? '加载中…'
            : violations.isError
              ? '数量不可用'
              : violations.hasNextPage
                ? `已加载 ${rows.length} 条违规`
                : `共 ${rows.length} 条违规`}
        </span>
      </div>

      {!isFilteredEmpty && activeFilters.length > 0 ? (
        <ActiveFilterChips filters={activeFilters} onClearAll={clearFilters} />
      ) : null}

      <ListStateBoundary
        isLoading={violations.isPending}
        loadingRows={4}
        error={violations.data === undefined ? violations.error : undefined}
        errorTitle="违规记录没有加载出来"
        refreshError={
          violations.data !== undefined && violations.isError ? violations.error : undefined
        }
        onRetry={() => void violations.refetch()}
        isEmpty={rows.length === 0}
        isFiltered={status !== 'all'}
        activeFilters={activeFilters}
        onClearFilters={clearFilters}
        empty={{
          icon: <ShieldCheck className="size-5" aria-hidden="true" />,
          title: '当前没有违规记录',
          description: '严重违规会生成处置记录并跟踪处理结论。',
        }}
        filteredEmpty={{ title: '没有匹配该状态的违规记录' }}
      >
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(v) => v.id}
          rowLabel={(v) => `${v.policyName} · ${v.subjectId}`}
          label="违规处置"
          storageKey="pace.security.violations-columns"
          hideRowCount
          onRowClick={openInspector}
        />
        <CursorListFooter
          query={violations}
          errorTitle="下一页加载失败，保留已加载的记录"
          showEndLabel
        />
      </ListStateBoundary>

      {selectedId && activeViolation ? (
        <ViolationInspectorSheet
          key={selectedId}
          violation={activeViolation}
          canManage={canManage}
          backTo={backTo}
          finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
          onClosed={() => setSelectedId(null)}
        />
      ) : null}
    </div>
  );
}
