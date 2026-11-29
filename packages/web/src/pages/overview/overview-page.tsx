import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  Activity,
  Bot,
  Download,
  ListChecks,
  RefreshCw,
  Server,
  Settings2,
  Sparkles,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { AttentionPanel } from '../../components/attention-panel.js';
import { DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { MetricCard, MetricGrid } from '../../components/metric-card.js';
import {
  Page,
  PageBody,
  PageHeader,
  PageSection,
  PageToolbar,
  PageTopbar,
} from '../../components/page.js';
import { EmptyState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { can } from '../../lib/access.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { formatCost, formatTokens } from '../../lib/format.js';
import {
  healthLiveQuery,
  healthMetricsQuery,
  healthReadyQuery,
  meQuery,
  useOverview,
} from '../../lib/queries.js';
import { HealthSection } from '../operations/health-section.js';
import {
  OBSERVABILITY_WINDOW_OPTIONS,
  ObservabilitySection,
  type ObservabilityTab,
  type ObservabilityWindowMinutes,
} from '../operations/observability-section.js';
import { RetentionSheet } from '../operations/retention-sheet.js';
import { buildAgentColumns, HealthLine, RunTrendCard, toUsageCsv } from './overview-cards.js';

const SECTIONS = [
  { value: 'overview', label: '总览' },
  { value: 'observability', label: 'SLO 与队列' },
  { value: 'health', label: '系统健康' },
] as const;

type OperationsSection = (typeof SECTIONS)[number]['value'];

export function OverviewPage() {
  const navigate = useNavigate({ from: '/operations' });
  const queryClient = useQueryClient();
  const search = useSearch({ from: '/_shell/operations' });
  const section: OperationsSection = search.section ?? 'overview';
  const obsTab: ObservabilityTab = search.obsTab ?? 'slo';
  const windowMinutes: ObservabilityWindowMinutes = search.windowMinutes ?? 60;
  const me = useQuery(meQuery);
  const canReadOverview = can(me.data, 'overview.read');
  const canReadServers = can(me.data, 'servers.read');
  const canReadRuns = can(me.data, 'runs.read');
  const canReadAgents = can(me.data, 'agents.read');
  const canManage = can(me.data, 'operations.manage');
  const agentColumns = useMemo(() => buildAgentColumns(canReadAgents), [canReadAgents]);
  const overview = useOverview(section === 'overview' && canReadOverview);
  const data = canReadOverview ? (overview.data ?? null) : null;

  const [retentionOpen, setRetentionOpen] = useState(false);
  const retentionButtonRef = useRef<HTMLButtonElement>(null);
  const [sloOpen, setSloOpen] = useState(false);
  const sloButtonRef = useRef<HTMLButtonElement>(null);
  const [smokeOpen, setSmokeOpen] = useState(false);
  const [smokeRunTrigger, setSmokeRunTrigger] = useState(0);
  const smokeButtonRef = useRef<HTMLButtonElement>(null);

  const healthFetchingCount = useIsFetching({
    predicate: (q) => {
      const k = q.queryKey[0];
      return k === 'health-live' || k === 'health-ready' || k === 'health-metrics';
    },
  });
  const healthFetching = healthFetchingCount > 0;

  const error = canReadOverview && overview.isError ? overview.error : null;
  const loading = canReadOverview && overview.isPending && !error;
  const empty =
    canReadOverview &&
    !loading &&
    !error &&
    data !== null &&
    data.counts.servers === 0 &&
    data.counts.agents === 0 &&
    data.counts.runs === 0 &&
    data.counts.running === 0 &&
    data.agents.length === 0;

  const days = data?.window.days ?? 7;
  const headerDescription =
    section === 'overview'
      ? data && !empty
        ? `最近 ${days} 天`
        : undefined
      : section === 'health'
        ? '运行指标每 10 秒自动刷新'
        : undefined;

  const exportUsageCsv = (): void => {
    if (!data || data.agents.length === 0) return;
    downloadBlob(
      new Blob([toUsageCsv(data.agents)], { type: 'text/csv;charset=utf-8' }),
      `overview-usage-${days}d.csv`,
    );
  };

  const handleWindowChange = (next: ObservabilityWindowMinutes) =>
    void navigate({
      to: '/operations',
      search: (prev) => ({ ...prev, windowMinutes: next }),
      replace: true,
    });
  const handleObsTabChange = (next: ObservabilityTab) =>
    void navigate({
      to: '/operations',
      search: (prev) => ({ ...prev, obsTab: next }),
      replace: true,
    });

  const headerActions =
    section === 'overview' ? (
      <Button ref={retentionButtonRef} variant="outline" onClick={() => setRetentionOpen(true)}>
        数据保留
      </Button>
    ) : section === 'observability' ? (
      <>
        <FilterSelect
          value={String(windowMinutes)}
          onValueChange={(next) => handleWindowChange(Number(next) as ObservabilityWindowMinutes)}
          options={OBSERVABILITY_WINDOW_OPTIONS}
          label="看板统计窗口"
          className="w-28"
        />
        {canManage ? (
          <Button ref={sloButtonRef} onClick={() => setSloOpen(true)}>
            <Settings2 data-icon="inline-start" aria-hidden="true" /> SLO 设置
          </Button>
        ) : null}
      </>
    ) : (
      <>
        <Button
          ref={smokeButtonRef}
          variant="outline"
          onClick={() => {
            setSmokeOpen(true);
            setSmokeRunTrigger((c) => c + 1);
          }}
        >
          <ListChecks data-icon="inline-start" aria-hidden="true" /> 运行冒烟检查
        </Button>
        <Button
          variant="outline"
          disabled={healthFetching}
          onClick={() => {
            void queryClient.refetchQueries({ queryKey: healthLiveQuery.queryKey });
            void queryClient.refetchQueries({ queryKey: healthReadyQuery.queryKey });
            void queryClient.refetchQueries({ queryKey: healthMetricsQuery.queryKey });
          }}
        >
          <RefreshCw
            data-icon="inline-start"
            className={healthFetching ? 'animate-spin' : undefined}
            aria-hidden="true"
          />
          {healthFetching ? '刷新中…' : '刷新'}
        </Button>
      </>
    );

  return (
    <Page>
      <Tabs
        value={section}
        onValueChange={(next) => {
          if (next === section || !SECTIONS.some((i) => i.value === next)) return;
          void navigate({
            to: '/operations',
            search: (p) => ({ ...p, section: next as OperationsSection }),
            replace: true,
          });
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <PageTopbar>
          <PageHeader
            title="概况"
            {...(headerDescription ? { description: headerDescription } : {})}
            actions={headerActions}
          />
          <PageToolbar>
            <TabsList variant="line" aria-label="概况分区">
              {SECTIONS.map((item) => (
                <TabsTrigger key={item.value} value={item.value}>
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </PageToolbar>
        </PageTopbar>

        <PageBody className="pt-2">
          <TabsContent value={section} className="flex min-w-0 flex-col gap-6">
            {section === 'overview' ? (
              <>
                {canReadOverview ? (
                  <ListStateBoundary
                    isLoading={loading}
                    loadingRows={3}
                    error={error && !data ? error : undefined}
                    refreshError={error && data ? error : undefined}
                    refreshErrorTitle="刷新失败，已保留加载的内容"
                    onRetry={() => void overview.refetch()}
                    isEmpty={empty}
                    empty={{
                      scale: 'page',
                      specimen: 'runs',
                      title: '还没有运行数据',
                      description: '创建专家并发起对话后，这里会展示 7 日运行趋势与汇总指标。',
                      action: canReadAgents ? (
                        <Link to="/agents" className={buttonVariants()}>
                          前往找专家
                        </Link>
                      ) : canReadServers ? (
                        <Link to="/servers" className={buttonVariants()}>
                          接入连接器
                        </Link>
                      ) : (
                        <Link to="/chat" className={buttonVariants()}>
                          开始对话
                        </Link>
                      ),
                      secondaryAction:
                        canReadAgents || canReadServers ? (
                          <Link to="/chat" className={buttonVariants({ variant: 'outline' })}>
                            开始对话
                          </Link>
                        ) : undefined,
                    }}
                  >
                    {data ? (
                      <>
                        <HealthLine />
                        <MetricGrid columns={4}>
                          <MetricCard
                            label="运行次数"
                            value={data.counts.runs}
                            hint={data.counts.failed > 0 ? `${data.counts.failed} 次失败` : null}
                            icon={Activity}
                          />
                          <MetricCard
                            label="运行成本"
                            value={formatCost(data.counts.costUsd)}
                            hint={
                              data.counts.tokens === 0
                                ? null
                                : `${formatTokens(data.counts.tokens)} tokens`
                            }
                            icon={Sparkles}
                          />
                          <MetricCard label="专家" value={data.counts.agents} icon={Bot} />
                          <MetricCard label="连接器" value={data.counts.servers} icon={Server} />
                        </MetricGrid>

                        <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                          <RunTrendCard days={days} enabled={canReadOverview} />
                          <AttentionPanel layout="card" canOpenRuns={canReadRuns} />
                        </div>

                        <PageSection
                          title="专家运行"
                          divided={false}
                          className="overflow-x-clip"
                          actions={
                            data.agents.length > 0 || canReadAgents ? (
                              <>
                                {data.agents.length > 0 ? (
                                  <Button variant="outline" size="sm" onClick={exportUsageCsv}>
                                    <Download data-icon="inline-start" aria-hidden="true" /> 导出
                                    CSV
                                  </Button>
                                ) : null}
                                {canReadAgents ? (
                                  <Link
                                    to="/agents"
                                    data-variant="ghost"
                                    data-size="sm"
                                    className={buttonVariants({ variant: 'ghost', size: 'sm' })}
                                  >
                                    管理专家
                                  </Link>
                                ) : null}
                              </>
                            ) : null
                          }
                        >
                          {data.agents.length > 0 ? (
                            <DataTable
                              rows={data.agents}
                              columns={agentColumns}
                              rowKey={(row) => row.agentId}
                              label="专家指标"
                              storageKey="pace.overview.agent-columns"
                              className="max-h-96 overflow-y-auto"
                              hideRowCount
                            />
                          ) : (
                            <EmptyState
                              variant="idle"
                              scale="inline"
                              icon={<Bot className="size-4" aria-hidden="true" />}
                              title="创建专家后统计活跃表现"
                              action={
                                canReadAgents ? (
                                  <Link
                                    to="/agents"
                                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                                  >
                                    去创建
                                  </Link>
                                ) : undefined
                              }
                            />
                          )}
                        </PageSection>
                      </>
                    ) : null}
                  </ListStateBoundary>
                ) : (
                  <>
                    <HealthLine />
                    <AttentionPanel layout="card" canOpenRuns={canReadRuns} />
                  </>
                )}

                <RetentionSheet
                  open={retentionOpen}
                  onOpenChange={setRetentionOpen}
                  canManage={canManage}
                  finalFocus={() =>
                    retentionButtonRef.current?.isConnected ? retentionButtonRef.current : null
                  }
                />
              </>
            ) : null}

            {section === 'observability' ? (
              <ObservabilitySection
                windowMinutes={windowMinutes}
                obsTab={obsTab}
                onWindowChange={handleWindowChange}
                onObsTabChange={handleObsTabChange}
                sloOpen={sloOpen}
                onSloOpenChange={setSloOpen}
                canManage={canManage}
                sloButtonRef={sloButtonRef}
              />
            ) : null}

            {section === 'health' ? (
              <HealthSection
                smokeOpen={smokeOpen}
                onSmokeOpenChange={setSmokeOpen}
                smokeRunTrigger={smokeRunTrigger}
                smokeButtonRef={smokeButtonRef}
              />
            ) : null}
          </TabsContent>
        </PageBody>
      </Tabs>
    </Page>
  );
}
