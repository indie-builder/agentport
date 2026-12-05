import { auditStatusSchema, utcWindowStart } from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Download, EllipsisVertical, RefreshCw, ScrollText, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { CopyButton } from '../components/copy-button.js';
import { CrudCollection } from '../components/crud-collection.js';
import type { DataColumn } from '../components/data-table.js';
import { useInspector } from '../components/detail-inspector.js';
import { FilterSelect } from '../components/filter-select.js';
import { SearchInput } from '../components/search-input.js';
import { type EmptyFilterChip, ErrorState } from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button } from '../components/ui/button.js';
import * as DM from '../components/ui/dropdown-menu.js';
import { type AuditEntry, type AuditStatus, api } from '../lib/api.js';
import { downloadBlob, downloadJson } from '../lib/browser-files.js';
import { toCsv } from '../lib/csv.js';
import * as fmt from '../lib/format.js';
import { useAudit } from '../lib/queries.js';
import { toastError, toastPromise } from '../lib/toast.js';
import { useDebouncedValue } from '../lib/use-debounced-value.js';

const KINDS = { user: '用户', service: '服务', anonymous: '匿名', agent: '智能体' } as const;
const STATUS_OPTS = [
  { value: 'all', label: '全部状态' },
  ...auditStatusSchema.options.map((v) => ({ value: v, label: fmt.auditStatusLabel[v] })),
];
const KIND_OPTS = [
  { value: 'all', label: '全部主体类型' },
  ...(['user', 'service', 'anonymous', 'agent'] as const).map((v) => ({
    value: v,
    label: KINDS[v],
  })),
];
const DETAIL_MAP: Record<string, string> = {
  toolName: '工具',
  toolId: '工具 ID',
  from: '变更前',
  to: '变更后',
};
const DETAIL_KEYS = Object.keys(DETAIL_MAP);

const mono = (v: string | null | undefined, cls = 'text-muted-foreground') =>
  v ? (
    <span className={`block truncate font-mono ${cls}`} title={v}>
      {v}
    </span>
  ) : (
    <span className="text-muted-foreground">—</span>
  );

const copy = (v: string | null | undefined, label: string) =>
  v ? (
    <span className="inline-flex max-w-full items-start justify-end gap-1.5">
      <span className="min-w-0 [overflow-wrap:anywhere]">{v}</span>
      <CopyButton value={v} label={label} className="-my-1 -mr-1.5 shrink-0" />
    </span>
  ) : (
    <span className="text-muted-foreground">—</span>
  );

const COLS: DataColumn<AuditEntry>[] = [
  {
    id: 'createdAt',
    header: '时间',
    locked: true,
    width: '132px',
    sortValue: (r) => r.createdAt,
    cell: (r) => (
      <span className="font-mono tabular-nums text-muted-foreground" title={r.createdAt}>
        {fmt.formatDateTime(r.createdAt)}
      </span>
    ),
  },
  {
    id: 'actor',
    header: '操作者',
    locked: true,
    width: 'minmax(140px,1fr)',
    cell: (r) => (
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 max-w-40 truncate font-mono text-fg" title={r.actor}>
          {r.actor}
        </span>
        <StatusBadge className="shrink-0">{KINDS[r.actorKind]}</StatusBadge>
      </div>
    ),
  },
  {
    id: 'action',
    header: '动作',
    locked: true,
    width: 'minmax(160px,1.2fr)',
    cell: (r) => mono(r.action, 'text-fg'),
  },
  { id: 'target', header: '目标', width: 'minmax(120px,180px)', cell: (r) => mono(r.target) },
  {
    id: 'status',
    header: '状态',
    width: '88px',
    cell: (r) => (
      <StatusBadge tone={fmt.auditStatusVariant[r.status]}>
        {fmt.auditStatusLabel[r.status]}
      </StatusBadge>
    ),
  },
  {
    id: 'durationMs',
    header: '耗时',
    numeric: true,
    width: '76px',
    sortValue: (r) => r.durationMs,
    cell: (r) => fmt.formatDuration(r.durationMs),
  },
  {
    id: 'requestId',
    header: '请求 ID',
    width: 'minmax(140px,1fr)',
    hiddenByDefault: true,
    cell: (r) => mono(r.requestId),
  },
];

