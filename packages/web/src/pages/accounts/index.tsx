import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController, type MenuController } from '@ui-sdk/react/menu';
import {
  CirclePause,
  CirclePlay,
  EllipsisVertical,
  KeyRound,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DataColumn } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import {
  ActionConfirm,
  EntityCard,
  DataView as ListDataView,
  MappedStatusBadge,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import {
  Page,
  PageBody,
  PageHeader,
  PageSection,
  PageToolbar,
  PageTopbar,
} from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import { ActiveFilterChips } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Avatar, AvatarFallback } from '../../components/ui/avatar.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import type { Account } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import {
  meQuery,
  useAccounts,
  useDeleteAccount,
  useRoleMatrix,
  useSetAccountStatus,
} from '../../lib/queries.js';
import { buildFilterChips, patchSearch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { AccountInspectorSheet } from './account-inspector-sheet.js';
import {
  ACCOUNT_STATUS_MAP,
  type AccountStatusFilter,
  accountInitial,
  CreateAccountDialog,
  type InspectorTab,
  RoleBadges,
  type RoleDirectory,
} from './dialogs.js';

const PAGE_SIZE = 50;
const statusFilterOptions: ReadonlyArray<{ value: AccountStatusFilter; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'active', label: '启用' },
  { value: 'disabled', label: '停用' },
];

