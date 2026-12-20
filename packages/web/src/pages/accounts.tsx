import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { InviteLinksDialog } from '../components/accounts/invite-links-dialog.js';
import * as CC from '../components/crud-collection.js';
import { FilterSelect } from '../components/filter-select.js';
import { StatusBadge } from '../components/status-badge.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { can } from '../lib/access.js';
import type { Account } from '../lib/api.js';
import { pickAvatarTone } from '../lib/avatar-tone.js';
import { cn } from '../lib/cn.js';
import { useTriggerFocus } from '../lib/dialog-guard.js';
import { formatDate, formatDateTime } from '../lib/format.js';
import * as q from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';
import { useDebouncedValue } from '../lib/use-debounced-value.js';
import { AccountInspectorSheet } from './accounts/account-inspector-sheet.js';
import { CreateAccountDialog } from './accounts/create-account-dialog.js';
import { MSG, type RoleDir, STATUS_LABEL, stBadge, type Tab } from './accounts/shared.js';

const PAGE_SIZE = 50;
const STATUS_OPTS = CC.toOpts(STATUS_LABEL, '全部状态');
const initialOf = (n: string, u: string) => Array.from(n.trim() || u.trim())[0]?.toLocaleUpperCase() ?? '?';

const roleBadges = (roles: Account['roles']) => {
  if (!roles.length) return <span className="text-muted-foreground">—</span>;
  const rest = roles.length - 2;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1" title={roles.map((r) => r.name).join('、')}>
      {roles.slice(0, 2).map((r) => (
        <Badge key={r.id} variant="secondary" className="h-auto max-w-full">
          <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{r.name}</span>
        </Badge>
      ))}
      {rest > 0 && (
        <Badge variant="outline" className="shrink-0">
          <span className="font-mono tabular-nums">+{rest}</span>
        </Badge>
      )}
    </div>
  );
};