export function AuditPage() {
  const navigate = useNavigate();
  const s = useSearch({ from: '/_shell/audit' });
  const action = s.action ?? '';
  const target = s.target ?? '';
  const actor = s.actor ?? '';
  const status: AuditStatus | 'all' = s.status ?? 'all';
  const actorKind: AuditEntry['actorKind'] | 'all' = s.actorKind ?? 'all';
  const range = s.range ?? 'all';
  const [busy, setBusy] = useState<'json' | 'csv' | 'verify' | null>(null);
  const inspector = useInspector<AuditEntry>();

  const [dAction, dTarget, dActor] = [
    useDebouncedValue(action.trim(), 300),
    useDebouncedValue(target.trim(), 300),
    useDebouncedValue(actor.trim(), 300),
  ];
  const pending = action.trim() !== dAction || target.trim() !== dTarget || actor.trim() !== dActor;
  const query = {
    ...(dAction ? { action: dAction } : {}),
    ...(status === 'all' ? {} : { status }),
    ...(dTarget ? { target: dTarget } : {}),
    ...(dActor ? { actor: dActor } : {}),
    ...(actorKind === 'all' ? {} : { actorKind }),
    ...(range === 'all' ? {} : { since: utcWindowStart(Number(range)).toISOString() }),
  };
  const audit = useAudit(query);
  const rows = audit.data?.pages.flatMap((p) => p.items) ?? [];
  const patch = (p: Partial<typeof s>, replace = true) =>
    void navigate({ to: '/audit', search: { ...s, ...p }, replace });
  const clear = () => void navigate({ to: '/audit', search: {}, replace: true });

  const chipSpecs: Array<[keyof typeof s, string, string | false]> = [
    ['action', '动作前缀', action.trim() || false],
    ['target', '目标', target.trim() || false],
    ['actor', '操作者', actor.trim() || false],
    ['actorKind', '主体类型', actorKind !== 'all' && KINDS[actorKind]],
    ['status', '状态', status !== 'all' && fmt.auditStatusLabel[status]],
    [
      'range',
      '时间范围',
      range !== 'all' && (fmt.timeRangeOptions.find((o) => o.value === range)?.label ?? range),
    ],
  ];
  const chips: EmptyFilterChip[] = chipSpecs.flatMap(([key, label, value]) =>
    value ? [{ key, label, value, onRemove: () => patch({ [key]: undefined }) }] : [],
  );

  const runExport = async (kind: 'json' | 'csv') => {
    setBusy(kind);
    try {
      const data = await api.exportAudit(query);
      if (kind === 'json') return downloadJson(data, 'audit.json');
      const csv = toCsv(
        ['时间', '动作', '目标', '状态', '操作者', '主体类型', '耗时ms', '请求ID', '变更明细'],
        data.items.map((r) => [
          fmt.formatDateTime(r.createdAt),
          r.action,
          r.target ?? '',
          fmt.auditStatusLabel[r.status],
          r.actor,
          KINDS[r.actorKind],
          r.durationMs ?? '',
          r.requestId ?? '',
          Object.entries(r.detail ?? {})
            .map(([k, v]) => `${k}=${v ?? ''}`)
            .join('; '),
        ]),
      );
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'audit.csv');
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  };

  const verifyChain = async () => {
    if (busy === 'verify') return;
    setBusy('verify');
    try {
      await toastPromise(
        async () => {
          let afterSeq: number | undefined;
          let n = 0;
          for (let i = 0; i < 200; i += 1) {
            const r = await api.verifyAudit({
              limit: 5000,
              ...(afterSeq === undefined ? {} : { afterSeq }),
            });
            n += r.checked;
            if (!r.ok)
              throw new Error(
                `审计链校验失败：seq ${r.brokenSeq ?? '未知'} 处断链（已校验 ${n} 条）`,
              );
            if (r.complete || r.nextAfterSeq === null) return n;
            afterSeq = r.nextAfterSeq;
          }
          throw new Error(`校验未完成，已校验 ${n} 条，请重试`);
        },
        { loading: '正在校验审计链完整性…', success: (n) => `审计链完整，已校验 ${n} 条记录` },
      );
    } catch {
      return;
    } finally {
      setBusy(null);
    }
  };

  const menuActions = [
    {
      key: 'verify',
      icon: ShieldCheck,
      disabled: busy === 'verify',
      label: busy === 'verify' ? '校验中…' : '校验完整性',
      run: verifyChain,
    },
    {
      key: 'json',
      icon: Download,
      disabled: busy === 'json' || pending,
      label: busy === 'json' ? '导出中…' : pending ? '等待筛选…' : '导出审计 (JSON)',
      run: () => runExport('json'),
    },
    {
      key: 'csv',
      icon: Download,
      disabled: busy === 'csv' || pending,
      label: busy === 'csv' ? '导出中…' : pending ? '等待筛选…' : '导出 CSV',
      run: () => runExport('csv'),
    },
  ];
  const textFilters = [
    ['target', '按目标精确筛选', '目标，如 agent:123', target],
    ['actor', '按操作者过滤', '操作者，如 alice', actor],
  ] as const;
  const selectFilters = [
    {
      value: actorKind,
      options: KIND_OPTS,
      label: '按主体类型过滤',
      set: (v: string) =>
        patch({ actorKind: v === 'all' ? undefined : (v as AuditEntry['actorKind']) }, false),
    },
    {
      value: status,
      options: STATUS_OPTS,
      label: '按状态过滤',
      set: (v: string) => patch({ status: v === 'all' ? undefined : (v as AuditStatus) }, false),
    },
    {
      value: range,
      options: fmt.timeRangeOptions,
      label: '按时间范围过滤',
      set: (v: string) =>
        patch({ range: v === 'all' ? undefined : (v as '7' | '30' | '90') }, false),
    },
  ];

  return (
    <CrudCollection
      title="审计"
      description="输入只保存摘要，不落原文。"
      headerActions={
        <>
          <Button onClick={() => void audit.refetch()} disabled={audit.isFetching}>
            <RefreshCw
              data-icon="inline-start"
              className={audit.isFetching ? 'animate-spin' : undefined}
              aria-hidden="true"
            />
            {audit.isFetching ? '刷新中…' : '刷新'}
          </Button>
          <DM.DropdownMenu>
            <DM.DropdownMenuTrigger
              render={
                <Button variant="ghost" size="icon" aria-label="更多操作" aria-busy={busy !== null}>
                  <EllipsisVertical aria-hidden="true" />
                </Button>
              }
            />
            <DM.DropdownMenuContent align="end" sideOffset={4} className="w-48">
              <DM.DropdownMenuGroup>
                {menuActions.map(({ key, icon: Icon, disabled, label, run }) => (
                  <DM.DropdownMenuItem key={key} disabled={disabled} onSelect={() => void run()}>
                    <Icon aria-hidden="true" /> {label}
                  </DM.DropdownMenuItem>
                ))}
              </DM.DropdownMenuGroup>
            </DM.DropdownMenuContent>
          </DM.DropdownMenu>
        </>
      }
      rows={rows}
      rowKey={(r) => r.id}
      rowLabel={(r) =>
        `${r.action}${r.target ? ` ${r.target}` : ''} · ${fmt.formatDateTime(r.createdAt)}`
      }
      columns={COLS}
      tableLabel="审计事件"
      storageKey="pace.audit.columns"
      onRowClick={inspector.open}
      search={action}
      onSearchChange={(v) => patch({ action: v || undefined })}
      searchPlaceholder="动作前缀，如 auth.login"
      activeFilterCount={chips.length - (action.trim() ? 1 : 0)}
      menuFilters={
        <>
          {textFilters.map(([k, label, placeholder, value]) => (
            <SearchInput
              key={k}
              label={label}
              placeholder={placeholder}
              value={value}
              onChange={(v) => patch({ [k]: v || undefined })}
              className="w-full"
            />
          ))}
          {selectFilters.map((f) => (
            <FilterSelect
              key={f.label}
              value={f.value}
              onValueChange={f.set}
              options={f.options}
              label={f.label}
              className="w-full"
            />
          ))}
        </>
      }
      filterChips={chips}
      onClearFilters={clear}
      status={
        audit.isPending || pending ? 'pending' : audit.isError && !audit.data ? 'error' : 'success'
      }
      error={audit.error}
      onRetry={() => void audit.refetch()}
      countLabel="条记录"
      countPartial={audit.hasNextPage}
      beforeContent={
        audit.isRefetchError ? (
          <ErrorState
            error={audit.error}
            onRetry={() => void audit.refetch()}
            title="刷新失败，保留已加载的审计记录"
          />
        ) : undefined
      }
      empty={{
        variant: 'idle',
        scale: 'section',
        icon: <ScrollText className="size-5" aria-hidden="true" />,
        title: '还没有审计日志',
        description: '账户登录、权限变更与关键配置修改会自动记录在这里。',
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: '没有符合条件的审计记录',
        action: (
          <Button variant="outline" size="sm" onClick={clear}>
            清除全部筛选
          </Button>
        ),
      }}
      cursorFooter={{
        query: audit,
        errorTitle: '下一页加载失败，保留已加载的审计记录',
        disabled: audit.isFetching || pending,
        showEndLabel: rows.length > 0,
      }}
      inspector={{
        item: inspector.item,
        onClose: inspector.close,
        triggerRef: inspector.triggerRef,
        title: (r) => r.action,
        eyebrow: (r) => (
          <StatusBadge tone={fmt.auditStatusVariant[r.status]}>
            {fmt.auditStatusLabel[r.status]}
          </StatusBadge>
        ),
        description: (r) => fmt.formatDateTime(r.createdAt),
        sections: (r) => {
          const entries = Object.entries(r.detail ?? {}).sort(
            ([a], [b]) => (DETAIL_KEYS.indexOf(a) + 1 || 99) - (DETAIL_KEYS.indexOf(b) + 1 || 99),
          );
          return [
            {
              title: '事件信息',
              rows: [
                { label: '操作者', value: r.actor, mono: true },
                { label: '主体类型', value: KINDS[r.actorKind] },
                { label: '目标', value: copy(r.target, '复制目标'), mono: true },
                { label: '耗时', value: fmt.formatDuration(r.durationMs), mono: true },
                { label: '事件 ID', value: copy(r.id, '复制事件 ID'), mono: true },
                { label: '请求 ID', value: copy(r.requestId, '复制请求 ID'), mono: true },
                { label: '输入摘要', value: copy(r.inputDigest, '复制输入摘要'), mono: true },
              ],
            },
            ...(entries.length > 0
              ? [
                  {
                    title: '变更明细',
                    rows: entries.map(([k, v]) => ({
                      label: DETAIL_MAP[k] ?? k,
                      value: v ?? '—',
                      mono: true,
                    })),
                  },
                ]
              : []),
          ];
        },
      }}
    />
  );
}
