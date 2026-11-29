import { type GovernanceResource, type ResourceGrant, resourceKindSchema } from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { KeyRound, Plus, ShieldCheck } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { SelectInput } from '../../components/form-fields.js';
import { ListStateBoundary, SplitSidebarLayout } from '../../components/list-scaffold.js';
import { SearchInput } from '../../components/search-input.js';
import { EmptyState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { cn } from '../../lib/cn.js';
import {
  useDeleteResourceGrant,
  useGovernanceResources,
  useResourceGrants,
} from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';
import { GrantDialog, RESOURCE_KIND_LABEL } from './grant-dialog.js';

export function GrantsSection({ canManage }: { canManage: boolean }) {
  const search = useSearch({ from: '/_shell/governance' });
  const navigate = useNavigate({ from: '/governance' });
  const resourceKind = search.resourceKind ?? 'knowledge_base';
  const [optimisticKind, commitKind] = useOptimisticValue(resourceKind);
  const query = search.resourceQ ?? '';
  const settled = useDebouncedValue(query.trim(), 300);
  const resources = useGovernanceResources(resourceKind, settled);
  const resourceId = search.resourceId ?? '';
  const grants = useResourceGrants(resourceKind, resourceId);
  const revoke = useDeleteResourceGrant();
  const [adding, setAdding] = useState(false);
  const [revoking, setRevoking] = useState<ResourceGrant | null>(null);
  const resourceCache = useRef(new Map<string, GovernanceResource>());
  const items = resources.data ?? [];
  for (const item of items) resourceCache.current.set(`${resourceKind}:${item.id}`, item);

  const selected =
    items.find((i) => i.id === resourceId) ??
    resourceCache.current.get(`${resourceKind}:${resourceId}`) ??
    null;
  const resourceNotFound =
    resources.isSuccess && !resources.hasNextPage && !settled && resourceId.length > 0 && !selected;
  const grantRows = grants.data ?? [];

  const columns = useMemo<DataColumn<ResourceGrant>[]>(() => {
    const base: DataColumn<ResourceGrant>[] = [
      {
        id: 'account',
        header: '账户',
        locked: true,
        width: 'minmax(180px,1.5fr)',
        sortValue: (g) => g.name,
        cell: (g) => (
          <div className="min-w-0">
            <span className="block truncate font-medium text-fg" title={g.name}>
              {g.name}
            </span>
            <span
              className="block truncate font-mono text-xs text-muted-foreground"
              title={g.businessId}
            >
              {g.businessId}
            </span>
          </div>
        ),
      },
      {
        id: 'permissions',
        header: '权限',
        width: 'minmax(160px,1.2fr)',
        sortValue: (g) => (g.canManage ? 2 : 0) + (g.canUse ? 1 : 0),
        cell: (g) => (
          <div className="flex flex-wrap items-center gap-1">
            {g.canUse ? <StatusBadge>可使用</StatusBadge> : null}
            {g.canManage ? <StatusBadge>可管理</StatusBadge> : null}
            {g.accountActive ? null : <StatusBadge tone="danger">停用</StatusBadge>}
          </div>
        ),
      },
    ];
    if (canManage) {
      base.push(
        col.actions(
          (g) => (
            <Button
              variant="ghost"
              size="sm"
              aria-label={`撤销 ${g.name} 的授权`}
              onClick={() => setRevoking(g)}
            >
              撤销
            </Button>
          ),
          { width: '72px' },
        ),
      );
    }
    return base;
  }, [canManage]);

  return (
    <SplitSidebarLayout
      sidebarWidth="280px"
      sidebarClassName="gap-3 rounded-card border border-line bg-surface p-3"
      sidebar={
        <>
          <div className="flex min-w-0 flex-col gap-2">
            <SelectInput
              aria-label="资源类型"
              value={optimisticKind}
              options={resourceKindSchema.options.map((v) => ({
                value: v,
                label: RESOURCE_KIND_LABEL[v],
              }))}
              onValueChange={(next) => {
                const parsed = resourceKindSchema.safeParse(next);
                if (!parsed.success) return;
                commitKind(parsed.data, () =>
                  navigate({
                    to: '/governance',
                    search: {
                      ...search,
                      resourceKind: parsed.data,
                      resourceId: undefined,
                      resourceQ: undefined,
                    },
                    replace: true,
                  }),
                );
              }}
            />
            <SearchInput
              label="搜索资源"
              placeholder="搜索资源名称…"
              value={query}
              onChange={(next) =>
                void navigate({
                  to: '/governance',
                  search: { ...search, resourceQ: next || undefined },
                  replace: true,
                })
              }
            />
          </div>

          <nav
            aria-label="资源列表"
            className="flex min-h-[260px] max-h-[calc(100vh-280px)] min-w-0 flex-col gap-0.5 overflow-y-auto overscroll-contain"
          >
            <ListStateBoundary
              isLoading={resources.isPending}
              loadingRows={4}
              error={resources.data === undefined ? resources.error : undefined}
              refreshError={
                resources.data !== undefined && resources.isError ? resources.error : undefined
              }
              onRetry={() => void resources.refetch()}
              isEmpty={items.length === 0}
              isFiltered
              filteredEmpty={{ scale: 'inline', title: '没有匹配的资源' }}
            >
              {items.map((item) => {
                const active = item.id === resourceId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() =>
                      void navigate({
                        to: '/governance',
                        search: { ...search, resourceId: item.id },
                        replace: true,
                      })
                    }
                    className={cn(
                      'flex min-w-0 flex-col gap-0.5 rounded-item px-2.5 py-2 text-left transition-colors duration-150 ease-out-soft focus-visible:ring-1 focus-visible:ring-ring',
                      active ? 'bg-selected text-fg' : 'text-fg hover:bg-hover',
                    )}
                  >
                    <span
                      className={cn('block min-w-0 truncate text-sm', active && 'font-medium')}
                      title={item.name}
                    >
                      {item.name}
                    </span>
                    {item.ownerName ? (
                      <span className="block min-w-0 truncate text-xs text-muted-foreground">
                        {item.ownerName}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </ListStateBoundary>
          </nav>

          <CursorListFooter query={resources} label="资源" />
        </>
      }
    >
      {resourceId.length === 0 ? (
        <EmptyState
          variant="idle"
          scale="section"
          icon={<KeyRound className="size-5" aria-hidden="true" />}
          title="先选择一个资源"
          description="在左侧选择具体知识库、数据域、技能、连接器、插件或运行环境，查看并分配细粒度权限。"
        />
      ) : resourceNotFound ? (
        <EmptyState
          variant="idle"
          scale="section"
          icon={<KeyRound className="size-5" aria-hidden="true" />}
          title="未找到该资源"
          description="该资源可能已被删除，或当前账户无权查看，请在左侧重新选择。"
        />
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span
                className="min-w-0 truncate text-base font-medium text-fg"
                title={selected?.name ?? resourceId}
              >
                {selected?.name ?? resourceId}
              </span>
              <StatusBadge>{RESOURCE_KIND_LABEL[resourceKind]}</StatusBadge>
              {selected?.ownerName ? (
                <span className="text-xs text-muted-foreground">所有者：{selected.ownerName}</span>
              ) : null}
            </div>
            {canManage ? (
              <Button disabled={grants.isPending} onClick={() => setAdding(true)}>
                <Plus data-icon="inline-start" aria-hidden="true" /> 新增授权
              </Button>
            ) : null}
          </div>

          <ListStateBoundary
            isLoading={grants.isPending}
            loadingRows={3}
            error={grants.data === undefined ? grants.error : undefined}
            refreshError={grants.data !== undefined && grants.isError ? grants.error : undefined}
            onRetry={() => void grants.refetch()}
            isEmpty={grantRows.length === 0}
            empty={{
              icon: <ShieldCheck className="size-5" aria-hidden="true" />,
              title: '暂未配置额外授权',
              description: '当前仅资源所有者与平台管理员可访问。',
              action: canManage ? (
                <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
                  新增授权
                </Button>
              ) : undefined,
            }}
          >
            <DataTable
              rows={grantRows}
              columns={columns}
              rowKey={(g) => `${g.resourceKind}-${g.resourceId}-${g.businessId}`}
              rowLabel={(g) => g.name}
              label="资源授权列表"
              storageKey="pace.governance.grants-columns"
            />
          </ListStateBoundary>
        </>
      )}

      {adding && !resourceNotFound ? (
        <GrantDialog
          resourceKind={resourceKind}
          resourceId={resourceId}
          resourceName={selected?.name ?? resourceId}
          existing={grantRows}
          onClose={() => setAdding(false)}
        />
      ) : null}
      {revoking ? (
        <ConfirmDialog
          open
          title="撤销资源授权"
          description={`撤销后「${revoking.name}」将失去对该资源的${revoking.canManage ? '管理' : '使用'}权限。`}
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            await revoke.mutateAsync(revoking);
            toastSuccess('授权已撤销');
          }}
        />
      ) : null}
    </SplitSidebarLayout>
  );
}
