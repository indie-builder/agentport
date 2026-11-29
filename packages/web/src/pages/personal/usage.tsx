import {
  type PersonalRun,
  type PersonalRunListQuery,
  runStatusSchema,
  runTriggerSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Activity, CircleCheck, CircleDollarSign, Cpu } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import type { z } from 'zod';
import type { DataColumn } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { EntityCard, DataView as ListDataView } from '../../components/list-scaffold.js';
import { MetricCard, MetricGrid } from '../../components/metric-card.js';
import {
  Page,
  PageBody,
  PageHeader,
  PageNote,
  PageSection,
  PageToolbar,
  PageTopbar,
} from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { api, type RunStatus } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { toCsv } from '../../lib/csv.js';
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatTokenCount,
  formatTokens,
  formatUtcDateTime,
  runStatusLabel,
  runTriggerLabel,
  shortId,
} from '../../lib/format.js';
import { agentsQuery, meQuery, usePersonalRuns, usePersonalUsage } from '../../lib/queries.js';
import { buildFilterChips, patchSearch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

type Trigger = z.infer<typeof runTriggerSchema>;

const STATUS_OPTIONS = [
  { value: '', label: '全部状态' },
  ...runStatusSchema.options.map((s) => ({ value: s, label: runStatusLabel[s] })),
];

const TRIGGER_OPTIONS = [
  { value: '', label: '全部来源' },
  ...runTriggerSchema.options.map((t) => ({ value: t, label: runTriggerLabel[t] })),
];

const runMetricRows = (run: PersonalRun) => [
  { label: '耗时', value: formatDuration(run.latencyMs) },
  { label: '成本', value: formatCost(run.costUsd) },
  {
    label: 'Token',
    value: `${formatTokens(run.inputTokens)} / ${formatTokens(run.outputTokens)}`,
  },
  { label: '运行 ID', value: shortId(run.id), mono: true, title: run.id },
];

export function PersonalUsagePage() {
  const me = useQuery(meQuery);
  const search = useSearch({ from: '/_shell/personal/usage' });
  const navigate = useNavigate({ from: '/personal/usage' });
  const location = useLocation();
  const canOverview = can(me.data, 'overview.read');
  const canRuns = can(me.data, 'runs.read');
  const canAgents = can(me.data, 'agents.read');
  const canReadMemory = can(me.data, 'personal_memory.read');
  const canReadConversations = can(me.data, 'conversations.read');
  const days = search.days ?? 30;
  const cursor = search.cursor ?? null;
  const view: ListView = search.view ?? 'cards';
  const usage = usePersonalUsage(days, canOverview);
  const agents = useQuery({ ...agentsQuery, enabled: canAgents });
  const [exporting, setExporting] = useState(false);

  const runQuery: PersonalRunListQuery = {
    days,
    limit: 50,
    ...(search.agent ? { agentId: search.agent } : {}),
    ...(search.status ? { status: search.status } : {}),
    ...(search.trigger ? { trigger: search.trigger } : {}),
    ...(cursor ? { cursor } : {}),
  };
  const runs = usePersonalRuns(runQuery, canRuns);

  const updateSearch = (patch: Partial<typeof search>) =>
    void navigate({ to: '/personal/usage', search: (cur) => patchSearch(cur, patch) });

  const agentOptions = [
    { value: '', label: '全部专家' },
    ...(agents.data?.items ?? []).map((a) => ({ value: a.id, label: a.name })),
  ];

  const activeFilters = buildFilterChips([
    search.agent && {
      key: 'agent',
      label: '专家',
      value: agents.data?.items.find((a) => a.id === search.agent)?.name ?? search.agent,
      onRemove: () => updateSearch({ agent: undefined, cursor: undefined }),
    },
    search.status && {
      key: 'status',
      label: '状态',
      value: runStatusLabel[search.status],
      onRemove: () => updateSearch({ status: undefined, cursor: undefined }),
    },
    search.trigger && {
      key: 'trigger',
      label: '来源',
      value: runTriggerLabel[search.trigger],
      onRemove: () => updateSearch({ trigger: undefined, cursor: undefined }),
    },
  ]);

  const daysControl = (
    <FilterSelect
      value={String(days)}
      onValueChange={(next) =>
        updateSearch({ days: Number(next) as 7 | 30 | 90, cursor: undefined })
      }
      options={[
        { value: '7', label: '最近 7 天' },
        { value: '30', label: '最近 30 天' },
        { value: '90', label: '最近 90 天' },
      ]}
      label="统计窗口"
      className="w-36"
    />
  );

  const exportCsv = async () => {
    setExporting(true);
    try {
      const result = await api.personalExportRuns({
        days,
        ...(search.agent ? { agentId: search.agent } : {}),
        ...(search.status ? { status: search.status } : {}),
        ...(search.trigger ? { trigger: search.trigger } : {}),
      });
      const csv = toCsv(
        ['专家', '来源', '状态', '时间', '耗时ms', '成本USD', '输入Token', '输出Token', '运行ID'],
        result.items.map((r) => [
          r.agentName || '已删除的专家',
          runTriggerLabel[r.trigger],
          runStatusLabel[r.status],
          formatDateTime(r.startedAt || r.createdAt),
          r.latencyMs ?? '',
          r.costUsd ?? '',
          r.inputTokens,
          r.outputTokens,
          r.id,
        ]),
      );
      downloadBlob(
        new Blob([csv], { type: 'text/csv;charset=utf-8' }),
        `personal-usage-${days}d.csv`,
      );
      if (result.truncated) toastSuccess('已导出前 5000 条，请缩小时间范围或加筛选');
    } catch (error) {
      toastError(error);
    } finally {
      setExporting(false);
    }
  };

  const actionLinkClass = buttonVariants({ variant: 'link', size: 'sm' });
  const runAction = (run: PersonalRun): ReactNode => {
    const name = run.agentName ?? shortId(run.id);
    if (run.trigger === 'review' && canReadMemory) {
      return (
        <Link
          to="/personal/reviews"
          search={{ run: run.id }}
          data-variant="link"
          data-size="sm"
          aria-label={`审核提案 ${name}`}
          className={actionLinkClass}
        >
          审核提案
        </Link>
      );
    }
    if (run.trigger === 'chat' && run.conversationId && canReadConversations) {
      return (
        <Link
          to="/chat"
          search={{ agent: run.agentId, conversation: run.conversationId }}
          data-variant="link"
          data-size="sm"
          aria-label={`回到对话 ${name}`}
          className={actionLinkClass}
        >
          回到对话
        </Link>
      );
    }
    return (
      <Link
        to="/runs/$runId"
        params={{ runId: run.id }}
        search={{ backTo: location.href }}
        data-variant="link"
        data-size="sm"
        aria-label={`查看运行 ${name}`}
        className={actionLinkClass}
      >
        查看运行
      </Link>
    );
  };

  const columns: DataColumn<PersonalRun>[] = [
    col.text('agent', '专家', (r) => r.agentName, {
      width: 'minmax(150px,1fr)',
      fallback: '已删除的专家',
      sortable: false,
    }),
    col.text('trigger', '来源', (r) => runTriggerLabel[r.trigger], {
      width: '88px',
      muted: true,
      sortable: false,
    }),
    {
      id: 'status',
      header: '状态',
      width: '96px',
      cell: (r) => <RunStatusBadge status={r.status} />,
    },
    col.date('startedAt', '时间', (r) => r.startedAt ?? r.createdAt, {
      width: '110px',
      sortable: false,
    }),
    col.actions((r) => runAction(r), { header: '去向', width: '96px', align: 'end' }),
  ];

  const summary = usage.data;
  const items = runs.data?.items ?? [];

  return (
    <Page>
      <PageTopbar>
        <PageHeader title="使用记录" />
      </PageTopbar>

      <PageBody>
        {canOverview ? (
          <PageSection
            title="使用汇总"
            description={
              summary
                ? `${formatUtcDateTime(summary.since)} – ${formatUtcDateTime(summary.until)}（UTC，按运行创建时间）`
                : `最近 ${days} 天（UTC，按运行创建时间）`
            }
            actions={daysControl}
            className="gap-3"
            divided={false}
          >
            {usage.isPending ? <LoadingState rows={2} /> : null}
            {usage.isError ? (
              <ErrorState error={usage.error} onRetry={() => void usage.refetch()} />
            ) : null}
            {summary ? (
              <MetricGrid>
                <MetricCard label="运行总数" icon={Activity} value={summary.runCount} />
                <MetricCard
                  label="成功率"
                  icon={CircleCheck}
                  value={
                    summary.runCount === 0
                      ? '—'
                      : `${Math.round((summary.succeeded / summary.runCount) * 100)}%`
                  }
                />
                <MetricCard
                  label="已记录成本"
                  icon={CircleDollarSign}
                  value={summary.costUsd === null ? '未记录' : formatCost(summary.costUsd)}
                  hint={
                    summary.runCount > 0 && summary.costMissingRuns > 0
                      ? `${summary.costRecordedRuns} 次已记录 · ${summary.costMissingRuns} 次未记录`
                      : undefined
                  }
                />
                <MetricCard
                  label="Token"
                  icon={Cpu}
                  value={
                    <span className="flex flex-col">
                      <span>{`输入 ${formatTokenCount(summary.inputTokens)}`}</span>
                      <span>{`输出 ${formatTokenCount(summary.outputTokens)}`}</span>
                    </span>
                  }
                />
              </MetricGrid>
            ) : null}
          </PageSection>
        ) : null}

        {canRuns ? (
          <PageSection className="gap-2" divided={canOverview}>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <h2 className="text-base font-medium text-fg">运行</h2>
              {!canOverview || cursor || runs.data?.nextCursor ? (
                <div className="flex flex-wrap items-center gap-2">
                  {canOverview ? null : daysControl}
                  {cursor ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => updateSearch({ cursor: undefined })}
                    >
                      回到最新
                    </Button>
                  ) : null}
                  {runs.data?.nextCursor ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => updateSearch({ cursor: runs.data?.nextCursor ?? undefined })}
                    >
                      下一页
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>

            <PageToolbar>
              {canAgents ? (
                <FilterSelect
                  value={search.agent ?? ''}
                  onValueChange={(next) =>
                    updateSearch({ agent: next || undefined, cursor: undefined })
                  }
                  options={agentOptions}
                  label="按专家筛选"
                  className="w-full sm:w-36"
                />
              ) : null}
              <FilterSelect
                value={search.status ?? ''}
                onValueChange={(next) =>
                  updateSearch({
                    status: (next || undefined) as RunStatus | undefined,
                    cursor: undefined,
                  })
                }
                options={STATUS_OPTIONS}
                label="按状态筛选"
                className="w-full sm:w-36"
              />
              <FilterSelect
                value={search.trigger ?? ''}
                onValueChange={(next) =>
                  updateSearch({
                    trigger: (next || undefined) as Trigger | undefined,
                    cursor: undefined,
                  })
                }
                options={TRIGGER_OPTIONS}
                label="按来源筛选"
                className="w-full sm:w-36"
              />
              <Button
                type="button"
                variant="outline"
                aria-pressed={search.status === 'failed'}
                onClick={() =>
                  updateSearch({
                    status: search.status === 'failed' ? undefined : 'failed',
                    cursor: undefined,
                  })
                }
              >
                {search.status === 'failed' ? '清除失败筛选' : '只看失败'}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={exporting}
                aria-busy={exporting}
                onClick={() => void exportCsv()}
              >
                导出 CSV
              </Button>
              <div className="ml-auto">
                <ViewToggle value={view} onChange={(next) => updateSearch({ view: next })} />
              </div>
            </PageToolbar>

            {canAgents && agents.isError ? (
              <PageNote
                tone="danger"
                title={agents.data !== undefined ? '专家筛选项刷新失败' : '专家筛选项加载失败'}
                description={
                  agents.data !== undefined
                    ? '已保留上次加载的专家选项。'
                    : '无法加载可筛选的专家，下拉仅显示「全部专家」。'
                }
                action={
                  <Button variant="outline" size="sm" onClick={() => void agents.refetch()}>
                    重试
                  </Button>
                }
              />
            ) : null}

            <ListDataView
              view={view}
              items={items}
              itemKey={(r) => r.id}
              label={view === 'cards' ? '运行用量列表' : '我的运行'}
              columns={columns}
              renderExpanded={(run) => <RecordRows rows={runMetricRows(run)} />}
              isLoading={runs.isPending}
              loadingRows={3}
              error={runs.data === undefined ? runs.error : undefined}
              refreshError={runs.data !== undefined && runs.isError ? runs.error : undefined}
              refreshErrorTitle="刷新失败，已保留加载的内容"
              onRetry={() => void runs.refetch()}
              isFiltered={activeFilters.length > 0}
              activeFilters={activeFilters}
              onClearFilters={() =>
                updateSearch({
                  agent: undefined,
                  trigger: undefined,
                  status: undefined,
                  cursor: undefined,
                })
              }
              empty={{
                specimen: 'runs',
                title: '当前时间窗口还没有运行记录',
                description: '与专家发起对话或运行任务后，每次执行的耗时与成本会汇总在这里。',
                action: (
                  <Link to="/chat" className={buttonVariants({ size: 'sm' })}>
                    新建对话
                  </Link>
                ),
              }}
              filteredEmpty={{ title: '没有匹配的运行记录' }}
              renderCard={(run) => (
                <EntityCard
                  title={run.agentName ?? '已删除的专家'}
                  action={<RunStatusBadge status={run.status} />}
                  footer={runAction(run)}
                >
                  <RecordRows
                    rows={[
                      { label: '来源', value: runTriggerLabel[run.trigger] },
                      {
                        label: '时间',
                        value: formatDateTime(run.startedAt ?? run.createdAt),
                        title: run.startedAt ?? run.createdAt,
                      },
                      ...runMetricRows(run),
                    ]}
                  />
                </EntityCard>
              )}
            />
          </PageSection>
        ) : null}
      </PageBody>
    </Page>
  );
}
