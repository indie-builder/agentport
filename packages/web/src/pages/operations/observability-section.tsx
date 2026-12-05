import {
  type ProviderMetric,
  type QueueSnapshot,
  type SloSettings,
  type SloStatus,
  sloSettingsSchema,
} from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { Activity, CircleAlert, Clock, Coins, Gauge, ShieldAlert, Timer } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import { z } from 'zod';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { SwitchField } from '../../components/form-dialog.js';
import { MetricCard, MetricGrid } from '../../components/metric-card.js';
import { PageSection } from '../../components/page.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { defined } from '../../components/ui/part-class.js';
import { SegmentedToggle } from '../../components/view-toggle.js';
import { errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import * as F from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { idleEmpty, type NumSpec, RetryNote, SettingsNumDialog } from './_shared.js';

export type ObservabilityWindowMinutes = 15 | 60 | 360 | 1440;
export type ObservabilityTab = 'slo' | 'queues' | 'providers';
export const OBSERVABILITY_WINDOW_OPTIONS = [
  { value: '15', label: '15 分钟' },
  { value: '60', label: '1 小时' },
  { value: '360', label: '6 小时' },
  { value: '1440', label: '24 小时' },
];

const pct = z.number().min(0, '须在 0–100 之间').max(100, '须在 0–100 之间');
const schema = sloSettingsSchema.extend({ runSuccessTarget: pct, providerErrorRateTarget: pct });
const toPct = (r: number) => Number((r * 100).toFixed(2));
const fromPct = (p: number) => Number((p / 100).toFixed(4));
const fmtSlo = (k: SloStatus['key'], v: number | null) =>
  v === null
    ? '无数据'
    : k === 'run_success' || k === 'provider_error_rate'
      ? F.formatPercent(v)
      : F.formatDuration(v);
const act = (x: SloStatus) => (x.sampleSize ? x.actual : null);
const sloOrd = (x: SloStatus) => (!x.sampleSize || x.ok === null ? 1 : x.ok ? 2 : 0);
const txt = (v: ReactNode, cls = 'text-muted-foreground', title?: string) => (
  <span className={cls} title={title}>
    {v}
  </span>
);
const sloSt = (x: SloStatus) =>
  !x.sampleSize || x.ok === null ? (
    <StatusBadge>无数据</StatusBadge>
  ) : (
    <StatusBadge tone={x.ok ? 'success' : 'danger'}>{x.ok ? '达标' : '未达标'}</StatusBadge>
  );
const pName = (p: ProviderMetric) => (
  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
    {txt(p.name, 'font-medium text-fg [overflow-wrap:anywhere]')}
    <StatusBadge tone={p.enabled ? 'success' : 'default'}>
      {p.enabled ? '启用' : '停用'}
    </StatusBadge>
  </span>
);
const pErr = (p: ProviderMetric) =>
  p.lastError
    ? txt(p.lastError, 'text-xs text-danger [overflow-wrap:anywhere]', p.lastError)
    : txt('—');
const qName = (q: QueueSnapshot) =>
  txt(q.name, 'font-mono text-xs text-fg [overflow-wrap:anywhere]');

type Spec<T> = [
  string,
  string,
  string,
  ((r: T) => ReactNode) | null,
  ((r: T) => string | number | null) | keyof T | null,
  number?,
];
const cols = <T,>(specs: Spec<T>[]): DataColumn<T>[] =>
  specs.map(([id, header, width, cell, sv, f = 0]) => ({
    id,
    header,
    width,
    ...(cell ? { cell } : {}),
    ...(sv
      ? { sortValue: typeof sv === 'function' ? sv : (r: T) => r[sv] as string | number | null }
      : {}),
    ...(f & 1 ? { numeric: true } : {}),
    ...(f & 2 ? { locked: true } : {}),
  }));

const SLO_COLS = cols<SloStatus>([
  ['label', 'SLO', 'minmax(160px,1.4fr)', (x) => txt(x.label, 'font-medium text-fg'), 'label', 2],
  ['target', '目标', '100px', (x) => fmtSlo(x.key, x.target), 'target', 1],
  ['actual', '实际', '100px', (x) => fmtSlo(x.key, act(x)), act, 1],
  ['sampleSize', '样本量', '90px', (x) => txt(x.sampleSize), 'sampleSize', 1],
  ['status', '状态', '96px', sloSt, sloOrd],
]);
const QUEUE_COLS = cols<QueueSnapshot>([
  ['name', '队列', 'minmax(160px,1.4fr)', qName, 'name', 2],
  ['waiting', '等待', '70px', null, 'waiting', 1],
  ['active', '处理中', '76px', null, 'active', 1],
  ['completed', '完成', '70px', null, 'completed', 1],
  ['failed', '失败', '70px', null, 'failed', 1],
  ['delayed', '延迟', '70px', null, 'delayed', 1],
  [
    'oldestWaitingMs',
    '最老等待',
    '96px',
    (q) => F.formatDuration(q.oldestWaitingMs),
    'oldestWaitingMs',
    1,
  ],
]);
const PROVIDER_COLS = cols<ProviderMetric>([
  ['name', '供应商', 'minmax(150px,1.2fr)', pName, 'name', 2],
  ['priority', '优先级', '76px', null, 'priority', 1],
  ['requests', '请求', '76px', null, 'requests', 1],
  [
    'errorRate',
    '错误率',
    '84px',
    (p) => (p.requests ? F.formatPercent(p.errorRate) : txt('无数据')),
    'errorRate',
    1,
  ],
  ['cost', '成本', '88px', (p) => F.formatCost(p.costUsd), 'costUsd', 1],
  ['lastError', '最近错误', 'minmax(140px,1.4fr)', pErr, null],
]);

const LINK =
  'inline-flex min-w-0 items-center gap-2 rounded-item border border-line bg-surface px-3 py-1.5 text-sm text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const TABS = [
  { value: 'slo', label: 'SLO' },
  { value: 'queues', label: '队列' },
  { value: 'providers', label: '供应商' },
] as const;
const FIELDS: readonly NumSpec<SloSettings>[] = [
  ['windowMinutes', '统计窗口（分钟）', 1, 'numeric', '5–1440 分钟。'],
  ['runSuccessTarget', '成功率目标（%）', 0.5, 'decimal', '0–100%，例如 95。'],
  ['runP95LatencyMs', 'P95 目标（ms）', 1, 'numeric'],
  ['queueOldestWaitMs', '队列等待目标（ms）', 1, 'numeric'],
  ['providerErrorRateTarget', '供应商错误率目标（%）', 0.5, 'decimal', '0–100%，例如 5。'],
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

export function ObservabilitySection(p: ObservabilitySectionProps) {
  const snap = Q.useObservabilitySnapshot(p.windowMinutes);
  const slo = Q.useSloSettings();
  const update = Q.useUpdateSloSettings();
  const d = snap.data;
  const maxWait =
    d?.queues.reduce<number | null>(
      (m, q) =>
        q.oldestWaitingMs === null
          ? m
          : m === null
            ? q.oldestWaitingMs
            : Math.max(m, q.oldestWaitingMs),
      null,
    ) ?? null;
  const r = d?.runs;
  const okHint = r?.finished ? `${r.succeeded} / ${r.finished} 成功 · ${r.failed} 失败` : null;
  const metrics =
    d && r
      ? ([
          ['运行成功率', r.finished ? F.formatPercent(r.successRate) : '无数据', okHint, Activity],
          [
            'P95 延迟',
            r.p95LatencyMs === null ? '无数据' : F.formatDuration(r.p95LatencyMs),
            r.total ? `${r.total} 次运行` : null,
            Timer,
          ],
          [
            '队列最老等待',
            maxWait === null ? '无数据' : F.formatDuration(maxWait),
            d.queues.length ? `${d.queues.length} 个队列（实时）` : null,
            Clock,
          ],
          ['成本', F.formatCost(r.costUsd), null, Coins],
        ] as const)
      : [];
  const alerts = d
    ? ([
        [
          '/security',
          { tab: 'violations' as const },
          ShieldAlert,
          '未处理违规',
          d.alerts.openViolations,
          'text-danger',
        ],
        [
          '/security',
          { tab: 'approvals' as const },
          Clock,
          '待审批',
          d.alerts.pendingApprovals,
          'text-warning',
        ],
        [
          '/notifications',
          undefined,
          CircleAlert,
          '最近运维告警',
          d.alerts.recentOpsAlerts,
          'text-danger',
        ],
      ] as const)
    : [];
  const sloBtn =
    p.canManage && slo.data ? (
      <Button variant="outline" size="sm" onClick={() => p.onSloOpenChange(true)}>
        前往 SLO 设置
      </Button>
    ) : undefined;
  const ic = (Icon: typeof Gauge) => <Icon className="size-5" aria-hidden="true" />;
  const tabEl = !d ? null : p.obsTab === 'slo' ? (
    <>
      {slo.isError && (
        <ErrorState
          error={slo.error}
          onRetry={() => void slo.refetch()}
          title="SLO 设置没有加载出来"
        />
      )}
      {!d.sloEnabled ? (
        idleEmpty(ic(Gauge), 'SLO 告警已停用', '启用后将按窗口评估达标率并触发告警。', sloBtn)
      ) : !d.slo.length ? (
        idleEmpty(
          ic(Gauge),
          '当前窗口内没有样本读数',
          '窗口内没有样本时，SLO 会显示无数据而不是达标。',
        )
      ) : (
        <DataTable
          rows={d.slo}
          columns={SLO_COLS}
          rowKey={(x) => x.key}
          label="SLO 状态"
          storageKey="pace.observability.slo-columns"
          hideRowCount
        />
      )}
    </>
  ) : p.obsTab === 'queues' ? (
    d.queues.length ? (
      <DataTable
        rows={d.queues}
        columns={QUEUE_COLS}
        rowKey={(q) => q.name}
        label="队列"
        storageKey="pace.observability.queue-columns"
        hideRowCount
      />
    ) : (
      idleEmpty(ic(Clock), '当前没有活跃队列读数')
    )
  ) : d.providers.length ? (
    <DataTable
      rows={d.providers}
      columns={PROVIDER_COLS}
      rowKey={(x) => x.providerId}
      label="供应商指标"
      storageKey="pace.observability.provider-columns"
      hideRowCount
    />
  ) : (
    idleEmpty(ic(Coins), '窗口内没有供应商请求')
  );

  const toDefaults = (s: SloSettings): SloSettings => ({
    ...s,
    runSuccessTarget: toPct(s.runSuccessTarget),
    providerErrorRateTarget: toPct(s.providerErrorRateTarget),
  });
  return (
    <>
      {snap.isError && !d && (
        <ErrorState
          error={snap.error}
          onRetry={() => void snap.refetch()}
          title="观测数据没有加载出来"
        />
      )}
      {snap.isPending && <LoadingState rows={3} />}
      {snap.isError && d && (
        <RetryNote
          title="刷新失败，保留上次读数"
          desc={errorMessage(snap.error)}
          onRetry={snap.refetch}
        />
      )}
      {d && (
        <>
          <MetricGrid columns={4}>
            {metrics.map(([label, value, hint, icon]) => (
              <MetricCard key={label} label={label} value={value} hint={hint} icon={icon} />
            ))}
          </MetricGrid>
          <nav aria-label="告警摘要" className="flex flex-wrap items-center gap-2">
            {alerts.map(([to, search, Icon, label, count, tone]) => (
              <Link key={label} to={to} {...(search ? { search } : {})} className={LINK}>
                <Icon className="size-4 shrink-0" aria-hidden="true" />
                <span>{label}</span>
                <span
                  className={cn(
                    'font-mono text-sm font-medium tabular-nums',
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
            {...(p.obsTab === 'slo' ? { description: `评估窗口 ${d.sloWindowMinutes} 分钟` } : {})}
            actions={
              <SegmentedToggle
                label="切换区段"
                value={p.obsTab}
                options={TABS}
                onChange={p.onObsTabChange}
              />
            }
          >
            {tabEl}
          </PageSection>
        </>
      )}
      {p.sloOpen && (
        <SettingsNumDialog
          onClose={() => p.onSloOpenChange(false)}
          title="SLO 设置"
          desc="目标用于评估观测窗口；无样本时显示无数据。"
          query={slo}
          errorTitle="SLO 设置没有加载出来"
          schema={schema}
          toDefaults={toDefaults}
          draft="填写的 SLO 设置会丢失。"
          submitLabel="保存设置"
          pendingLabel="正在保存…"
          fields={FIELDS}
          stepper
          {...defined({ triggerRef: p.sloButtonRef })}
          before={(form, off) => (
            <SwitchField
              control={form.control}
              name="enabled"
              label="启用 SLO 告警"
              disabled={off}
              className="items-center gap-3"
            />
          )}
          onSubmit={async (v) => {
            await update.mutateAsync({
              ...v,
              runSuccessTarget: fromPct(v.runSuccessTarget),
              providerErrorRateTarget: fromPct(v.providerErrorRateTarget),
            });
            toastSuccess('SLO 设置已保存');
          }}
        />
      )}
    </>
  );
}
