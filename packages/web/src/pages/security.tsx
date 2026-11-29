import type { ContentPolicyAction, PolicyEvent, PolicySourceKind } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { ArrowUpRight, Plus, ShieldCheck } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { CopyButton } from '../components/copy-button.js';
import { CursorListFooter } from '../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../components/data-table.js';
import { FilterSelect } from '../components/filter-select.js';
import { DetailSheet, ListStateBoundary, MappedStatusBadge } from '../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from '../components/page.js';
import { Button, buttonVariants } from '../components/ui/button.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.js';
import { can } from '../lib/access.js';
import { formatDateTime, shortId } from '../lib/format.js';
import {
  meQuery,
  useSecurityApprovals,
  useSecurityEvents,
  useSecurityViolations,
} from '../lib/queries.js';
import { buildFilterChips, patchSearch } from '../lib/search.js';
import { col } from '../lib/table-columns.js';
import { ApprovalsSection } from './security/approvals-section.js';
import { PoliciesSection } from './security/policies-section.js';
import {
  ACTION_LABEL,
  CopyableCodeRow,
  DIRECTION_LABEL,
  EVENT_ACTION_OPTIONS,
  EVENT_SOURCE_OPTIONS,
  POLICY_ACTION_MAP,
  RunLinkRow,
  SECURITY_TABS,
  SecurityCountBar,
  SOURCE_LABEL,
} from './security/shared.js';
import { ViolationsSection } from './security/violations-section.js';

function PendingCountBadge({ count, hasMore }: { count: number; hasMore: boolean }) {
  if (count <= 0) return null;
  return (
    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-pill bg-warning-soft px-1.5 font-mono text-2xs font-medium leading-none text-warning tabular-nums">
      {hasMore ? `${count}+` : count}
    </span>
  );
}

function PendingApprovalsBadge() {
  const q = useSecurityApprovals('pending');
  return (
    <PendingCountBadge
      count={q.data?.pages.reduce((sum, p) => sum + p.items.length, 0) ?? 0}
      hasMore={Boolean(q.hasNextPage)}
    />
  );
}

function OpenViolationsBadge() {
  const q = useSecurityViolations('open');
  return (
    <PendingCountBadge
      count={q.data?.pages.reduce((sum, p) => sum + p.items.length, 0) ?? 0}
      hasMore={Boolean(q.hasNextPage)}
    />
  );
}

