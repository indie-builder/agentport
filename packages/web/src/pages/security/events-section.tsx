import type { ContentPolicyAction, PolicyEvent, PolicySourceKind } from '@agentport/shared';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { ArrowUpRight, ShieldCheck } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { CopyButton } from '../../components/copy-button.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import {
  ListStateBoundary,
  MappedStatusBadge,
  useEntitySnapshot,
} from '../../components/list-scaffold.js';
import { ActiveFilterChips, type EmptyFilterChip } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { formatDateTime, shortId } from '../../lib/format.js';
import { useSecurityEvents } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { CopyableCodeRow, RunLinkRow, SecurityDetailRows } from './detail-rows.js';
import {
  ACTION_LABEL,
  DIRECTION_LABEL,
  EVENT_ACTION_OPTIONS,
  EVENT_SOURCE_OPTIONS,
  POLICY_ACTION_MAP,
  SOURCE_LABEL,
} from './shared.js';

export function EventsSection() {
  const search = useSearch({ from: '/_shell/security' });
  const navigate = useNavigate({ from: '/security' });
  const location = useLocation();
  const action = search.eventAction;
  const sourceKind = search.eventSource;
  const events = useSecurityEvents({
    ...(action ? { action } : {}),
    ...(sourceKind ? { sourceKind } : {}),
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const rows = events.data?.pages.flatMap((page) => page.items) ?? [];

  const selectedRow = selectedId ? (rows.find((row) => row.id === selectedId) ?? null) : null;
  const displayedRow = useEntitySnapshot(selectedRow);
  const sheet = useDialogClose(() => setSelectedId(null), selectedId !== null);
  const backTo = `${location.pathname}${location.searchStr}`;

  const clearFilters = () =>
    void navigate({
      to: '/security',
      search: { ...search, eventAction: undefined, eventSource: undefined },
      replace: true,
    });

  const activeFilters: EmptyFilterChip[] = [
    ...(action
      ? [
          {
            key: 'eventAction',
            label: '动作',
            value: ACTION_LABEL[action],
            onRemove: () =>
              void navigate({
                to: '/security',
                search: { ...search, eventAction: undefined },
                replace: true,
              }),
          },
        ]
      : []),
    ...(sourceKind
      ? [
          {
            key: 'eventSource',
            label: '来源',
            value: SOURCE_LABEL[sourceKind],
            onRemove: () =>
              void navigate({
                to: '/security',
                search: { ...search, eventSource: undefined },
                replace: true,
              }),
          },
        ]
      : []),
  ];

  const isFilteredEmpty = Boolean(events.data) && rows.length === 0 && activeFilters.length > 0;

  const openInspector = useCallback((eventItem: PolicyEvent, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setSelectedId(eventItem.id);
  }, []);

  const columns = useMemo<DataColumn<PolicyEvent>[]>(
    () => [
      col.date('createdAt', '时间', (e) => e.createdAt, {
        locked: true,
        width: '112px',
        mode: 'relative',
      }),
      {
        id: 'policy',
        header: '策略',
        width: 'minmax(140px,1.2fr)',
        sortValue: (e) => e.policyName,
        cell: (e) => (
          <span className="flex min-w-0 flex-col">
            <span className="block truncate font-medium text-fg" title={e.policyName}>
              {e.policyName}
            </span>
            <span className="text-xs text-muted-foreground">v{e.policyVersion}</span>
          </span>
        ),
      },
      col.status('action', '动作', (e) => e.action, POLICY_ACTION_MAP, {
        width: '92px',
        sortable: false,
      }),
      col.text('source', '来源', (e) => SOURCE_LABEL[e.sourceKind], {
        width: '96px',
        sortable: false,
      }),
      col.text('snippet', '摘要', (e) => e.snippet, {
        width: 'minmax(160px,1.5fr)',
        sortable: false,
        muted: true,
      }),
      col.text('direction', '方向', (e) => DIRECTION_LABEL[e.direction], {
        width: '68px',
        hiddenByDefault: true,
        sortable: false,
      }),
      col.mono('actor', '操作者', (e) => e.actor, {
        width: 'minmax(110px,1fr)',
        hiddenByDefault: true,
        sortable: false,
      }),
      col.mono('runId', '运行', (e) => e.runId, {
        width: '96px',
        hiddenByDefault: true,
        sortable: false,
        format: shortId,
      }),
      col.text('destination', '目标', (e) => e.destination, {
        width: 'minmax(110px,1fr)',
        hiddenByDefault: true,
        sortable: false,
        muted: true,
      }),
      col.actions(
        (ev) => (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`查看事件 ${ev.policyName} · ${formatDateTime(ev.createdAt)}`}
            onClick={(e) => openInspector(ev, e.currentTarget)}
          >
            查看
          </Button>
        ),
        { width: '80px', locked: false },
      ),
    ],
    [openInspector],
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <FilterSelect
          value={action ?? 'all'}
          onValueChange={(next) =>
            void navigate({
              to: '/security',
              search: {
                ...search,
                eventAction: next === 'all' ? undefined : (next as ContentPolicyAction),
              },
              replace: true,
            })
          }
          options={EVENT_ACTION_OPTIONS}
          label="按动作筛选"
          className="w-32"
        />
        <FilterSelect
          value={sourceKind ?? 'all'}
          onValueChange={(next) =>
            void navigate({
              to: '/security',
              search: {
                ...search,
                eventSource: next === 'all' ? undefined : (next as PolicySourceKind),
              },
              replace: true,
            })
          }
          options={EVENT_SOURCE_OPTIONS}
          label="按来源筛选"
          className="w-32"
        />
        <span role="status" className="ml-auto text-xs tabular-nums text-muted-foreground">
          {events.isPending
            ? '加载中…'
            : events.isError
              ? '数量不可用'
              : events.hasNextPage
                ? `已加载 ${rows.length} 条事件`
                : `共 ${rows.length} 条事件`}
        </span>
      </div>

      {!isFilteredEmpty && activeFilters.length > 0 ? (
        <ActiveFilterChips filters={activeFilters} onClearAll={clearFilters} />
      ) : null}

      <ListStateBoundary
        isLoading={events.isPending}
        loadingRows={4}
        error={events.data === undefined ? events.error : undefined}
        errorTitle="策略事件没有加载出来"
        refreshError={events.data !== undefined && events.isError ? events.error : undefined}
        onRetry={() => void events.refetch()}
        isEmpty={rows.length === 0}
        isFiltered={activeFilters.length > 0}
        activeFilters={activeFilters}
        onClearFilters={clearFilters}
        empty={{
          icon: <ShieldCheck className="size-5" aria-hidden="true" />,
          title: '还没有触发策略事件',
          description: '命中策略的请求会记录脱敏摘要。',
        }}
        filteredEmpty={{ title: '没有匹配的策略事件' }}
      >
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(e) => e.id}
          rowLabel={(e) => `${e.policyName} · ${formatDateTime(e.createdAt)}`}
          label="策略事件"
          storageKey="pace.security.events-columns"
          hideRowCount
          onRowClick={openInspector}
        />
        <CursorListFooter
          query={events}
          errorTitle="下一页加载失败，保留已加载的记录"
          showEndLabel
        />
      </ListStateBoundary>

      <InspectorSheet
        open={sheet.open}
        onOpenChange={(next) => {
          if (!next) sheet.close();
        }}
        onOpenChangeComplete={sheet.onOpenChangeComplete}
        size="md"
        title={displayedRow?.policyName ?? '事件详情'}
        eyebrow={
          displayedRow ? (
            <MappedStatusBadge value={displayedRow.action} map={POLICY_ACTION_MAP} />
          ) : null
        }
        description={
          displayedRow
            ? `v${displayedRow.policyVersion} · ${formatDateTime(displayedRow.createdAt)}`
            : undefined
        }
        finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
        footer={
          displayedRow?.runId ? (
            <div className="flex items-center justify-end gap-2">
              <Link
                to="/runs/$runId"
                params={{ runId: displayedRow.runId }}
                search={{ backTo }}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                查看关联运行
                <ArrowUpRight data-icon="inline-end" aria-hidden="true" />
              </Link>
            </div>
          ) : undefined
        }
      >
        {displayedRow ? (
          <div className="flex flex-col gap-6">
            <section className="flex flex-col gap-3">
              <h2 className="text-sm font-medium text-fg">事件信息</h2>
              <SecurityDetailRows
                rows={[
                  {
                    label: '命中策略',
                    value: (
                      <>
                        {displayedRow.policyName}{' '}
                        <span className="font-mono text-muted-foreground">
                          v{displayedRow.policyVersion}
                        </span>
                      </>
                    ),
                  },
                  {
                    label: '动作',
                    value: (
                      <MappedStatusBadge value={displayedRow.action} map={POLICY_ACTION_MAP} />
                    ),
                  },
                  { label: '方向', value: DIRECTION_LABEL[displayedRow.direction] },
                  {
                    label: '来源',
                    value: (
                      <>
                        {SOURCE_LABEL[displayedRow.sourceKind]}
                        <span className="ml-2 font-mono text-muted-foreground">
                          {displayedRow.sourceId}
                        </span>
                      </>
                    ),
                  },
                  {
                    label: '操作者',
                    value: displayedRow.actor ? (
                      <span className="font-mono">{displayedRow.actor}</span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    ),
                  },
                  {
                    label: '目标',
                    value: displayedRow.destination ?? (
                      <span className="text-muted-foreground">—</span>
                    ),
                  },
                  {
                    label: '触发时间',
                    value: (
                      <span className="font-mono tabular-nums">
                        {formatDateTime(displayedRow.createdAt)}
                      </span>
                    ),
                  },
                  {
                    label: '事件 ID',
                    value: <CopyableCodeRow value={displayedRow.id} label="复制事件 ID" />,
                  },
                  {
                    label: '关联运行',
                    value: displayedRow.runId ? (
                      <RunLinkRow runId={displayedRow.runId} backTo={backTo} />
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    ),
                  },
                  displayedRow.channelId
                    ? {
                        label: '关联频道',
                        value: <span className="font-mono">{displayedRow.channelId}</span>,
                      }
                    : null,
                ]}
              />
            </section>

            <section className="flex flex-col gap-2 border-t border-line pt-5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-medium text-fg">脱敏内容摘要</h2>
                {displayedRow.snippet ? (
                  <CopyButton
                    value={displayedRow.snippet}
                    label="复制摘要"
                    className="-my-1 -mr-1.5 shrink-0"
                  />
                ) : null}
              </div>
              <pre className="overflow-x-auto rounded-item border border-code-line bg-code p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">
                {displayedRow.snippet || '—'}
              </pre>
            </section>
          </div>
        ) : null}
      </InspectorSheet>
    </div>
  );
}