export function AccountsPage() {
  const me = useQuery(q.meQuery).data;
  const s = useSearch({ from: '/_shell/accounts' });
  const navigate = useNavigate({ from: '/accounts' });
  const [query, statusFilter, roleFilter, page, view] = [
    s.q ?? '',
    s.status ?? ('all' as const),
    s.role ?? 'all',
    s.page,
    s.view ?? ('table' as const),
  ];
  const settled = useDebouncedValue(query.trim(), 300);
  const searchPending = query.trim() !== settled;

  const accounts = q.useAccounts({
    q: settled,
    ...(statusFilter !== 'all' && { status: statusFilter }),
    ...(roleFilter !== 'all' && { roleId: roleFilter }),
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
  });
  const [canManage, canManageRoles] = [can(me, 'accounts.manage'), can(me, 'roles.manage')];
  const [canReadGovernance, canManageGovernance] = [can(me, 'governance.read'), can(me, 'governance.manage')];
  const selfId = me?.authenticated ? me.user.businessId : null;
  const roles = q.useRoleMatrix(can(me, 'roles.read'));
  const roleDir: RoleDir = {
    roles: roles.data?.roles,
    loading: roles.isPending,
    error: roles.error,
    refetch: () => void roles.refetch(),
  };

  const [creating, setCreating] = useState(false);
  const [invitesOpen, setInvitesOpen] = useState(false);
  const [inspected, setInspected] = useState<{ businessId: string; snapshot: Account; tab: Tab } | null>(null);
  const [confirmAct, setConfirmAct] = useState<{ kind: 'disable' | 'delete'; account: Account } | null>(null);
  const [remove, setStatus, rowMenu] = [q.useDeleteAccount(), q.useSetAccountStatus(), CC.useRowActionsMenu<Account>()];
  const inspCloseRef = useRef<(() => void) | null>(null);
  const menuFocus = useTriggerFocus();
  const inspFocus = useTriggerFocus();
  const confirmFocus = useTriggerFocus();
  const createFocus = useTriggerFocus();
  const inviteFocus = useTriggerFocus();

  const total = accounts.data?.total ?? 0;
  const items = useMemo(() => accounts.data?.items ?? [], [accounts.data?.items]);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const patch = (next: Partial<typeof s>) =>
    void navigate({ to: '/accounts', search: (cur) => ({ ...cur, ...next }), replace: true });
  useEffect(() => {
    if (accounts.data && page > pages)
      void navigate({ to: '/accounts', search: (cur) => ({ ...cur, page: pages }), replace: true });
  }, [accounts.data, page, pages, navigate]);

  const roleMap = useMemo(() => {
    const m = new Map<string, string>((roles.data?.roles ?? []).map((r) => [r.id, r.name]));
    for (const a of items) for (const r of a.roles) if (!m.has(r.id)) m.set(r.id, r.name);
    return m;
  }, [roles.data?.roles, items]);
  const roleOpts = [
    { value: 'all', label: '全部角色' },
    ...[...roleMap.entries()].map(([value, label]) => ({ value, label })),
    ...(roleFilter !== 'all' && !roleMap.has(roleFilter) ? [{ value: roleFilter, label: roleFilter }] : []),
  ];
  const clear = () => patch({ q: undefined, status: undefined, role: undefined, page: 1 });
  const chips = [
    ...CC.mkChip('q', '关键词', query.trim() || false, () => patch({ q: undefined, page: 1 })),
    ...CC.mkChip('status', '状态', statusFilter !== 'all' && STATUS_LABEL[statusFilter], () =>
      patch({ status: undefined, page: 1 }),
    ),
    ...CC.mkChip('role', '角色', roleFilter !== 'all' && (roleMap.get(roleFilter) ?? roleFilter), () =>
      patch({ role: undefined, page: 1 }),
    ),
  ];
  const isStageEmpty =
    Boolean(accounts.data) &&
    !searchPending &&
    !items.length &&
    !settled &&
    statusFilter === 'all' &&
    roleFilter === 'all';

  const openInsp = (a: Account, tab: Tab, el?: HTMLElement | null) => {
    if (el) inspFocus.capture(el);
    setInspected({ businessId: a.businessId, snapshot: a, tab });
  };
  const onAccountAct = (kind: 'toggle' | 'delete', a: Account, el?: HTMLElement | null) => {
    if (kind === 'toggle' && a.status !== 'active')
      return setStatus.mutate(
        { businessId: a.businessId, status: 'active' },
        { onSuccess: () => toastSuccess(`已启用 ${a.name}`), onError: toastError },
      );
    confirmFocus.capture(el ?? menuFocus.ref.current);
    setConfirmAct({ kind: kind === 'toggle' ? 'disable' : 'delete', account: a });
  };

  const liveInspected = inspected
    ? (items.find((a) => a.businessId === inspected.businessId) ?? inspected.snapshot)
    : null;
  const inviteBtn = canReadGovernance ? (
    <Button
      variant="outline"
      onClick={(e) => {
        inviteFocus.track(e);
        setInvitesOpen(true);
      }}
    >
      <I.Link2 data-icon="inline-start" aria-hidden="true" /> 邀请链接
    </Button>
  ) : undefined;
  const createBtn = canManage ? (
    <Button
      onClick={(e) => {
        createFocus.track(e);
        setCreating(true);
      }}
    >
      <I.Plus data-icon="inline-start" aria-hidden="true" /> 新建账户
    </Button>
  ) : undefined;
  const headerActions =
    inviteBtn || (!isStageEmpty && createBtn) ? (
      <>
        {inviteBtn}
        {!isStageEmpty && createBtn}
      </>
    ) : undefined;
  const cellAcct = (r: Account) => (
    <div className="flex min-w-0 items-center gap-2.5">
      <span
        aria-hidden="true"
        className={cn(
          'flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-medium text-surface select-none',
          pickAvatarTone(r.username),
        )}
      >
        {initialOf(r.name, r.username)}
      </span>
      <div className="flex min-w-0 flex-col">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="min-w-0 [overflow-wrap:anywhere] font-medium text-fg" title={r.name}>
            {r.name}
          </span>
          {selfId === r.businessId && (
            <StatusBadge tone="brand" className="shrink-0">
              当前账户
            </StatusBadge>
          )}
        </div>
        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">@{r.username}</span>
      </div>
    </div>
  );
  const cellAct = (r: Account) => (
    <div className="flex items-center justify-end gap-1">
      <Button
        variant="ghost"
        size="sm"
        aria-label={`查看 ${r.name} 详情`}
        onClick={(e) => {
          e.stopPropagation();
          openInsp(r, 'profile', e.currentTarget);
        }}
      >
        详情
      </Button>
      {(canManage || canManageRoles) && (
        <CC.RowActionTrigger menu={rowMenu} row={r} label={`操作 ${r.name}`} onTrigger={menuFocus.capture} />
      )}
    </div>
  );
  const columns = [
    CC.col<Account>('account', '账户', cellAcct, {
      locked: true,
      width: 'minmax(164px,1.5fr)',
      sortValue: (r) => r.name,
    }),
    CC.col<Account>(
      'businessId',
      '业务 ID',
      (r) => (
        <span className="block min-w-0 [overflow-wrap:anywhere] font-mono text-xs text-muted-foreground">
          {r.businessId}
        </span>
      ),
      { hiddenByDefault: true, width: 'minmax(120px,1fr)', sortValue: (r) => r.businessId },
    ),
    CC.col<Account>('roles', '角色', (r) => roleBadges(r.roles), {
      width: 'minmax(112px,1fr)',
      sortValue: (r) => r.roles.map((x) => x.name).join('、') || null,
    }),
    CC.col<Account>('status', '状态', (r) => stBadge(r.status), { width: '72px', sortValue: (r) => r.status }),
    CC.col<Account>(
      'createdAt',
      '创建时间',
      (r) => (
        <span className="font-mono tabular-nums text-muted-foreground" title={formatDateTime(r.createdAt)}>
          {formatDate(r.createdAt)}
        </span>
      ),
      { width: '100px', sortValue: (r) => Date.parse(r.createdAt) },
    ),
    CC.col<Account>('actions', '操作', cellAct, { locked: true, align: 'end', width: '96px' }),
  ];

  const confirm = confirmAct && {
    open: true,
    triggerRef: confirmFocus.ref,
    onClose: () => setConfirmAct(null),
    title:
      confirmAct.kind === 'disable'
        ? `停用账户「${confirmAct.account.name}」`
        : `删除「${confirmAct.account.name}」的登录认证`,
    description: confirmAct.kind === 'disable' ? MSG.disable : MSG.del,
    confirmLabel: confirmAct.kind === 'disable' ? '停用' : '删除',
    onConfirm: async () => {
      const { kind, account } = confirmAct;
      if (kind === 'disable') {
        await setStatus.mutateAsync({ businessId: account.businessId, status: 'disabled' });
        return toastSuccess(`已停用 ${account.name}`);
      }
      await remove.mutateAsync(account.businessId);
      toastSuccess('已删除登录认证，业务授权仍保留');
      if (inspected?.businessId === account.businessId) (inspCloseRef.current ?? (() => setInspected(null)))();
    },
  };

  return (
    <CC.CrudCollection
      title="账户"
      headerActions={headerActions}
      rows={items}
      rowKey={(a) => a.businessId}
      rowLabel={(a) => a.name}
      columns={columns}
      tableLabel="账户列表"
      storageKey="pace.accounts.columns"
      onRowClick={(a, el) => openInsp(a, 'profile', el)}
      view={view}
      onViewChange={(next) => patch({ view: next })}
      card={{ hover: 'shadow' }}
      search={query}
      onSearchChange={(v) => patch({ q: v || undefined, page: 1 })}
      searchPlaceholder="搜索业务 ID、用户名或姓名…"
      activeFilterCount={(statusFilter !== 'all' ? 1 : 0) + (roleFilter !== 'all' ? 1 : 0)}
      menuFilters={
        <>
          <FilterSelect
            value={statusFilter}
            onValueChange={(v) => patch({ status: v === 'all' ? undefined : (v as Account['status']), page: 1 })}
            options={STATUS_OPTS}
            label="按状态筛选"
            className="w-full"
          />
          <FilterSelect
            value={roleFilter}
            onValueChange={(v) => patch({ role: v === 'all' ? undefined : v, page: 1 })}
            options={roleOpts}
            label="按角色筛选"
            className="w-full"
          />
        </>
      }
      filterChips={chips}
      onClearFilters={clear}
      status={accounts.isPending || searchPending ? 'pending' : accounts.isError ? 'error' : 'success'}
      error={accounts.error}
      onRetry={() => void accounts.refetch()}
      count={total}
      countLabel="个账户"
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'accounts',
        title: '创建工作区账户',
        description: '添加成员并分配角色，按权限控制对专家与资源的访问。',
        action: createBtn,
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: '没有匹配的账户',
        action: (
          <Button variant="outline" size="sm" onClick={clear}>
            清除全部筛选
          </Button>
        ),
      }}
      confirm={confirm}
      extra={
        <>
          {pages > 1 && (
            <div className="flex items-center justify-end gap-2 text-sm">
              <Button
                variant="outline"
                size="sm"
                disabled={page <= 1 || accounts.isFetching}
                onClick={() => patch({ page: page - 1 })}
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
                onClick={() => patch({ page: page + 1 })}
              >
                下一页
              </Button>
            </div>
          )}
          {creating && (
            <CreateAccountDialog
              canAssignRoles={canManageRoles}
              roleDir={roleDir}
              finalFocus={createFocus.finalFocus}
              onClose={() => setCreating(false)}
            />
          )}
          {invitesOpen && (
            <InviteLinksDialog
              canManage={canManageGovernance}
              roles={roles.data?.roles ?? []}
              finalFocus={inviteFocus.finalFocus}
              onClose={() => setInvitesOpen(false)}
            />
          )}
          {inspected && liveInspected && (
            <AccountInspectorSheet
              key={inspected.businessId}
              account={liveInspected}
              initialTab={inspected.tab}
              isSelf={selfId === liveInspected.businessId}
              canManage={canManage}
              canManageRoles={canManageRoles}
              roleDir={roleDir}
              finalFocus={inspFocus.finalFocus}
              onAct={onAccountAct}
              closeRef={inspCloseRef}
              onClosed={() => {
                inspCloseRef.current = null;
                setInspected(null);
              }}
            />
          )}
          <CC.RowActionsMenu
            menu={rowMenu}
            items={(a) => {
              const el = menuFocus.ref.current;
              return [
                canManage && { label: '编辑资料', icon: I.Pencil, onSelect: () => openInsp(a, 'profile', el) },
                canManageRoles && { label: '分配角色', icon: I.ShieldCheck, onSelect: () => openInsp(a, 'roles', el) },
                canManage && { label: '重置密码', icon: I.KeyRound, onSelect: () => openInsp(a, 'security', el) },
                canManage && {
                  label: a.status === 'active' ? '停用' : '启用',
                  icon: a.status === 'active' ? I.CirclePause : I.CirclePlay,
                  onSelect: () => onAccountAct('toggle', a, el),
                },
                canManage && {
                  label: '删除认证',
                  icon: I.Trash2,
                  danger: true,
                  separatorBefore: true,
                  onSelect: () => onAccountAct('delete', a, el),
                },
              ];
            }}
          />
        </>
      }
    />
  );
}
