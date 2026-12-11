import { dataDomainEnrichInputSchema, type DataDomainQueryLogList } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import * as L from 'lucide-react';
import { type ComponentProps, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { SelectField, TextareaField } from '../../components/form-dialog.js';
import * as P from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { SearchInput } from '../../components/search-input.js';
import * as St from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import * as C from '../../components/ui/card.js';
import * as CB from '../../components/ui/combobox.js';
import * as Fd from '../../components/ui/field.js';
import { defined } from '../../components/ui/part-class.js';
import { can } from '../../lib/access.js';
import type {
  DataDomainEnrichmentProposal,
  DataDomainIdentity,
  DataDomainQueryApproval,
  DataDomainVersion,
} from '../../lib/api.js';
import { useFormBlocker } from '../../lib/form.js';
import {
  formatDateTime as fDT,
  formatDuration as fDur,
  formatRelative as fRel,
  shortId as sId,
} from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { ApprovalDecisionDialog, IdentityDialog } from './data-domain-dialogs.js';
import { ProposalDiffInspector } from './data-domain-enrichment-diff.js';
import { type BadgeTone, col, focusOf, mono, muted, pickTrigger, PRE_CLS, sb, SmBtn } from './data-domain-shared.js';

export type DetailSearch = {
  version?: string | undefined;
  approvalStatus?: 'all' | 'pending' | 'approved' | 'rejected' | undefined;
  queryStatus?: 'ok' | 'error' | undefined;
  run?: string | undefined;
  backTo?: string | undefined;
};
export type PatchSearch = (patch: Partial<DetailSearch>) => void;
export type AsyncQ<T = unknown> = {
  isPending: boolean;
  isError: boolean;
  data: T;
  error: unknown;
  refetch: () => unknown;
};
type QueryLog = DataDomainQueryLogList['items'][number];
type EmptySpec = ComponentProps<typeof St.EmptyState>;

const APPROVAL_OPTS = [
  { value: 'pending', label: '待审批' },
  { value: 'approved', label: '已批准' },
  { value: 'rejected', label: '已拒绝' },
  { value: 'all', label: '全部状态' },
];
const APPROVAL_META = {
  pending: ['待审批', 'warn'],
  approved: ['已批准', 'success'],
  rejected: ['已拒绝', 'outline'],
} as const;
const LOG_OPTS = [
  { value: 'all', label: '全部状态' },
  { value: 'ok', label: '成功' },
  { value: 'error', label: '失败' },
];
const PROPOSAL_META: Record<
  DataDomainEnrichmentProposal['status'],
  readonly [string, BadgeTone, typeof L.CircleCheck, boolean?]
> = {
  queued: ['排队中', 'default', L.Clock],
  generating: ['生成中', 'brand', L.LoaderCircle, true],
  ready: ['待审核', 'default', L.CircleCheck],
  approved: ['已批准', 'success', L.CircleCheck],
  rejected: ['已拒绝', 'outline', L.XCircle],
  failed: ['失败', 'danger', L.CircleAlert],
};

export const emptySpec = (icon: ReactNode, title: string, description: string, o?: Partial<EmptySpec>): EmptySpec => ({
  variant: 'stage',
  scale: 'section',
  icon,
  title,
  description,
  ...o,
});

export function AsyncSection(p: {
  title: string;
  desc?: string;
  actions?: ReactNode;
  toolbar?: ReactNode;
  before?: ReactNode;
  q: AsyncQ;
  count: number;
  empty: EmptySpec;
  filter?: { chips: St.EmptyFilterChip[]; onClear: () => void };
  footer?: ComponentProps<typeof CursorListFooter>;
  children: ReactNode;
  extra?: ReactNode;
}) {
  const filtered = Boolean(p.filter?.chips.length);
  return (
    <P.PageSection title={p.title} {...defined({ description: p.desc, actions: p.actions })}>
      {p.toolbar && <P.PageToolbar>{p.toolbar}</P.PageToolbar>}
      {p.before}
      {p.q.isPending && <St.LoadingState rows={3} />}
      {p.q.isError && !p.q.data && <St.ErrorState error={p.q.error} onRetry={() => void p.q.refetch()} />}
      {filtered && !p.q.isPending && p.count === 0 && p.filter && (
        <St.EmptyState
          variant="filter"
          scale="section"
          title="没有符合条件的记录"
          activeFilters={p.filter.chips}
          action={<SmBtn onClick={p.filter.onClear}>清除筛选</SmBtn>}
        />
      )}
      {!filtered && Boolean(p.q.data) && p.count === 0 && <St.EmptyState {...p.empty} />}
      {p.count > 0 && p.children}
      {p.footer && <CursorListFooter {...p.footer} />}
      {p.extra}
    </P.PageSection>
  );
}

export const InspectorBody = <T,>(p: { q: AsyncQ<T | undefined>; children: (data: T) => ReactNode }) => (
  <>
    {p.q.isPending && <St.LoadingState rows={3} />}
    {p.q.isError && <St.ErrorState error={p.q.error} onRetry={() => void p.q.refetch()} />}
    {p.q.data !== undefined && p.children(p.q.data)}
  </>
);

export const BlockerConfirm = (p: {
  blocker: ReturnType<typeof useFormBlocker>;
  title: string;
  pending: boolean;
  pendingDesc: string;
  idleDesc: string;
}) => (
  <ConfirmDialog
    open={p.blocker.status === 'blocked'}
    onClose={() => p.blocker.reset?.()}
    title={p.title}
    description={p.pending ? p.pendingDesc : p.idleDesc}
    confirmLabel="放弃并离开"
    confirmDisabled={p.pending}
    onConfirm={async () => p.blocker.proceed()}
  />
);

export function IdentitiesSection(p: { id: string; canUpdate: boolean }) {
  const me = useQuery(Q.meQuery);
  const canReadAcc = can(me.data, 'accounts.read');
  const identities = Q.useDataDomainIdentities(p.id);
  const accounts = useQuery({
    ...Q.accountQuery({ q: '', limit: 100, offset: 0 }),
    enabled: p.canUpdate && canReadAcc,
  });
  const remove = Q.useRemoveDataDomainIdentity();
  const [editing, setEditing] = useState<DataDomainIdentity | null | undefined>(undefined);
  const [removing, setRemoving] = useState<DataDomainIdentity | null>(null);
  const [trigRef, rmRef] = [useRef<HTMLElement | null>(null), useRef<HTMLElement | null>(null)];
  const names = new Map((accounts.data?.items ?? []).map((a) => [a.businessId, a.name]));
  const openAdd = pickTrigger(trigRef, setEditing, null);

  const userCell = (r: DataDomainIdentity) => (
    <div className="flex min-w-0 flex-col gap-0.5">
      {names.get(r.businessId) && <span className="truncate">{names.get(r.businessId)}</span>}
      {mono(r.businessId)}
    </div>
  );
  const propsCell = (r: DataDomainIdentity) => (
    <div className="flex flex-wrap gap-x-3 gap-y-1">
      {Object.entries(r.properties).map(([k, v]) => (
        <code key={k} className="min-w-0 font-mono text-xs text-fg wrap-anywhere">
          {muted(`${k}=`)}
          {v || '—'}
        </code>
      ))}
    </div>
  );
  const actCell = (r: DataDomainIdentity) => {
    const lbl = names.get(r.businessId) || r.businessId;
    return (
      <div className="flex justify-end gap-2">
        <SmBtn aria-label={`编辑身份 ${lbl}`} onClick={pickTrigger(trigRef, setEditing, r)}>
          编辑
        </SmBtn>
        <SmBtn variant="destructive" aria-label={`删除身份 ${lbl}`} onClick={pickTrigger(rmRef, setRemoving, r)}>
          删除
        </SmBtn>
      </div>
    );
  };
  const cols: DataColumn<DataDomainIdentity>[] = [
    col('businessId', '业务用户', 'minmax(140px,1fr)', userCell, { locked: true }),
    col('properties', '属性', 'minmax(200px,2fr)', propsCell),
    col('updatedAt', '更新时间', '120px', (r) => muted(fRel(r.updatedAt))),
    ...(p.canUpdate ? [col('actions', '操作', '132px', actCell, { locked: true, align: 'end' })] : []),
  ];
  const emptyAct = p.canUpdate ? (
    <SmBtn onClick={openAdd}>
      <L.Plus data-icon="inline-start" aria-hidden="true" /> 新增身份
    </SmBtn>
  ) : undefined;

  return (
    <AsyncSection
      title="身份与权限"
      q={identities}
      count={identities.data?.length ?? 0}
      actions={
        p.canUpdate && (
          <Button onClick={openAdd}>
            <L.Plus data-icon="inline-start" /> 新增身份
          </Button>
        )
      }
      empty={emptySpec(
        <L.Users aria-hidden="true" />,
        '配置行级身份属性',
        '配置后，查询会按当前业务用户自动应用对应过滤条件。',
        { action: emptyAct },
      )}
      extra={
        <>
          {editing !== undefined && (
            <IdentityDialog
              dataDomainId={p.id}
              identity={editing}
              canReadAccounts={canReadAcc}
              triggerRef={trigRef}
              onClose={() => setEditing(undefined)}
            />
          )}
          {removing && (
            <ConfirmDialog
              open
              title="删除身份属性"
              description={`删除业务用户 ${removing.businessId} 的全部身份属性，此操作不可撤销。`}
              onClose={() => setRemoving(null)}
              finalFocus={focusOf(rmRef)}
              onConfirm={async () => {
                await remove.mutateAsync({ id: p.id, businessId: removing.businessId });
                toastSuccess('已删除身份属性');
              }}
            />
          )}
        </>
      }
    >
      <DataTable
        rows={identities.data ?? []}
        columns={cols}
        rowKey={(r) => r.businessId}
        label="身份属性"
        hideRowCount
      />
    </AsyncSection>
  );
}

export function ApprovalsSection(p: { id: string; canUpdate: boolean; search: DetailSearch; patch: PatchSearch }) {
  const status = p.search.approvalStatus ?? 'pending';
  const approvals = Q.useDataDomainQueryApprovals(p.id, {
    limit: 50,
    ...(status === 'all' ? {} : { status }),
  });
  const rows = approvals.data?.pages.flatMap((pg) => pg.items) ?? [];
  const [deciding, setDeciding] = useState<{
    approval: DataDomainQueryApproval;
    decision: 'approve' | 'reject';
  } | null>(null);
  const decideRef = useRef<HTMLElement | null>(null);
  const setStatus = (n: string) =>
    p.patch({
      approvalStatus: n === 'pending' ? undefined : (n as 'all' | 'approved' | 'rejected'),
    });
  const chips =
    status === 'pending'
      ? []
      : [
          {
            key: 'status',
            label: '状态',
            value: APPROVAL_OPTS.find((o) => o.value === status)?.label ?? status,
            onRemove: () => setStatus('pending'),
          },
        ];

  return (
    <AsyncSection
      title="查询审批"
      desc="开启「每次查询需审批」后，查询会先进入这里等待处理；批准后需在同一运行中重新发起相同 SQL（按 trim 后 SHA-256 匹配）才会执行。"
      q={approvals}
      count={rows.length}
      toolbar={
        <>
          <FilterSelect
            value={status}
            onValueChange={setStatus}
            options={APPROVAL_OPTS}
            label="按审批状态过滤"
            className="w-36"
          />
          <Button
            variant="outline"
            onClick={() => void approvals.refetch()}
            disabled={approvals.isFetching}
            aria-label="刷新审批列表"
          >
            <L.RefreshCw
              data-icon="inline-start"
              className={approvals.isFetching ? 'animate-spin' : undefined}
              aria-hidden="true"
            />
            {approvals.isFetching ? '刷新中…' : '刷新'}
          </Button>
        </>
      }
      empty={emptySpec(
        <L.ShieldCheck aria-hidden="true" />,
        '没有待审批的查询',
        '命中高危或越权策略的查询会在此排队。',
        { variant: 'clear' },
      )}
      filter={{ chips, onClear: () => setStatus('pending') }}
      footer={{
        query: approvals,
        errorTitle: '下一页加载失败，保留已加载的审批记录',
        disabled: approvals.isFetching,
        showEndLabel: rows.length > 0,
      }}
      extra={
        deciding && (
          <ApprovalDecisionDialog
            dataDomainId={p.id}
            approval={deciding.approval}
            decision={deciding.decision}
            triggerRef={decideRef}
            onClose={() => setDeciding(null)}
          />
        )
      }
    >
      <ul aria-label="查询审批记录" className="grid grid-cols-1 gap-4 pt-2 xl:grid-cols-2">
        {rows.map((a) => {
          const [lbl, tone] = APPROVAL_META[a.status];
          return (
            <li key={a.id} className="min-w-0">
              <C.Card size="sm" className="h-full">
                <C.CardHeader>
                  <C.CardTitle className="min-w-0 font-mono text-sm wrap-anywhere">
                    {a.actorBusinessId ?? '—'}
                  </C.CardTitle>
                  <C.CardAction>{sb(tone, lbl)}</C.CardAction>
                  {a.decisionNote && (
                    <C.CardDescription className="min-w-0 whitespace-pre-wrap wrap-anywhere">
                      {a.decisionNote}
                    </C.CardDescription>
                  )}
                </C.CardHeader>
                <C.CardContent className="flex min-w-0 flex-col gap-3">
                  <RecordRows
                    rows={[
                      { label: '运行', value: sId(a.runId), mono: true, title: a.runId },
                      { label: '请求时间', value: fDT(a.requestedAt) },
                      ...(a.decidedAt ? [{ label: '决策时间', value: fDT(a.decidedAt) }] : []),
                    ]}
                  />
                  <pre className="max-h-40 overflow-auto rounded-item bg-code p-3 font-mono text-xs whitespace-pre-wrap break-words text-fg">
                    {a.sqlText}
                  </pre>
                </C.CardContent>
                {a.status === 'pending' && p.canUpdate && (
                  <C.CardFooter className="justify-end gap-2">
                    {(['approve', 'reject'] as const).map((d) => (
                      <SmBtn
                        key={d}
                        variant={d === 'reject' ? 'outline' : 'default'}
                        onClick={pickTrigger(decideRef, setDeciding, { approval: a, decision: d })}
                      >
                        {d === 'approve' ? '批准' : '拒绝'}
                      </SmBtn>
                    ))}
                  </C.CardFooter>
                )}
              </C.Card>
            </li>
          );
        })}
      </ul>
    </AsyncSection>
  );
}

const okBadge = (ok: boolean) => sb(ok ? 'success' : 'danger', ok ? '成功' : '失败');
const sqlCell = (l: QueryLog) => (
  <code className="block truncate font-mono text-xs text-fg" title={l.sqlSummary}>
    {l.sqlSummary || '—'}
  </code>
);
const LOG_COLS: DataColumn<QueryLog>[] = [
  col('createdAt', '时间', '132px', (l) => <span className="text-xs text-muted-foreground">{fDT(l.createdAt)}</span>, {
    locked: true,
    sortValue: (l) => l.createdAt,
  }),
  col('actor', '发起人', 'minmax(100px,0.9fr)', (l) => mono(l.actorBusinessId ?? '—')),
  col('version', '版本', '96px', (l) => (l.versionId ? mono(sId(l.versionId)) : muted('—'))),
  col('rowCount', '行数', '76px', (l) => l.rowCount ?? '—', { numeric: true }),
  col('status', '状态', '80px', (l) => okBadge(l.status === 'ok')),
  col('durationMs', '耗时', '84px', (l) => fDur(l.durationMs), {
    numeric: true,
    sortValue: (l) => l.durationMs,
  }),
  col('sqlSummary', 'SQL 摘要', 'minmax(180px,2fr)', sqlCell),
  col('errorMessage', '错误信息', 'minmax(160px,1.4fr)', (l) =>
    l.status === 'error' && l.errorMessage ? (
      <span className="block truncate text-xs text-danger" title={l.errorMessage}>
        {l.errorMessage}
      </span>
    ) : (
      muted('—')
    ),
  ),
];

export function QueryLogsSection(p: { id: string; search: DetailSearch; patch: PatchSearch }) {
  const status = p.search.queryStatus ?? 'all';
  const run = p.search.run ?? '';
  const settledRun = useDebouncedValue(run.trim(), 300);
  const logs = Q.useDataDomainQueryLogs(p.id, {
    limit: 50,
    ...(status === 'all' ? {} : { status }),
    ...(settledRun ? { runId: settledRun } : {}),
  });
  const rows = logs.data?.pages.flatMap((pg) => pg.items) ?? [];
  const chips: St.EmptyFilterChip[] = [
    ...(status !== 'all'
      ? [
          {
            key: 'status',
            label: '状态',
            value: status === 'ok' ? '成功' : '失败',
            onRemove: () => p.patch({ queryStatus: undefined }),
          },
        ]
      : []),
    ...(settledRun
      ? [
          {
            key: 'run',
            label: '运行 ID',
            value: settledRun,
            onRemove: () => p.patch({ run: undefined }),
          },
        ]
      : []),
  ];
  return (
    <AsyncSection
      title="查询日志"
      desc="每次经连接器执行的查询都会记录摘要、耗时与发起人。"
      q={logs}
      count={rows.length}
      toolbar={
        <>
          <FilterSelect
            value={status}
            onValueChange={(v) => p.patch({ queryStatus: v === 'all' ? undefined : (v as 'ok' | 'error') })}
            options={LOG_OPTS}
            label="按查询状态过滤"
            className="w-36"
          />
          <SearchInput
            label="按运行 ID 过滤"
            placeholder="运行 ID…"
            value={run}
            onChange={(v) => p.patch({ run: v || undefined })}
            className="w-64"
          />
        </>
      }
      empty={emptySpec(
        <L.ScrollText aria-hidden="true" />,
        '等待首次查询记录',
        '每次经连接器执行的查询都会自动记录摘要、耗时与发起人。',
      )}
      filter={{ chips, onClear: () => p.patch({ queryStatus: undefined, run: undefined }) }}
      footer={{
        query: logs,
        errorTitle: '下一页加载失败，保留已加载的查询记录',
        disabled: logs.isFetching,
        showEndLabel: rows.length > 0,
      }}
    >
      <DataTable
        rows={rows}
        columns={LOG_COLS}
        rowKey={(l) => l.id}
        label="查询日志"
        storageKey="pace.data-domain-query-logs.columns"
        hideRowCount
        renderExpanded={(l) => (
          <div className="flex min-w-0 flex-col gap-3">
            <div>
              <p className="mb-1 text-xs font-medium text-muted-foreground">SQL 摘要</p>
              <pre className={PRE_CLS}>{l.sqlSummary || '—'}</pre>
            </div>
            {l.status === 'error' && l.errorMessage && (
              <div>
                <p className="mb-1 text-xs font-medium text-danger">错误信息</p>
                <pre className="max-h-60 max-w-full overflow-y-auto overscroll-contain rounded-lg bg-danger-soft p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-danger">
                  {l.errorMessage}
                </pre>
              </div>
            )}
          </div>
        )}
      />
    </AsyncSection>
  );
}

export function EnrichmentSection(p: { id: string; readyVersions: DataDomainVersion[]; canBuild: boolean }) {
  const me = useQuery(Q.meQuery);
  const canReadKb = can(me.data, 'knowledge.read');
  const kbs = Q.useKnowledgeBases(p.canBuild && canReadKb);
  const proposals = Q.useDataDomainEnrichmentProposals(p.id);
  const enrich = Q.useEnrichDataDomain();
  const [viewing, setViewing] = useState<string | null>(null);
  const [deciding, setDeciding] = useState(false);
  const [kbAnchor, setKbAnchor] = useState<HTMLDivElement | null>(null);
  const viewRef = useRef<HTMLElement | null>(null);
  const versionOpts = useMemo(
    () =>
      [...p.readyVersions]
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .map((v) => ({ value: v.id, label: `${sId(v.id)} · ${fRel(v.createdAt)}` })),
    [p.readyVersions],
  );
  const kbOpts = useMemo(
    () => (kbs.data ?? []).map((b) => ({ id: b.id, label: b.name, hint: b.slug, disabled: b.status !== 'active' })),
    [kbs.data],
  );
  const kbMap = useMemo(() => new Map((kbs.data ?? []).map((b) => [b.id, b.name])), [kbs.data]);
  const form = useZodForm(dataDomainEnrichInputSchema, {
    defaultValues: { sourceVersionId: versionOpts[0]?.value ?? '', instruction: '', knowledgeBaseIds: [] },
  });
  const [srcId, instr] = [form.watch('sourceVersionId'), form.watch('instruction')];
  const blockerPending = enrich.isPending || deciding;
  const blocker = useFormBlocker(form.formState.isDirty, blockerPending, { ignoreSamePath: true });

  useEffect(() => {
    if (versionOpts.length > 0 && !versionOpts.some((o) => o.value === srcId))
      form.reset(
        { sourceVersionId: versionOpts[0]?.value ?? '', instruction: '', knowledgeBaseIds: [] },
        { keepDirty: form.formState.isDirty, keepDirtyValues: true, keepErrors: true },
      );
  }, [versionOpts, srcId, form]);

  const submit = form.handleSubmit(async (v) => {
    try {
      await enrich.mutateAsync({ id: p.id, input: v });
      toastSuccess('已提交生成提案');
      form.reset({ sourceVersionId: v.sourceVersionId, instruction: '', knowledgeBaseIds: [] });
    } catch (err) {
      toastError(err);
    }
  });

  return (
    <AsyncSection
      title="语义补全"
      q={proposals}
      count={proposals.data?.length ?? 0}
      before={
        p.canBuild && (
          <form className="flex min-w-0 flex-col gap-4" onSubmit={submit}>
            <SelectField
              control={form.control}
              name="sourceVersionId"
              label="源版本"
              placeholder="选择就绪版本"
              options={versionOpts}
              disabled={enrich.isPending || versionOpts.length === 0}
              description={versionOpts.length === 0 ? '需先有就绪版本才能生成提案。' : undefined}
            />
            {canReadKb && kbOpts.length > 0 && (
              <Controller
                control={form.control}
                name="knowledgeBaseIds"
                render={({ field, fieldState }) => {
                  const selected = field.value ?? [];
                  return (
                    <Fd.Field data-disabled={enrich.isPending} data-invalid={Boolean(fieldState.error)}>
                      <Fd.FieldLabel>参考知识库（可选）</Fd.FieldLabel>
                      <CB.Combobox
                        disabled={enrich.isPending}
                        multiple
                        value={selected}
                        onValueChange={(next) => field.onChange(next)}
                      >
                        <CB.ComboboxChips
                          aria-label="已选参考知识库"
                          data-disabled={enrich.isPending}
                          ref={setKbAnchor}
                        >
                          {selected
                            .map((id) => kbOpts.find((o) => o.id === id))
                            .filter((o): o is NonNullable<typeof o> => Boolean(o))
                            .map((o) => (
                              <CB.ComboboxChip key={o.id} value={o.id} aria-label={o.label}>
                                {o.label}
                                <CB.ComboboxChipRemove aria-label={`移除 ${o.label}`} />
                              </CB.ComboboxChip>
                            ))}
                          <CB.ComboboxInput aria-label="搜索参考知识库" placeholder="搜索并选择知识库（最多 10 个）…" />
                        </CB.ComboboxChips>
                        <CB.ComboboxContent anchor={kbAnchor}>
                          <CB.ComboboxEmpty>没有匹配的知识库</CB.ComboboxEmpty>
                          <CB.ComboboxList>
                            {kbOpts.map((o) => (
                              <CB.ComboboxItem
                                key={o.id}
                                value={o.id}
                                label={o.label}
                                keywords={[o.hint]}
                                disabled={Boolean(o.disabled && !selected.includes(o.id))}
                              >
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate">{o.label}</span>
                                  <span className="block truncate text-xs text-muted-foreground">{o.hint}</span>
                                </span>
                                {o.disabled && <Badge variant="outline">已停用</Badge>}
                              </CB.ComboboxItem>
                            ))}
                          </CB.ComboboxList>
                        </CB.ComboboxContent>
                      </CB.Combobox>
                      <Fd.FieldError>{fieldState.error?.message}</Fd.FieldError>
                    </Fd.Field>
                  );
                }}
              />
            )}
            <TextareaField
              control={form.control}
              name="instruction"
              label="生成指令"
              rows={3}
              placeholder="例如：补充模型的业务含义、常用指标口径与示例查询"
              disabled={enrich.isPending}
            />
            <div>
              <Button
                type="submit"
                disabled={enrich.isPending || versionOpts.length === 0 || !instr.trim()}
                aria-busy={enrich.isPending}
              >
                <L.Sparkles data-icon="inline-start" />
                {enrich.isPending ? '提交中…' : '生成提案'}
              </Button>
            </div>
          </form>
        )
      }
      empty={emptySpec(
        <L.Sparkles aria-hidden="true" />,
        '还没有语义补全提案',
        '选择就绪版本并输入生成指令后，系统会生成可审核的语义变更提案。',
      )}
      extra={
        <>
          <ProposalDiffInspector
            domainId={p.id}
            proposalId={viewing}
            canBuild={p.canBuild}
            triggerRef={viewRef}
            onClose={() => setViewing(null)}
            onPendingChange={setDeciding}
          />
          <BlockerConfirm
            blocker={blocker}
            title="放弃未保存的更改？"
            pending={blockerPending}
            pendingDesc="正在提交，请等待请求完成。"
            idleDesc="离开后已填写的生成指令会丢失。"
          />
        </>
      }
    >
      <ul aria-label="语义补全提案" className="border-t">
        {(proposals.data ?? []).map((pr) => {
          const [lbl, tone, Icon, spin] = PROPOSAL_META[pr.status];
          const canViewDiff = pr.status === 'ready' || pr.status === 'approved' || pr.status === 'rejected';
          return (
            <li key={pr.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 border-b py-2.5 last:border-b-0">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  {sb(
                    tone,
                    <>
                      <Icon className={spin ? 'animate-spin' : undefined} aria-hidden="true" />
                      {lbl}
                    </>,
                  )}
                  <span className="min-w-0 break-words text-sm text-fg">{pr.summary || pr.instruction}</span>
                </div>
                {pr.summary && (
                  <p className="min-w-0 break-words text-xs text-muted-foreground">指令：{pr.instruction}</p>
                )}
                {pr.status === 'failed' && pr.error && (
                  <p className="min-w-0 break-words text-sm text-danger">{pr.error}</p>
                )}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <code className="font-mono">{sId(pr.sourceVersionId)}</code>
                  {pr.knowledgeBaseIds.length > 0 && (
                    <span>参考知识库：{pr.knowledgeBaseIds.map((id) => kbMap.get(id) ?? sId(id)).join('、')}</span>
                  )}
                  <span>{fRel(pr.createdAt)}</span>
                </div>
              </div>
              {canViewDiff && (
                <SmBtn onClick={pickTrigger(viewRef, setViewing, pr.id)}>
                  <L.Eye data-icon="inline-start" /> 查看差异
                </SmBtn>
              )}
            </li>
          );
        })}
      </ul>
    </AsyncSection>
  );
}
