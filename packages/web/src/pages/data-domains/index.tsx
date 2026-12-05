import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Plus, Trash2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { CrudCollection } from '../../components/crud-collection.js';
import { useInspector } from '../../components/detail-inspector.js';
import { ErrorState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import type { ListView } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import type { DataDomain } from '../../lib/api.js';
import { formatRelative as fRel, shortId as sId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import {
  col,
  DataDomainFormDialog,
  mono,
  muted,
  onlineBadge,
  pickTrigger,
  SmBtn,
} from './data-domain-dialogs.js';

const domainRows = (d: DataDomain, full?: boolean) => [
  { label: '标识', value: d.slug, mono: true, title: d.slug },
  { label: '数据源', value: d.datasource, mono: Boolean(full) },
  full
    ? { label: '查询审批', value: d.queryApprovalMode === 'all' ? '每次查询需审批' : '关闭' }
    : { label: '线上版本', value: d.onlineVersionId ? `在线 ${sId(d.onlineVersionId)}` : '未发布' },
  { label: '更新时间', value: fRel(d.updatedAt) },
  ...(full && d.description ? [{ label: '描述', value: d.description }] : []),
];

export function DataDomainsPage() {
  const domains = Q.useDataDomains();
  Q.useDrainPages(domains);
  const navigate = useNavigate({ from: '/data-domains/' });
  const location = useLocation();
  const search = useSearch({ from: '/_shell/data-domains/' });
  const me = useQuery(Q.meQuery);
  const remove = Q.useDeleteDataDomain();
  const inspector = useInspector<DataDomain>();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<DataDomain | null>(null);
  const createRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLElement | null>(null);
  const canCreate = can(me.data, 'data_domains.create');
  const canDelete = can(me.data, 'data_domains.delete');
  const query = search.q ?? '';
  const view: ListView = search.view ?? 'cards';
  const fullyLoaded = domains.data !== undefined && !domains.hasNextPage;

  const shown = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    return (domains.data ?? [])
      .filter((d) => `${d.name}\0${d.slug}\0${d.datasource}`.toLocaleLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }, [domains.data, query]);

  const setSearch = (patch: { q?: string | undefined; view?: ListView }) =>
    void navigate({ to: '/data-domains', search: (c) => ({ ...c, ...patch }), replace: true });
  const setQuery = (q: string) => setSearch({ q: q || undefined });

  const renderActions = (d: DataDomain) => (
    <div className="flex w-full justify-end gap-2">
      <Link
        to="/data-domains/$dataDomainId"
        params={{ dataDomainId: d.id }}
        search={{ backTo: location.href }}
        aria-label={`进入详情：${d.name}`}
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
      >
        进入详情
      </Link>
      {canDelete && (
        <SmBtn variant="destructive" onClick={pickTrigger(deleteRef, setDeleting, d)}>
          <Trash2 data-icon="inline-start" /> 删除
        </SmBtn>
      )}
    </div>
  );

  const nameCell = (d: DataDomain) => (
    <span className="block truncate font-medium text-fg" title={d.name}>
      {d.name}
    </span>
  );
  const verCell = (d: DataDomain) =>
    d.onlineVersionId ? (
      <Badge variant="secondary">在线 {sId(d.onlineVersionId)}</Badge>
    ) : (
      muted('未发布')
    );

  const columns = [
    col<DataDomain>('name', '名称', 'minmax(160px,1.4fr)', nameCell, {
      locked: true,
      sortValue: (d) => d.name,
    }),
    col<DataDomain>('slug', '标识', 'minmax(120px,1fr)', (d) => mono(d.slug)),
    col<DataDomain>('datasource', '数据源', 'minmax(100px,0.8fr)', (d) => muted(d.datasource)),
    col<DataDomain>('onlineVersion', '线上版本', 'minmax(110px,0.9fr)', verCell),
    col<DataDomain>('updatedAt', '更新时间', '120px', (d) => muted(fRel(d.updatedAt)), {
      sortValue: (d) => d.updatedAt,
    }),
    col<DataDomain>('actions', '操作', '170px', renderActions, { locked: true, align: 'end' }),
  ];

  const createBtn = canCreate ? (
    <Button ref={createRef} onClick={() => setCreating(true)}>
      <Plus data-icon="inline-start" aria-hidden="true" /> 新建数据域
    </Button>
  ) : undefined;
  const status = domains.isPending
    ? 'pending'
    : domains.isError && !domains.isFetchNextPageError
      ? 'error'
      : 'success';
  const chips = query.trim()
    ? [{ key: 'q', label: '关键词', value: query.trim(), onRemove: () => setQuery('') }]
    : undefined;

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
      count={fullyLoaded ? domains.data?.length : undefined}
      status={status}
      error={domains.error}
      onRetry={() => void domains.refetch()}
      headerActions={domains.data?.length === 0 ? undefined : createBtn}
      filterChips={chips}
      onClearFilters={() => setQuery('')}
      beforeContent={
        domains.isFetchNextPageError ? (
          <ErrorState
            error={domains.error}
            title="列表没有加载完"
            onRetry={() => void domains.fetchNextPage()}
          />
        ) : undefined
      }
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'data-domains',
        title: '创建业务数据域',
        description: '定义受控的数据模型、行级身份权限与查询审批边界。',
        action: createBtn,
        footer: canCreate ? undefined : '当前账户没有创建数据域的权限。',
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: '没有匹配的数据域',
        action: <SmBtn onClick={() => setQuery('')}>清除全部筛选</SmBtn>,
      }}
      card={{ title: (d) => d.name, rows: domainRows, footer: renderActions }}
      inspector={{
        item: inspector.item,
        onClose: inspector.close,
        triggerRef: inspector.triggerRef,
        title: (d) => d.name,
        eyebrow: (d) => onlineBadge(d.onlineVersionId),
        description: (d) => `${d.slug} · ${d.datasource}`,
        rows: (d) => domainRows(d, true),
        footer: renderActions,
      }}
      confirm={
        deleting
          ? {
              open: true,
              title: '删除数据域',
              description: `删除「${deleting.name}」及其全部构建版本记录，此操作不可撤销。`,
              onClose: () => setDeleting(null),
              triggerRef: deleteRef,
              onConfirm: async () => {
                await remove.mutateAsync(deleting.id);
                if (inspector.item?.id === deleting.id) inspector.close();
                toastSuccess('已删除数据域');
              },
            }
          : null
      }
      extra={
        creating && (
          <DataDomainFormDialog
            domain={null}
            canTest
            triggerRef={createRef}
            onClose={() => setCreating(false)}
          />
        )
      }
    />
  );
}
