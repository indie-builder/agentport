import type { PolicyApproval, PolicyApprovalStatus } from '@agentport/shared';
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { ShieldCheck } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { CopyButton } from '../../components/copy-button.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { FormField } from '../../components/form-fields.js';
import {
  DetailSheet,
  ListStateBoundary,
  MappedStatusBadge,
} from '../../components/list-scaffold.js';
import { ActiveFilterChips } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { Textarea } from '../../components/ui/textarea.js';
import { errorMessage } from '../../lib/api.js';
import { formatDateTime, shortId } from '../../lib/format.js';
import { useDecideSecurityApproval, useSecurityApprovals } from '../../lib/queries.js';
import { buildFilterChips, patchSearch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import {
  APPROVAL_STATUS_LABEL,
  APPROVAL_STATUS_MAP,
  APPROVAL_STATUS_OPTIONS,
  CopyableCodeRow,
  RunLinkRow,
  SOURCE_LABEL,
} from './shared.js';

export function ApprovalsSection({ canManage }: { canManage: boolean }) {
  const search = useSearch({ from: '/_shell/security' });
  const navigate = useNavigate({ from: '/security' });
  const location = useLocation();
  const status = search.approvalStatus ?? 'pending';
  const approvals = useSecurityApprovals(status);
  const decide = useDecideSecurityApproval();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const rows = approvals.data?.pages.flatMap((page) => page.items) ?? [];
  const selectedRow = selectedId ? (rows.find((row) => row.id === selectedId) ?? null) : null;
  const backTo = `${location.pathname}${location.searchStr}`;
  const pending = decide.isPending;

  const clearFilters = () =>
    void navigate({
      to: '/security',
      search: (prev) => patchSearch(prev, { approvalStatus: undefined }),
      replace: true,
    });

  const activeFilters = buildFilterChips([
    status !== 'pending' && {
      key: 'approvalStatus',
      label: '审批状态',
      value: APPROVAL_STATUS_LABEL[status],
      onRemove: clearFilters,
    },
  ]);

  const isFilteredEmpty = Boolean(approvals.data) && rows.length === 0 && activeFilters.length > 0;

  const openInspector = useCallback((approval: PolicyApproval, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setNote('');
    setError(null);
    setSelectedId(approval.id);
  }, []);

  const submit = async (approval: PolicyApproval, decision: 'approve' | 'reject') => {
    if (pending) return;
    setError(null);
    try {
      await decide.mutateAsync({
        id: approval.id,
        input: { decision, ...(note.trim() ? { note: note.trim() } : {}) },
      });
      toastSuccess(decision === 'approve' ? '已批准' : '已拒绝');
      setSelectedId(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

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
              search: (prev) =>
                patchSearch(prev, {
                  approvalStatus: next === 'pending' ? undefined : (next as PolicyApprovalStatus),
                }),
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

      <DetailSheet
        item={selectedRow}
        onClose={() => {
          if (!pending) setSelectedId(null);
        }}
        size="md"
        title={(a) => a.policyName}
        badge={(a) => <MappedStatusBadge value={a.status} map={APPROVAL_STATUS_MAP} />}
        description={(a) => `v${a.policyVersion} · 请求于 ${formatDateTime(a.requestedAt)}`}
        closeDisabled={pending}
        finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
        footer={(a) =>
          canManage && a.status === 'pending' ? (
            <div className="flex items-center justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => setSelectedId(null)}
              >
                关闭
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={pending}
                aria-busy={pending}
                data-agent-confirm="拒绝这条外发审批请求"
                onClick={() => void submit(a, 'reject')}
              >
                拒绝
              </Button>
              <Button
                size="sm"
                disabled={pending}
                aria-busy={pending}
                data-agent-confirm="批准这条外发审批请求"
                onClick={() => void submit(a, 'approve')}
              >
                批准
              </Button>
            </div>
          ) : undefined
        }
        sections={(a) => [
          {
            title: '请求上下文',
            rows: [
              { label: '审批 ID', value: <CopyableCodeRow value={a.id} label="复制审批 ID" /> },
              { label: '命中策略', value: `${a.policyName} v${a.policyVersion}` },
              { label: '来源', value: `${SOURCE_LABEL[a.sourceKind]} · ${a.sourceId}`, mono: true },
              { label: '目标', value: a.destination ?? '—' },
              { label: '申请人', value: a.requestedBy, mono: true },
              { label: '请求时间', value: formatDateTime(a.requestedAt), mono: true },
              { label: '到期时间', value: formatDateTime(a.expiresAt), mono: true },
              {
                label: '关联运行',
                value: a.runId ? <RunLinkRow runId={a.runId} backTo={backTo} /> : '—',
              },
              ...(a.channelId ? [{ label: '关联频道', value: a.channelId, mono: true }] : []),
              ...(a.consumedAt
                ? [{ label: '消费时间', value: formatDateTime(a.consumedAt), mono: true }]
                : []),
            ],
          },
          ...(a.decidedBy || a.decidedAt || a.note
            ? [
                {
                  title: '决策记录',
                  rows: [
                    ...(a.decidedBy ? [{ label: '决策人', value: a.decidedBy, mono: true }] : []),
                    ...(a.decidedAt
                      ? [{ label: '决策时间', value: formatDateTime(a.decidedAt), mono: true }]
                      : []),
                    ...(a.note ? [{ label: '审批说明', value: a.note }] : []),
                  ],
                },
              ]
            : []),
        ]}
      >
        {(a) => (
          <>
            <section className="flex flex-col gap-2 border-t border-line pt-5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">载荷哈希</h3>
                <CopyButton
                  value={a.payloadHash}
                  label="复制载荷哈希"
                  className="-my-1 -mr-1.5 shrink-0"
                />
              </div>
              <pre className="overflow-x-auto rounded-item border border-code-line bg-code p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">
                {a.payloadHash}
              </pre>
            </section>
            {canManage && a.status === 'pending' ? (
              <section className="flex flex-col gap-3 border-t border-line pt-5">
                <h3 className="text-xs font-medium text-muted-foreground">审批决策</h3>
                <FormField label="备注" htmlFor="approval-note" error={error} disabled={pending}>
                  <Textarea
                    id="approval-note"
                    rows={3}
                    maxLength={500}
                    placeholder="可选，填写批准或拒绝原因…"
                    disabled={pending}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </FormField>
              </section>
            ) : null}
          </>
        )}
      </DetailSheet>
    </div>
  );
}
