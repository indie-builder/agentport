import type { ModelProviderFailoverState } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw, ShieldAlert } from 'lucide-react';

import { formatPercent, formatRelative } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../ui/card.js';

const STATE_META: Record<ModelProviderFailoverState, { label: string; tone: 'success' | 'warn' | 'danger' }> = {
  closed: { label: '健康', tone: 'success' },
  half_open: { label: '降级探测', tone: 'warn' },
  open: { label: '熔断中', tone: 'danger' },
};

export function FailoverStatusCard({ enabled = true }: { enabled?: boolean }) {
  const query = useQuery({
    queryKey: ['model-providers', 'failover-status'] as const,
    queryFn: ({ signal }) => rpc.modelProviders.failoverStatus(undefined, { signal }),
    enabled,
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  if (!enabled || query.isError || !query.data || query.data.providers.length === 0) {
    return null;
  }

  const { providers, totalFailovers24h, generatedAt } = query.data;
  const openCount = providers.filter((p) => p.state === 'open').length;
  const halfOpenCount = providers.filter((p) => p.state === 'half_open').length;

  return (
    <Card hover="static" size="sm">
      <CardHeader>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <CardTitle className="flex items-center gap-1.5">
            <ShieldAlert className="size-4 text-muted-foreground" aria-hidden="true" />
            故障转移与熔断状态
          </CardTitle>
          <StatusBadge tone={openCount > 0 ? 'danger' : halfOpenCount > 0 ? 'warn' : 'success'}>
            {openCount > 0 ? `${openCount} 个熔断中` : halfOpenCount > 0 ? `${halfOpenCount} 个探测恢复中` : '全部健康'}
          </StatusBadge>
          <span className="text-xs text-muted-foreground tabular-nums">
            24h 故障转移 {totalFailovers24h} 次 · 更新于 {formatRelative(generatedAt)}
          </span>
        </div>
        <CardAction>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="刷新熔断状态"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw className={`size-3.5${query.isFetching ? ' animate-spin' : ''}`} aria-hidden="true" />
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {providers.map((item) => {
            const meta = STATE_META[item.state];
            return (
              <li
                key={item.providerId}
                className="flex flex-col gap-1 rounded-item border border-line bg-surface px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-medium text-fg" title={item.name}>
                    {item.name}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="font-mono text-2xs text-muted-foreground">P{item.priority}</span>
                    <StatusBadge tone={item.enabled ? meta.tone : 'outline'}>
                      {item.enabled ? meta.label : '已停用'}
                    </StatusBadge>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs text-muted-foreground tabular-nums">
                  <span>错误率 {formatPercent(item.errorRate)}</span>
                  <span>
                    近期错误 {item.recentErrors}/{item.recentRequests}
                  </span>
                  {item.consecutiveFailures > 0 && (
                    <span className="text-danger">连续失败 {item.consecutiveFailures}</span>
                  )}
                  {item.cooldownUntil && <span>冷却至 {formatRelative(item.cooldownUntil)}</span>}
                </div>
                {item.lastError && (
                  <p className="truncate font-mono text-2xs text-danger" title={item.lastError}>
                    {item.lastError}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
