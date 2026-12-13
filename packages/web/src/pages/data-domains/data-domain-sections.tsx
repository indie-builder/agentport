import { dataDomainEnrichInputSchema, type DataDomainQueryLogList } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import * as L from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Controller, useWatch, Watch } from 'react-hook-form';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import * as CC from '../../components/crud-collection.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { SelectField, TextareaField } from '../../components/form-dialog.js';
import { PageSection, PageToolbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { SearchInput } from '../../components/search-input.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import * as C from '../../components/ui/card.js';
import * as CB from '../../components/ui/combobox.js';
import * as Fd from '../../components/ui/field.js';
import { can } from '../../lib/access.js';
import type * as Api from '../../lib/api.js';
import { useTriggerFocus } from '../../lib/dialog-guard.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatDateTime, formatDuration, formatRelative, shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { ApprovalDecisionDialog, IdentityDialog } from './data-domain-dialogs.js';
import { ProposalDiffInspector } from './data-domain-enrichment-diff.js';
import { AsyncGate, mono, muted, PRE_CLS, SmBtn } from './data-domain-shared.js';
import type { DataDomainTab } from './data-domain-tabs.js';

export type DetailSearch = {
  tab?: DataDomainTab | undefined;
  version?: string | undefined;
  approvalStatus?: 'all' | 'pending' | 'approved' | 'rejected' | undefined;
  queryStatus?: 'ok' | 'error' | undefined;
  run?: string | undefined;
  backTo?: string | undefined;
};
export type PatchSearch = (patch: Partial<DetailSearch>) => void;
type QueryLog = DataDomainQueryLogList['items'][number];

const APPROVAL_OPTS = CC.toOpts({ pending: '待审批', approved: '已批准', rejected: '已拒绝', all: '全部状态' });
const APPROVAL_META = {
  pending: ['待审批', 'warn'],
  approved: ['已批准', 'success'],
  rejected: ['已拒绝', 'outline'],
} as const;
const LOG_OPTS = CC.toOpts({ ok: '成功', error: '失败' }, '全部状态');
const PROPOSAL_META: Record<
  Api.DataDomainEnrichmentProposal['status'],
  readonly [string, 'default' | 'brand' | 'success' | 'outline' | 'danger', typeof L.CircleCheck, boolean?]
> = {
  queued: ['排队中', 'default', L.Clock],
  generating: ['生成中', 'brand', L.LoaderCircle, true],
  ready: ['待审核', 'default', L.CircleCheck],
  approved: ['已批准', 'success', L.CircleCheck],
  rejected: ['已拒绝', 'outline', L.XCircle],
  failed: ['失败', 'danger', L.CircleAlert],
};
const ERR_PRE =
  'max-h-60 max-w-full overflow-y-auto overscroll-contain rounded-lg bg-danger-soft p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-danger';
const SQL_PRE =
  'max-h-40 overflow-auto rounded-item bg-code p-3 font-mono text-xs whitespace-pre-wrap break-words text-fg';

export function IdentitiesSection(p: { id: string; canUpdate: boolean }) {
  const canReadAcc = can(useQuery(Q.meQuery).data, 'accounts.read');
  const identities = Q.useDataDomainIdentities(p.id);
  const accounts = useQuery({
    ...Q.accountQuery({ q: '', limit: 100, offset: 0 }),
    enabled: p.canUpdate && canReadAcc,
  });
  const remove = Q.useRemoveDataDomainIdentity();
  const [rowMenu, focus] = [CC.useRowActionsMenu<Api.DataDomainIdentity>(), useTriggerFocus()];
  const [editing, setEditing] = useState<Api.DataDomainIdentity | null | undefined>(undefined);
  const [removing, setRemoving] = useState<Api.DataDomainIdentity | null>(null);
  const names = new Map((accounts.data?.items ?? []).map((a) => [a.businessId, a.name]));
  const openAdd = (e: { currentTarget: HTMLElement }) => (focus.track(e), setEditing(null));
  const emptyId = {
    variant: 'stage' as const,
    icon: <L.Users aria-hidden="true" />,
    title: '配置行级身份属性',
    description: '配置后，查询会按当前业务用户自动应用对应过滤条件。',
    action: p.canUpdate ? (
      <SmBtn onClick={openAdd}>
        <L.Plus data-icon="inline-start" aria-hidden="true" /> 新增身份
      </SmBtn>
    ) : undefined,
  };

  const cols: DataColumn<Api.DataDomainIdentity>[] = [
    CC.col(
      'businessId',
      '业务用户',
      (r) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          {names.get(r.businessId) && <span className="truncate">{names.get(r.businessId)}</span>}
          {mono(r.businessId)}
        </div>
      ),
      { width: 'minmax(140px,1fr)', locked: true },
    ),
    CC.col(
      'properties',
      '属性',
      (r) => (
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {Object.entries(r.properties).map(([k, v]) => (
            <code key={k} className="min-w-0 font-mono text-xs text-fg wrap-anywhere">
              {muted(`${k}=`)}
              {v || '—'}
            </code>
          ))}
        </div>
      ),
      { width: 'minmax(200px,2fr)' },
    ),
    CC.col('updatedAt', '更新时间', (r) => muted(formatRelative(r.updatedAt)), { width: '120px' }),
    ...(p.canUpdate
      ? [
          CC.col<Api.DataDomainIdentity>(
            'actions',
            '操作',
            (r) => (
              <CC.RowActionTrigger
                menu={rowMenu}
                row={r}
                label={`身份操作：${names.get(r.businessId) || r.businessId}`}
                onTrigger={focus.capture}
              />
            ),
            { width: '56px', locked: true, align: 'end' },
          ),
        ]
      : []),
  ];

  return (
    <PageSection
      title="身份与权限"
      actions={
        p.canUpdate && (
          <Button onClick={openAdd}>
            <L.Plus data-icon="inline-start" aria-hidden="true" /> 新增身份
          </Button>
        )
      }
    >
      <AsyncGate q={identities} count={identities.data?.length ?? 0} empty={emptyId}>
        {(rows) => <DataTable rows={rows} columns={cols} rowKey={(r) => r.businessId} label="身份属性" hideRowCount />}
      </AsyncGate>
      <CC.RowActionsMenu
        menu={rowMenu}
        items={(r) => [
          { label: '编辑', icon: L.Pencil, onSelect: () => setEditing(r) },
          { label: '删除', icon: L.Trash2, danger: true, separatorBefore: true, onSelect: () => setRemoving(r) },
        ]}
      />
      {editing !== undefined && (
        <IdentityDialog
          dataDomainId={p.id}
          identity={editing}
          canReadAccounts={canReadAcc}
          triggerRef={focus.ref}
          onClose={() => setEditing(undefined)}
        />
      )}
      {removing && (
        <ConfirmDialog
          open
          title="删除身份属性"
          description={`删除业务用户 ${removing.businessId} 的全部身份属性，此操作不可撤销。`}
          onClose={() => setRemoving(null)}
          finalFocus={focus.finalFocus}
          onConfirm={async () => {
            await remove.mutateAsync({ id: p.id, businessId: removing.businessId });
            toastSuccess('已删除身份属性');
          }}
        />
      )}
    </PageSection>
  );
}

