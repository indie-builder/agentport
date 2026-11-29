import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import { Plus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import { ActiveFilterChips, type EmptyFilterChip } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import type { Account } from '../../lib/api.js';
import {
  meQuery,
  useAccounts,
  useDeleteAccount,
  useRoleMatrix,
  useSetAccountStatus,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import {
  ACCOUNT_STATUS_MAP,
  AccountConfirmDialogs,
  AccountRowDropdown,
  type AccountStatusFilter,
  type InspectorTab,
  type RoleDirectory,
} from './account-dialogs.js';
import { AccountInspectorSheet } from './account-inspector-sheet.js';
import { AccountCardsGrid, buildAccountColumns } from './account-views.js';
import { CreateAccountDialog } from './create-account-dialog.js';

const PAGE_SIZE = 50;
const statusFilterOptions: ReadonlyArray<{ value: AccountStatusFilter; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'active', label: '启用' },
  { value: 'disabled', label: '停用' },
];

export function AccountsPage() {
  const me = useQuery(meQuery);
  const search = useSearch({ from: '/_shell/accounts' });
  const navigate = useNavigate({ from: '/accounts' });
  const query = search.q ?? '';
  const trimmedQuery = query.trim();
  const statusFilter: AccountStatusFilter = search.status ?? 'all';
  const roleFilter = search.role ?? 'all';
  const page = search.page;
  const settled = useDebouncedValue(trimmedQuery, 300);
  const searchPending = trimmedQuery !== settled;
  const accounts = useAccounts({
    q: settled,
    ...(statusFilter === 'all' ? {} : { status: statusFilter }),
    ...(roleFilter === 'all' ? {} : { roleId: roleFilter }),
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
  });
  const canManage = can(me.data, 'accounts.manage');
  const canReadRoles = can(me.data, 'roles.read');
  const canManageRoles = can(me.data, 'roles.manage');
  const selfBusinessId = me.data?.authenticated ? me.data.user.businessId : null;
  const view = search.view ?? 'table';
  const roles = useRoleMatrix(canReadRoles);
  const roleDirectory: RoleDirectory = {
    roles: roles.data?.roles,
    loading: roles.isPending,
    error: roles.error,
    refetch: () => void roles.refetch(),
  };

  const [creating, setCreating] = useState(false);
  const [inspected, setInspected] = useState<{
    businessId: string;
    snapshot: Account;
    initialTab: InspectorTab;
  } | null>(null);
  const [deleting, setDeleting] = useState<Account | null>(null);
  const [statusTarget, setStatusTarget] = useState<Account | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const closeInspectedAfterDeleteRef = useRef<string | null>(null);
  const remove = useDeleteAccount();
  const setStatus = useSetAccountStatus();
  const [rowMenu] = useState(() => createMenuController<Account>());
  const createTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const inspectorTriggerRef = useRef<HTMLElement | null>(null);
  const confirmTriggerRef = useRef<HTMLElement | null>(null);

  const total = accounts.data?.total ?? 0;
  const items = accounts.data?.items ?? [];
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const updateSearch = useCallback(
    (patch: Partial<typeof search>) =>
      void navigate({ to: '/accounts', search: (cur) => ({ ...cur, ...patch }), replace: true }),
    [navigate],
  );

  useEffect(() => {
    if (accounts.data && page > pages) updateSearch({ page: pages });
  }, [accounts.data, page, pages, updateSearch]);

  const roleNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of roles.data?.roles ?? []) map.set(r.id, r.name);
    for (const a of items) for (const r of a.roles) if (!map.has(r.id)) map.set(r.id, r.name);
    return map;
  }, [roles.data?.roles, items]);

  const roleFilterOptions = useMemo(() => {
    const entries = [...roleNameMap.entries()].map(([value, label]) => ({ value, label }));
    if (roleFilter !== 'all' && !roleNameMap.has(roleFilter))
      entries.push({ value: roleFilter, label: roleFilter });
    return [{ value: 'all', label: '全部角色' }, ...entries];
  }, [roleNameMap, roleFilter]);

  const hasFilter = Boolean(settled) || statusFilter !== 'all' || roleFilter !== 'all';
  const clearFilters = () =>
    updateSearch({ q: undefined, status: undefined, role: undefined, page: 1 });
  const activeFilters: EmptyFilterChip[] = [
    ...(trimmedQuery
      ? [
          {
            key: 'q',
            label: '关键词',
            value: trimmedQuery,
            onRemove: () => updateSearch({ q: undefined, page: 1 }),
          },
        ]
      : []),
    ...(statusFilter !== 'all'
      ? [
          {
            key: 'status',
            label: '状态',
            value: ACCOUNT_STATUS_MAP[statusFilter].label,
            onRemove: () => updateSearch({ status: undefined, page: 1 }),
          },
        ]
      : []),
    ...(roleFilter !== 'all'
      ? [
          {
            key: 'role',
            label: '角色',
            value: roleNameMap.get(roleFilter) ?? roleFilter,
            onRemove: () => updateSearch({ role: undefined, page: 1 }),
          },
        ]
      : []),
  ];

  const isStageEmpty = Boolean(accounts.data) && !searchPending && items.length === 0 && !hasFilter;
  const isFilteredEmpty =
    Boolean(accounts.data) && !searchPending && items.length === 0 && hasFilter;

  const openInspector = useCallback(
    (account: Account, initialTab: InspectorTab, trigger?: HTMLElement | null) => {
      if (trigger) inspectorTriggerRef.current = trigger;
      setInspected({ businessId: account.businessId, snapshot: account, initialTab });
    },
    [],
  );

  const toggleStatus = useCallback(
    (account: Account, trigger?: HTMLElement | null) => {
      if (account.status === 'active') {
        confirmTriggerRef.current = trigger ?? menuTriggerRef.current;
        setStatusTarget(account);
        return;
      }
      setStatus.mutate(
        { businessId: account.businessId, status: 'active' },
        { onSuccess: () => toastSuccess(`已启用 ${account.name}`), onError: toastError },
      );
    },
    [setStatus],
  );

  const requestDelete = useCallback((account: Account, trigger?: HTMLElement | null) => {
    confirmTriggerRef.current = trigger ?? menuTriggerRef.current;
    setDeleting(account);
  }, []);

  const liveInspectedAccount = inspected
    ? (items.find((i) => i.businessId === inspected.businessId) ?? inspected.snapshot)
    : null;

  const columns = useMemo(
    () =>
      buildAccountColumns({
        selfBusinessId,
        canManage,
        canManageRoles,
        rowMenu,
        onInspect: (acc, el) => openInspector(acc, 'profile', el),
        onMenuTrigger: (el) => {
          menuTriggerRef.current = el;
        },
      }),
    [canManage, canManageRoles, openInspector, rowMenu, selfBusinessId],
  );

  const confirmFinalFocus = () =>
    confirmTriggerRef.current?.isConnected
      ? confirmTriggerRef.current
      : inspectorTriggerRef.current?.isConnected
        ? inspectorTriggerRef.current
        : null;

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="账户"
          actions={
            canManage && !isStageEmpty ? (
              <Button ref={createTriggerRef} onClick={() => setCreating(true)}>
                <Plus data-icon="inline-start" aria-hidden="true" /> 新建账户
              </Button>
            ) : null
          }
        />
        <PageToolbar>
          <SearchInput
            label="搜索账户"
            placeholder="搜索业务 ID、用户名或姓名…"
            value={query}
            onChange={(next) => updateSearch({ q: next || undefined, page: 1 })}
            className="w-56 min-w-0"
          />
          <FilterSelect
            value={statusFilter}
            onValueChange={(next) =>
              updateSearch({
                status: next === 'all' ? undefined : (next as Account['status']),
                page: 1,
              })
            }
            options={statusFilterOptions}
            label="按状态筛选"
            className="w-28"
          />
          <FilterSelect
            value={roleFilter}
            onValueChange={(next) =>
              updateSearch({ role: next === 'all' ? undefined : next, page: 1 })
            }
            options={roleFilterOptions}
            label="按角色筛选"
            className="w-36"
          />
          <div className="ml-auto flex flex-wrap items-center gap-3">
            <span role="status" className="text-xs text-muted-foreground">
              {accounts.isPending || searchPending
                ? '加载中…'
                : accounts.isError
                  ? '数量不可用'
                  : `共 ${total} 个账户`}
            </span>
            <ViewToggle value={view} onChange={(next) => updateSearch({ view: next })} />
          </div>
        </PageToolbar>
        {!isFilteredEmpty && activeFilters.length > 0 ? (
          <ActiveFilterChips filters={activeFilters} onClearAll={clearFilters} />
        ) : null}
      </PageTopbar>

      <PageBody>
        <ListStateBoundary
          isLoading={accounts.isPending}
          error={accounts.error}
          onRetry={() => void accounts.refetch()}
          loadingRows={4}
          loadingLayout={view === 'cards' ? 'cards' : 'rows'}
          isEmpty={isStageEmpty || isFilteredEmpty}
          isFiltered={isFilteredEmpty}
          activeFilters={activeFilters}
          onClearFilters={clearFilters}
          filteredEmpty={{ title: '没有匹配的账户' }}
          empty={{
            scale: 'page',
            specimen: 'accounts',
            title: '创建工作区账户',
            description: '添加成员并分配角色，按权限控制对专家与资源的访问。',
            action: canManage ? (
              <Button ref={createTriggerRef} onClick={() => setCreating(true)}>
                <Plus data-icon="inline-start" aria-hidden="true" /> 新建账户
              </Button>
            ) : undefined,
          }}
        >
          {view === 'table' ? (
            <DataTable
              rows={items}
              columns={columns}
              rowKey={(a) => a.businessId}
              rowLabel={(a) => a.name}
              label="账户列表"
              storageKey="pace.accounts.columns"
              hideRowCount
              onRowClick={(a, el) => openInspector(a, 'profile', el)}
            />
          ) : (
            <AccountCardsGrid
              items={items}
              selfBusinessId={selfBusinessId}
              canManage={canManage}
              canManageRoles={canManageRoles}
              rowMenu={rowMenu}
              onInspect={(acc, el) => openInspector(acc, 'profile', el)}
              onMenuTrigger={(el) => {
                menuTriggerRef.current = el;
              }}
            />
          )}
          {pages > 1 ? (
            <div className="flex items-center justify-end gap-2 text-sm">
              <Button
                variant="outline"
                size="sm"
                disabled={page <= 1 || accounts.isFetching}
                onClick={() => updateSearch({ page: page - 1 })}
              >
                上一页
              </Button>
              <span className="text-muted-foreground">
                {page} / {pages}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={page >= pages || accounts.isFetching}
                onClick={() => updateSearch({ page: page + 1 })}
              >
                下一页
              </Button>
            </div>
          ) : null}
        </ListStateBoundary>
      </PageBody>

      {creating ? (
        <CreateAccountDialog
          canAssignRoles={canManageRoles}
          roleDirectory={roleDirectory}
          finalFocus={() =>
            createTriggerRef.current?.isConnected ? createTriggerRef.current : null
          }
          onClose={() => setCreating(false)}
        />
      ) : null}
      {inspected && liveInspectedAccount ? (
        <AccountInspectorSheet
          key={inspected.businessId}
          account={liveInspectedAccount}
          initialTab={inspected.initialTab}
          isSelf={selfBusinessId !== null && liveInspectedAccount.businessId === selfBusinessId}
          canManage={canManage}
          canManageRoles={canManageRoles}
          roleDirectory={roleDirectory}
          finalFocus={() =>
            inspectorTriggerRef.current?.isConnected ? inspectorTriggerRef.current : null
          }
          onRequestToggleStatus={toggleStatus}
          onRequestDelete={requestDelete}
          onClosed={() => setInspected(null)}
        />
      ) : null}
      <AccountConfirmDialogs
        statusTarget={statusTarget}
        deleting={deleting}
        confirmError={confirmError}
        setConfirmError={setConfirmError}
        finalFocus={confirmFinalFocus}
        onCloseStatus={() => setStatusTarget(null)}
        onConfirmDisable={async (acc) => {
          await setStatus.mutateAsync({ businessId: acc.businessId, status: 'disabled' });
          toastSuccess(`已停用 ${acc.name}`);
        }}
        onCloseDelete={() => {
          const deletedId = closeInspectedAfterDeleteRef.current;
          closeInspectedAfterDeleteRef.current = null;
          if (deletedId !== null && inspected?.businessId === deletedId) setInspected(null);
          setDeleting(null);
        }}
        onConfirmDelete={async (acc) => {
          await remove.mutateAsync(acc.businessId);
          toastSuccess('已删除登录认证，业务授权仍保留');
          closeInspectedAfterDeleteRef.current = acc.businessId;
        }}
      />
      <AccountRowDropdown
        controller={rowMenu}
        canManage={canManage}
        canManageRoles={canManageRoles}
        onInspect={(acc, tab) => openInspector(acc, tab, menuTriggerRef.current)}
        onToggleStatus={(acc) => toggleStatus(acc, menuTriggerRef.current)}
        onDelete={(acc) => requestDelete(acc, menuTriggerRef.current)}
      />
    </Page>
  );
}
