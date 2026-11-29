import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Plus, Trash2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { RecordRows } from '../../components/record-rows.js';
import { ResourcePage } from '../../components/resource-page.js';
import { Badge } from '../../components/ui/badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '../../components/ui/card.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import type { DataDomain } from '../../lib/api.js';
import { formatRelative, shortId } from '../../lib/format.js';
import { meQuery, useDataDomains, useDeleteDataDomain, useDrainPages } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import { DataDomainFormDialog } from './data-domain-form-dialog.js';

export function DataDomainsPage() {
  const domains = useDataDomains();
  useDrainPages(domains);
  const navigate = useNavigate({ from: '/data-domains/' });
  const location = useLocation();
  const search = useSearch({ from: '/_shell/data-domains/' });
  const me = useQuery(meQuery);
  const remove = useDeleteDataDomain();
  const deleteTriggerRef = useRef<HTMLElement | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<DataDomain | null>(null);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const canCreate = can(me.data, 'data_domains.create');
  const canDelete = can(me.data, 'data_domains.delete');
  const query = search.q ?? '';
  const view: ListView = search.view ?? 'cards';
  const fullyLoaded = domains.data !== undefined && !domains.hasNextPage;

  const shown = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return (domains.data ?? [])
      .filter(
        (domain) =>
          domain.name.toLocaleLowerCase().includes(needle) ||
          domain.slug.toLocaleLowerCase().includes(needle) ||
          domain.datasource.toLocaleLowerCase().includes(needle),
      )
      .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
  }, [domains.data, query]);

  const setQuery = (next: string): void => {
    void navigate({
      to: '/data-domains',
      search: (current) => ({ ...current, q: next || undefined }),
      replace: true,
    });
  };

  const columns: DataColumn<DataDomain>[] = [
    col.text('name', '名称', (d) => d.name, { locked: true, strong: true, width: '28%' }),
    col.mono('slug', '标识', (d) => d.slug, { width: '16%' }),
    col.text('datasource', '数据源', (d) => d.datasource, { muted: true, width: '16%' }),
    {
      id: 'onlineVersion',
      header: '线上版本',
      width: '16%',
      sortValue: (d) => d.onlineVersionId ?? null,
      cell: (domain) =>
        domain.onlineVersionId ? (
          <Badge variant="secondary">在线 {shortId(domain.onlineVersionId)}</Badge>
        ) : (
          <span className="text-muted-foreground">未发布</span>
        ),
    },
    col.date('updatedAt', '更新时间', (d) => d.updatedAt, { mode: 'relative', width: '14%' }),
    col.actions(
      (domain) => (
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
            <Button
              variant="destructive"
              size="sm"
              onClick={(event) => {
                deleteTriggerRef.current = event.currentTarget;
                setDeleting(domain);
              }}
            >
              <Trash2 data-icon="inline-start" /> 删除
            </Button>
          ) : null}
        </>
      ),
      { width: '180px' },
    ),
  ];

  return (
    <ResourcePage
      section="dataDomains"
      query={query}
      onQueryChange={setQuery}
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
          <ViewToggle
            value={view}
            onChange={(next) =>
              void navigate({
                to: '/data-domains',
                search: (current) => ({ ...current, view: next }),
                replace: true,
              })
            }
          />
        ) : undefined
      }
    >
      <ListStateBoundary
        isLoading={domains.isPending}
        error={domains.isError && !domains.isFetchNextPageError ? domains.error : undefined}
        refreshError={domains.isFetchNextPageError ? domains.error : undefined}
        refreshErrorTitle="列表没有加载完"
        onRetry={() =>
          void (domains.isFetchNextPageError ? domains.fetchNextPage() : domains.refetch())
        }
        loadingRows={4}
        isEmpty={fullyLoaded && shown.length === 0}
        isFiltered={(domains.data?.length ?? 0) > 0}
        activeFilters={
          query.trim()
            ? [{ key: 'q', label: '关键词', value: query.trim(), onRemove: () => setQuery('') }]
            : undefined
        }
        onClearFilters={() => setQuery('')}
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
      >
        {view !== 'cards' ? (
          <DataTable
            rows={shown}
            columns={columns}
            rowKey={(d) => d.id}
            label="数据域列表"
            hideRowCount
          />
        ) : (
          <ul
            aria-label="数据域列表"
            className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2"
          >
            {shown.map((domain) => (
              <li key={domain.id} className="min-w-0">
                <Card size="sm" className="h-full">
                  <CardHeader>
                    <CardTitle className="min-w-0 truncate" title={domain.name}>
                      {domain.name}
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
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
                  </CardContent>
                  <CardFooter className="justify-end gap-2">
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
                      <Button
                        variant="destructive"
                        size="sm"
                        onClick={(event) => {
                          deleteTriggerRef.current = event.currentTarget;
                          setDeleting(domain);
                        }}
                      >
                        <Trash2 data-icon="inline-start" /> 删除
                      </Button>
                    ) : null}
                  </CardFooter>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </ListStateBoundary>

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
      {deleting ? (
        <ConfirmDialog
          open
          title="删除数据域"
          description={`删除「${deleting.name}」及其全部构建版本记录，此操作不可撤销。`}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await remove.mutateAsync(deleting.id);
            toastSuccess('已删除数据域');
          }}
          finalFocus={() =>
            deleteTriggerRef.current?.isConnected ? deleteTriggerRef.current : null
          }
        />
      ) : null}
    </ResourcePage>
  );
}
