import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Plus, Trash2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type { DataColumn } from '../../components/data-table.js';
import {
  ActionConfirm,
  EntityCard,
  DataView as ListDataView,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { RecordRows } from '../../components/record-rows.js';
import { ResourcePage } from '../../components/resource-page.js';
import { Badge } from '../../components/ui/badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import type { DataDomain } from '../../lib/api.js';
import { formatRelative, shortId } from '../../lib/format.js';
import { meQuery, useDataDomains, useDeleteDataDomain, useDrainPages } from '../../lib/queries.js';
import { buildFilterChips, matchesQuery, patchSearch, type SearchPatch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import { DataDomainFormDialog } from './data-domain-dialogs.js';

export function DataDomainsPage() {
  const domains = useDataDomains();
  useDrainPages(domains);
  const navigate = useNavigate({ from: '/data-domains/' });
  const location = useLocation();
  const search = useSearch({ from: '/_shell/data-domains/' });
  const me = useQuery(meQuery);
  const remove = useDeleteDataDomain();
  const [creating, setCreating] = useState(false);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const canCreate = can(me.data, 'data_domains.create');
  const canDelete = can(me.data, 'data_domains.delete');
  const query = search.q ?? '';
  const view: ListView = search.view ?? 'cards';
  const fullyLoaded = domains.data !== undefined && !domains.hasNextPage;

  const confirmDelete = useActionConfirm<DataDomain>(async (domain) => {
    await remove.mutateAsync(domain.id);
    toastSuccess('已删除数据域');
  });

  const shown = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return (domains.data ?? [])
      .filter((d) => matchesQuery([d.name, d.slug, d.datasource], needle))
      .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
  }, [domains.data, query]);

  const setSearch = (patch: SearchPatch<{ q?: string; view?: ListView }>) => {
    void navigate({
      to: '/data-domains',
      search: (current) => patchSearch(current, patch),
      replace: true,
    });
  };

  const renderActions = (domain: DataDomain) => (
    <>
      <Link
        to="/data-domains/$dataDomainId"
        params={{ dataDomainId: domain.id }}
        search={{ backTo: location.href }}
        aria-label={`进入详情：${domain.name}`}
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
      >
        进入详情
      </Link>
      {canDelete ? (
        <Button variant="destructive" size="sm" onClick={() => confirmDelete.ask(domain)}>
          <Trash2 data-icon="inline-start" /> 删除
        </Button>
      ) : null}
    </>
  );

  const columns: DataColumn<DataDomain>[] = [
    col.text('name', '名称', (d) => d.name, { locked: true, strong: true, width: '28%' }),
    col.mono('slug', '标识', (d) => d.slug, { width: '16%' }),
    col.text('datasource', '数据源', (d) => d.datasource, { muted: true, width: '16%' }),
    {
      id: 'onlineVersion',
      header: '线上版本',
      width: '16%',
      sortValue: (d) => d.onlineVersionId ?? null,
      cell: (d) =>
        d.onlineVersionId ? (
          <Badge variant="secondary">在线 {shortId(d.onlineVersionId)}</Badge>
        ) : (
          <span className="text-muted-foreground">未发布</span>
        ),
    },
    col.date('updatedAt', '更新时间', (d) => d.updatedAt, { mode: 'relative', width: '14%' }),
    col.actions(renderActions, { width: '180px' }),
  ];

  const clearQuery = () => setSearch({ q: undefined });
  const activeFilters = buildFilterChips([
    query.trim() ? { key: 'q', label: '关键词', value: query.trim(), onRemove: clearQuery } : null,
  ]);

  return (
    <ResourcePage
      section="dataDomains"
      query={query}
      onQueryChange={(next) => setSearch({ q: next || undefined })}
      count={fullyLoaded ? domains.data?.length : undefined}
      status={domains.isPending ? 'pending' : domains.isError ? 'error' : 'success'}
      actions={
        canCreate && !(domains.data && domains.data.length === 0) ? (
          <Button ref={createTriggerRef} onClick={() => setCreating(true)}>
            <Plus data-icon="inline-start" /> 新建数据域
          </Button>
        ) : null
      }
      toolbarActions={
        shown.length > 0 ? (
          <ViewToggle value={view} onChange={(next) => setSearch({ view: next })} />
        ) : undefined
      }
    >
      <ListDataView
        view={view}
        items={shown}
        itemKey={(d) => d.id}
        label="数据域列表"
        hideRowCount
        isLoading={domains.isPending}
        loadingLayout="rows"
        error={domains.isError && !domains.isFetchNextPageError ? domains.error : undefined}
        refreshError={domains.isFetchNextPageError ? domains.error : undefined}
        refreshErrorTitle="列表没有加载完"
        onRetry={() =>
          void (domains.isFetchNextPageError ? domains.fetchNextPage() : domains.refetch())
        }
        loadingRows={4}
        isEmpty={fullyLoaded && shown.length === 0}
        isFiltered={(domains.data?.length ?? 0) > 0}
        activeFilters={activeFilters}
        onClearFilters={clearQuery}
        filteredEmpty={{ title: '没有匹配的数据域' }}
        empty={{
          scale: 'page',
          specimen: 'data-domains',
          title: '创建业务数据域',
          description: '定义受控的数据模型、行级身份权限与查询审批边界。',
          action: canCreate ? (
            <Button ref={createTriggerRef} onClick={() => setCreating(true)}>
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建数据域
            </Button>
          ) : undefined,
          footer: canCreate ? undefined : '当前账户没有创建数据域的权限。',
        }}
        columns={columns}
        renderCard={(domain) => (
          <EntityCard title={domain.name} footer={renderActions(domain)}>
            <RecordRows
              rows={[
                { label: '标识', value: domain.slug, mono: true, title: domain.slug },
                { label: '数据源', value: domain.datasource },
                {
                  label: '线上版本',
                  value: domain.onlineVersionId
                    ? `在线 ${shortId(domain.onlineVersionId)}`
                    : '未发布',
                },
                { label: '更新时间', value: formatRelative(domain.updatedAt) },
              ]}
            />
          </EntityCard>
        )}
      />

      {creating ? (
        <DataDomainFormDialog
          domain={null}
          canTest
          getReturnFocus={() =>
            createTriggerRef.current?.isConnected ? createTriggerRef.current : null
          }
          onClose={() => setCreating(false)}
          onSaved={() => setCreating(false)}
        />
      ) : null}
      <ActionConfirm
        state={confirmDelete}
        title="删除数据域"
        description={(d) => `删除「${d.name}」及其全部构建版本记录，此操作不可撤销。`}
      />
    </ResourcePage>
  );
}
