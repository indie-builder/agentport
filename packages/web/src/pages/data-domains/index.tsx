import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { ExternalLink, Plus, Trash2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';

import {
  col,
  CrudCollection,
  mkChip,
  RowActionsMenu,
  RowActionTrigger,
  useRowActionsMenu,
} from '../../components/crud-collection.js';
import { useInspector } from '../../components/detail-inspector.js';
import { ErrorState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import type { DataDomain } from '../../lib/api.js';
import { useTriggerFocus } from '../../lib/dialog-guard.js';
import { formatRelative, shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { DataDomainFormDialog } from './data-domain-dialogs.js';
import { mono, muted, onlineBadge, SmBtn } from './data-domain-shared.js';

const domainRows = (d: DataDomain, full?: boolean) =>
  full
    ? [
        { label: '标识', value: d.slug, mono: true, title: d.slug },
        { label: '数据源', value: d.datasource, mono: true },
        { label: '查询审批', value: d.queryApprovalMode === 'all' ? '每次查询需审批' : '关闭' },
        { label: '更新时间', value: formatRelative(d.updatedAt) },
      ]
    : [
        { label: '数据源', value: d.datasource },
        { label: '线上版本', value: d.onlineVersionId ? `在线 ${shortId(d.onlineVersionId)}` : '未发布' },
        { label: '更新时间', value: formatRelative(d.updatedAt) },
      ];

const verCell = (d: DataDomain) =>
  d.onlineVersionId ? <Badge variant="secondary">在线 {shortId(d.onlineVersionId)}</Badge> : muted('未发布');

const NAME_LINK_CLS =
  'block min-w-0 truncate rounded-sm font-medium text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export function DataDomainsPage() {
  const domains = Q.useDataDomains();
  Q.useDrainPages(domains);
  const navigate = useNavigate({ from: '/data-domains/' });
  const location = useLocation();
  const search = useSearch({ from: '/_shell/data-domains/' });
  const me = useQuery(Q.meQuery).data;
  const remove = Q.useDeleteDataDomain();
  const inspector = useInspector<DataDomain>();
  const rowMenu = useRowActionsMenu<DataDomain>();
  const delFocus = useTriggerFocus();
  const createRef = useRef<HTMLButtonElement>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<DataDomain | null>(null);
  const [canCreate, canDelete] = [can(me, 'data_domains.create'), can(me, 'data_domains.delete')];
  const [query, view] = [search.q ?? '', (search.view ?? 'cards') as ListView];

  const shown = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    return (domains.data ?? [])
      .filter((d) => `${d.name}\0${d.slug}\0${d.datasource}`.toLocaleLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }, [domains.data, query]);

  const setSearch = (patch: { q?: string | undefined; view?: ListView }) =>
    void navigate({ to: '/data-domains', search: (c) => ({ ...c, ...patch }), replace: true });
  const setQuery = (q: string) => setSearch({ q: q || undefined });
  const detailTo = (d: DataDomain) => ({
    to: '/data-domains/$dataDomainId' as const,
    params: { dataDomainId: d.id },
    search: { backTo: location.href },
  });
  const nameLink = (d: DataDomain) => (
    <Link {...detailTo(d)} title={d.name} className={NAME_LINK_CLS}>
      {d.name}
    </Link>
  );
  const actCell = (d: DataDomain) => (
    <RowActionTrigger menu={rowMenu} row={d} label={`更多操作：${d.name}`} onTrigger={delFocus.capture} />
  );

  const columns = [
    col<DataDomain>('name', '名称', nameLink, { width: 'minmax(160px,1.4fr)', locked: true, sortValue: (d) => d.name }),
    col<DataDomain>('slug', '标识', (d) => mono(d.slug), { width: 'minmax(120px,1fr)' }),
    col<DataDomain>('datasource', '数据源', (d) => muted(d.datasource), { width: 'minmax(100px,0.8fr)' }),
    col<DataDomain>('onlineVersion', '线上版本', verCell, { width: 'minmax(110px,0.9fr)' }),
    col<DataDomain>('updatedAt', '更新时间', (d) => muted(formatRelative(d.updatedAt)), {
      width: '120px',
      sortValue: (d) => d.updatedAt,
    }),
    col<DataDomain>('actions', '操作', actCell, { width: '56px', locked: true, align: 'end' }),
  ];

  const createBtn = canCreate ? (
    <Button ref={createRef} onClick={() => setCreating(true)}>
      <Plus data-icon="inline-start" aria-hidden="true" /> 新建数据域
    </Button>
  ) : undefined;
  const status = domains.isPending ? 'pending' : domains.isError && !domains.isFetchNextPageError ? 'error' : 'success';

  return (
    <CrudCollection
      section="dataDomains"
      rows={shown}
      rowKey={(d) => d.id}
      rowLabel={(d) => d.name}
      columns={columns}
      tableLabel="数据域列表"
      storageKey="pace.data-domains.columns"
      view={view}
      onViewChange={shown.length > 0 ? (v) => setSearch({ view: v }) : undefined}
      onRowClick={inspector.open}
      search={query}
      onSearchChange={setQuery}
      count={domains.data !== undefined && !domains.hasNextPage ? domains.data.length : undefined}
      status={status}
      error={domains.error}
      onRetry={() => void domains.refetch()}
      headerActions={createBtn}
      filterChips={mkChip('q', '关键词', query.trim(), () => setQuery(''))}
      onClearFilters={() => setQuery('')}
      beforeContent={
        domains.isFetchNextPageError ? (
          <ErrorState error={domains.error} title="列表没有加载完" onRetry={() => void domains.fetchNextPage()} />
        ) : undefined
      }
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'data-domains',
        title: '创建业务数据域',
        description: '定义受控的数据模型、行级身份权限与查询审批边界。',
        action: canCreate ? (
          <SmBtn onClick={() => setCreating(true)}>
            <Plus data-icon="inline-start" aria-hidden="true" /> 新建数据域
          </SmBtn>
        ) : undefined,
        footer: canCreate ? undefined : '当前账户没有创建数据域的权限。',
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: '没有匹配的数据域',
        action: <SmBtn onClick={() => setQuery('')}>清除全部筛选</SmBtn>,
      }}
      card={{ title: nameLink, subtitle: (d) => <span className="font-mono">{d.slug}</span>, rows: domainRows }}
      inspector={{
        item: inspector.item,
        onClose: inspector.close,
        triggerRef: inspector.triggerRef,
        title: (d) => d.name,
        eyebrow: (d) => onlineBadge(d.onlineVersionId),
        description: (d) => d.description || undefined,
        rows: (d) => domainRows(d, true),
        footer: (d) => (
          <div className="flex w-full justify-end gap-2">
            <Link
              {...detailTo(d)}
              aria-label={`进入详情：${d.name}`}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              进入详情
            </Link>
            {canDelete && (
              <SmBtn
                variant="destructive"
                onClick={(e) => {
                  delFocus.track(e);
                  setDeleting(d);
                }}
              >
                <Trash2 data-icon="inline-start" aria-hidden="true" /> 删除
              </SmBtn>
            )}
          </div>
        ),
      }}
      confirm={
        deleting
          ? {
              open: true,
              title: '删除数据域',
              description: `删除「${deleting.name}」及其全部构建版本记录，此操作不可撤销。`,
              onClose: () => setDeleting(null),
              triggerRef: delFocus.ref,
              onConfirm: async () => {
                await remove.mutateAsync(deleting.id);
                if (inspector.item?.id === deleting.id) inspector.close();
                toastSuccess('已删除数据域');
              },
            }
          : null
      }
      extra={
        <>
          <RowActionsMenu
            menu={rowMenu}
            items={(d) => [
              { label: '进入详情', icon: ExternalLink, onSelect: () => void navigate(detailTo(d)) },
              canDelete && {
                label: '删除',
                icon: Trash2,
                danger: true,
                separatorBefore: true,
                onSelect: () => setDeleting(d),
              },
            ]}
          />
          {creating && (
            <DataDomainFormDialog domain={null} canTest triggerRef={createRef} onClose={() => setCreating(false)} />
          )}
        </>
      }
    />
  );
}