function AccountRowActions({
  account,
  canManage,
  canManageRoles,
  menu,
  onMenuTrigger,
  className,
  onInspect,
}: {
  account: Account;
  canManage: boolean;
  canManageRoles: boolean;
  menu: MenuController<Account>;
  onMenuTrigger: (trigger: HTMLElement) => void;
  className?: string | undefined;
  onInspect: (account: Account, trigger: HTMLElement) => void;
}) {
  return (
    <div className={cn('flex items-center gap-1', className)}>
      <Button
        variant="ghost"
        size="sm"
        aria-label={`查看 ${account.name} 详情`}
        onClick={(e) => {
          e.stopPropagation();
          onInspect(account, e.currentTarget);
        }}
      >
        详情
      </Button>
      {canManage || canManageRoles ? (
        <DropdownMenuTrigger
          controller={menu}
          payload={account}
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`操作 ${account.name}`}
              onFocus={(e) => onMenuTrigger(e.currentTarget)}
              onPointerDown={(e) => onMenuTrigger(e.currentTarget)}
              onClick={(e) => {
                e.stopPropagation();
                onMenuTrigger(e.currentTarget);
              }}
            >
              <EllipsisVertical aria-hidden="true" />
            </Button>
          }
        />
      ) : null}
    </div>
  );
}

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
  const remove = useDeleteAccount();
  const setStatus = useSetAccountStatus();
  const [rowMenu] = useState(() => createMenuController<Account>());
  const createTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const inspectorTriggerRef = useRef<HTMLElement | null>(null);

  const disableConfirm = useActionConfirm<Account>(async (acc) => {
    await setStatus.mutateAsync({ businessId: acc.businessId, status: 'disabled' });
    toastSuccess(`已停用 ${acc.name}`);
  });
  const deleteConfirm = useActionConfirm<Account>(async (acc) => {
    await remove.mutateAsync(acc.businessId);
    toastSuccess('已删除登录认证，业务授权仍保留');
    if (inspected?.businessId === acc.businessId) setInspected(null);
  });

  const total = accounts.data?.total ?? 0;
  const items = accounts.data?.items ?? [];
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const updateSearch = useCallback(
    (patch: Parameters<typeof patchSearch<typeof search>>[1]) =>
      void navigate({
        to: '/accounts',
        search: (cur) => patchSearch(cur, patch),
        replace: true,
      }),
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
  const activeFilters = buildFilterChips([
    Boolean(trimmedQuery) && {
      key: 'q',
      label: '关键词',
      value: trimmedQuery,
      onRemove: () => updateSearch({ q: undefined, page: 1 }),
    },
    statusFilter !== 'all' && {
      key: 'status',
      label: '状态',
      value: ACCOUNT_STATUS_MAP[statusFilter].label,
      onRemove: () => updateSearch({ status: undefined, page: 1 }),
    },
    roleFilter !== 'all' && {
      key: 'role',
      label: '角色',
      value: roleNameMap.get(roleFilter) ?? roleFilter,
      onRemove: () => updateSearch({ role: undefined, page: 1 }),
    },
  ]);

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
    (account: Account) => {
      if (account.status === 'active') {
        disableConfirm.ask(account);
        return;
      }
      setStatus.mutate(
        { businessId: account.businessId, status: 'active' },
        { onSuccess: () => toastSuccess(`已启用 ${account.name}`), onError: toastError },
      );
    },
    [disableConfirm, setStatus],
  );

  const liveInspectedAccount = inspected
    ? (items.find((i) => i.businessId === inspected.businessId) ?? inspected.snapshot)
    : null;

  const columns = useMemo<DataColumn<Account>[]>(
    () => [
      {
        id: 'account',
        header: '账户',
        locked: true,
        width: 'minmax(164px,1.5fr)',
        sortValue: (row) => row.name,
        cell: (row) => (
          <div className="flex min-w-0 items-center gap-2.5">
            <Avatar aria-hidden="true" className="size-7 shrink-0">
              <AvatarFallback>{accountInitial(row.name, row.username)}</AvatarFallback>
            </Avatar>
            <div className="flex min-w-0 flex-col">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span
                  className="min-w-0 [overflow-wrap:anywhere] font-medium text-fg"
                  title={row.name}
                >
                  {row.name}
                </span>
                {selfBusinessId === row.businessId ? (
                  <StatusBadge tone="brand" className="shrink-0">
                    当前账户
                  </StatusBadge>
                ) : null}
              </div>
              <span
                className="min-w-0 [overflow-wrap:anywhere] font-mono text-xs text-muted-foreground"
                title={`@${row.username}`}
              >
                @{row.username}
              </span>
            </div>
          </div>
        ),
      },
      col.mono('businessId', '业务 ID', (row) => row.businessId, {
        hiddenByDefault: true,
        width: 'minmax(120px,1fr)',
      }),
      {
        id: 'roles',
        header: '角色',
        width: 'minmax(112px,1fr)',
        sortValue: (row) => row.roles.map((r) => r.name).join('、') || null,
        cell: (row) => <RoleBadges roles={row.roles} limit={2} inTable />,
      },
      col.status('status', '状态', (row) => row.status, ACCOUNT_STATUS_MAP, { width: '72px' }),
      col.date('createdAt', '创建时间', (row) => row.createdAt, { mode: 'date', width: '100px' }),
      col.actions(
        (row) => (
          <AccountRowActions
            account={row}
            canManage={canManage}
            canManageRoles={canManageRoles}
            menu={rowMenu}
            onMenuTrigger={(el) => {
              menuTriggerRef.current = el;
            }}
            className="justify-end"
            onInspect={(acc, el) => openInspector(acc, 'profile', el)}
          />
        ),
        { width: '96px' },
      ),
    ],
    [canManage, canManageRoles, openInspector, rowMenu, selfBusinessId],
  );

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
        <PageSection divided={false}>
          <ListDataView
            view={view}
            items={items}
            itemKey={(a) => a.businessId}
            label="账户列表"
            isLoading={accounts.isPending}
            error={accounts.error}
            onRetry={() => void accounts.refetch()}
            loadingRows={4}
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
            columns={columns}
            rowLabel={(a) => a.name}
            storageKey="pace.accounts.columns"
            hideRowCount
            onRowClick={(a, el) => openInspector(a, 'profile', el)}
            gridClassName="grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))]"
            renderCard={(account) => (
              <EntityCard
                hover="shadow"
                title={
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <Avatar aria-hidden="true" className="size-7 shrink-0">
                      <AvatarFallback>
                        {accountInitial(account.name, account.username)}
                      </AvatarFallback>
                    </Avatar>
                    <span className="truncate">{account.name}</span>
                    {selfBusinessId === account.businessId ? (
                      <StatusBadge tone="brand" className="shrink-0">
                        当前账户
                      </StatusBadge>
                    ) : null}
                  </span>
                }
                titleAttr={account.name}
                subtitle={`@${account.username}`}
                badge={<MappedStatusBadge value={account.status} map={ACCOUNT_STATUS_MAP} />}
                footer={
                  <div className="flex w-full items-center justify-between gap-2">
                    <span
                      className="min-w-0 truncate font-mono text-xs text-muted-foreground"
                      title={account.businessId}
                    >
                      {account.businessId}
                    </span>
                    <AccountRowActions
                      account={account}
                      canManage={canManage}
                      canManageRoles={canManageRoles}
                      menu={rowMenu}
                      onMenuTrigger={(el) => {
                        menuTriggerRef.current = el;
                      }}
                      onInspect={(acc, el) => openInspector(acc, 'profile', el)}
                    />
                  </div>
                }
              >
                <RoleBadges roles={account.roles} limit={3} />
                <span
                  className="text-xs text-muted-foreground"
                  title={formatDateTime(account.createdAt)}
                >
                  创建于 {formatRelative(account.createdAt)}
                </span>
              </EntityCard>
            )}
          />
          {pages > 1 ? (
            <div className="flex items-center justify-end gap-2 pt-3 text-sm">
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
        </PageSection>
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
          onRequestToggleStatus={(acc) => toggleStatus(acc)}
          onRequestDelete={(acc) => deleteConfirm.ask(acc)}
          onClosed={() => setInspected(null)}
        />
      ) : null}
      <ActionConfirm
        state={disableConfirm}
        title={(acc) => `停用账户「${acc.name}」`}
        description="停用会立即撤销全部会话；业务数据、角色与授权保留。重新启用后需要重新登录。"
        confirmLabel="停用"
      />
      <ActionConfirm
        state={deleteConfirm}
        title={(acc) => `删除「${acc.name}」的登录认证`}
        description="只删除登录资料，业务内容、角色、专家归属与个人记忆都会保留；之后可用同一业务 ID 恢复原身份和授权。"
      />
      <DropdownMenu controller={rowMenu}>
        <DropdownMenuContent align="end" sideOffset={4} className="w-40">
          {(state) => {
            const account = state.payload as Account | undefined;
            if (!account) return null;
            return (
              <>
                <DropdownMenuGroup>
                  {canManage ? (
                    <DropdownMenuItem
                      onSelect={() => openInspector(account, 'profile', menuTriggerRef.current)}
                    >
                      <Pencil aria-hidden="true" /> 编辑资料
                    </DropdownMenuItem>
                  ) : null}
                  {canManageRoles ? (
                    <DropdownMenuItem
                      onSelect={() => openInspector(account, 'roles', menuTriggerRef.current)}
                    >
                      <ShieldCheck aria-hidden="true" /> 分配角色
                    </DropdownMenuItem>
                  ) : null}
                  {canManage ? (
                    <>
                      <DropdownMenuItem
                        onSelect={() => openInspector(account, 'security', menuTriggerRef.current)}
                      >
                        <KeyRound aria-hidden="true" /> 重置密码
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => toggleStatus(account)}>
                        {account.status === 'active' ? (
                          <CirclePause aria-hidden="true" />
                        ) : (
                          <CirclePlay aria-hidden="true" />
                        )}
                        {account.status === 'active' ? '停用' : '启用'}
                      </DropdownMenuItem>
                    </>
                  ) : null}
                </DropdownMenuGroup>
                {canManage ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onSelect={() => deleteConfirm.ask(account)}
                    >
                      <Trash2 aria-hidden="true" /> 删除认证
                    </DropdownMenuItem>
                  </>
                ) : null}
              </>
            );
          }}
        </DropdownMenuContent>
      </DropdownMenu>
    </Page>
  );
}
