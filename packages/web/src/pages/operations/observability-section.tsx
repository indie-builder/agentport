import type { ProviderMetric, QueueSnapshot, SloStatus } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { Activity, CircleAlert, Clock, Coins, Gauge, ShieldAlert, Timer } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { ListStateBoundary, MappedStatusBadge } from '../../components/list-scaffold.js';
import { MetricCard, MetricGrid } from '../../components/metric-card.js';
import { PageSection } from '../../components/page.js';
import { EmptyState, ErrorState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { SegmentedToggle } from '../../components/view-toggle.js';
import { cn } from '../../lib/cn.js';
import { formatCost, formatDuration, formatPercent } from '../../lib/format.js';
import { useObservabilitySnapshot, useSloSettings } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { SloSettingsSheet } from './slo-settings-sheet.js';

export type ObservabilityWindowMinutes = 15 | 60 | 360 | 1440;
export type ObservabilityTab = 'slo' | 'queues' | 'providers';

export const OBSERVABILITY_WINDOW_OPTIONS = [
  { value: '15', label: '15 分钟' },
  { value: '60', label: '1 小时' },
  { value: '360', label: '6 小时' },
  { value: '1440', label: '24 小时' },
];

const SLO_STATUS_MAP = {
  none: { label: '无数据', tone: 'default' },
  ok: { label: '达标', tone: 'success' },
  bad: { label: '未达标', tone: 'danger' },
} as const;

const ENABLED_MAP = {
  on: { label: '启用', tone: 'success' },
  off: { label: '停用', tone: 'default' },
} as const;

const formatSloValue = (key: SloStatus['key'], value: number | null) =>
  value === null
    ? '无数据'
    : key === 'run_success' || key === 'provider_error_rate'
      ? formatPercent(value)
      : formatDuration(value);

const numCol = <T,>(
  id: string,
  header: string,
  width: string,
  get: (row: T) => number | null,
  cell?: (row: T) => ReactNode,
): DataColumn<T> => ({ id, header, numeric: true, width, sortValue: get, cell: cell ?? get });

const sloColumns: DataColumn<SloStatus>[] = [
  col.text('label', 'SLO', (i) => i.label, {
    locked: true,
    width: 'minmax(160px,1.4fr)',
    strong: true,
  }),
  numCol(
    'target',
    '目标',
    '100px',
    (i) => i.target,
    (i) => formatSloValue(i.key, i.target),
  ),
  numCol(
    'actual',
    '实际',
    '100px',
    (i) => (i.sampleSize === 0 ? null : i.actual),
    (i) => (i.sampleSize === 0 ? '无数据' : formatSloValue(i.key, i.actual)),
  ),
  numCol(
    'sampleSize',
    '样本量',
    '90px',
    (i) => i.sampleSize,
    (i) => <span className="text-muted-foreground">{i.sampleSize}</span>,
  ),
  col.status(
    'status',
    '状态',
    (i) => (i.sampleSize === 0 || i.ok === null ? 'none' : i.ok ? 'ok' : 'bad'),
    SLO_STATUS_MAP,
    {
      width: '96px',
      sortValue: (i) => (i.sampleSize === 0 || i.ok === null ? 1 : i.ok ? 2 : 0),
    },
  ),
];

const queueColumns: DataColumn<QueueSnapshot>[] = [
  col.mono('name', '队列', (q) => q.name, { locked: true, width: 'minmax(160px,1.4fr)' }),
  numCol('waiting', '等待', '70px', (q) => q.waiting),
  numCol('active', '处理中', '76px', (q) => q.active),
  numCol('completed', '完成', '70px', (q) => q.completed),
  numCol('failed', '失败', '70px', (q) => q.failed),
  numCol('delayed', '延迟', '70px', (q) => q.delayed),
  numCol(
    'oldestWaitingMs',
    '最老等待',
    '96px',
    (q) => q.oldestWaitingMs,
    (q) => formatDuration(q.oldestWaitingMs),
  ),
];

const providerColumns: DataColumn<ProviderMetric>[] = [
  {
    id: 'name',
    header: '供应商',
    locked: true,
    width: 'minmax(150px,1.2fr)',
    sortValue: (p) => p.name,
    cell: (p) => (
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="font-medium text-fg [overflow-wrap:anywhere]">{p.name}</span>
        <MappedStatusBadge value={p.enabled ? 'on' : 'off'} map={ENABLED_MAP} />
      </span>
    ),
  },
  numCol('priority', '优先级', '76px', (p) => p.priority),
  numCol('requests', '请求', '76px', (p) => p.requests),
  numCol(
    'errorRate',
    '错误率',
    '84px',
    (p) => p.errorRate,
    (p) =>
      p.requests === 0 ? (
        <span className="text-muted-foreground">无数据</span>
      ) : (
        formatPercent(p.errorRate)
      ),
  ),
  numCol(
    'cost',
    '成本',
    '88px',
    (p) => p.costUsd,
    (p) => formatCost(p.costUsd),
  ),
  col.text('lastError', '最近错误', (p) => p.lastError, {
    width: 'minmax(140px,1.4fr)',
    muted: true,
  }),
];

export interface ObservabilitySectionProps {
  windowMinutes: ObservabilityWindowMinutes;
  obsTab: ObservabilityTab;
  onWindowChange: (next: ObservabilityWindowMinutes) => void;
  onObsTabChange: (next: ObservabilityTab) => void;
  sloOpen: boolean;
  onSloOpenChange: (open: boolean) => void;
  canManage: boolean;
  sloButtonRef?: RefObject<HTMLButtonElement | null> | undefined;
}

export function ObservabilitySection({
  windowMinutes,
  obsTab,
  onObsTabChange,
  sloOpen,
  onSloOpenChange,
  canManage,
  sloButtonRef,
}: ObservabilitySectionProps) {
  const snapshot = useObservabilitySnapshot(windowMinutes);
  const slo = useSloSettings();
  const data = snapshot.data;
  const oldestQueueWait =
    data?.queues.reduce<number | null>(
      (max, q) =>
        q.oldestWaitingMs === null
          ? max
          : max === null
            ? q.oldestWaitingMs
            : Math.max(max, q.oldestWaitingMs),
      null,
    ) ?? null;

  const alertLinkClass = cn(
    buttonVariants({ variant: 'outline', size: 'sm' }),
    'min-w-0 text-muted-foreground hover:text-fg',
  );

  const alertItems = data
    ? [
        {
          to: '/security' as const,
          search: { tab: 'violations' as const },
          Icon: ShieldAlert,
          label: '未处理违规',
          count: data.alerts.openViolations,
          tone: 'text-danger',
        },
        {
          to: '/security' as const,
          search: { tab: 'approvals' as const },
          Icon: Clock,
          label: '待审批',
          count: data.alerts.pendingApprovals,
          tone: 'text-warning',
        },
        {
          to: '/notifications' as const,
          search: undefined,
          Icon: CircleAlert,
          label: '最近运维告警',
          count: data.alerts.recentOpsAlerts,
          tone: 'text-danger',
        },
      ]
    : [];

  return (
    <>
      <ListStateBoundary
        isLoading={snapshot.isPending}
        loadingRows={3}
        error={data ? undefined : snapshot.error}
        errorTitle="观测数据没有加载出来"
        refreshError={data && snapshot.isError ? snapshot.error : undefined}
        refreshErrorTitle="刷新失败，保留上次读数"
        onRetry={() => void snapshot.refetch()}
        isEmpty={!data}
      >
        {data ? (
          <>
            <MetricGrid columns={4}>
              <MetricCard
                label="运行成功率"
                value={data.runs.finished === 0 ? '无数据' : formatPercent(data.runs.successRate)}
                hint={
                  data.runs.finished === 0
                    ? null
                    : `${data.runs.succeeded} / ${data.runs.finished} 成功 · ${data.runs.failed} 失败`
                }
                icon={Activity}
              />
              <MetricCard
                label="P95 延迟"
                value={
                  data.runs.p95LatencyMs === null
                    ? '无数据'
                    : formatDuration(data.runs.p95LatencyMs)
                }
                hint={data.runs.total > 0 ? `${data.runs.total} 次运行` : null}
                icon={Timer}
              />
              <MetricCard
                label="队列最老等待"
                value={oldestQueueWait === null ? '无数据' : formatDuration(oldestQueueWait)}
                hint={data.queues.length > 0 ? `${data.queues.length} 个队列（实时）` : null}
                icon={Clock}
              />
              <MetricCard label="成本" value={formatCost(data.runs.costUsd)} icon={Coins} />
            </MetricGrid>

            <nav aria-label="告警摘要" className="flex flex-wrap items-center gap-2">
              {alertItems.map(({ to, search, Icon, label, count, tone }) => (
                <Link
                  key={label}
                  to={to}
                  {...(search ? { search } : {})}
                  className={alertLinkClass}
                >
                  <Icon aria-hidden="true" />
                  <span>{label}</span>
                  <span
                    className={cn(
                      'font-mono font-medium tabular-nums',
                      count > 0 ? tone : 'text-fg',
                    )}
                  >
                    {count}
                  </span>
                </Link>
              ))}
            </nav>

            <PageSection
              divided={false}
              title="指标明细"
              {...(obsTab === 'slo'
                ? { description: `评估窗口 ${data.sloWindowMinutes} 分钟` }
                : {})}
              actions={
                <SegmentedToggle
                  label="切换区段"
                  value={obsTab}
                  options={[
                    { value: 'slo', label: 'SLO' },
                    { value: 'queues', label: '队列' },
                    { value: 'providers', label: '供应商' },
                  ]}
                  onChange={onObsTabChange}
                />
              }
            >
              {obsTab === 'slo' ? (
                <>
                  {slo.isError ? (
                    <ErrorState
                      error={slo.error}
                      onRetry={() => void slo.refetch()}
                      title="SLO 设置没有加载出来"
                    />
                  ) : null}
                  {!data.sloEnabled ? (
                    <EmptyState
                      variant="idle"
                      scale="section"
                      icon={<Gauge className="size-5" aria-hidden="true" />}
                      title="SLO 告警已停用"
                      description="启用后将按窗口评估达标率并触发告警。"
                      action={
                        canManage && slo.data ? (
                          <Button variant="outline" size="sm" onClick={() => onSloOpenChange(true)}>
                            前往 SLO 设置
                          </Button>
                        ) : undefined
                      }
                    />
                  ) : data.slo.length === 0 ? (
                    <EmptyState
                      variant="idle"
                      scale="section"
                      icon={<Gauge className="size-5" aria-hidden="true" />}
                      title="当前窗口内没有样本读数"
                      description="窗口内没有样本时，SLO 会显示无数据而不是达标。"
                    />
                  ) : (
                    <DataTable
                      rows={data.slo}
                      columns={sloColumns}
                      rowKey={(i) => i.key}
                      label="SLO 状态"
                      storageKey="pace.observability.slo-columns"
                      hideRowCount
                    />
                  )}
                </>
              ) : obsTab === 'queues' ? (
                data.queues.length === 0 ? (
                  <EmptyState
                    variant="idle"
                    scale="section"
                    icon={<Clock className="size-5" aria-hidden="true" />}
                    title="当前没有活跃队列读数"
                  />
                ) : (
                  <DataTable
                    rows={data.queues}
                    columns={queueColumns}
                    rowKey={(q) => q.name}
                    label="队列"
                    storageKey="pace.observability.queue-columns"
                    hideRowCount
                  />
                )
              ) : data.providers.length === 0 ? (
                <EmptyState
                  variant="idle"
                  scale="section"
                  icon={<Coins className="size-5" aria-hidden="true" />}
                  title="窗口内没有供应商请求"
                />
              ) : (
                <DataTable
                  rows={data.providers}
                  columns={providerColumns}
                  rowKey={(p) => p.providerId}
                  label="供应商指标"
                  storageKey="pace.observability.provider-columns"
                  hideRowCount
                />
              )}
            </PageSection>
          </>
        ) : null}
      </ListStateBoundary>

      {sloOpen ? (
        <SloSettingsSheet
          onClosed={() => onSloOpenChange(false)}
          {...(sloButtonRef
            ? {
                finalFocus: () => (sloButtonRef.current?.isConnected ? sloButtonRef.current : null),
              }
            : {})}
        />
      ) : null}
    </>
  );
}
