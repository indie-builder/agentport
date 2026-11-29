import type { WebhookEndpoint } from '@agentport/shared';
import { Plus, Trash2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type { DataColumn } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import {
  ActionConfirm,
  DetailSheet,
  EntityCard,
  DataView as ListDataView,
  MappedStatusBadge,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { PageBody, PageSection } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import type { ListView } from '../../components/view-toggle.js';
import { formatDateTime } from '../../lib/format.js';
import { useRemoveWebhookEndpoint, useWebhookEndpoints } from '../../lib/queries.js';
import { buildFilterChips } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import {
  CopyableValue,
  DIRECTION_LABEL,
  ENABLED_STATUS_MAP,
  EVENT_LABEL,
  endpointEventsLabel,
  inboundWebhookPath,
  inboundWebhookUrl,
  SectionToolbar,
  WebhookTargetView,
} from './dialogs.js';

export type WebhookStatusFilter = 'all' | 'enabled' | 'disabled';
export type WebhookDirectionFilter = 'all' | 'outbound' | 'inbound';

const WEBHOOK_STATUS_OPTIONS = [
  { value: 'all', label: '全部状态' },
  { value: 'enabled', label: '已启用' },
  { value: 'disabled', label: '已停用' },
] as const;
const WEBHOOK_DIRECTION_OPTIONS = [
  { value: 'all', label: '全部方向' },
  { value: 'inbound', label: '入站' },
  { value: 'outbound', label: '出站' },
] as const;

export function WebhookEndpointsSection({
  canManage,
  view,
  query,
  directionFilter,
  statusFilter,
  onUpdateSearch,
  onChangeView,
  onCreate,
  onOpenInboundDoc,
}: {
  canManage: boolean;
  view: ListView;
  query: string;
  directionFilter: WebhookDirectionFilter;
  statusFilter: WebhookStatusFilter;
  onUpdateSearch: (p: {
    q?: string | undefined;
    direction?: WebhookDirectionFilter | undefined;
    webhookStatus?: WebhookStatusFilter | undefined;
  }) => void;
  onChangeView: (next: ListView) => void;
  onCreate: () => void;
  onOpenInboundDoc: (trigger?: HTMLElement | null) => void;
}) {
  const endpoints = useWebhookEndpoints();
  const remove = useRemoveWebhookEndpoint();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const deleteConfirm = useActionConfirm<WebhookEndpoint>(async (target) => {
    await remove.mutateAsync(target.id);
    if (selectedId === target.id) setSelectedId(null);
    toastSuccess('端点已删除');
  });

  const rows = endpoints.data ?? [];
  const trimmed = query.trim();
  const q = trimmed.toLowerCase();
  const filteredRows = useMemo(
    () =>
      rows.filter((e) => {
        if (directionFilter !== 'all' && e.direction !== directionFilter) return false;
        if (statusFilter === 'enabled' && !e.enabled) return false;
        if (statusFilter === 'disabled' && e.enabled) return false;
        if (!q) return true;
        return (
          e.name.toLowerCase().includes(q) ||
          e.id.toLowerCase().includes(q) ||
          (e.url ?? '').toLowerCase().includes(q) ||
          (e.agentName ?? '').toLowerCase().includes(q) ||
          (e.agentId ?? '').toLowerCase().includes(q) ||
          inboundWebhookPath(e.id).toLowerCase().includes(q) ||
          e.events.some(
            (ev) => ev.toLowerCase().includes(q) || EVENT_LABEL[ev].toLowerCase().includes(q),
          )
        );
      }),
    [rows, directionFilter, statusFilter, q],
  );
  const clearFilters = () =>
    onUpdateSearch({ q: undefined, direction: undefined, webhookStatus: undefined });
  const activeFilters = buildFilterChips([
    Boolean(trimmed) && {
      key: 'q',
      label: '关键词',
      value: trimmed,
      onRemove: () => onUpdateSearch({ q: undefined }),
    },
    directionFilter !== 'all' && {
      key: 'direction',
      label: '方向',
      value: DIRECTION_LABEL[directionFilter],
      onRemove: () => onUpdateSearch({ direction: undefined }),
    },
    statusFilter !== 'all' && {
      key: 'webhookStatus',
      label: '状态',
      value: ENABLED_STATUS_MAP[statusFilter].label,
      onRemove: () => onUpdateSearch({ webhookStatus: undefined }),
    },
  ]);
  const openDetail = (e: WebhookEndpoint, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setSelectedId(e.id);
  };

  const columns: DataColumn<WebhookEndpoint>[] = [
    col.text('name', '名称', (e) => e.name, {
      locked: true,
      strong: true,
      width: 'minmax(150px,1fr)',
    }),
    col.text('direction', '方向', (e) => DIRECTION_LABEL[e.direction], { width: '76px' }),
    {
      id: 'target',
      header: '目标',
      width: 'minmax(220px,1.6fr)',
      sortValue: (e) =>
        e.direction === 'inbound' ? (e.agentName ?? e.agentId ?? e.id) : (e.url ?? ''),
      cell: (e) => <WebhookTargetView endpoint={e} />,
    },
    col.text('events', '订阅事件', endpointEventsLabel, { width: 'minmax(150px,1.1fr)' }),
    col.date('updatedAt', '更新时间', (e) => e.updatedAt, {
      width: '128px',
      hiddenByDefault: true,
    }),
    col.status('status', '状态', (e) => (e.enabled ? 'enabled' : 'disabled'), ENABLED_STATUS_MAP, {
      width: '80px',
    }),
    ...(canManage
      ? [
          col.actions<WebhookEndpoint>(
            (e) => (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`删除端点 ${e.name}`}
                onClick={() => deleteConfirm.ask(e)}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            ),
            { width: '72px', locked: false },
          ),
        ]
      : []),
  ];

  return (
    <>
      <SectionToolbar
        searchLabel="搜索 Webhook"
        searchPlaceholder="搜索名称、URL 或专家…"
        query={query}
        onQueryChange={(next) => onUpdateSearch({ q: next || undefined })}
        filters={
          <>
            <FilterSelect
              value={directionFilter}
              onValueChange={(next) =>
                onUpdateSearch({
                  direction:
                    next === 'all' ? undefined : (next as Exclude<WebhookDirectionFilter, 'all'>),
                })
              }
              options={WEBHOOK_DIRECTION_OPTIONS}
              label="按方向筛选"
              className="w-28"
            />
            <FilterSelect
              value={statusFilter}
              onValueChange={(next) =>
                onUpdateSearch({
                  webhookStatus:
                    next === 'all' ? undefined : (next as Exclude<WebhookStatusFilter, 'all'>),
                })
              }
              options={WEBHOOK_STATUS_OPTIONS}
              label="按端点状态筛选"
              className="w-28"
            />
          </>
        }
        isPending={endpoints.isPending}
        isError={endpoints.isError}
        isFiltered={activeFilters.length > 0}
        isFilteredEmpty={
          activeFilters.length > 0 &&
          !endpoints.isPending &&
          rows.length > 0 &&
          filteredRows.length === 0
        }
        filteredCount={filteredRows.length}
        totalCount={rows.length}
        fullyLoaded={endpoints.data !== undefined && !endpoints.hasNextPage}
        unit="个端点"
        view={view}
        onChangeView={onChangeView}
        activeFilters={activeFilters}
        onClearFilters={clearFilters}
      />
      <PageBody>
        <PageSection divided={false}>
          <ListDataView
            view={view}
            items={filteredRows}
            itemKey={(e) => e.id}
            label="Webhook 端点"
            isLoading={endpoints.isPending}
            error={endpoints.error}
            onRetry={() => void endpoints.refetch()}
            loadingRows={4}
            isEmpty={Boolean(endpoints.data) && filteredRows.length === 0}
            isFiltered={rows.length > 0 && activeFilters.length > 0}
            activeFilters={activeFilters}
            onClearFilters={clearFilters}
            filteredEmpty={{ title: '没有符合条件的 Webhook 端点' }}
            empty={{
              specimen: 'integrations',
              title: '配置 Webhook 端点',
              description: '接收外部签名触发，或将运行事件实时推送到你的服务。',
              action: canManage ? (
                <Button onClick={onCreate}>
                  <Plus data-icon="inline-start" aria-hidden="true" /> 新建 Webhook
                </Button>
              ) : undefined,
              footer: canManage ? undefined : '当前账户没有管理集成的权限。',
            }}
            columns={columns}
            rowLabel={(e) => e.name}
            storageKey="pace.integrations.webhooks-columns"
            hideRowCount
            onRowClick={openDetail}
            gridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] pb-2"
            pagination={{
              className: 'pt-2',
              query: endpoints,
              errorVariant: 'note',
              errorTitle: '更多端点没有加载出来',
            }}
            renderCard={(e) => (
              <EntityCard
                hover="shadow"
                title={e.name}
                badge={
                  <MappedStatusBadge
                    value={e.enabled ? 'enabled' : 'disabled'}
                    map={ENABLED_STATUS_MAP}
                  />
                }
                footer={
                  <div className="flex w-full items-center justify-between gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`查看端点 ${e.name}`}
                      onClick={(ev) => openDetail(e, ev.currentTarget)}
                    >
                      详情
                    </Button>
                    {canManage ? (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`删除端点 ${e.name}`}
                        onClick={() => deleteConfirm.ask(e)}
                      >
                        <Trash2 aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                }
              >
                <RecordRows
                  rows={[
                    { label: '方向', value: DIRECTION_LABEL[e.direction] },
                    { label: '目标', value: <WebhookTargetView endpoint={e} align="end" /> },
                    { label: '订阅事件', value: endpointEventsLabel(e) },
                  ]}
                />
              </EntityCard>
            )}
          />
        </PageSection>
      </PageBody>
      <DetailSheet
        item={selectedId ? (rows.find((item) => item.id === selectedId) ?? null) : null}
        onClose={() => setSelectedId(null)}
        size="md"
        title={(e) => e.name}
        badge={(e) => (
          <>
            <MappedStatusBadge
              value={e.enabled ? 'enabled' : 'disabled'}
              map={ENABLED_STATUS_MAP}
            />
            <StatusBadge tone="outline">{DIRECTION_LABEL[e.direction]}</StatusBadge>
          </>
        )}
        description={(e) => `更新于 ${formatDateTime(e.updatedAt)}`}
        finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
        footer={(e) =>
          e.direction === 'inbound' || canManage ? (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {e.direction === 'inbound' ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setSelectedId(null);
                    onOpenInboundDoc(triggerRef.current);
                  }}
                >
                  查看入站签名协议
                </Button>
              ) : null}
              {canManage ? (
                <Button variant="destructive" size="sm" onClick={() => deleteConfirm.ask(e)}>
                  删除端点
                </Button>
              ) : null}
            </div>
          ) : undefined
        }
        sections={(e) => [
          {
            title: '端点配置',
            rows: [
              { label: '端点 ID', value: <CopyableValue value={e.id} copyLabel="复制端点 ID" /> },
              { label: '方向', value: DIRECTION_LABEL[e.direction] },
              ...(e.direction === 'inbound'
                ? [
                    { label: '目标专家', value: e.agentName ?? e.agentId ?? '—' },
                    {
                      label: '入站 URL',
                      value: (
                        <CopyableValue value={inboundWebhookUrl(e.id)} copyLabel="复制入站 URL" />
                      ),
                    },
                    { label: '请求方法', value: 'POST', mono: true },
                  ]
                : [
                    {
                      label: '目标 URL',
                      value: e.url ? <CopyableValue value={e.url} copyLabel="复制目标 URL" /> : '—',
                    },
                  ]),
              { label: '创建时间', value: formatDateTime(e.createdAt) },
              { label: '更新时间', value: formatDateTime(e.updatedAt) },
            ],
          },
          {
            title: '签名与请求头',
            rows: [
              { label: 'X-Agentport-Timestamp', value: '秒或毫秒时间戳（超出 5 分钟窗口拒绝）' },
              {
                label: 'X-Agentport-Signature',
                value: 'sha256=HMAC-SHA256(secret, timestamp.rawBody)',
                mono: true,
              },
              ...(e.direction === 'inbound'
                ? [{ label: 'X-Idempotency-Key', value: '可选，如提供须与 body.eventId 一致' }]
                : []),
            ],
          },
        ]}
      >
        {(e) => (
          <section className="flex flex-col gap-2 border-t border-line pt-4">
            <h3 className="text-xs font-medium text-muted-foreground">订阅事件</h3>
            {e.direction === 'inbound' ? (
              <p className="text-xs leading-relaxed text-muted-foreground">
                入站端点收到合法签名请求后自动触发绑定专家运行。
              </p>
            ) : e.events.length > 0 ? (
              <ul className="flex flex-col gap-2">
                {e.events.map((ev) => (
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
        )}
      </DetailSheet>
      <ActionConfirm
        state={deleteConfirm}
        title="删除端点"
        description={(e) => `删除「${e.name}」后，该端点上的调用与推送立即停止。`}
      />
    </>
  );
}
