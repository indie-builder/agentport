import type { Agent, AgentSummary, MemoryHealth, PermissionId } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Button as PrimitiveButton } from '@ui-sdk/react/button';
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import type {
  AgentInstruction,
  AgentSection,
  AgentTab,
  MemoryView,
} from '../../lib/detail-tabs.js';
import { formatCost, formatDateTime } from '../../lib/format.js';
import {
  agentMemoryOverviewQuery,
  agentOutputStylesQuery,
  agentRulesQuery,
  useAgentBudget,
  useKnowledgeBases,
} from '../../lib/queries.js';
import { MappedStatusBadge, type StatusMapEntry } from '../list-scaffold.js';
import { HEALTH_LABEL, HEALTH_TONE } from '../memory/health-status.js';
import { PageSection } from '../page.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Meter, MeterIndicator, MeterTrack } from '../ui/meter.js';
import { Skeleton } from '../ui/skeleton.js';
import { AgentUsageSection, OverviewFailedRow } from './agent-usage-section.js';

type OverviewSummary = Pick<AgentSummary, 'description' | 'enabled'> & {
  updatedAt?: string | undefined;
};

export type AgentOverviewTarget = {
  tab?: AgentTab | undefined;
  usageDays?: 7 | 30 | 90 | undefined;
  instruction?: AgentInstruction | undefined;
  section?: AgentSection | undefined;
  view?: MemoryView | undefined;
};

const BUDGET_STATE_MAP = {
  unlimited: { label: '不限', tone: 'default' },
  ok: { label: '正常', tone: 'success' },
  alert: { label: '接近上限', tone: 'warn' },
  exceeded: { label: '已超上限', tone: 'danger' },
} as const satisfies Record<string, StatusMapEntry>;

function worstHealth(items: readonly MemoryHealth[]): MemoryHealth['level'] | null {
  if (items.some((item) => item.level === 'danger')) return 'danger';
  if (items.some((item) => item.level === 'warn')) return 'warn';
  return items.length > 0 ? 'ok' : null;
}

function PendingRow({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 py-2.5" role="status" aria-label={`${label}加载中`}>
      <span className="w-20 shrink-0 text-sm text-fg">{label}</span>
      <Skeleton className="h-4 w-40" />
    </div>
  );
}

function LinkRow({
  label,
  detail,
  badge,
  onOpen,
}: {
  label: string;
  detail: string;
  badge?: ReactNode;
  onOpen: () => void;
}) {
  return (
    <PrimitiveButton
      type="button"
      onClick={onOpen}
      className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-item px-2 py-2.5 text-left transition-colors duration-150 ease-out-soft hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="w-20 shrink-0 text-sm text-fg">{label}</span>
      <span className="min-w-0 flex-1 break-words text-sm tabular-nums text-muted-foreground">
        {detail}
      </span>
      {badge}
      <ChevronRight className="shrink-0 text-subtle" aria-hidden="true" />
    </PrimitiveButton>
  );
}