export function ApprovalsSection(p: { id: string; canUpdate: boolean; search: DetailSearch; patch: PatchSearch }) {
  const status = p.search.approvalStatus ?? 'pending';
  const approvals = Q.useDataDomainQueryApprovals(p.id, { limit: 50, ...(status === 'all' ? {} : { status }) });
  const rows = approvals.data?.pages.flatMap((pg) => pg.items) ?? [];
  const [deciding, setDeciding] = useState<{
    approval: Api.DataDomainQueryApproval;
    decision: 'approve' | 'reject';
  } | null>(null);
  const decideFocus = useTriggerFocus();
  const setStatus = (n: string) =>
    p.patch({ approvalStatus: n === 'pending' ? undefined : (n as 'all' | 'approved' | 'rejected') });
  const chips = CC.mkChip(
    'status',
    '状态',
    status !== 'pending' && (APPROVAL_OPTS.find((o) => o.value === status)?.label ?? status),
    () => setStatus('pending'),
  );

  return (
    <PageSection
      title="查询审批"
      description="开启「每次查询需审批」后，查询会先进入这里等待处理；批准后需在同一运行中重新发起相同 SQL（按 trim 后 SHA-256 匹配）才会执行。"
    >
      <PageToolbar>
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
      </PageToolbar>
      <AsyncGate
        q={approvals}
        count={rows.length}
        chips={chips}
        onClear={() => setStatus('pending')}
        empty={{
          variant: 'clear',
          icon: <L.ShieldCheck aria-hidden="true" />,
          title: '没有待审批的查询',
          description: '命中高危或越权策略的查询会在此排队。',
        }}
      >
        {() => (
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
                      <C.CardAction>
                        <StatusBadge tone={tone}>{lbl}</StatusBadge>
                      </C.CardAction>
                      {a.decisionNote && (
                        <C.CardDescription className="min-w-0 whitespace-pre-wrap wrap-anywhere">
                          {a.decisionNote}
                        </C.CardDescription>
                      )}
                    </C.CardHeader>
                    <C.CardContent className="flex min-w-0 flex-col gap-3">
                      <RecordRows
                        rows={[
                          { label: '运行', value: shortId(a.runId), mono: true, title: a.runId },
                          { label: '请求时间', value: formatDateTime(a.requestedAt) },
                          ...(a.decidedAt ? [{ label: '决策时间', value: formatDateTime(a.decidedAt) }] : []),
                        ]}
                      />
                      <pre className={SQL_PRE}>{a.sqlText}</pre>
                    </C.CardContent>
                    {a.status === 'pending' && p.canUpdate && (
                      <C.CardFooter className="justify-end gap-2">
                        {(['approve', 'reject'] as const).map((d) => (
                          <SmBtn
                            key={d}
                            variant={d === 'reject' ? 'outline' : 'default'}
                            onClick={(e) => (decideFocus.track(e), setDeciding({ approval: a, decision: d }))}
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
        )}
      </AsyncGate>
      <CursorListFooter
        query={approvals}
        errorTitle="下一页加载失败，保留已加载的审批记录"
        disabled={approvals.isFetching}
        showEndLabel={rows.length > 0}
      />
      {deciding && (
        <ApprovalDecisionDialog
          dataDomainId={p.id}
          approval={deciding.approval}
          decision={deciding.decision}
          triggerRef={decideFocus.ref}
          onClose={() => setDeciding(null)}
        />
      )}
    </PageSection>
  );
}

const LOG_COLS: DataColumn<QueryLog>[] = [
  CC.col('createdAt', '时间', (l) => muted(formatDateTime(l.createdAt)), {
    width: '132px',
    locked: true,
    sortValue: (l) => l.createdAt,
  }),
  CC.col('actor', '发起人', (l) => mono(l.actorBusinessId ?? '—'), { width: 'minmax(100px,0.9fr)' }),
  CC.col('version', '版本', (l) => (l.versionId ? mono(shortId(l.versionId)) : muted('—')), { width: '96px' }),
  CC.col('rowCount', '行数', (l) => l.rowCount ?? '—', { width: '76px', numeric: true }),
  CC.col(
    'status',
    '状态',
    (l) => (
      <StatusBadge tone={l.status === 'ok' ? 'success' : 'danger'}>{l.status === 'ok' ? '成功' : '失败'}</StatusBadge>
    ),
    { width: '80px' },
  ),
  CC.col('durationMs', '耗时', (l) => formatDuration(l.durationMs), {
    width: '84px',
    numeric: true,
    sortValue: (l) => l.durationMs,
  }),
  CC.col(
    'sqlSummary',
    'SQL 摘要',
    (l) => (
      <code className="block truncate font-mono text-xs text-fg" title={l.sqlSummary}>
        {l.sqlSummary || '—'}
      </code>
    ),
    { width: 'minmax(180px,2fr)' },
  ),
  CC.col(
    'errorMessage',
    '错误信息',
    (l) =>
      l.status === 'error' && l.errorMessage ? (
        <span className="block truncate text-xs text-danger" title={l.errorMessage}>
          {l.errorMessage}
        </span>
      ) : (
        muted('—')
      ),
    { width: 'minmax(160px,1.4fr)' },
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
  const chips = [
    ...CC.mkChip('status', '状态', status !== 'all' && (status === 'ok' ? '成功' : '失败'), () =>
      p.patch({ queryStatus: undefined }),
    ),
    ...CC.mkChip('run', '运行 ID', settledRun || false, () => p.patch({ run: undefined })),
  ];

  return (
    <PageSection title="查询日志" description="每次经连接器执行的查询都会记录摘要、耗时与发起人。">
      <PageToolbar>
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
      </PageToolbar>
      <AsyncGate
        q={logs}
        count={rows.length}
        chips={chips}
        onClear={() => p.patch({ queryStatus: undefined, run: undefined })}
        empty={{
          variant: 'stage',
          icon: <L.ScrollText aria-hidden="true" />,
          title: '等待首次查询记录',
          description: '每次经连接器执行的查询都会自动记录摘要、耗时与发起人。',
        }}
      >
        {() => (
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
                    <pre className={ERR_PRE}>{l.errorMessage}</pre>
                  </div>
                )}
              </div>
            )}
          />
        )}
      </AsyncGate>
      <CursorListFooter
        query={logs}
        errorTitle="下一页加载失败，保留已加载的查询记录"
        disabled={logs.isFetching}
        showEndLabel={rows.length > 0}
      />
    </PageSection>
  );
}

export function EnrichmentSection(p: { id: string; readyVersions: Api.DataDomainVersion[]; canBuild: boolean }) {
  const canReadKb = can(useQuery(Q.meQuery).data, 'knowledge.read');
  const kbs = Q.useKnowledgeBases(p.canBuild && canReadKb);
  const proposals = Q.useDataDomainEnrichmentProposals(p.id);
  const enrich = Q.useEnrichDataDomain();
  const [viewing, setViewing] = useState<string | null>(null);
  const [deciding, setDeciding] = useState(false);
  const [kbAnchor, setKbAnchor] = useState<HTMLDivElement | null>(null);
  const viewFocus = useTriggerFocus();
  const versionOpts = useMemo(
    () => p.readyVersions.map((v) => ({ value: v.id, label: `${shortId(v.id)} · ${formatRelative(v.createdAt)}` })),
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
  const srcId = useWatch({ control: form.control, name: 'sourceVersionId' });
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
    <PageSection title="语义补全">
      {p.canBuild && (
        <form className="flex min-w-0 flex-col gap-4" onSubmit={submit}>
          <SelectField
            control={form.control}
            name="sourceVersionId"
            label="源版本"
            placeholder="选择就绪版本"
            options={versionOpts}
            disabled={enrich.isPending || !versionOpts.length}
            description={!versionOpts.length ? '需先有就绪版本才能生成提案。' : undefined}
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
                    <CB.Combobox disabled={enrich.isPending} multiple value={selected} onValueChange={field.onChange}>
                      <CB.ComboboxChips aria-label="已选参考知识库" data-disabled={enrich.isPending} ref={setKbAnchor}>
                        {selected.flatMap((id) => {
                          const o = kbOpts.find((x) => x.id === id);
                          return o
                            ? [
                                <CB.ComboboxChip key={o.id} value={o.id} aria-label={o.label}>
                                  {o.label}
                                  <CB.ComboboxChipRemove aria-label={`移除 ${o.label}`} />
                                </CB.ComboboxChip>,
                              ]
                            : [];
                        })}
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
            <Watch
              control={form.control}
              name="instruction"
              render={(instr) => (
                <Button
                  type="submit"
                  disabled={enrich.isPending || !versionOpts.length || !instr.trim()}
                  aria-busy={enrich.isPending}
                >
                  <L.Sparkles data-icon="inline-start" aria-hidden="true" />
                  {enrich.isPending ? '提交中…' : '生成提案'}
                </Button>
              )}
            />
          </div>
        </form>
      )}
      <AsyncGate
        q={proposals}
        count={proposals.data?.length ?? 0}
        empty={{
          variant: 'stage',
          icon: <L.Sparkles aria-hidden="true" />,
          title: '还没有语义补全提案',
          description: '选择就绪版本并输入生成指令后，系统会生成可审核的语义变更提案。',
        }}
      >
        {(rows) => (
          <ul aria-label="语义补全提案" className="border-t">
            {rows.map((pr) => {
              const [lbl, tone, Icon, spin] = PROPOSAL_META[pr.status];
              return (
                <li key={pr.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 border-b py-2.5 last:border-b-0">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <StatusBadge tone={tone}>
                        <Icon className={spin ? 'animate-spin' : undefined} aria-hidden="true" />
                        {lbl}
                      </StatusBadge>
                      <span className="min-w-0 break-words text-sm text-fg">{pr.summary || pr.instruction}</span>
                    </div>
                    {pr.summary && (
                      <p className="min-w-0 break-words text-xs text-muted-foreground">指令：{pr.instruction}</p>
                    )}
                    {pr.status === 'failed' && pr.error && (
                      <p className="min-w-0 break-words text-sm text-danger">{pr.error}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <code className="font-mono">{shortId(pr.sourceVersionId)}</code>
                      {pr.knowledgeBaseIds.length > 0 && (
                        <span>
                          参考知识库：{pr.knowledgeBaseIds.map((id) => kbMap.get(id) ?? shortId(id)).join('、')}
                        </span>
                      )}
                      <span>{formatRelative(pr.createdAt)}</span>
                    </div>
                  </div>
                  {(pr.status === 'ready' || pr.status === 'approved' || pr.status === 'rejected') && (
                    <SmBtn onClick={(e) => (viewFocus.track(e), setViewing(pr.id))}>
                      <L.Eye data-icon="inline-start" aria-hidden="true" /> 查看差异
                    </SmBtn>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </AsyncGate>
      <ProposalDiffInspector
        domainId={p.id}
        proposalId={viewing}
        canBuild={p.canBuild}
        triggerRef={viewFocus.ref}
        onClose={() => setViewing(null)}
        onPendingChange={setDeciding}
      />
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的更改？"
        description={blockerPending ? '正在提交，请等待请求完成。' : '离开后已填写的生成指令会丢失。'}
        confirmLabel="放弃并离开"
        confirmDisabled={blockerPending}
        onConfirm={async () => blocker.proceed()}
      />
    </PageSection>
  );
}
