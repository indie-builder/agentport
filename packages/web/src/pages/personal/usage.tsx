import type { PersonalRun, PersonalRunListQuery, RunTrigger } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Activity, CircleCheck, CircleDollarSign, Cpu, Download, EllipsisVertical } from 'lucide-react';
import { useState } from 'react';

import { col, CrudCollection, mkChip, toOpts } from '../../components/crud-collection.js';
import { FilterSelect } from '../../components/filter-select.js';
import { MetricCard, MetricGrid } from '../../components/metric-card.js';
import * as P from '../../components/page.js';
import { type RecordRow, RecordRows } from '../../components/record-rows.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { api, errorMessage, type RunStatus } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { toCsv } from '../../lib/csv.js';
import * as F from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

const DAYS = toOpts({ '7': '最近 7 天', '30': '最近 30 天', '90': '最近 90 天' });
const STATUSES = toOpts(F.runStatusLabel, { value: '', label: '全部状态' });
const TRIGGERS = toOpts(F.runTriggerLabel, { value: '', label: '全部来源' });
const CSV_COLS = ['专家', '来源', '状态', '时间', '耗时ms', '成本USD', '输入Token', '输出Token', '运行ID'];
const detailRows = (r: PersonalRun): RecordRow[] => [
  { label: '耗时', value: F.formatDuration(r.latencyMs), mono: true },
  { label: '成本', value: F.formatCost(r.costUsd), mono: true },
  { label: 'Token', value: `${F.formatTokens(r.inputTokens)} / ${F.formatTokens(r.outputTokens)}`, mono: true },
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
  const [canOverview, canRuns, canAgents, canMem, canConv] = (
    ['overview.read', 'runs.read', 'agents.read', 'personal_memory.read', 'conversations.read'] as const
  ).map((k) => can(me.data, k));
  const [days, cursor, view] = [s.days ?? 30, s.cursor ?? null, s.view ?? ('cards' as ListView)];
  const usage = Q.usePersonalUsage(days, Boolean(canOverview));
  const agents = useQuery({ ...Q.agentsQuery, enabled: Boolean(canAgents) });
  const filter = {
    days,
    ...(s.agent ? { agentId: s.agent } : {}),
    ...(s.status ? { status: s.status } : {}),
    ...(s.trigger ? { trigger: s.trigger } : {}),
  };
  const runs = Q.usePersonalRuns(
    { ...filter, limit: 50, ...(cursor ? { cursor } : {}) } satisfies PersonalRunListQuery,
    Boolean(canRuns),
  );
  const [exporting, setExporting] = useState(false);
  const go = (p: {
    days?: number;
    agent?: string | undefined;
    status?: RunStatus | undefined;
    trigger?: RunTrigger | undefined;
    cursor?: string | undefined;
    view?: ListView | undefined;
  }) => void nav({ to: '/personal/usage', search: (c) => ({ ...c, ...p }) });

  const exportCsv = async () => {
    setExporting(true);
    try {
      const res = await api.personalExportRuns(filter);
      const csv = toCsv(
        CSV_COLS,
        res.items.map((r) => [
          r.agentName || '已删除的专家',
          F.runTriggerLabel[r.trigger],
          F.runStatusLabel[r.status],
          F.formatDateTime(r.startedAt || r.createdAt),
          r.latencyMs ?? '',
          r.costUsd ?? '',
          r.inputTokens,
          r.outputTokens,
          r.id,
        ]),
      );
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `personal-usage-${days}d.csv`);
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
  const overview = canOverview ? (
    <P.PageSection
      title="使用汇总"
      description={
        sum ? `${F.formatUtcDateTime(sum.since)} – ${F.formatUtcDateTime(sum.until)} UTC` : `最近 ${days} 天`
      }
      actions={daysSel}
      className="gap-3"
      divided={false}
    >
      {usage.isPending && <LoadingState rows={2} />}
      {usage.isError && <ErrorState error={usage.error} onRetry={() => void usage.refetch()} />}
      {sum && (
        <MetricGrid>
          {(
            [
              ['运行总数', Activity, sum.runCount, undefined],
              [
                '成功率',
                CircleCheck,
                sum.runCount ? `${Math.round((sum.succeeded / sum.runCount) * 100)}%` : '—',
                undefined,
              ],
              [
                '已记录成本',
                CircleDollarSign,
                sum.costUsd === null ? '未记录' : F.formatCost(sum.costUsd),
                sum.runCount > 0 && sum.costMissingRuns > 0
                  ? `${sum.costRecordedRuns} 次已记录 · ${sum.costMissingRuns} 次未记录`
                  : undefined,
              ],
              [
                'Token 总量',
                Cpu,
                F.formatTokens(sum.inputTokens + sum.outputTokens),
                `输入 ${F.formatTokens(sum.inputTokens)} · 输出 ${F.formatTokens(sum.outputTokens)}`,
              ],
            ] as const
          ).map(([label, icon, value, hint]) => (
            <MetricCard key={label} label={label} icon={icon} value={value} hint={hint} />
          ))}
        </MetricGrid>
      )}
    </P.PageSection>
  ) : null;

  if (!canRuns)
    return (
      <P.Page>
        <P.PageTopbar>
          <P.PageHeader title="使用记录" />
        </P.PageTopbar>
        <P.PageBody>{overview}</P.PageBody>
      </P.Page>
    );

  const chips = [
    ...mkChip(
      'agent',
      '专家',
      s.agent ? (agents.data?.items.find((a) => a.id === s.agent)?.name ?? s.agent) : false,
      () => go({ agent: undefined, cursor: undefined }),
    ),
    ...mkChip('status', '状态', s.status ? F.runStatusLabel[s.status] : false, () =>
      go({ status: undefined, cursor: undefined }),
    ),
    ...mkChip('trigger', '来源', s.trigger ? F.runTriggerLabel[s.trigger] : false, () =>
      go({ trigger: undefined, cursor: undefined }),
    ),
  ];

  const linkProps = {
    'data-variant': 'link',
    'data-size': 'sm',
    className: buttonVariants({ variant: 'link', size: 'sm' }),
  } as const;
  const runAction = (r: PersonalRun) => {
    const nm = r.agentName ?? F.shortId(r.id);
    if (r.trigger === 'review' && canMem)
      return (
        <Link to="/personal/reviews" search={{ run: r.id }} aria-label={`审核提案 ${nm}`} {...linkProps}>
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

  const clearAll = () => go({ agent: undefined, trigger: undefined, status: undefined, cursor: undefined });
  const next = runs.data?.nextCursor;
  const sel = (
    val: string,
    opts: { value: string; label: string }[],
    label: string,
    fn: (v: string) => void,
    className = 'w-full sm:w-36',
  ) => <FilterSelect value={val} onValueChange={fn} options={opts} label={label} className={className} />;

  return (
    <CrudCollection
      title="使用记录"
      tableLabel="我的运行"
      rows={runs.data?.items ?? []}
      rowKey={(r) => r.id}
      headerActions={
        <DM.DropdownMenu>
          <DM.DropdownMenuTrigger
            render={
              <Button variant="ghost" size="icon" aria-label="更多操作" aria-busy={exporting}>
                <EllipsisVertical aria-hidden="true" />
              </Button>
            }
          />
          <DM.DropdownMenuContent align="end" sideOffset={4} className="w-44">
            <DM.DropdownMenuItem disabled={exporting} onSelect={() => void exportCsv()}>
              <Download aria-hidden="true" />
              {exporting ? '导出中…' : '导出 CSV'}
            </DM.DropdownMenuItem>
          </DM.DropdownMenuContent>
        </DM.DropdownMenu>
      }
      columns={[
        col<PersonalRun>(
          'agent',
          '专家',
          (r) => (
            <span className="block truncate text-sm text-fg" title={r.agentName ?? '已删除的专家'}>
              {r.agentName ?? '已删除的专家'}
            </span>
          ),
          { width: 'minmax(150px,1fr)' },
        ),
        col<PersonalRun>(
          'trigger',
          '来源',
          (r) => <span className="text-sm text-muted-foreground">{F.runTriggerLabel[r.trigger]}</span>,
          { width: '88px' },
        ),
        col<PersonalRun>('status', '状态', (r) => <RunStatusBadge status={r.status} />, { width: '96px' }),
        col<PersonalRun>(
          'startedAt',
          '时间',
          (r) => (
            <span className="text-sm text-muted-foreground" title={r.startedAt ?? r.createdAt}>
              {F.formatDateTime(r.startedAt ?? r.createdAt)}
            </span>
          ),
          { width: '110px' },
        ),
        col<PersonalRun>('actions', '去向', runAction, { locked: true, width: '96px' }),
      ]}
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
                agents.data ? '已保留上次加载的专家选项。' : '无法加载可筛选的专家，下拉仅显示「全部专家」。'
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
      leadingFilters={
        <>
          {!canOverview && daysSel}
          {canAgents &&
            sel(
              s.agent ?? '',
              [
                { value: '', label: '全部专家' },
                ...(agents.data?.items ?? []).map((a) => ({ value: a.id, label: a.name })),
              ],
              '按专家筛选',
              (v) => go({ agent: v || undefined, cursor: undefined }),
            )}
        </>
      }
      activeFilterCount={(s.status ? 1 : 0) + (s.trigger ? 1 : 0)}
      menuFilters={
        <>
          {sel(
            s.status ?? '',
            STATUSES,
            '按状态筛选',
            (v) => go({ status: (v || undefined) as RunStatus | undefined, cursor: undefined }),
            'w-full',
          )}
          {sel(
            s.trigger ?? '',
            TRIGGERS,
            '按来源筛选',
            (v) => go({ trigger: (v || undefined) as RunTrigger | undefined, cursor: undefined }),
            'w-full',
          )}
        </>
      }
      toolbarActions={
        cursor || next ? (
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
          </>
        ) : undefined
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
        subtitle: (r) => F.runTriggerLabel[r.trigger],
        badge: (r) => <RunStatusBadge status={r.status} />,
        actions: () => null,
        rows: (r) => [
          { label: '时间', value: F.formatDateTime(r.startedAt ?? r.createdAt), title: r.startedAt ?? r.createdAt },
          {
            label: '耗时 · 成本',
            value: `${F.formatDuration(r.latencyMs)} · ${F.formatCost(r.costUsd)}`,
            mono: true,
          },
          {
            label: 'Token',
            value: `${F.formatTokens(r.inputTokens)} / ${F.formatTokens(r.outputTokens)}`,
            mono: true,
          },
        ],
        footer: (r) => <div className="ml-auto">{runAction(r)}</div>,
      }}
    />
  );
}