export function AgentOverview({
  agentId,
  agent,
  config,
  permissions,
  canReadKnowledge = false,
  canViewRuns,
  usageDays,
  onNavigate,
}: {
  agentId: string;
  agent: OverviewSummary;
  config: Agent | null;
  permissions: readonly PermissionId[];
  canReadKnowledge?: boolean;
  canViewRuns: boolean;
  usageDays?: number | undefined;
  onNavigate: (next: AgentOverviewTarget) => void;
}) {
  const allow = (permission: PermissionId): boolean => permissions.includes(permission);
  const canReadConfig = allow('agents.config.read');
  const canReadMemory = allow('agents.memory.read');
  const canReadRules = allow('agents.rules.read');
  const canReadStyles = allow('agents.styles.read');
  const hasReadGrant =
    canReadConfig || canReadMemory || canReadRules || canReadStyles || allow('agents.files.read');

  const knowledge = useKnowledgeBases(canReadConfig && canReadKnowledge);
  const memory = useQuery({ ...agentMemoryOverviewQuery(agentId), enabled: canReadMemory });
  const rules = useQuery({ ...agentRulesQuery(agentId), enabled: canReadRules });
  const styles = useQuery({ ...agentOutputStylesQuery(agentId), enabled: canReadStyles });
  const budget = useAgentBudget(canReadConfig ? agentId : null);

  const knowledgeServerIds = new Set((knowledge.data ?? []).map((base) => base.serverId));
  const knowledgeBound = config
    ? config.serverIds.filter((id) => knowledgeServerIds.has(id)).length
    : 0;
  const connectors = config
    ? canReadKnowledge
      ? config.serverIds.length - knowledgeBound
      : config.serverIds.length
    : 0;

  const capabilityRows = config
    ? [
        ...(config.model ? [{ label: '模型', value: config.model }] : []),
        { label: '推理强度', value: config.effort ?? '默认' },
        ...(connectors > 0 ? [{ label: '连接器', value: `${connectors} 个` }] : []),
        ...(canReadKnowledge && knowledgeBound > 0
          ? [{ label: '知识库', value: `${knowledgeBound} 个` }]
          : []),
        ...(config.skillIds.length > 0
          ? [{ label: '技能', value: `${config.skillIds.length} 个` }]
          : []),
        ...(config.subAgentIds.length > 0
          ? [{ label: '子智能体', value: `${config.subAgentIds.length} 个` }]
          : []),
        ...(config.pluginBindings.length > 0
          ? [{ label: '插件', value: `${config.pluginBindings.length} 个` }]
          : []),
      ]
    : [];

  const knowledgeItems = [
    canReadMemory && {
      key: 'memory',
      label: '专家记忆',
      query: memory,
      detail: memory.data
        ? `${memory.data.topics.count} 个主题 · 索引 ${memory.data.index.lines} / ${memory.data.index.maxLines} 行`
        : '',
      badge: (() => {
        const level = memory.data ? worstHealth(memory.data.health) : null;
        return level ? (
          <StatusBadge tone={HEALTH_TONE[level]}>{HEALTH_LABEL[level]}</StatusBadge>
        ) : null;
      })(),
      onOpen: () => onNavigate({ tab: 'memory', view: 'overview' }),
    },
    canReadRules && {
      key: 'rules',
      label: '项目规则',
      query: rules,
      detail: rules.data ? `${rules.data.length} 条` : '',
      onOpen: () => onNavigate({ tab: 'instructions', instruction: 'rules' }),
    },
    canReadStyles && {
      key: 'styles',
      label: '输出风格',
      query: styles,
      detail: styles.data
        ? `${styles.data.length} 个 · 已启用 ${styles.data.filter((s) => s.isSelected).length} 个`
        : '',
      onOpen: () => onNavigate({ tab: 'instructions', instruction: 'styles' }),
    },
  ].filter((item): item is Exclude<typeof item, false> => Boolean(item));

  return (
    <div className="flex min-w-0 flex-col gap-5 cds-card-surface rounded-card bg-surface px-6 py-5">
      <PageSection
        divided={false}
        title="用途"
        actions={
          canReadConfig ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onNavigate({ tab: 'config', section: 'identity' })}
            >
              编辑配置
            </Button>
          ) : null
        }
      >
        <div className="flex flex-col gap-3">
          {agent.description.trim() ? (
            <p className="max-w-[70ch] whitespace-pre-wrap break-words text-sm text-fg">
              {agent.description}
            </p>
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
            {agent.updatedAt ? (
              <div className="flex items-center gap-1.5">
                <dt className="text-muted-foreground">更新于</dt>
                <dd className="text-fg">
                  <time dateTime={agent.updatedAt}>{formatDateTime(agent.updatedAt)}</time>
                </dd>
              </div>
            ) : null}
          </dl>
          {hasReadGrant ? null : (
            <p className="text-sm text-muted-foreground">
              当前账户只能使用这个专家，查看或修改配置需要对应的维护权限。
            </p>
          )}
        </div>
      </PageSection>

      {canReadConfig ? (
        <PageSection title="本月预算">
          {budget.isPending ? <PendingRow label="本月预算" /> : null}
          {budget.isError ? (
            <OverviewFailedRow
              label="本月预算"
              error={budget.error}
              onRetry={() => void budget.refetch()}
            />
          ) : null}
          {budget.data ? (
            budget.data.monthlyBudgetUsd === null ? (
              <p className="text-sm text-muted-foreground">未设置预算，本月不限。</p>
            ) : (
              <div className="flex min-w-0 flex-col gap-2">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  <MappedStatusBadge value={budget.data.state} map={BUDGET_STATE_MAP} />
                  <span className="text-fg">本月已花费 {formatCost(budget.data.spentUsd)}</span>
                  <span className="text-muted-foreground">
                    / 上限 {formatCost(budget.data.monthlyBudgetUsd)}
                  </span>
                  <span className="text-muted-foreground">
                    告警阈值 {Math.round(budget.data.budgetAlertRatio * 100)}%
                  </span>
                </div>
                <Meter
                  value={Math.min(100, (budget.data.ratio ?? 0) * 100)}
                  min={0}
                  max={100}
                  aria-label="本月预算使用比例"
                >
                  <MeterTrack>
                    <MeterIndicator
                      tone={budget.data.state === 'exceeded' ? 'danger' : 'default'}
                    />
                  </MeterTrack>
                </Meter>
              </div>
            )
          ) : null}
        </PageSection>
      ) : null}

      {capabilityRows.length > 0 ? (
        <PageSection title="能力">
          <div className="flex flex-col gap-3">
            <dl className="grid grid-cols-[96px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-sm">
              {capabilityRows.map((row) => (
                <div key={row.label} className="contents">
                  <dt className="text-muted-foreground">{row.label}</dt>
                  <dd className="min-w-0 break-words font-mono text-xs tabular-nums text-fg [overflow-wrap:anywhere]">
                    {row.value}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="flex justify-end">
              <Button
                variant="outline"
                size="sm"
                onClick={() => onNavigate({ tab: 'config', section: 'capability' })}
              >
                管理能力
              </Button>
            </div>
          </div>
        </PageSection>
      ) : null}

      {knowledgeItems.length > 0 ? (
        <PageSection title="知识状态">
          <ul className="divide-y divide-line border-y">
            {knowledgeItems.map((item) => (
              <li key={item.key}>
                {item.query.isPending ? (
                  <PendingRow label={item.label} />
                ) : item.query.data === undefined ? (
                  <OverviewFailedRow
                    label={item.label}
                    error={item.query.error}
                    onRetry={() => void item.query.refetch()}
                  />
                ) : (
                  <LinkRow
                    label={item.label}
                    detail={item.detail}
                    badge={item.badge}
                    onOpen={item.onOpen}
                  />
                )}
              </li>
            ))}
          </ul>
        </PageSection>
      ) : null}

      {canViewRuns ? (
        <AgentUsageSection
          agentId={agentId}
          usageDays={usageDays}
          onUsageDaysChange={(days) => onNavigate({ usageDays: days })}
        />
      ) : null}
    </div>
  );
}
