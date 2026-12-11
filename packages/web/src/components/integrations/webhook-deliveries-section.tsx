import type { WebhookDeliveryStatus, WebhookEndpoint } from '@agentport/shared';
import { RefreshCw, RotateCw } from 'lucide-react';
import { useState } from 'react';

import { errorMessage } from '../../lib/api.js';
import { formatDateTime } from '../../lib/format.js';
import * as q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { CursorListFooter } from '../cursor-list-footer.js';
import { FilterSelect } from '../filter-select.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { EVENT_LABEL } from './shared.js';

type DeliveryStatusFilter = 'all' | WebhookDeliveryStatus;

const DELIVERY_STATUS_OPTS: readonly { value: DeliveryStatusFilter; label: string }[] = [
  { value: 'all', label: '全部状态' },
  { value: 'succeeded', label: '成功' },
  { value: 'failed', label: '失败' },
  { value: 'pending', label: '待投递' },
  { value: 'delivering', label: '投递中' },
];

const DELIVERY_STATUS_META: Record<
  WebhookDeliveryStatus,
  { label: string; tone: 'default' | 'brand' | 'success' | 'danger' }
> = {
  pending: { label: '待投递', tone: 'default' },
  delivering: { label: '投递中', tone: 'brand' },
  succeeded: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
};

export function WebhookDeliveriesSection({ endpoint, canManage }: { endpoint: WebhookEndpoint; canManage: boolean }) {
  const [status, setStatus] = useState<DeliveryStatusFilter>('all');
  const deliveries = q.useWebhookDeliveries(endpoint.id, status === 'all' ? undefined : status);
  const redeliver = q.useRedeliverWebhook();
  const rows = deliveries.data ?? [];

  const handleRedeliver = async (deliveryId: string) => {
    try {
      await redeliver.mutateAsync({ id: endpoint.id, deliveryId });
      toastSuccess('已加入重放队列');
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FilterSelect
          value={status}
          onValueChange={(v) => setStatus(v as DeliveryStatusFilter)}
          options={DELIVERY_STATUS_OPTS}
          label="按投递状态筛选"
          className="w-28"
        />
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="刷新投递记录"
          disabled={deliveries.isFetching}
          onClick={() => void deliveries.refetch()}
        >
          <RefreshCw className={deliveries.isFetching ? 'animate-spin' : undefined} aria-hidden="true" />
        </Button>
      </div>

      {deliveries.isPending && <LoadingState rows={3} />}
      {deliveries.isError && <ErrorState error={deliveries.error} onRetry={() => void deliveries.refetch()} />}
      {!deliveries.isPending && !deliveries.isError && rows.length === 0 && (
        <EmptyState
          variant={status === 'all' ? 'idle' : 'filter'}
          scale="inline"
          title={status === 'all' ? '暂无投递记录' : '没有符合条件的投递记录'}
          description={status === 'all' ? '触发订阅事件或发送测试事件后将显示投递结果。' : undefined}
          action={
            status !== 'all' ? (
              <Button variant="outline" size="sm" onClick={() => setStatus('all')}>
                查看全部
              </Button>
            ) : undefined
          }
        />
      )}

      {rows.length > 0 && (
        <ul aria-label="Webhook 投递记录" className="divide-y divide-line rounded-card border border-line bg-surface">
          {rows.map((d) => {
            const st = DELIVERY_STATUS_META[d.status];
            const redelivering = redeliver.isPending && redeliver.variables?.deliveryId === d.id;
            const summary = d.responseBody?.trim() || null;
            return (
              <li key={d.id} className="flex flex-col gap-1.5 px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
                    <span className="text-xs font-medium text-fg">{EVENT_LABEL[d.eventType]}</span>
                    {d.httpStatus !== null && (
                      <StatusBadge tone={d.httpStatus >= 200 && d.httpStatus < 300 ? 'success' : 'danger'}>
                        HTTP {d.httpStatus}
                      </StatusBadge>
                    )}
                    {d.latencyMs !== null && (
                      <span className="font-mono text-xs tabular-nums text-muted-foreground">{d.latencyMs} ms</span>
                    )}
                  </div>
                  {canManage && endpoint.enabled && (d.status === 'failed' || d.status === 'succeeded') && (
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={redelivering}
                      aria-busy={redelivering}
                      onClick={() => void handleRedeliver(d.id)}
                    >
                      <RotateCw data-icon="inline-start" aria-hidden="true" /> 重放
                    </Button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span className="min-w-0 truncate font-mono" title={d.eventId}>
                    {d.eventId}
                  </span>
                  <span className="tabular-nums">尝试 {d.attempts} 次</span>
                  <span className="tabular-nums">{formatDateTime(d.deliveredAt ?? d.createdAt)}</span>
                </div>

                {d.lastError && <p className="break-words text-xs text-danger">{d.lastError}</p>}
                {summary && (
                  <pre
                    title={summary}
                    className="line-clamp-2 overflow-hidden whitespace-pre-wrap break-all rounded-tag border border-code-line bg-code px-2 py-1 font-mono text-xs text-muted-foreground"
                  >
                    {summary}
                  </pre>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <CursorListFooter query={deliveries} label="投递记录" errorVariant="note" />
      {redeliver.isError && <p className="text-xs text-danger">{errorMessage(redeliver.error)}</p>}
    </div>
  );
}
