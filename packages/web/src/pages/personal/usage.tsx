import type { PersonalRun, PersonalRunListQuery } from '@agentport/shared';
import { runStatusSchema, runTriggerSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Activity, CircleCheck, CircleDollarSign, Cpu } from 'lucide-react';
import { useState } from 'react';
import { CrudCollection } from '../../components/crud-collection.js';
import type { DataColumn } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { MetricCard, MetricGrid } from '../../components/metric-card.js';
import * as P from '../../components/page.js';
import { type RecordRow, RecordRows } from '../../components/record-rows.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { type EmptyFilterChip, ErrorState, LoadingState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { api, errorMessage, type RunStatus } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { toCsv } from '../../lib/csv.js';
import * as F from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

type Trigger = (typeof runTriggerSchema.options)[number];
const DAYS = [
  { value: '7', label: '最近 7 天' },
  { value: '30', label: '最近 30 天' },
  { value: '90', label: '最近 90 天' },
];
const STATUSES = [
  { value: '', label: '全部状态' },
  ...runStatusSchema.options.map((v) => ({ value: v, label: F.runStatusLabel[v] })),
];
const TRIGGERS = [
  { value: '', label: '全部来源' },
  ...runTriggerSchema.options.map((v) => ({ value: v, label: F.runTriggerLabel[v] })),
];
const CSV_COLS = [
  '专家',
  '来源',
  '状态',
  '时间',
  '耗时ms',
  '成本USD',
  '输入Token',
  '输出Token',
  '运行ID',
];
const detailRows = (r: PersonalRun): RecordRow[] => [
  { label: '耗时', value: F.formatDuration(r.latencyMs), mono: true },
  { label: '成本', value: F.formatCost(r.costUsd), mono: true },
  {
    label: 'Token',
    value: `${F.formatTokens(r.inputTokens)} / ${F.formatTokens(r.outputTokens)}`,
    mono: true,
  },
  { label: '运行 ID', value: F.shortId(r.id), mono: true, title: r.id },
];
const retry = (fn: () => unknown) => (
  <Button variant="outline" size="sm" onClick={() => void fn()}>
    重试
  </Button>
);

