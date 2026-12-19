import type { Agent, AgentSummary, MemoryHealth, PermissionId } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { createRovingFocus, definePrimitive, selects } from '@ui-sdk/core';
import { Button as PrimitiveButton } from '@ui-sdk/react/button';
import { createParts } from '@ui-sdk/react/primitive';
import { createTooltipController } from '@ui-sdk/react/tooltip';
import { ChevronRight, CircleAlert } from 'lucide-react';
import { type CSSProperties, type ReactNode, useState } from 'react';

import { errorMessage } from '../../lib/api.js';
import type { AgentInstruction, AgentSection, AgentTab, MemoryView } from '../../lib/detail-tabs.js';
import * as F from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { PageSection } from '../page.js';
import { RecordRows } from '../record-rows.js';
import { RunStatusBadge } from '../run/run-status-badge.js';
import { LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button, buttonVariants } from '../ui/button.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.js';
import { Meter, MeterIndicator, MeterTrack } from '../ui/meter.js';
import { Skeleton } from '../ui/skeleton.js';
import * as T from '../ui/table.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';
import { SegmentedToggle } from '../view-toggle.js';

type OverviewTarget = {
  tab?: AgentTab | undefined;
  usageDays?: 7 | 30 | 90 | undefined;
  instruction?: AgentInstruction | undefined;
  section?: AgentSection | undefined;
  view?: MemoryView | undefined;
};
type DailyPoint = { day: string; runs: number; cost: number };

const BUDGET_STATE = {
  unlimited: { label: '不限', tone: 'default' },
  ok: { label: '正常', tone: 'success' },
  alert: { label: '接近上限', tone: 'warn' },
  exceeded: { label: '已超上限', tone: 'danger' },
} as const;
const HEALTH_META: Record<MemoryHealth['level'], { label: string; tone: 'success' | 'warn' | 'danger' }> = {
  ok: { label: '正常', tone: 'success' },
  warn: { label: '注意', tone: 'warn' },
  danger: { label: '告警', tone: 'danger' },
};
const DAY_OPTS = [7, 30, 90].map((n) => ({ value: String(n), label: `近 ${n} 天` }));
const LINK_CLS =
  '-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-item px-2 py-2.5 text-left transition-colors duration-150 ease-out-soft hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const dailyChart = definePrimitive({
  name: 'daily-chart',
  state: () => ({ focused: null as string | null }),
  api: (ctx) => ({ roving: createRovingFocus(ctx, { slot: 'bar', key: 'focused', orientation: () => 'horizontal' }) }),
  slots: (slot) => ({
    root: slot({ role: 'group' }),
    bar: slot<{ value: string }>({
      role: 'img',
      focus: 'roving',
      props: { value: 'string' },
      selects: selects({ focused: ({ key }) => [key, null] }),
      attrs: (state, part) => ({ tabindex: part.api.roving.tabIndex(state, part) }),
      on: { keydown: (e, { el, api }) => el && api.roving.keydown(e, el) },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
  }),
});
const { Root: DailyChart, Bar: DailyChartBar } = createParts(dailyChart, { root: 'div', bar: 'div' });

function fillDailyGaps(daily: DailyPoint[]) {
  const [first, last] = [daily[0], daily.at(-1)];
  if (!first || !last) return [];
  const [start, end] = [Date.parse(`${first.day}T00:00:00Z`), Date.parse(`${last.day}T00:00:00Z`)];
  const map = new Map(daily.map((d) => [d.day, d]));
  return Array.from({ length: (end - start) / 86_400_000 + 1 }, (_, i) => {
    const day = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
    return map.get(day) ?? { day, runs: 0, cost: 0 };
  });
}

const SkeletonRow = ({ label }: { label: string }) => (
  <div className="flex items-center gap-3 py-2.5" role="status" aria-label={`${label}加载中`}>
    <span className="w-20 shrink-0 text-sm text-fg">{label}</span>
    <Skeleton className="h-4 w-40" />
  </div>
);

