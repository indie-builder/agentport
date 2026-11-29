import type { WebhookEndpoint } from '@agentport/shared';
import { Plus, Trash2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import {
  ListStateBoundary,
  MappedStatusBadge,
  useEntitySnapshot,
} from '../../components/list-scaffold.js';
import { PageBody, PageSection, PageToolbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { SearchInput } from '../../components/search-input.js';
import { ActiveFilterChips, type EmptyFilterChip } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../../components/ui/card.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { useRemoveWebhookEndpoint, useWebhookEndpoints } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import {
  DIRECTION_LABEL,
  ENABLED_STATUS_MAP,
  EVENT_LABEL,
  endpointEventsLabel,
  inboundWebhookPath,
  WebhookTargetView,
} from './shared.js';
import { WebhookInspectorSheet } from './webhook-inspector-sheet.js';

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
  onUpdateSearch: (patch: {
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
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  const rows = endpoints.data ?? [];
  const trimmedQuery = query.trim();
  const q = trimmedQuery.toLowerCase();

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
  const activeFilters: EmptyFilterChip[] = [
    ...(trimmedQuery
      ? [
          {
            key: 'q',
            label: '关键词',
            value: trimmedQuery,
            onRemove: () => onUpdateSearch({ q: undefined }),
          },
        ]
      : []),
    ...(directionFilter !== 'all'
      ? [
          {
            key: 'direction',
            label: '方向',
            value: DIRECTION_LABEL[directionFilter],
            onRemove: () => onUpdateSearch({ direction: undefined }),
          },
        ]
      : []),
    ...(statusFilter !== 'all'
      ? [
          {
            key: 'webhookStatus',
            label: '状态',
            value: ENABLED_STATUS_MAP[statusFilter].label,
            onRemove: () => onUpdateSearch({ webhookStatus: undefined }),
          },
        ]
      : []),
  ];

  const isFiltered = activeFilters.length > 0;
  const isFilteredEmpty =
    isFiltered && !endpoints.isPending && rows.length > 0 && filteredRows.length === 0;
  const fullyLoaded = endpoints.data !== undefined && !endpoints.hasNextPage;

  const selectedEndpoint = selectedId
    ? (rows.find((item) => item.id === selectedId) ?? null)
    : null;
  const displayedEndpoint = useEntitySnapshot(selectedEndpoint);
  const sheet = useDialogClose(() => setSelectedId(null), selectedId !== null);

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
                onClick={() => setDeleting(e)}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            ),
            { width: '72px', locked: false },
          ),
        ]
      : []),
  ];

  const openDetail = (e: WebhookEndpoint, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setSelectedId(e.id);
  };

  return (
    <>
      <div className="flex min-w-0 shrink-0 flex-col gap-3">
        <PageToolbar>
          <SearchInput
            label="搜索 Webhook"
            placeholder="搜索名称、URL 或专家…"
            value={query}
            onChange={(next) => onUpdateSearch({ q: next || undefined })}
            className="w-56 min-w-0"
          />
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
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
            <span role="status" className="text-xs text-muted-foreground">
              {endpoints.isPending
                ? '加载中…'
                : endpoints.isError
                  ? '数量不可用'
                  : isFiltered
                    ? `显示 ${filteredRows.length} / ${rows.length}${fullyLoaded ? '' : '+'} 个端点`
                    : `${fullyLoaded ? '共' : '已加载'} ${rows.length} 个端点`}
            </span>
            <ViewToggle value={view} onChange={onChangeView} />
          </div>
        </PageToolbar>
        {!isFilteredEmpty && activeFilters.length > 0 ? (
          <ActiveFilterChips filters={activeFilters} onClearAll={clearFilters} />
        ) : null}
      </div>

      <PageBody>
        <PageSection divided={false}>
          <ListStateBoundary
            isLoading={endpoints.isPending}
            error={endpoints.error}
            onRetry={() => void endpoints.refetch()}
            loadingRows={4}
            loadingLayout={view === 'cards' ? 'cards' : 'rows'}
            isEmpty={Boolean(endpoints.data) && filteredRows.length === 0}
            isFiltered={rows.length > 0 && isFiltered}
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
          >
            {view === 'table' ? (
              <DataTable
                rows={filteredRows}
                columns={columns}
                rowKey={(e) => e.id}
                rowLabel={(e) => e.name}
                label="Webhook 端点"
                storageKey="pace.integrations.webhooks-columns"
                hideRowCount
                onRowClick={openDetail}
              />
            ) : (
              <ul
                aria-label="Webhook 端点"
                className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-4 pb-2 pt-2"
              >
                {filteredRows.map((e) => (
                  <li key={e.id} className="min-w-0">
                    <Card size="sm" className="h-full">
                      <CardHeader className="grid-cols-[minmax(0,1fr)_auto]! items-center">
                        <CardTitle className="min-w-0 truncate" title={e.name}>
                          {e.name}
                        </CardTitle>
                        <CardAction className="col-start-2 row-start-1 self-center">
                          <MappedStatusBadge
                            value={e.enabled ? 'enabled' : 'disabled'}
                            map={ENABLED_STATUS_MAP}
                          />
                        </CardAction>
                      </CardHeader>
                      <CardContent className="flex-1">
                        <RecordRows
                          rows={[
                            { label: '方向', value: DIRECTION_LABEL[e.direction] },
                            {
                              label: '目标',
                              value: <WebhookTargetView endpoint={e} align="end" />,
                            },
                            { label: '订阅事件', value: endpointEventsLabel(e) },
                          ]}
                        />
                      </CardContent>
                      <CardFooter className="justify-between gap-2">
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
                            onClick={() => setDeleting(e)}
                          >
                            <Trash2 aria-hidden="true" />
                          </Button>
                        ) : null}
                      </CardFooter>
                    </Card>
                  </li>
                ))}
              </ul>
            )}
            <CursorListFooter
              className="pt-2"
              query={endpoints}
              errorVariant="note"
              errorTitle="更多端点没有加载出来"
            />
          </ListStateBoundary>
        </PageSection>
      </PageBody>

      <WebhookInspectorSheet
        endpoint={displayedEndpoint}
        open={sheet.open}
        onOpenChange={(next) => {
          if (!next) sheet.close();
        }}
        onOpenChangeComplete={sheet.onOpenChangeComplete}
        canManage={canManage}
        finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
        onOpenInboundDoc={() =>
          sheet.finish(() => {
            setSelectedId(null);
            onOpenInboundDoc(triggerRef.current);
          })
        }
        onDelete={setDeleting}
      />

      {deleting ? (
        <ConfirmDialog
          open
          title="删除端点"
          description={`删除「${deleting.name}」后，该端点上的调用与推送立即停止。`}
          confirmDisabled={remove.isPending}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            const removedId = deleting.id;
            await remove.mutateAsync(removedId);
            toastSuccess('端点已删除');
            if (selectedId === removedId) sheet.close();
          }}
        />
      ) : null}
    </>
  );
}