export function PersonalUsagePage() {
  const me = useQuery(Q.meQuery);
  const s = useSearch({ from: '/_shell/personal/usage' });
  const loc = useLocation();
  const nav = useNavigate({ from: '/personal/usage' });
  const has = (k: Parameters<typeof can>[1]) => can(me.data, k);
  const [canOverview, canRuns, canAgents, canMem, canConv] = [
    has('overview.read'),
    has('runs.read'),
    has('agents.read'),
    has('personal_memory.read'),
    has('conversations.read'),
  ];
  const days = s.days ?? 30;
  const cursor = s.cursor ?? null;
  const view: ListView = s.view ?? 'cards';
  const usage = Q.usePersonalUsage(days, canOverview);
  const agents = useQuery({ ...Q.agentsQuery, enabled: canAgents });
  const filter = {
    days,
    ...(s.agent ? { agentId: s.agent } : {}),
    ...(s.status ? { status: s.status } : {}),
    ...(s.trigger ? { trigger: s.trigger } : {}),
  };
  const runs = Q.usePersonalRuns(
    { ...filter, limit: 50, ...(cursor ? { cursor } : {}) } satisfies PersonalRunListQuery,
    canRuns,
  );
  const [exporting, setExporting] = useState(false);
  const go = (p: {
    days?: number;
    agent?: string | undefined;
    status?: RunStatus | undefined;
    trigger?: Trigger | undefined;
    cursor?: string | undefined;
    view?: ListView | undefined;
  }) => void nav({ to: '/personal/usage', search: (c) => ({ ...c, ...p }) });

  const exportCsv = async () => {
    setExporting(true);
    try {
      const res = await api.personalExportRuns(filter);
      const rows = res.items.map((r) => [
        r.agentName || '已删除的专家',
        F.runTriggerLabel[r.trigger],
        F.runStatusLabel[r.status],
        F.formatDateTime(r.startedAt || r.createdAt),
        r.latencyMs ?? '',
        r.costUsd ?? '',
        r.inputTokens,
        r.outputTokens,
        r.id,
      ]);
      downloadBlob(
        new Blob([toCsv(CSV_COLS, rows)], { type: 'text/csv;charset=utf-8' }),
        `personal-usage-${days}d.csv`,
      );
      if (res.truncated) toastSuccess('已导出前 5000 条，请缩小时间范围或加筛选');
    } catch (e) {
      toastError(e);
    } finally {
      setExporting(false);
    }
  };

  const daysSel = (
    <FilterSelect
      value={String(days)}
      onValueChange={(v) => go({ days: Number(v), cursor: undefined })}
      options={DAYS}
      label="统计窗口"
      className="w-36"
    />
  );
  const sum = usage.data;
  const desc = sum
    ? `${F.formatUtcDateTime(sum.since)} – ${F.formatUtcDateTime(sum.until)}（UTC，按运行创建时间）`
    : `最近 ${days} 天（UTC，按运行创建时间）`;
  const overview = canOverview ? (
    <P.PageSection
      title="使用汇总"
      description={desc}
      actions={daysSel}
      className="gap-3"
      divided={false}
    >
      {usage.isPending && <LoadingState rows={2} />}
      {usage.isError && <ErrorState error={usage.error} onRetry={() => void usage.refetch()} />}
      {sum && (
        <MetricGrid>
          <MetricCard label="运行总数" icon={Activity} value={sum.runCount} />
          <MetricCard
            label="成功率"
            icon={CircleCheck}
            value={sum.runCount ? `${Math.round((sum.succeeded / sum.runCount) * 100)}%` : '—'}
          />
          <MetricCard
            label="已记录成本"
            icon={CircleDollarSign}
            value={sum.costUsd === null ? '未记录' : F.formatCost(sum.costUsd)}
            hint={
              sum.runCount > 0 && sum.costMissingRuns > 0
                ? `${sum.costRecordedRuns} 次已记录 · ${sum.costMissingRuns} 次未记录`
                : undefined
            }
          />
          <MetricCard
            label="Token"
            icon={Cpu}
            value={
              <span className="flex flex-col">
                <span>{`输入 ${F.formatTokenCount(sum.inputTokens)}`}</span>
                <span>{`输出 ${F.formatTokenCount(sum.outputTokens)}`}</span>
              </span>
            }
          />
        </MetricGrid>
      )}
    </P.PageSection>
  ) : null;

  if (!canRuns) {
    return (
      <P.Page>
        <P.PageTopbar>
          <P.PageHeader title="使用记录" />
        </P.PageTopbar>
        <P.PageBody>{overview}</P.PageBody>
      </P.Page>
    );
  }

  const chips: EmptyFilterChip[] = [];
  const addChip = (key: string, label: string, value: string, clear: Parameters<typeof go>[0]) =>
    chips.push({ key, label, value, onRemove: () => go({ ...clear, cursor: undefined }) });
  if (s.agent)
    addChip('agent', '专家', agents.data?.items.find((a) => a.id === s.agent)?.name ?? s.agent, {
      agent: undefined,
    });
  if (s.status) addChip('status', '状态', F.runStatusLabel[s.status], { status: undefined });
  if (s.trigger) addChip('trigger', '来源', F.runTriggerLabel[s.trigger], { trigger: undefined });

  const linkCls = buttonVariants({ variant: 'link', size: 'sm' });
  const linkProps = { 'data-variant': 'link', 'data-size': 'sm', className: linkCls } as const;
  const runAction = (r: PersonalRun) => {
    const nm = r.agentName ?? F.shortId(r.id);
    if (r.trigger === 'review' && canMem)
      return (
        <Link
          to="/personal/reviews"
          search={{ run: r.id }}
          aria-label={`审核提案 ${nm}`}
          {...linkProps}
        >
          审核提案
        </Link>
      );
    if (r.trigger === 'chat' && r.conversationId && canConv)
      return (
        <Link
          to="/chat"
          search={{ agent: r.agentId, conversation: r.conversationId }}
          aria-label={`回到对话 ${nm}`}
          {...linkProps}
        >
          回到对话
        </Link>
      );
    return (
      <Link
        to="/runs/$runId"
        params={{ runId: r.id }}
        search={{ backTo: loc.href }}
        aria-label={`查看运行 ${nm}`}
        {...linkProps}
      >
        查看运行
      </Link>
    );
  };

  const columns: DataColumn<PersonalRun>[] = [
    {
      id: 'agent',
      header: '专家',
      width: 'minmax(150px,1fr)',
      cell: (r) => (
        <span className="block truncate text-base text-fg" title={r.agentName ?? '已删除的专家'}>
          {r.agentName ?? '已删除的专家'}
        </span>
      ),
    },
    {
      id: 'trigger',
      header: '来源',
      width: '88px',
      cell: (r) => (
        <span className="text-sm text-muted-foreground">{F.runTriggerLabel[r.trigger]}</span>
      ),
    },
    {
      id: 'status',
      header: '状态',
      width: '96px',
      cell: (r) => <RunStatusBadge status={r.status} />,
    },
    {
      id: 'startedAt',
      header: '时间',
      width: '110px',
      cell: (r) => (
        <span className="text-sm text-muted-foreground" title={r.startedAt ?? r.createdAt}>
          {F.formatDateTime(r.startedAt ?? r.createdAt)}
        </span>
      ),
    },
    { id: 'actions', header: '去向', locked: true, width: '96px', cell: runAction },
  ];
  const clearAll = () =>
    go({ agent: undefined, trigger: undefined, status: undefined, cursor: undefined });
  const next = runs.data?.nextCursor;
  const agentOpts = [
    { value: '', label: '全部专家' },
    ...(agents.data?.items ?? []).map((a) => ({ value: a.id, label: a.name })),
  ];
  const sel = (
    val: string,
    opts: { value: string; label: string }[],
    label: string,
    fn: (v: string) => void,
  ) => (
    <FilterSelect
      value={val}
      onValueChange={fn}
      options={opts}
      label={label}
      className="w-full sm:w-36"
    />
  );

  return (
    <CrudCollection
      title="使用记录"
      tableLabel="我的运行"
      rows={runs.data?.items ?? []}
      rowKey={(r) => r.id}
      columns={columns}
      view={view}
      onViewChange={(v) => go({ view: v })}
      status={runs.isPending ? 'pending' : runs.isError && !runs.data ? 'error' : 'success'}
      error={runs.error}
      onRetry={() => void runs.refetch()}
      loadingRows={3}
      filterChips={chips}
      onClearFilters={clearAll}
      renderExpanded={(r) => <RecordRows rows={detailRows(r)} />}
      beforeContent={
        <>
          {overview}
          {canAgents && agents.isError && (
            <P.PageNote
              tone="danger"
              title={agents.data ? '专家筛选项刷新失败' : '专家筛选项加载失败'}
              description={
                agents.data
                  ? '已保留上次加载的专家选项。'
                  : '无法加载可筛选的专家，下拉仅显示「全部专家」。'
              }
              action={retry(agents.refetch)}
            />
          )}
          {runs.isError && runs.data && (
            <P.PageNote
              tone="danger"
              title="刷新失败，已保留加载的内容"
              description={errorMessage(runs.error)}
              action={retry(runs.refetch)}
            />
          )}
        </>
      }
      filters={
        <>
          {!canOverview && daysSel}
          {canAgents &&
            sel(s.agent ?? '', agentOpts, '按专家筛选', (v) =>
              go({ agent: v || undefined, cursor: undefined }),
            )}
          {sel(s.status ?? '', STATUSES, '按状态筛选', (v) =>
            go({ status: (v || undefined) as RunStatus | undefined, cursor: undefined }),
          )}
          {sel(s.trigger ?? '', TRIGGERS, '按来源筛选', (v) =>
            go({ trigger: (v || undefined) as Trigger | undefined, cursor: undefined }),
          )}
          <Button
            type="button"
            variant="outline"
            aria-pressed={s.status === 'failed'}
            onClick={() =>
              go({ status: s.status === 'failed' ? undefined : 'failed', cursor: undefined })
            }
          >
            {s.status === 'failed' ? '清除失败筛选' : '只看失败'}
          </Button>
        </>
      }
      toolbarActions={
        <>
          {cursor && (
            <Button variant="outline" size="sm" onClick={() => go({ cursor: undefined })}>
              回到最新
            </Button>
          )}
          {next && (
            <Button variant="outline" size="sm" onClick={() => go({ cursor: next })}>
              下一页
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={exporting}
            aria-busy={exporting}
            onClick={() => void exportCsv()}
          >
            导出 CSV
          </Button>
        </>
      }
      empty={{
        variant: 'stage',
        scale: 'section',
        specimen: 'runs',
        title: '当前时间窗口还没有运行记录',
        description: '与专家发起对话或运行任务后，每次执行的耗时与成本会汇总在这里。',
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
        title: (r) => r.agentName ?? '已删除的专家',
        badge: (r) => <RunStatusBadge status={r.status} />,
        rows: (r) => [
          { label: '来源', value: F.runTriggerLabel[r.trigger] },
          {
            label: '时间',
            value: F.formatDateTime(r.startedAt ?? r.createdAt),
            title: r.startedAt ?? r.createdAt,
          },
          ...detailRows(r),
        ],
        footer: (r) => <div className="ml-auto">{runAction(r)}</div>,
      }}
    />
  );
}
