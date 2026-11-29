import type { WebhookEndpoint } from '@agentport/shared';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { MappedStatusBadge } from '../../components/list-scaffold.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { formatDateTime } from '../../lib/format.js';
import {
  CopyableValue,
  DetailList,
  DIRECTION_LABEL,
  ENABLED_STATUS_MAP,
  EVENT_LABEL,
  inboundWebhookUrl,
} from './shared.js';

export function WebhookInspectorSheet({
  endpoint,
  open,
  onOpenChange,
  onOpenChangeComplete,
  canManage,
  finalFocus,
  onOpenInboundDoc,
  onDelete,
}: {
  endpoint: WebhookEndpoint | null;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onOpenChangeComplete: (next: boolean) => void;
  canManage: boolean;
  finalFocus: () => HTMLElement | null;
  onOpenInboundDoc: () => void;
  onDelete: (endpoint: WebhookEndpoint) => void;
}) {
  return (
    <InspectorSheet
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      size="md"
      title={endpoint?.name ?? '端点详情'}
      eyebrow={
        endpoint ? (
          <>
            <MappedStatusBadge
              value={endpoint.enabled ? 'enabled' : 'disabled'}
              map={ENABLED_STATUS_MAP}
            />
            <StatusBadge tone="outline">{DIRECTION_LABEL[endpoint.direction]}</StatusBadge>
          </>
        ) : null
      }
      description={endpoint ? `更新于 ${formatDateTime(endpoint.updatedAt)}` : undefined}
      finalFocus={finalFocus}
      footer={
        endpoint && (endpoint.direction === 'inbound' || canManage) ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {endpoint.direction === 'inbound' ? (
              <Button variant="outline" size="sm" onClick={onOpenInboundDoc}>
                查看入站签名协议
              </Button>
            ) : null}
            {canManage ? (
              <Button variant="destructive" size="sm" onClick={() => onDelete(endpoint)}>
                删除端点
              </Button>
            ) : null}
          </div>
        ) : undefined
      }
    >
      {endpoint ? (
        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <h2 className="text-sm font-medium text-fg">端点配置</h2>
            <DetailList
              rows={[
                {
                  label: '端点 ID',
                  value: <CopyableValue value={endpoint.id} copyLabel="复制端点 ID" />,
                },
                { label: '方向', value: DIRECTION_LABEL[endpoint.direction] },
                ...(endpoint.direction === 'inbound'
                  ? [
                      {
                        label: '目标专家',
                        value: (
                          <span className="break-words">
                            {endpoint.agentName ?? endpoint.agentId ?? '—'}
                          </span>
                        ),
                      },
                      {
                        label: '入站 URL',
                        value: (
                          <CopyableValue
                            value={inboundWebhookUrl(endpoint.id)}
                            copyLabel="复制入站 URL"
                          />
                        ),
                      },
                      { label: '请求方法', value: <span className="font-mono">POST</span> },
                    ]
                  : [
                      {
                        label: '目标 URL',
                        value: endpoint.url ? (
                          <CopyableValue value={endpoint.url} copyLabel="复制目标 URL" />
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        ),
                      },
                    ]),
                {
                  label: '创建时间',
                  value: <span className="tabular-nums">{formatDateTime(endpoint.createdAt)}</span>,
                },
                {
                  label: '更新时间',
                  value: <span className="tabular-nums">{formatDateTime(endpoint.updatedAt)}</span>,
                },
              ]}
            />
          </section>
          <section className="flex flex-col gap-3 border-t border-line pt-5">
            <h2 className="text-sm font-medium text-fg">订阅事件</h2>
            {endpoint.direction === 'inbound' ? (
              <p className="text-xs leading-relaxed text-muted-foreground">
                入站端点收到合法签名请求后自动触发绑定专家运行。
              </p>
            ) : endpoint.events.length > 0 ? (
              <ul className="flex flex-col gap-2">
                {endpoint.events.map((ev) => (
                  <li key={ev} className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-fg">{EVENT_LABEL[ev]}</span>
                    <StatusBadge tone="mono">{ev}</StatusBadge>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">未订阅事件</p>
            )}
          </section>
          <section className="flex flex-col gap-3 border-t border-line pt-5">
            <h2 className="text-sm font-medium text-fg">签名与请求头</h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              签名密钥仅在创建端点时展示一次，不回显明文。
            </p>
            <DetailList
              labelWidth="148px"
              rows={[
                {
                  label: 'X-Agentport-Timestamp',
                  value: '秒或毫秒时间戳（超出 5 分钟窗口拒绝）',
                  className: 'font-mono',
                },
                {
                  label: 'X-Agentport-Signature',
                  value: (
                    <span className="[overflow-wrap:anywhere] font-mono">
                      sha256=HMAC-SHA256(secret, timestamp.rawBody)
                    </span>
                  ),
                  className: 'font-mono',
                },
                ...(endpoint.direction === 'inbound'
                  ? [
                      {
                        label: 'X-Idempotency-Key',
                        value: '可选，如提供须与 body.eventId 一致',
                        className: 'font-mono',
                      },
                    ]
                  : []),
              ]}
            />
          </section>
        </div>
      ) : null}
    </InspectorSheet>
  );
}
