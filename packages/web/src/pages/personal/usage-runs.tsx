import type { PersonalRun, PersonalRunListQuery } from '@agentport/shared';
import { runStatusSchema, runTriggerSchema } from '@agentport/shared';
import { Link, useLocation } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { PageNote, PageSection, PageToolbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import type { EmptyFilterChip } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../../components/ui/card.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { api, type RunStatus } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { toCsv } from '../../lib/csv.js';
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatTokens,
  runStatusLabel,
  runTriggerLabel,
  shortId,
} from '../../lib/format.js';
import { usePersonalRuns } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

const triggers = runTriggerSchema.options;
type Trigger = (typeof triggers)[number];
const STATUS_OPTIONS = [
  { value: '', label: '全部状态' },
  ...runStatusSchema.options.map((s) => ({ value: s, label: runStatusLabel[s] })),
];
const TRIGGER_OPTIONS = [
  { value: '', label: '全部来源' },
  ...triggers.map((t) => ({ value: t, label: runTriggerLabel[t] })),
];

function runMetricRows(run: PersonalRun) {
  return [
    { label: '耗时', value: formatDuration(run.latencyMs) },
    { label: '成本', value: formatCost(run.costUsd) },
    {
      label: 'Token',
      value: `${formatTokens(run.inputTokens)} / ${formatTokens(run.outputTokens)}`,
    },
    { label: '运行 ID', value: shortId(run.id), mono: true, title: run.id },
  ];
}

function runDestination(
  run: PersonalRun,
  opts: { canReadMemory: boolean; canReadConversations: boolean },
): 'review' | 'chat' | 'detail' {
  if (run.trigger === 'review' && opts.canReadMemory) return 'review';
  if (run.trigger === 'chat' && run.conversationId && opts.canReadConversations) return 'chat';
  return 'detail';
}

export function UsageRunsSection({
  days,
  cursor,
  view,
  canOverview,
  canAgents,
  canReadMemory,
  canReadConversations,
  agentOptions,
  agentsError,
  hasAgentsData,
  onRefetchAgents,
  search,
  activeFilters,
  daysControl,
  patchSearch,
}: {
  days: number;
  cursor: string | null;
  view: ListView;
  canOverview: boolean;
  canAgents: boolean;
  canReadMemory: boolean;
  canReadConversations: boolean;
  agentOptions: { value: string; label: string }[];
  agentsError: boolean;
  hasAgentsData: boolean;
  onRefetchAgents: () => void;
  search: {
    agent?: string | undefined;
    status?: RunStatus | undefined;
    trigger?: Trigger | undefined;
  };
  activeFilters: EmptyFilterChip[];
  daysControl: ReactNode;
  patchSearch: (patch: {
    days?: number;
    agent?: string | undefined;
    status?: RunStatus | undefined;
    trigger?: Trigger | undefined;
    cursor?: string | undefined;
    view?: ListView | undefined;
  }) => void;
}) {
  const location = useLocation();
  const query: PersonalRunListQuery = {
    days,
    limit: 50,
    ...(search.agent ? { agentId: search.agent } : {}),
    ...(search.status ? { status: search.status } : {}),
    ...(search.trigger ? { trigger: search.trigger } : {}),
    ...(cursor ? { cursor } : {}),
  };
  const runs = usePersonalRuns(query, true);
  const [exporting, setExporting] = useState(false);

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
    const dest = runDestination(run, { canReadMemory, canReadConversations });
    const name = run.agentName ?? shortId(run.id);
    if (dest === 'review') {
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
    if (dest === 'chat' && run.conversationId) {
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

  const items = runs.data?.items ?? [];

  return (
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
                onClick={() => patchSearch({ cursor: undefined })}
              >
                回到最新
              </Button>
            ) : null}
            {runs.data?.nextCursor ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => patchSearch({ cursor: runs.data?.nextCursor ?? undefined })}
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
            onValueChange={(next) => patchSearch({ agent: next || undefined, cursor: undefined })}
            options={agentOptions}
            label="按专家筛选"
            className="w-full sm:w-36"
          />
        ) : null}
        <FilterSelect
          value={search.status ?? ''}
          onValueChange={(next) =>
            patchSearch({ status: (next || undefined) as RunStatus | undefined, cursor: undefined })
          }
          options={STATUS_OPTIONS}
          label="按状态筛选"
          className="w-full sm:w-36"
        />
        <FilterSelect
          value={search.trigger ?? ''}
          onValueChange={(next) =>
            patchSearch({ trigger: (next || undefined) as Trigger | undefined, cursor: undefined })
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
            patchSearch({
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
          <ViewToggle value={view} onChange={(next) => patchSearch({ view: next })} />
        </div>
      </PageToolbar>

      {canAgents && agentsError ? (
        <PageNote
          tone="danger"
          title={hasAgentsData ? '专家筛选项刷新失败' : '专家筛选项加载失败'}
          description={
            hasAgentsData
              ? '已保留上次加载的专家选项。'
              : '无法加载可筛选的专家，下拉仅显示「全部专家」。'
          }
          action={
            <Button variant="outline" size="sm" onClick={onRefetchAgents}>
              重试
            </Button>
          }
        />
      ) : null}

      <ListStateBoundary
        isLoading={runs.isPending}
        loadingRows={3}
        loadingLayout={view === 'cards' ? 'cards' : 'rows'}
        error={runs.data === undefined ? runs.error : undefined}
        refreshError={runs.data !== undefined && runs.isError ? runs.error : undefined}
        refreshErrorTitle="刷新失败，已保留加载的内容"
        onRetry={() => void runs.refetch()}
        isEmpty={items.length === 0}
        isFiltered={activeFilters.length > 0}
        activeFilters={activeFilters}
        onClearFilters={() =>
          patchSearch({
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
      >
        {view === 'cards' ? (
          <ul
            aria-label="运行用量列表"
            className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 p-0 pt-2"
          >
            {items.map((run) => (
              <li key={run.id} className="min-w-0">
                <Card size="sm" className="h-full">
                  <CardHeader>
                    <CardTitle className="min-w-0 truncate" title={run.agentName ?? '已删除的专家'}>
                      {run.agentName ?? '已删除的专家'}
                    </CardTitle>
                    <CardAction>
                      <RunStatusBadge status={run.status} />
                    </CardAction>
                  </CardHeader>
                  <CardContent className="flex flex-1 flex-col gap-3">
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
                  </CardContent>
                  <CardFooter className="justify-end">{runAction(run)}</CardFooter>
                </Card>
              </li>
            ))}
          </ul>
        ) : (
          <DataTable
            rows={items}
            columns={columns}
            rowKey={(r) => r.id}
            label="我的运行"
            renderExpanded={(run) => <RecordRows rows={runMetricRows(run)} />}
          />
        )}
      </ListStateBoundary>
    </PageSection>
  );
}
