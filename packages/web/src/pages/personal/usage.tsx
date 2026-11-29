import type { runTriggerSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Activity, CircleCheck, CircleDollarSign, Cpu } from 'lucide-react';
import type { z } from 'zod';
import { FilterSelect } from '../../components/filter-select.js';
import { MetricCard, MetricGrid } from '../../components/metric-card.js';
import { Page, PageBody, PageHeader, PageSection, PageTopbar } from '../../components/page.js';
import { type EmptyFilterChip, ErrorState, LoadingState } from '../../components/states.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import type { RunStatus } from '../../lib/api.js';
import {
  formatCost,
  formatTokenCount,
  formatUtcDateTime,
  runStatusLabel,
  runTriggerLabel,
} from '../../lib/format.js';
import { agentsQuery, meQuery, usePersonalUsage } from '../../lib/queries.js';
import { UsageRunsSection } from './usage-runs.js';

type Trigger = z.infer<typeof runTriggerSchema>;

export function PersonalUsagePage() {
  const me = useQuery(meQuery);
  const search = useSearch({ from: '/_shell/personal/usage' });
  const navigate = useNavigate({ from: '/personal/usage' });
  const canOverview = can(me.data, 'overview.read');
  const canRuns = can(me.data, 'runs.read');
  const canAgents = can(me.data, 'agents.read');
  const canReadMemory = can(me.data, 'personal_memory.read');
  const canReadConversations = can(me.data, 'conversations.read');
  const days = search.days ?? 30;
  const cursor = search.cursor ?? null;
  const view = search.view ?? 'cards';
  const usage = usePersonalUsage(days, canOverview);
  const agents = useQuery({ ...agentsQuery, enabled: canAgents });

  const patchSearch = (patch: {
    days?: number;
    agent?: string | undefined;
    status?: RunStatus | undefined;
    trigger?: Trigger | undefined;
    cursor?: string | undefined;
    view?: ListView | undefined;
  }): void => {
    void navigate({ to: '/personal/usage', search: (current) => ({ ...current, ...patch }) });
  };

  const agentOptions = [
    { value: '', label: '全部专家' },
    ...(agents.data?.items ?? []).map((a) => ({ value: a.id, label: a.name })),
  ];

  const activeFilters: EmptyFilterChip[] = [
    ...(search.agent
      ? [
          {
            key: 'agent',
            label: '专家',
            value: agents.data?.items.find((a) => a.id === search.agent)?.name ?? search.agent,
            onRemove: () => patchSearch({ agent: undefined, cursor: undefined }),
          },
        ]
      : []),
    ...(search.status
      ? [
          {
            key: 'status',
            label: '状态',
            value: runStatusLabel[search.status],
            onRemove: () => patchSearch({ status: undefined, cursor: undefined }),
          },
        ]
      : []),
    ...(search.trigger
      ? [
          {
            key: 'trigger',
            label: '来源',
            value: runTriggerLabel[search.trigger],
            onRemove: () => patchSearch({ trigger: undefined, cursor: undefined }),
          },
        ]
      : []),
  ];

  const daysControl = (
    <FilterSelect
      value={String(days)}
      onValueChange={(next) => patchSearch({ days: Number(next), cursor: undefined })}
      options={[
        { value: '7', label: '最近 7 天' },
        { value: '30', label: '最近 30 天' },
        { value: '90', label: '最近 90 天' },
      ]}
      label="统计窗口"
      className="w-36"
    />
  );

  const summary = usage.data;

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
          <UsageRunsSection
            days={days}
            cursor={cursor}
            view={view}
            canOverview={canOverview}
            canAgents={canAgents}
            canReadMemory={canReadMemory}
            canReadConversations={canReadConversations}
            agentOptions={agentOptions}
            agentsError={agents.isError}
            hasAgentsData={agents.data !== undefined}
            onRefetchAgents={() => void agents.refetch()}
            search={search}
            activeFilters={activeFilters}
            daysControl={daysControl}
            patchSearch={patchSearch}
          />
        ) : null}
      </PageBody>
    </Page>
  );
}
