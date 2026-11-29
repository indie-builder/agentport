import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Plus, RefreshCw, ScrollText, ShieldCheck, Users } from 'lucide-react';
import { useRef, useState } from 'react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { FormDialog, FormField } from '../../components/form-fields.js';
import {
  ActionConfirm,
  EntityCard,
  ListStateBoundary,
  MappedStatusBadge,
  type StatusMapEntry,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { PageSection, PageToolbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { SearchInput } from '../../components/search-input.js';
import { Button } from '../../components/ui/button.js';
import { Textarea } from '../../components/ui/textarea.js';
import { can } from '../../lib/access.js';
import type {
  DataDomainIdentity,
  DataDomainQueryApproval,
  DataDomainQueryLog,
} from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { formatDateTime, formatDuration, shortId } from '../../lib/format.js';
import {
  accountQuery,
  meQuery,
  useDataDomainIdentities,
  useDataDomainQueryApprovals,
  useDataDomainQueryLogs,
  useDecideDataDomainApproval,
  useRemoveDataDomainIdentity,
} from '../../lib/queries.js';
import { buildFilterChips, patchSearch, type SearchPatch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { IdentityDialog } from './data-domain-dialogs.js';

export function DataDomainIdentities({
  dataDomainId,
  canUpdate,
}: {
  dataDomainId: string;
  canUpdate: boolean;
}) {
  const me = useQuery(meQuery);
  const canReadAccounts = can(me.data, 'accounts.read');
  const identities = useDataDomainIdentities(dataDomainId);
  const accounts = useQuery({
    ...accountQuery({ q: '', limit: 100, offset: 0 }),
    enabled: canUpdate && canReadAccounts,
  });
  const remove = useRemoveDataDomainIdentity();
  const [editing, setEditing] = useState<DataDomainIdentity | null | undefined>(undefined);
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const rowTriggerRef = useRef<HTMLElement | null>(null);
  const accountNames = new Map((accounts.data?.items ?? []).map((a) => [a.businessId, a.name]));
  const rows = identities.data ?? [];

  const confirmRemove = useActionConfirm<DataDomainIdentity>(async (identity) => {
    await remove.mutateAsync({ id: dataDomainId, businessId: identity.businessId });
    toastSuccess('已删除身份属性');
  });

  const columns: DataColumn<DataDomainIdentity>[] = [
    {
      id: 'businessId',
      header: '业务用户',
      locked: true,
      width: 'minmax(160px,1fr)',
      cell: (identity) => {
        const name = accountNames.get(identity.businessId);
        return (
          <div className="flex min-w-0 flex-col gap-0.5">
            {name ? <span className="truncate">{name}</span> : null}
            <code className="font-mono text-xs text-muted-foreground">{identity.businessId}</code>
          </div>
        );
      },
    },
    {
      id: 'properties',
      header: '属性',
      width: 'minmax(220px,2fr)',
      cell: (identity) => (
        <div className="flex max-w-2xl flex-wrap gap-x-3 gap-y-1">
          {Object.entries(identity.properties).map(([key, value]) => (
            <code key={key} className="min-w-0 font-mono text-xs text-fg [overflow-wrap:anywhere]">
              <span className="text-muted-foreground">{key}=</span>
              {value || '—'}
            </code>
          ))}
        </div>
      ),
    },
    col.date('updatedAt', '更新时间', (i) => i.updatedAt, { mode: 'relative', width: '120px' }),
    ...(canUpdate
      ? [
          col.actions<DataDomainIdentity>(
            (identity) => {
              const label = accountNames.get(identity.businessId) || identity.businessId;
              return (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`编辑身份 ${label}`}
                    onClick={(e) => {
                      rowTriggerRef.current = e.currentTarget;
                      setEditing(identity);
                    }}
                  >
                    编辑
                  </Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    aria-label={`删除身份 ${label}`}
                    onClick={() => confirmRemove.ask(identity)}
                  >
                    删除
                  </Button>
                </>
              );
            },
            { width: '140px' },
          ),
        ]
      : []),
  ];

  return (
    <PageSection
      title="身份与权限"
      actions={
        canUpdate ? (
          <Button
            ref={addTriggerRef}
            onClick={(e) => {
              rowTriggerRef.current = e.currentTarget;
              setEditing(null);
            }}
          >
            <Plus data-icon="inline-start" /> 新增身份
          </Button>
        ) : undefined
      }
    >
      <ListStateBoundary
        isLoading={identities.isPending}
        error={identities.error}
        onRetry={() => void identities.refetch()}
        loadingRows={3}
        isEmpty={rows.length === 0}
        empty={{
          icon: <Users aria-hidden="true" />,
          title: '配置行级身份属性',
          description: '配置后，查询会按当前业务用户自动应用对应过滤条件。',
          action: canUpdate ? (
            <Button
              variant="outline"
              size="sm"
              onClick={(e) => {
                rowTriggerRef.current = e.currentTarget;
                setEditing(null);
              }}
            >
              <Plus data-icon="inline-start" aria-hidden="true" /> 新增身份
            </Button>
          ) : undefined,
        }}
      >
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(i) => i.businessId}
          label="身份属性"
          hideRowCount
        />
      </ListStateBoundary>

      {editing !== undefined ? (
        <IdentityDialog
          dataDomainId={dataDomainId}
          identity={editing}
          canReadAccounts={canReadAccounts}
          getReturnFocus={() =>
            rowTriggerRef.current?.isConnected
              ? rowTriggerRef.current
              : addTriggerRef.current?.isConnected
                ? addTriggerRef.current
                : null
          }
          onClose={() => setEditing(undefined)}
        />
      ) : null}

      <ActionConfirm
        state={confirmRemove}
        title="删除身份属性"
        description={(i) => `删除业务用户 ${i.businessId} 的全部身份属性，此操作不可撤销。`}
      />
    </PageSection>
  );
}

const approvalStatusOptions = [
  { value: 'pending', label: '待审批' },
  { value: 'approved', label: '已批准' },
  { value: 'rejected', label: '已拒绝' },
  { value: 'all', label: '全部状态' },
];

const approvalStatusMap: Record<DataDomainQueryApproval['status'], StatusMapEntry> = {
  pending: { label: '待审批', tone: 'warn' },
  approved: { label: '已批准', tone: 'success' },
  rejected: { label: '已拒绝', tone: 'outline' },
};

function DecisionDialog(p: {
  dataDomainId: string;
  approval: DataDomainQueryApproval;
  decision: 'approve' | 'reject';
  getReturnFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const decide = useDecideDataDomainApproval();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const pending = decide.isPending;

  const submit = async () => {
    if (pending) return;
    setError(null);
    try {
      await decide.mutateAsync({
        id: p.dataDomainId,
        approvalId: p.approval.id,
        decision: p.decision,
        note: note.trim(),
      });
      toastSuccess(p.decision === 'approve' ? '已批准查询' : '已拒绝查询');
      p.onClose();
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title={p.decision === 'approve' ? '批准查询' : '拒绝查询'}
      description={`运行 ${shortId(p.approval.runId)} 发起的查询`}
      finalFocus={p.getReturnFocus}
      isSubmitting={pending}
      className="max-w-3xl sm:max-w-3xl"
      footer={(controls) => (
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={pending} onClick={controls.close}>
            取消
          </Button>
          <Button
            type="button"
            variant={p.decision === 'reject' ? 'destructive' : 'default'}
            disabled={pending}
            aria-busy={pending}
            data-agent-confirm={`${p.decision === 'approve' ? '批准' : '拒绝'}运行 ${shortId(p.approval.runId)} 的数据域查询请求`}
            onClick={() => void submit()}
          >
            {pending ? '提交中…' : p.decision === 'approve' ? '批准' : '拒绝'}
          </Button>
        </div>
      )}
    >
      <FormField
        label="决策说明"
        htmlFor="data-domain-approval-note"
        disabled={pending}
        error={error}
        errorId="data-domain-approval-note-error"
        description="会记录在审批历史中，最长 2000 个字符。"
        descriptionId="data-domain-approval-note-hint"
      >
        <Textarea
          id="data-domain-approval-note"
          rows={3}
          maxLength={2000}
          disabled={pending}
          placeholder="可选，说明批准或拒绝的原因"
          aria-invalid={Boolean(error)}
          aria-describedby={
            error ? 'data-domain-approval-note-error' : 'data-domain-approval-note-hint'
          }
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </FormField>
      <FormField label="SQL">
        <pre className="max-h-60 max-w-full overflow-y-auto overscroll-contain rounded-lg bg-chip p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-fg">
          {p.approval.sqlText}
        </pre>
      </FormField>
    </FormDialog>
  );
}

export function DataDomainApprovals({
  dataDomainId,
  canUpdate,
}: {
  dataDomainId: string;
  canUpdate: boolean;
}) {
  const search = useSearch({ from: '/_shell/data-domains/$dataDomainId' });
  const navigate = useNavigate();
  const status = search.approvalStatus ?? 'pending';
  const approvals = useDataDomainQueryApprovals(dataDomainId, {
    limit: 50,
    ...(status === 'all' ? {} : { status }),
  });
  const rows = approvals.data?.pages.flatMap((page) => page.items) ?? [];
  const [deciding, setDeciding] = useState<{
    approval: DataDomainQueryApproval;
    decision: 'approve' | 'reject';
    trigger: HTMLElement;
  } | null>(null);
  const filtered = status !== 'pending';

  const setStatus = (next: string): void => {
    void navigate({
      to: '/data-domains/$dataDomainId',
      params: { dataDomainId },
      search: {
        ...search,
        approvalStatus: next === 'pending' ? undefined : (next as 'all' | 'approved' | 'rejected'),
      },
      replace: true,
    });
  };

  const activeFilters = buildFilterChips([
    filtered
      ? {
          key: 'status',
          label: '状态',
          value: approvalStatusOptions.find((o) => o.value === status)?.label ?? status,
          onRemove: () => setStatus('pending'),
        }
      : null,
  ]);

  return (
    <PageSection
      title="查询审批"
      description="开启「每次查询需审批」后，查询会先进入这里等待处理；批准后需在同一运行中重新发起相同 SQL（按 trim 后 SHA-256 匹配）才会执行。"
    >
      <PageToolbar>
        <FilterSelect
          value={status}
          onValueChange={setStatus}
          options={approvalStatusOptions}
          label="按审批状态过滤"
          className="w-36"
        />
        <Button
          variant="outline"
          onClick={() => void approvals.refetch()}
          disabled={approvals.isFetching}
          aria-label="刷新审批列表"
        >
          <RefreshCw
            data-icon="inline-start"
            className={approvals.isFetching ? 'animate-spin' : undefined}
            aria-hidden="true"
          />
          {approvals.isFetching ? '刷新中…' : '刷新'}
        </Button>
      </PageToolbar>

      <ListStateBoundary
        isLoading={approvals.isPending}
        error={!approvals.data ? approvals.error : undefined}
        onRetry={() => void approvals.refetch()}
        loadingRows={3}
        isEmpty={rows.length === 0}
        isFiltered={filtered}
        activeFilters={activeFilters}
        onClearFilters={() => setStatus('pending')}
        filteredEmpty={{
          title: '没有符合条件的记录',
          action: (
            <Button variant="outline" size="sm" onClick={() => setStatus('pending')}>
              清除筛选
            </Button>
          ),
        }}
        empty={{
          icon: <ShieldCheck aria-hidden="true" />,
          title: '没有待审批的查询',
          description: '命中高危或越权策略的查询会在此排队。',
        }}
      >
        <ul aria-label="查询审批记录" className="grid grid-cols-1 gap-4 pt-2 xl:grid-cols-2">
          {rows.map((approval) => (
            <li key={approval.id} className="min-w-0">
              <EntityCard
                title={
                  <span className="font-mono text-sm [overflow-wrap:anywhere]">
                    {approval.actorBusinessId ?? '—'}
                  </span>
                }
                badge={<MappedStatusBadge value={approval.status} map={approvalStatusMap} />}
                subtitle={
                  approval.decisionNote ? (
                    <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {approval.decisionNote}
                    </span>
                  ) : undefined
                }
                footer={
                  approval.status === 'pending' && canUpdate ? (
                    <>
                      <Button
                        size="sm"
                        onClick={(e) =>
                          setDeciding({ approval, decision: 'approve', trigger: e.currentTarget })
                        }
                      >
                        批准
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={(e) =>
                          setDeciding({ approval, decision: 'reject', trigger: e.currentTarget })
                        }
                      >
                        拒绝
                      </Button>
                    </>
                  ) : undefined
                }
              >
                <RecordRows
                  rows={[
                    {
                      label: '运行',
                      value: shortId(approval.runId),
                      mono: true,
                      title: approval.runId,
                    },
                    { label: '请求时间', value: formatDateTime(approval.requestedAt) },
                    ...(approval.decidedAt
                      ? [{ label: '决策时间', value: formatDateTime(approval.decidedAt) }]
                      : []),
                  ]}
                />
                <pre className="max-h-40 overflow-auto rounded-item bg-code p-3 font-mono text-xs whitespace-pre-wrap break-words text-fg">
                  {approval.sqlText}
                </pre>
              </EntityCard>
            </li>
          ))}
        </ul>
      </ListStateBoundary>

      <CursorListFooter
        query={approvals}
        errorTitle="下一页加载失败，保留已加载的审批记录"
        disabled={approvals.isFetching}
        showEndLabel={rows.length > 0}
      />

      {deciding ? (
        <DecisionDialog
          dataDomainId={dataDomainId}
          approval={deciding.approval}
          decision={deciding.decision}
          getReturnFocus={() => (deciding.trigger.isConnected ? deciding.trigger : null)}
          onClose={() => setDeciding(null)}
        />
      ) : null}
    </PageSection>
  );
}

const logStatusOptions = [
  { value: 'all', label: '全部状态' },
  { value: 'ok', label: '成功' },
  { value: 'error', label: '失败' },
];

const logStatusMap: Record<'ok' | 'error', StatusMapEntry> = {
  ok: { label: '成功', tone: 'success' },
  error: { label: '失败', tone: 'danger' },
};

const logColumns: DataColumn<DataDomainQueryLog>[] = [
  col.date('createdAt', '时间', (l) => l.createdAt, { width: '148px' }),
  col.mono('actor', '发起人', (l) => l.actorBusinessId, { width: '120px' }),
  col.mono('version', '版本', (l) => l.versionId, { format: shortId, width: '96px' }),
  {
    id: 'rowCount',
    header: '行数',
    numeric: true,
    width: '72px',
    sortValue: (l) => l.rowCount ?? null,
    cell: (l) => l.rowCount ?? '—',
  },
  col.status('status', '状态', (l) => l.status, logStatusMap, { width: '80px' }),
  {
    id: 'durationMs',
    header: '耗时',
    numeric: true,
    width: '80px',
    sortValue: (l) => l.durationMs ?? null,
    cell: (l) => formatDuration(l.durationMs),
  },
  col.mono('sqlSummary', 'SQL 摘要', (l) => l.sqlSummary, { width: 'minmax(180px,1fr)' }),
];

export function DataDomainQueryLogs({ dataDomainId }: { dataDomainId: string }) {
  const search = useSearch({ from: '/_shell/data-domains/$dataDomainId' });
  const navigate = useNavigate();
  const status = search.queryStatus ?? 'all';
  const run = search.run ?? '';
  const settledRun = useDebouncedValue(run.trim(), 300);
  const logs = useDataDomainQueryLogs(dataDomainId, {
    limit: 50,
    ...(status === 'all' ? {} : { status }),
    ...(settledRun ? { runId: settledRun } : {}),
  });
  const rows = logs.data?.pages.flatMap((page) => page.items) ?? [];

  const updateSearch = (patch: SearchPatch<typeof search>): void => {
    void navigate({
      to: '/data-domains/$dataDomainId',
      params: { dataDomainId },
      search: patchSearch(search, patch),
      replace: true,
    });
  };

  const activeFilters = buildFilterChips([
    status !== 'all'
      ? {
          key: 'status',
          label: '状态',
          value: status === 'ok' ? '成功' : '失败',
          onRemove: () => updateSearch({ queryStatus: undefined }),
        }
      : null,
    settledRun
      ? {
          key: 'run',
          label: '运行 ID',
          value: settledRun,
          onRemove: () => updateSearch({ run: undefined }),
        }
      : null,
  ]);

  return (
    <PageSection title="查询日志" description="每次经连接器执行的查询都会记录摘要、耗时与发起人。">
      <PageToolbar>
        <FilterSelect
          value={status}
          onValueChange={(next) =>
            updateSearch({ queryStatus: next === 'all' ? undefined : (next as 'ok' | 'error') })
          }
          options={logStatusOptions}
          label="按查询状态过滤"
          className="w-36"
        />
        <SearchInput
          label="按运行 ID 过滤"
          placeholder="运行 ID…"
          value={run}
          onChange={(value) => updateSearch({ run: value || undefined })}
          className="w-64"
        />
      </PageToolbar>

      <ListStateBoundary
        isLoading={logs.isPending}
        error={!logs.data ? logs.error : undefined}
        onRetry={() => void logs.refetch()}
        loadingRows={3}
        isEmpty={rows.length === 0}
        isFiltered={status !== 'all' || settledRun !== ''}
        activeFilters={activeFilters}
        onClearFilters={() => updateSearch({ queryStatus: undefined, run: undefined })}
        filteredEmpty={{ title: '没有符合条件的记录' }}
        empty={{
          icon: <ScrollText aria-hidden="true" />,
          title: '等待首次查询记录',
          description: '每次经连接器执行的查询都会自动记录摘要、耗时与发起人。',
        }}
      >
        <DataTable
          rows={rows}
          columns={logColumns}
          rowKey={(l) => l.id}
          label="查询日志"
          hideRowCount
        />
      </ListStateBoundary>

      <CursorListFooter
        query={logs}
        errorTitle="下一页加载失败，保留已加载的查询记录"
        disabled={logs.isFetching}
        showEndLabel={rows.length > 0}
      />
    </PageSection>
  );
}