const FailedRow = ({ label, error, onRetry }: { label: string; error: unknown; onRetry: () => void }) => (
  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2.5 text-sm">
    <CircleAlert className="size-3.5 shrink-0 text-danger" aria-hidden="true" />
    <span className="text-danger">{label}没有加载出来</span>
    <span className="min-w-0 break-words text-muted-foreground">{errorMessage(error)}</span>
    <Button variant="link" size="xs" onClick={onRetry}>
      重试
    </Button>
  </div>
);

const SimpleTable = ({ headers, rows }: { headers: string[]; rows: Array<{ key: string; cells: ReactNode[] }> }) => (
  <T.Table>
    <T.TableHeader>
      <T.TableRow hover="none">
        {headers.map((h) => (
          <T.TableHead key={h}>{h}</T.TableHead>
        ))}
      </T.TableRow>
    </T.TableHeader>
    <T.TableBody>
      {rows.map((r) => (
        <T.TableRow key={r.key} hover="none">
          {r.cells.map((c, i) => (
            <T.TableCell key={headers[i]}>{c}</T.TableCell>
          ))}
        </T.TableRow>
      ))}
    </T.TableBody>
  </T.Table>
);

export function AgentOverview(p: {
  agentId: string;
  agent: Pick<AgentSummary, 'description' | 'enabled'> & { updatedAt?: string | undefined };
  config: Agent | null;
  permissions: readonly PermissionId[];
  canReadKnowledge?: boolean;
  canReadGovernance?: boolean;
  canManageGovernance?: boolean;
  canViewRuns: boolean;
  usageDays?: number | undefined;
  onNavigate: (next: OverviewTarget) => void;
}) {
  const { agentId, agent, config, permissions, canReadKnowledge = false, canViewRuns, onNavigate } = p;
  const allow = (id: PermissionId) => permissions.includes(id);
  const [canCfg, canMem, canRules, canStyles] = (
    ['agents.config.read', 'agents.memory.read', 'agents.rules.read', 'agents.styles.read'] as const
  ).map(allow) as [boolean, boolean, boolean, boolean];
  const hasRead = canCfg || canMem || canRules || canStyles || allow('agents.files.read');
  const knowledge = Q.useKnowledgeBases(canCfg && canReadKnowledge);
  const memory = useQuery({ ...Q.agentMemoryOverviewQuery(agentId), enabled: canMem });
  const rules = useQuery({ ...Q.agentRulesQuery(agentId), enabled: canRules });
  const styles = useQuery({ ...Q.agentOutputStylesQuery(agentId), enabled: canStyles });
  const [tooltip] = useState(() => createTooltipController<DailyPoint>());
  const propDays = p.usageDays === 7 || p.usageDays === 30 || p.usageDays === 90 ? p.usageDays : undefined;
  const [days, setDays] = useState<7 | 30 | 90>(propDays ?? 30);
  const [prevPropDays, setPrevPropDays] = useState(propDays);
  if (propDays !== prevPropDays) {
    setPrevPropDays(propDays);
    if (propDays !== undefined) setDays(propDays);
  }

  const stats = useQuery({ ...Q.agentStatsQuery(agentId, days), enabled: canViewRuns });
  const budget = Q.useAgentBudget(canCfg ? agentId : null);
  const runs = Q.useRuns({ agentId, limit: 5 }, canViewRuns);
  const daily = fillDailyGaps(stats.data?.daily ?? []);
  const maxDailyRuns = Math.max(1, ...daily.map((d) => d.runs));
  const recentRuns = runs.data?.pages.flatMap((pg) => pg.items) ?? [];

  const kbIds = new Set((knowledge.data ?? []).map((b) => b.serverId));
  const kbBound = config ? config.serverIds.filter((id) => kbIds.has(id)).length : 0;
  const connectors = config ? (canReadKnowledge ? config.serverIds.length - kbBound : config.serverIds.length) : 0;
  const capRows = (
    config
      ? [
          ...(config.model ? ([['模型', config.model]] as [string, string][]) : []),
          ['推理强度', config.effort ?? '默认'] as [string, string],
          ...(connectors > 0 ? ([['连接器', `${connectors} 个`]] as [string, string][]) : []),
          ...(canReadKnowledge && kbBound > 0 ? ([['知识库', `${kbBound} 个`]] as [string, string][]) : []),
          ...(config.skillIds.length > 0 ? ([['技能', `${config.skillIds.length} 个`]] as [string, string][]) : []),
          ...(config.subAgentIds.length > 0
            ? ([['子智能体', `${config.subAgentIds.length} 个`]] as [string, string][])
            : []),
          ...(config.pluginBindings.length > 0
            ? ([['插件', `${config.pluginBindings.length} 个`]] as [string, string][])
            : []),
        ]
      : []
  ).map(([label, value]) => ({ label, value, mono: true }));

  const memHealth = memory.data?.health;
  const memLevel = memHealth?.some((i) => i.level === 'danger')
    ? 'danger'
    : memHealth?.some((i) => i.level === 'warn')
      ? 'warn'
      : memHealth?.length
        ? 'ok'
        : null;
  type KRow = {
    label: string;
    q: { isPending: boolean; data: unknown; error: unknown; refetch: () => Promise<unknown> };
    detail: string;
    badge?: ReactNode;
    target: OverviewTarget;
  };
  const knowledgeRows: KRow[] = [
    ...(canMem
      ? [
          {
            label: '专家记忆',
            q: memory,
            detail: memory.data
              ? `${memory.data.topics.count} 个主题 · 索引 ${memory.data.index.lines} / ${memory.data.index.maxLines} 行`
              : '',
            badge: memLevel ? (
              <StatusBadge tone={HEALTH_META[memLevel].tone}>{HEALTH_META[memLevel].label}</StatusBadge>
            ) : null,
            target: { tab: 'memory', view: 'overview' } as OverviewTarget,
          },
        ]
      : []),
    ...(canRules
      ? [
          {
            label: '项目规则',
            q: rules,
            detail: `${rules.data?.length ?? 0} 条`,
            target: { tab: 'instructions', instruction: 'rules' } as OverviewTarget,
          },
        ]
      : []),
    ...(canStyles
      ? [
          {
            label: '输出风格',
            q: styles,
            detail: `${styles.data?.length ?? 0} 个 · 已启用 ${styles.data?.filter((s) => s.isSelected).length ?? 0} 个`,
            target: { tab: 'instructions', instruction: 'styles' } as OverviewTarget,
          },
        ]
      : []),
  ];

  const budgetState = budget.data ? BUDGET_STATE[budget.data.state] : null;

  return (
    <div className="flex min-w-0 flex-col gap-5 cds-card-surface rounded-card bg-surface px-6 py-5">
      <PageSection
        divided={false}
        title="用途"
        actions={
          canCfg ? (
            <Button variant="outline" size="sm" onClick={() => onNavigate({ tab: 'config', section: 'identity' })}>
              编辑配置
            </Button>
          ) : null
        }
      >
        <div className="flex flex-col gap-3">
          {agent.description.trim() ? (
            <p className="max-w-[70ch] whitespace-pre-wrap break-words text-sm text-fg">{agent.description}</p>
          ) : (
            <span className="text-sm text-muted-foreground">尚未填写介绍</span>
          )}
          <dl className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
            <div className="flex items-center gap-1.5">
              <dt className="text-muted-foreground">状态</dt>
              <dd>
                <StatusBadge tone={agent.enabled ? 'success' : 'default'}>
                  {agent.enabled ? '已启用' : '已停用'}
                </StatusBadge>
              </dd>
            </div>
            {agent.updatedAt && (
              <div className="flex items-center gap-1.5">
                <dt className="text-muted-foreground">更新于</dt>
                <dd className="text-fg">
                  <time dateTime={agent.updatedAt}>{F.formatDateTime(agent.updatedAt)}</time>
                </dd>
              </div>
            )}
          </dl>
          {!hasRead && (
            <p className="text-sm text-muted-foreground">
              当前账户只能使用这个专家，查看或修改配置需要对应的维护权限。
            </p>
          )}
        </div>
      </PageSection>

      {canCfg && (
        <PageSection
          title="本月预算"
          actions={
            p.canReadGovernance ? (
              <Link
                to="/governance"
                search={{ tab: 'budgets' }}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                {p.canManageGovernance ? '管理预算' : '查看预算'}
              </Link>
            ) : null
          }
        >
          {budget.isPending ? (
            <SkeletonRow label="本月预算" />
          ) : budget.isError ? (
            <FailedRow label="本月预算" error={budget.error} onRetry={() => void budget.refetch()} />
          ) : budget.data ? (
            budget.data.budgetLimitId === null || budget.data.limitUsd === null ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                {budgetState && <StatusBadge tone={budgetState.tone}>{budgetState.label}</StatusBadge>}
                <span className="text-fg">本月已花费 {F.formatCost(budget.data.spentUsd)}</span>
              </div>
            ) : (
              <div className="flex min-w-0 flex-col gap-2">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  {budgetState && <StatusBadge tone={budgetState.tone}>{budgetState.label}</StatusBadge>}
                  <span className="text-fg">本月已花费 {F.formatCost(budget.data.spentUsd)}</span>
                  <span className="text-muted-foreground">/ 上限 {F.formatCost(budget.data.limitUsd)}</span>
                  {budget.data.alertRatio !== null && (
                    <span className="text-muted-foreground">告警阈值 {Math.round(budget.data.alertRatio * 100)}%</span>
                  )}
                </div>
                <Meter
                  value={budget.data.state === 'exceeded' ? 100 : Math.min(100, (budget.data.ratio ?? 0) * 100)}
                  min={0}
                  max={100}
                  aria-label="本月预算使用比例"
                >
                  <MeterTrack>
                    <MeterIndicator tone={budget.data.state === 'exceeded' ? 'danger' : 'default'} />
                  </MeterTrack>
                </Meter>
              </div>
            )
          ) : null}
        </PageSection>
      )}

      {capRows.length > 0 && (
        <PageSection title="能力">
          <div className="flex flex-col gap-3">
            <RecordRows rows={capRows} />
            <div className="flex justify-end">
              <Button variant="outline" size="sm" onClick={() => onNavigate({ tab: 'config', section: 'capability' })}>
                管理能力
              </Button>
            </div>
          </div>
        </PageSection>
      )}

      {knowledgeRows.length > 0 && (
        <PageSection title="知识状态">
          <ul className="divide-y divide-line border-y">
            {knowledgeRows.map(({ label, q, detail, badge, target }) => (
              <li key={label}>
                {q.isPending ? (
                  <SkeletonRow label={label} />
                ) : q.data === undefined ? (
                  <FailedRow label={label} error={q.error} onRetry={() => void q.refetch()} />
                ) : (
                  <PrimitiveButton type="button" onClick={() => onNavigate(target)} className={LINK_CLS}>
                    <span className="w-20 shrink-0 text-sm text-fg">{label}</span>
                    <span className="min-w-0 flex-1 break-words text-sm tabular-nums text-muted-foreground">
                      {detail}
                    </span>
                    {badge}
                    <ChevronRight className="size-4 shrink-0 text-subtle" aria-hidden="true" />
                  </PrimitiveButton>
                )}
              </li>
            ))}
          </ul>
        </PageSection>
      )}

      {canViewRuns && (
        <>
          <PageSection
            title="用量趋势"
            actions={
              <SegmentedToggle
                label="用量统计窗口"
                value={String(days)}
                options={DAY_OPTS}
                onChange={(next) => {
                  const w = Number(next) as 7 | 30 | 90;
                  setDays(w);
                  onNavigate({ usageDays: w });
                }}
              />
            }
          >
            {stats.isPending ? (
              <LoadingState rows={3} />
            ) : stats.isError ? (
              <FailedRow label="用量趋势" error={stats.error} onRetry={() => void stats.refetch()} />
            ) : stats.data ? (
              stats.data.runCount === 0 ? (
                <p className="text-sm text-muted-foreground">近 {days} 天没有运行记录。</p>
              ) : (
                <div className="flex min-w-0 flex-col gap-4">
                  <dl className="grid grid-cols-[repeat(auto-fit,minmax(120px,1fr))] gap-4">
                    {[
                      ['运行数', stats.data.runCount.toLocaleString()],
                      ['错误率', F.formatPercent(stats.data.errorRate)],
                      ['累计成本', F.formatCost(stats.data.totalCost)],
                      ['累计 Token', F.formatTokens(stats.data.totalTokens)],
                      ['P50 延迟', F.formatDuration(stats.data.latencyP50)],
                      ['P99 延迟', F.formatDuration(stats.data.latencyP99)],
                    ].map(([l, v]) => (
                      <div key={l} className="flex flex-col gap-1">
                        <dt className="text-xs text-muted-foreground">{l}</dt>
                        <dd className="text-base font-medium text-fg">{v}</dd>
                      </div>
                    ))}
                  </dl>
                  {daily.length > 0 && (
                    <div className="flex min-w-0 flex-col gap-3">
                      <h3 className="text-sm font-medium text-fg">每日运行量</h3>
                      <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
                        <div
                          className="flex h-28 flex-col justify-between text-xs tabular-nums text-muted-foreground"
                          aria-hidden="true"
                        >
                          <span>{maxDailyRuns}</span>
                          <span>0</span>
                        </div>
                        <DailyChart
                          aria-label="每日运行量"
                          className="flex h-28 min-w-0 items-end gap-0.5 border-b border-line"
                        >
                          {daily.map((day) => (
                            <TooltipTrigger
                              key={day.day}
                              controller={tooltip}
                              payload={day}
                              render={<DailyChartBar value={day.day} />}
                              aria-label={`${day.day}：${day.runs} 次运行，成本 ${F.formatCost(day.cost)}`}
                              className="group flex h-full min-w-0 flex-1 items-end justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <div
                                className="h-(--bar-h) w-full max-w-6 rounded-t-sm bg-chart-runs group-hover:opacity-80 group-focus-visible:opacity-80 forced-colors:bg-[CanvasText]"
                                style={{ '--bar-h': `${(day.runs / maxDailyRuns) * 100}%` } as CSSProperties}
                              />
                            </TooltipTrigger>
                          ))}
                        </DailyChart>
                        <Tooltip controller={tooltip}>
                          <TooltipContent<DailyPoint>>
                            {(s) =>
                              s.payload
                                ? `${s.payload.day} · ${s.payload.runs} 次运行 · ${F.formatCost(s.payload.cost)}`
                                : null
                            }
                          </TooltipContent>
                        </Tooltip>
                        <div aria-hidden="true" />
                        <div className="flex justify-between text-xs text-muted-foreground" aria-hidden="true">
                          <span>{daily[0]?.day.slice(5)}</span>
                          <span>{daily.at(-1)?.day.slice(5)}</span>
                        </div>
                      </div>
                      <Collapsible>
                        <CollapsibleTrigger className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
                          查看每日数据
                        </CollapsibleTrigger>
                        <CollapsibleContent className="pt-2">
                          <SimpleTable
                            headers={['日期', '运行数', '成本']}
                            rows={daily.map((d) => ({ key: d.day, cells: [d.day, d.runs, F.formatCost(d.cost)] }))}
                          />
                        </CollapsibleContent>
                      </Collapsible>
                    </div>
                  )}
                </div>
              )
            ) : null}
          </PageSection>

          <PageSection title="最近运行">
            {runs.isPending ? (
              <LoadingState rows={3} />
            ) : runs.data === undefined ? (
              <FailedRow label="最近运行" error={runs.error} onRetry={() => void runs.refetch()} />
            ) : recentRuns.length === 0 ? (
              <p className="text-sm text-muted-foreground">这个专家还没有运行记录。</p>
            ) : (
              <>
                <SimpleTable
                  headers={['时间', '触发方式', '状态']}
                  rows={recentRuns.map((r) => ({
                    key: r.id,
                    cells: [
                      <span
                        key="t"
                        className="text-muted-foreground"
                        title={r.startedAt ? F.formatDateTime(r.startedAt) : undefined}
                      >
                        {F.formatDateTime(r.startedAt)}
                      </span>,
                      <span key="tr" className="text-muted-foreground">
                        {r.trigger ? F.runTriggerLabel[r.trigger] : '—'}
                      </span>,
                      <RunStatusBadge key="s" status={r.status} />,
                    ],
                  }))}
                />
                <div className="flex justify-end">
                  <Link
                    to="/runs"
                    search={{ agent: agentId }}
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  >
                    查看全部运行
                  </Link>
                </div>
              </>
            )}
          </PageSection>
        </>
      )}
    </div>
  );
}