function EventsSection() {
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
  const backTo = `${location.pathname}${location.searchStr}`;

  const updateSearch = (patch: Partial<typeof search>) =>
    void navigate({ to: '/security', search: (prev) => patchSearch(prev, patch), replace: true });
  const clearFilters = () => updateSearch({ eventAction: undefined, eventSource: undefined });

  const activeFilters = buildFilterChips([
    action && {
      key: 'eventAction',
      label: '动作',
      value: ACTION_LABEL[action],
      onRemove: () => updateSearch({ eventAction: undefined }),
    },
    sourceKind && {
      key: 'eventSource',
      label: '来源',
      value: SOURCE_LABEL[sourceKind],
      onRemove: () => updateSearch({ eventSource: undefined }),
    },
  ]);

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
      <SecurityCountBar
        isPending={events.isPending}
        isError={events.isError}
        hasNextPage={Boolean(events.hasNextPage)}
        count={rows.length}
        noun="事件"
        activeFilters={activeFilters}
        isFilteredEmpty={Boolean(events.data) && rows.length === 0 && activeFilters.length > 0}
        onClearFilters={clearFilters}
        filters={
          <>
            <FilterSelect
              value={action ?? 'all'}
              onValueChange={(next) =>
                updateSearch({
                  eventAction: next === 'all' ? undefined : (next as ContentPolicyAction),
                })
              }
              options={EVENT_ACTION_OPTIONS}
              label="按动作筛选"
              className="w-32"
            />
            <FilterSelect
              value={sourceKind ?? 'all'}
              onValueChange={(next) =>
                updateSearch({
                  eventSource: next === 'all' ? undefined : (next as PolicySourceKind),
                })
              }
              options={EVENT_SOURCE_OPTIONS}
              label="按来源筛选"
              className="w-32"
            />
          </>
        }
      />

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

      <DetailSheet
        item={selectedRow}
        onClose={() => setSelectedId(null)}
        size="md"
        title={(e) => e.policyName}
        badge={(e) => <MappedStatusBadge value={e.action} map={POLICY_ACTION_MAP} />}
        description={(e) => `v${e.policyVersion} · ${formatDateTime(e.createdAt)}`}
        finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
        footer={(e) =>
          e.runId ? (
            <div className="flex items-center justify-end gap-2">
              <Link
                to="/runs/$runId"
                params={{ runId: e.runId }}
                search={{ backTo }}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                查看关联运行
                <ArrowUpRight data-icon="inline-end" aria-hidden="true" />
              </Link>
            </div>
          ) : undefined
        }
        sections={(e) => [
          {
            title: '事件信息',
            rows: [
              { label: '命中策略', value: `${e.policyName} v${e.policyVersion}` },
              {
                label: '动作',
                value: <MappedStatusBadge value={e.action} map={POLICY_ACTION_MAP} />,
              },
              { label: '方向', value: DIRECTION_LABEL[e.direction] },
              { label: '来源', value: `${SOURCE_LABEL[e.sourceKind]} · ${e.sourceId}`, mono: true },
              { label: '操作者', value: e.actor ?? '—', mono: Boolean(e.actor) },
              { label: '目标', value: e.destination ?? '—' },
              { label: '触发时间', value: formatDateTime(e.createdAt), mono: true },
              { label: '事件 ID', value: <CopyableCodeRow value={e.id} label="复制事件 ID" /> },
              {
                label: '关联运行',
                value: e.runId ? <RunLinkRow runId={e.runId} backTo={backTo} /> : '—',
              },
              ...(e.channelId ? [{ label: '关联频道', value: e.channelId, mono: true }] : []),
            ],
          },
        ]}
      >
        {(e) => (
          <section className="flex flex-col gap-2 border-t border-line pt-5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">脱敏内容摘要</h3>
              {e.snippet ? (
                <CopyButton value={e.snippet} label="复制摘要" className="-my-1 -mr-1.5 shrink-0" />
              ) : null}
            </div>
            <pre className="overflow-x-auto rounded-item border border-code-line bg-code p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">
              {e.snippet || '—'}
            </pre>
          </section>
        )}
      </DetailSheet>
    </div>
  );
}

export function SecurityPage() {
  const search = useSearch({ from: '/_shell/security' });
  const navigate = useNavigate({ from: '/security' });
  const me = useQuery(meQuery);
  const canRead = can(me.data, 'security.read');
  const canManage = can(me.data, 'security.manage');
  const tab = search.tab ?? 'policies';
  const [creatingPolicy, setCreatingPolicy] = useState(false);

  return (
    <Page>
      <Tabs
        value={tab}
        onValueChange={(next, details) => {
          details.cancel();
          if (next === tab || !SECURITY_TABS.some((item) => item.value === next)) return;
          void navigate({
            to: '/security',
            search: { ...search, tab: next as (typeof SECURITY_TABS)[number]['value'] },
            replace: true,
          });
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <PageTopbar>
          <PageHeader
            title="安全运营"
            {...(tab === 'policies' && canManage
              ? {
                  actions: (
                    <Button onClick={() => setCreatingPolicy(true)}>
                      <Plus data-icon="inline-start" aria-hidden="true" />
                      新建策略
                    </Button>
                  ),
                }
              : {})}
          />
          <PageToolbar>
            <TabsList variant="line" aria-label="安全运营分区">
              {SECURITY_TABS.map((item) => (
                <TabsTrigger key={item.value} value={item.value}>
                  {item.label}
                  {canRead && item.value === 'approvals' ? <PendingApprovalsBadge /> : null}
                  {canRead && item.value === 'violations' ? <OpenViolationsBadge /> : null}
                </TabsTrigger>
              ))}
            </TabsList>
          </PageToolbar>
        </PageTopbar>

        <PageBody>
          <TabsContent value={tab} className="min-w-0">
            {tab === 'policies' ? (
              <PoliciesSection
                canManage={canManage}
                creating={creatingPolicy}
                onCreatingChange={setCreatingPolicy}
              />
            ) : null}
            {tab === 'approvals' ? <ApprovalsSection canManage={canManage} /> : null}
            {tab === 'events' ? <EventsSection /> : null}
            {tab === 'violations' ? <ViolationsSection canManage={canManage} /> : null}
          </TabsContent>
        </PageBody>
      </Tabs>
    </Page>
  );
}
