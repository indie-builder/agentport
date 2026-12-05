import {
  accountNameSchema,
  isValidBusinessId,
  passwordSchema,
  usernameSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController, type MenuController } from '@ui-sdk/react/menu';
import {
  CirclePause,
  CirclePlay,
  EllipsisVertical,
  KeyRound,
  Pencil,
  Plus,
  Shield,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Control, FieldPath, FieldValues } from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { CopyButton } from '../components/copy-button.js';
import { CrudCollection } from '../components/crud-collection.js';
import type { DataColumn } from '../components/data-table.js';
import { DialogShell } from '../components/dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../components/draft-guard.js';
import { FilterSelect } from '../components/filter-select.js';
import { FormField } from '../components/form-dialog.js';
import { InspectorSheet } from '../components/inspector-sheet.js';
import { RecordRows } from '../components/record-rows.js';
import {
  type EmptyFilterChip,
  EmptyState,
  ErrorState,
  LoadingState,
} from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import { Avatar, AvatarFallback } from '../components/ui/avatar.js';
import { Badge } from '../components/ui/badge.js';
import { Button, buttonVariants } from '../components/ui/button.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { Dialog } from '../components/ui/dialog.js';
import * as DM from '../components/ui/dropdown-menu.js';
import * as F from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import * as Pwd from '../components/ui/password-input.js';
import * as Tabs from '../components/ui/tabs.js';
import { can } from '../lib/access.js';
import { type Account, ApiError, errorMessage } from '../lib/api.js';
import { cn } from '../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../lib/dialog-guard.js';
import { withFieldMessages } from '../lib/form.js';
import { formatDate, formatDateTime, formatRelative } from '../lib/format.js';
import * as q from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';
import { useDebouncedValue } from '../lib/use-debounced-value.js';
import { useZodForm } from '../lib/use-zod-form.js';

const PAGE_SIZE = 50;
type InspectorTab = 'profile' | 'roles' | 'security';
type StatusFilter = 'all' | Account['status'];
type RoleDir = {
  roles: Array<{ id: string; name: string }> | undefined;
  loading: boolean;
  error: unknown;
  refetch: () => void;
};

const STATUS_LABEL: Record<Account['status'], string> = { active: '启用', disabled: '停用' };
const STATUS_OPTS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'active', label: '启用' },
  { value: 'disabled', label: '停用' },
];

const initialOf = (name: string, username: string) =>
  Array.from(name.trim() || username.trim())[0]?.toLocaleUpperCase() ?? '?';
const sortedKey = (ids: readonly string[]) => [...ids].sort().join('\u0000');

const usernameField = withFieldMessages(z.string(), usernameSchema, { tooSmall: '请填写用户名。' });
const passwordField = withFieldMessages(z.string(), passwordSchema, {
  tooSmall: '密码至少 8 个字符。',
});
const nameField = z.string().superRefine((v, ctx) => {
  const res = accountNameSchema.safeParse(v.trim().length === 0 ? '' : v);
  if (res.success) return;
  for (const i of res.error.issues) {
    ctx.addIssue({ code: 'custom', message: i.code === 'too_small' ? '请填写姓名。' : i.message });
  }
});

const createSchema = z.object({
  businessId: z.string().superRefine((v, ctx) => {
    const n = [...v].length;
    const msg =
      n === 0
        ? '请填写业务 ID。'
        : n > 160
          ? '业务 ID 最多 160 个字符。'
          : /\s/u.test(v)
            ? '业务 ID 不能包含空白字符。'
            : isValidBusinessId(v)
              ? null
              : '业务 ID 不能包含控制字符。';
    if (msg) ctx.addIssue({ code: 'custom', message: msg });
  }),
  username: usernameField,
  name: nameField,
  password: passwordField,
  roleIds: z.array(z.string()),
});
const editSchema = z.object({ username: usernameField, name: nameField });
const resetPwdSchema = z
  .object({ password: passwordField, confirm: z.string() })
  .refine((v) => v.confirm === v.password, {
    message: '两次输入的密码不一致。',
    path: ['confirm'],
  });

function PwdField<T extends FieldValues>(p: {
  control: Control<T>;
  name: FieldPath<T>;
  label: string;
  required?: boolean;
  disabled: boolean;
}) {
  return (
    <FormField
      control={p.control}
      name={p.name}
      label={p.label}
      required={p.required}
      disabled={p.disabled}
    >
      {(field, { id, invalid }) => (
        <Pwd.PasswordInput
          name={field.name}
          autoComplete="new-password"
          value={field.value ?? ''}
          onValueChange={field.onChange}
          disabled={p.disabled}
        >
          <Pwd.PasswordInputControl
            id={id}
            ref={field.ref}
            onBlur={field.onBlur}
            aria-invalid={invalid}
          />
          <Pwd.PasswordInputToggle />
        </Pwd.PasswordInput>
      )}
    </FormField>
  );
}

export function AccountsPage() {
  const me = useQuery(q.meQuery);
  const s = useSearch({ from: '/_shell/accounts' });
  const navigate = useNavigate({ from: '/accounts' });
  const query = s.q ?? '';
  const statusFilter: StatusFilter = s.status ?? 'all';
  const roleFilter = s.role ?? 'all';
  const page = s.page;
  const view = s.view ?? 'table';
  const settled = useDebouncedValue(query.trim(), 300);
  const searchPending = query.trim() !== settled;

  const accounts = q.useAccounts({
    q: settled,
    ...(statusFilter === 'all' ? {} : { status: statusFilter }),
    ...(roleFilter === 'all' ? {} : { roleId: roleFilter }),
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
  });
  const canManage = can(me.data, 'accounts.manage');
  const canManageRoles = can(me.data, 'roles.manage');
  const selfId = me.data?.authenticated ? me.data.user.businessId : null;
  const roles = q.useRoleMatrix(can(me.data, 'roles.read'));
  const roleDir: RoleDir = {
    roles: roles.data?.roles,
    loading: roles.isPending,
    error: roles.error,
    refetch: () => void roles.refetch(),
  };

  const [creating, setCreating] = useState(false);
  const [inspected, setInspected] = useState<{
    businessId: string;
    snapshot: Account;
    tab: InspectorTab;
  } | null>(null);
  const [confirmAct, setConfirmAct] = useState<{
    kind: 'disable' | 'delete';
    account: Account;
  } | null>(null);
  const remove = q.useDeleteAccount();
  const setStatus = q.useSetAccountStatus();
  const [rowMenu] = useState(() => createMenuController<Account>());
  const createRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLElement | null>(null);
  const inspRef = useRef<HTMLElement | null>(null);
  const confirmRef = useRef<HTMLElement | null>(null);

  const total = accounts.data?.total ?? 0;
  const items = accounts.data?.items ?? [];
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const patch = useCallback(
    (next: Partial<typeof s>) =>
      void navigate({ to: '/accounts', search: (cur) => ({ ...cur, ...next }), replace: true }),
    [navigate],
  );
  useEffect(() => {
    if (accounts.data && page > pages) patch({ page: pages });
  }, [accounts.data, page, pages, patch]);

  const roleMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of roles.data?.roles ?? []) m.set(r.id, r.name);
    for (const a of items) for (const r of a.roles) if (!m.has(r.id)) m.set(r.id, r.name);
    return m;
  }, [roles.data?.roles, items]);

  const roleOpts = useMemo(() => {
    const list = [...roleMap.entries()].map(([value, label]) => ({ value, label }));
    if (roleFilter !== 'all' && !roleMap.has(roleFilter))
      list.push({ value: roleFilter, label: roleFilter });
    return [{ value: 'all', label: '全部角色' }, ...list];
  }, [roleMap, roleFilter]);

  const hasFilter = Boolean(settled) || statusFilter !== 'all' || roleFilter !== 'all';
  const clear = () => patch({ q: undefined, status: undefined, role: undefined, page: 1 });
  const chips: EmptyFilterChip[] = (
    [
      ['q', '关键词', query.trim() || false],
      ['status', '状态', statusFilter !== 'all' && STATUS_LABEL[statusFilter]],
      ['role', '角色', roleFilter !== 'all' && (roleMap.get(roleFilter) ?? roleFilter)],
    ] as const
  ).flatMap(([key, label, value]) =>
    value ? [{ key, label, value, onRemove: () => patch({ [key]: undefined, page: 1 }) }] : [],
  );

  const isStageEmpty = Boolean(accounts.data) && !searchPending && items.length === 0 && !hasFilter;
  const openInspector = useCallback((a: Account, tab: InspectorTab, el?: HTMLElement | null) => {
    if (el) inspRef.current = el;
    setInspected({ businessId: a.businessId, snapshot: a, tab });
  }, []);

  const toggleStatus = useCallback(
    (a: Account, el?: HTMLElement | null) => {
      if (a.status === 'active') {
        confirmRef.current = el ?? menuRef.current;
        setConfirmAct({ kind: 'disable', account: a });
        return;
      }
      setStatus.mutate(
        { businessId: a.businessId, status: 'active' },
        { onSuccess: () => toastSuccess(`已启用 ${a.name}`), onError: toastError },
      );
    },
    [setStatus],
  );

  const requestDelete = useCallback((a: Account, el?: HTMLElement | null) => {
    confirmRef.current = el ?? menuRef.current;
    setConfirmAct({ kind: 'delete', account: a });
  }, []);

  const liveInspected = inspected
    ? (items.find((a) => a.businessId === inspected.businessId) ?? inspected.snapshot)
    : null;

  const columns = useMemo<DataColumn<Account>[]>(
    () => [
      {
        id: 'account',
        header: '账户',
        locked: true,
        width: 'minmax(164px,1.5fr)',
        sortValue: (r) => r.name,
        cell: (r) => (
          <div className="flex min-w-0 items-center gap-2.5">
            <Avatar aria-hidden="true" className="size-7 shrink-0">
              <AvatarFallback>{initialOf(r.name, r.username)}</AvatarFallback>
            </Avatar>
            <div className="flex min-w-0 flex-col">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span
                  className="min-w-0 [overflow-wrap:anywhere] font-medium text-fg"
                  title={r.name}
                >
                  {r.name}
                </span>
                {selfId === r.businessId && (
                  <StatusBadge tone="brand" className="shrink-0">
                    当前账户
                  </StatusBadge>
                )}
              </div>
              <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                @{r.username}
              </span>
            </div>
          </div>
        ),
      },
      {
        id: 'businessId',
        header: '业务 ID',
        hiddenByDefault: true,
        width: 'minmax(120px,1fr)',
        sortValue: (r) => r.businessId,
        cell: (r) => (
          <span className="block min-w-0 [overflow-wrap:anywhere] font-mono text-xs text-muted-foreground">
            {r.businessId}
          </span>
        ),
      },
      {
        id: 'roles',
        header: '角色',
        width: 'minmax(112px,1fr)',
        sortValue: (r) => r.roles.map((x) => x.name).join('、') || null,
        cell: (r) => <RoleBadges roles={r.roles} limit={2} inTable />,
      },
      {
        id: 'status',
        header: '状态',
        width: '72px',
        sortValue: (r) => r.status,
        cell: (r) => (
          <StatusBadge tone={r.status === 'active' ? 'success' : 'default'}>
            {STATUS_LABEL[r.status]}
          </StatusBadge>
        ),
      },
      {
        id: 'createdAt',
        header: '创建时间',
        width: '100px',
        sortValue: (r) => Date.parse(r.createdAt),
        cell: (r) => (
          <span
            className="font-mono tabular-nums text-muted-foreground"
            title={formatDateTime(r.createdAt)}
          >
            {formatDate(r.createdAt)}
          </span>
        ),
      },
      {
        id: 'actions',
        header: '操作',
        locked: true,
        align: 'end',
        width: '96px',
        cell: (r) => (
          <RowActions
            account={r}
            canMenu={canManage || canManageRoles}
            menu={rowMenu}
            onMenu={(el) => {
              menuRef.current = el;
            }}
            className="justify-end"
            onInspect={(a, el) => openInspector(a, 'profile', el)}
          />
        ),
      },
    ],
    [canManage, canManageRoles, openInspector, rowMenu, selfId],
  );

  return (
    <CrudCollection
      title="账户"
      headerActions={
        canManage && !isStageEmpty ? (
          <Button ref={createRef} onClick={() => setCreating(true)}>
            <Plus data-icon="inline-start" aria-hidden="true" /> 新建账户
          </Button>
        ) : undefined
      }
      rows={items}
      rowKey={(a) => a.businessId}
      rowLabel={(a) => a.name}
      columns={columns}
      tableLabel="账户列表"
      storageKey="pace.accounts.columns"
      onRowClick={(a, el) => openInspector(a, 'profile', el)}
      view={view}
      onViewChange={(next) => patch({ view: next })}
      card={{
        hover: 'shadow',
        title: (a) => (
          <span className="inline-flex min-w-0 items-center gap-2">
            <Avatar aria-hidden="true" className="size-7 shrink-0">
              <AvatarFallback>{initialOf(a.name, a.username)}</AvatarFallback>
            </Avatar>
            <span className="truncate" title={a.name}>
              {a.name}
            </span>
          </span>
        ),
        badge: (a) =>
          selfId === a.businessId ? <StatusBadge tone="brand">当前账户</StatusBadge> : null,
        subtitle: (a) => `@${a.username}`,
        actions: (a) => (
          <StatusBadge tone={a.status === 'active' ? 'success' : 'default'}>
            {STATUS_LABEL[a.status]}
          </StatusBadge>
        ),
        rows: (a) => [
          { label: '角色', value: <RoleBadges roles={a.roles} limit={3} /> },
          {
            label: '创建于',
            value: formatRelative(a.createdAt),
            title: formatDateTime(a.createdAt),
          },
        ],
        footer: (a) => (
          <div className="flex w-full items-center justify-between gap-2">
            <span
              className="min-w-0 truncate font-mono text-xs text-muted-foreground"
              title={a.businessId}
            >
              {a.businessId}
            </span>
            <RowActions
              account={a}
              canMenu={canManage || canManageRoles}
              menu={rowMenu}
              onMenu={(el) => {
                menuRef.current = el;
              }}
              onInspect={(item, el) => openInspector(item, 'profile', el)}
            />
          </div>
        ),
      }}
      search={query}
      onSearchChange={(v) => patch({ q: v || undefined, page: 1 })}
      searchPlaceholder="搜索业务 ID、用户名或姓名…"
      filters={
        <>
          <FilterSelect
            value={statusFilter}
            onValueChange={(v) =>
              patch({ status: v === 'all' ? undefined : (v as Account['status']), page: 1 })
            }
            options={STATUS_OPTS}
            label="按状态筛选"
            className="w-28"
          />
          <FilterSelect
            value={roleFilter}
            onValueChange={(v) => patch({ role: v === 'all' ? undefined : v, page: 1 })}
            options={roleOpts}
            label="按角色筛选"
            className="w-36"
          />
        </>
      }
      filterChips={chips}
      onClearFilters={clear}
      status={
        accounts.isPending || searchPending ? 'pending' : accounts.isError ? 'error' : 'success'
      }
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
        action: canManage ? (
          <Button ref={createRef} onClick={() => setCreating(true)}>
            <Plus data-icon="inline-start" aria-hidden="true" /> 新建账户
          </Button>
        ) : undefined,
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
      confirm={
        confirmAct
          ? {
              open: true,
              triggerRef: confirmRef,
              onClose: () => setConfirmAct(null),
              title:
                confirmAct.kind === 'disable'
                  ? `停用账户「${confirmAct.account.name}」`
                  : `删除「${confirmAct.account.name}」的登录认证`,
              description:
                confirmAct.kind === 'disable'
                  ? '停用会立即撤销全部会话；业务数据、角色与授权保留。重新启用后需要重新登录。'
                  : '只删除登录资料，业务内容、角色、专家归属与个人记忆都会保留；之后可用同一业务 ID 恢复原身份和授权。',
              confirmLabel: confirmAct.kind === 'disable' ? '停用' : '删除',
              onConfirm: async () => {
                const { kind, account } = confirmAct;
                if (kind === 'disable') {
                  await setStatus.mutateAsync({
                    businessId: account.businessId,
                    status: 'disabled',
                  });
                  toastSuccess(`已停用 ${account.name}`);
                } else {
                  await remove.mutateAsync(account.businessId);
                  toastSuccess('已删除登录认证，业务授权仍保留');
                  if (inspected?.businessId === account.businessId) setInspected(null);
                }
              },
            }
          : null
      }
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
              finalFocus={() => (createRef.current?.isConnected ? createRef.current : null)}
              onClose={() => setCreating(false)}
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
              finalFocus={() => (inspRef.current?.isConnected ? inspRef.current : null)}
              onToggleStatus={toggleStatus}
              onDelete={requestDelete}
              onClosed={() => setInspected(null)}
            />
          )}
          <DM.DropdownMenu controller={rowMenu}>
            <DM.DropdownMenuContent align="end" sideOffset={4} className="w-40">
              {(st) => {
                const a = st.payload as Account | undefined;
                if (!a) return null;
                return (
                  <>
                    <DM.DropdownMenuGroup>
                      {canManage && (
                        <DM.DropdownMenuItem
                          onSelect={() => openInspector(a, 'profile', menuRef.current)}
                        >
                          <Pencil aria-hidden="true" /> 编辑资料
                        </DM.DropdownMenuItem>
                      )}
                      {canManageRoles && (
                        <DM.DropdownMenuItem
                          onSelect={() => openInspector(a, 'roles', menuRef.current)}
                        >
                          <ShieldCheck aria-hidden="true" /> 分配角色
                        </DM.DropdownMenuItem>
                      )}
                      {canManage && (
                        <DM.DropdownMenuItem
                          onSelect={() => openInspector(a, 'security', menuRef.current)}
                        >
                          <KeyRound aria-hidden="true" /> 重置密码
                        </DM.DropdownMenuItem>
                      )}
                      {canManage && (
                        <DM.DropdownMenuItem onSelect={() => toggleStatus(a, menuRef.current)}>
                          {a.status === 'active' ? (
                            <CirclePause aria-hidden="true" />
                          ) : (
                            <CirclePlay aria-hidden="true" />
                          )}
                          {a.status === 'active' ? '停用' : '启用'}
                        </DM.DropdownMenuItem>
                      )}
                    </DM.DropdownMenuGroup>
                    {canManage && (
                      <>
                        <DM.DropdownMenuSeparator />
                        <DM.DropdownMenuItem
                          variant="destructive"
                          onSelect={() => requestDelete(a, menuRef.current)}
                        >
                          <Trash2 aria-hidden="true" /> 删除认证
                        </DM.DropdownMenuItem>
                      </>
                    )}
                  </>
                );
              }}
            </DM.DropdownMenuContent>
          </DM.DropdownMenu>
        </>
      }
    />
  );
}

function RoleBadges(p: { roles: Account['roles']; limit: number; inTable?: boolean }) {
  if (p.roles.length === 0) {
    return (
      <span className={cn('text-muted-foreground', !p.inTable && 'text-xs')}>
        {p.inTable ? '—' : '未分配角色'}
      </span>
    );
  }
  const rest = p.roles.length - p.limit;
  return (
    <div
      className={cn('flex min-w-0 flex-wrap items-center', p.inTable ? 'gap-1' : 'gap-1.5')}
      title={p.roles.map((r) => r.name).join('、')}
    >
      {p.roles.slice(0, p.limit).map((r) => (
        <Badge
          key={r.id}
          variant="secondary"
          className={p.inTable ? 'h-auto max-w-full' : 'max-w-[120px]'}
        >
          <span
            className={
              p.inTable ? 'min-w-0 whitespace-normal [overflow-wrap:anywhere]' : 'truncate'
            }
          >
            {r.name}
          </span>
        </Badge>
      ))}
      {rest > 0 && (
        <Badge variant="outline" className="shrink-0">
          <span className="font-mono tabular-nums">+{rest}</span>
        </Badge>
      )}
    </div>
  );
}

function RowActions(p: {
  account: Account;
  canMenu: boolean;
  menu: MenuController<Account>;
  onMenu: (el: HTMLElement) => void;
  className?: string;
  onInspect: (a: Account, el: HTMLElement) => void;
}) {
  return (
    <div className={cn('flex items-center gap-1', p.className)}>
      <Button
        variant="ghost"
        size="sm"
        aria-label={`查看 ${p.account.name} 详情`}
        onClick={(e) => {
          e.stopPropagation();
          p.onInspect(p.account, e.currentTarget);
        }}
      >
        详情
      </Button>
      {p.canMenu && (
        <DM.DropdownMenuTrigger
          controller={p.menu}
          payload={p.account}
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`操作 ${p.account.name}`}
              onFocus={(e) => p.onMenu(e.currentTarget)}
              onPointerDown={(e) => p.onMenu(e.currentTarget)}
              onClick={(e) => {
                e.stopPropagation();
                p.onMenu(e.currentTarget);
              }}
            >
              <EllipsisVertical aria-hidden="true" />
            </Button>
          }
        />
      )}
    </div>
  );
}

function RoleChecks(p: {
  dir: RoleDir;
  selected: readonly string[];
  onToggle: (id: string) => void;
  disabled?: boolean;
}) {
  if (p.dir.error)
    return <ErrorState error={p.dir.error} title="角色目录没有加载出来" onRetry={p.dir.refetch} />;
  if (p.dir.loading && !p.dir.roles) return <LoadingState rows={2} />;
  if (!p.dir.roles) return null;
  if (p.dir.roles.length === 0) {
    return (
      <EmptyState
        variant="idle"
        scale="inline"
        icon={<Shield aria-hidden="true" />}
        title="还没有可分配的角色"
        action={
          <Link to="/roles" className={buttonVariants({ variant: 'link', size: 'sm' })}>
            前往角色管理
          </Link>
        }
      />
    );
  }
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-2.5">
      {p.dir.roles.map((r) => (
        <label key={r.id} htmlFor={`role-${r.id}`} className="flex items-center gap-2 text-sm">
          <Checkbox
            id={`role-${r.id}`}
            checked={p.selected.includes(r.id)}
            disabled={Boolean(p.disabled)}
            onCheckedChange={() => p.onToggle(r.id)}
          />
          {r.name}
        </label>
      ))}
    </div>
  );
}

const SecurityAction = (p: { title: string; description: string; action: ReactNode }) => (
  <section className="flex items-start justify-between gap-4 border-t border-line pt-5">
    <div className="flex min-w-0 flex-col gap-1">
      <h3 className="text-sm font-medium text-fg">{p.title}</h3>
      <p className="text-xs text-muted-foreground">{p.description}</p>
    </div>
    {p.action}
  </section>
);

function AccountInspectorSheet(p: {
  account: Account;
  initialTab: InspectorTab;
  isSelf: boolean;
  canManage: boolean;
  canManageRoles: boolean;
  roleDir: RoleDir;
  finalFocus?: () => HTMLElement | null;
  onToggleStatus: (a: Account, el: HTMLElement) => void;
  onDelete: (a: Account, el: HTMLElement) => void;
  onClosed: () => void;
}) {
  const { account } = p;
  const [tab, setTab] = useState<InspectorTab>(
    p.initialTab === 'security' && !p.canManage ? 'profile' : p.initialTab,
  );
  const [pendingTab, setPendingTab] = useState<InspectorTab | null>(null);
  const dialog = useDialogClose(p.onClosed);
  const update = q.useUpdateAccount();
  const saveRoles = q.useSetAccountRoles();
  const resetPwd = q.useResetAccountPassword();

  const profileForm = useZodForm(editSchema, {
    defaultValues: { username: account.username, name: account.name },
  });
  const pwdForm = useZodForm(resetPwdSchema, { defaultValues: { password: '', confirm: '' } });
  const initialRoles = useMemo(() => account.roles.map((r) => r.id), [account.roles]);
  const [roleIds, setRoleIds] = useState<string[]>(initialRoles);
  const [errs, setErrs] = useState<Partial<Record<InspectorTab, string>>>({});
  const [savedTab, setSavedTab] = useState<InspectorTab | null>(null);

  const dirty =
    tab === 'profile'
      ? p.canManage && savedTab !== 'profile' && profileForm.formState.isDirty
      : tab === 'roles'
        ? p.canManageRoles && savedTab !== 'roles' && sortedKey(roleIds) !== sortedKey(initialRoles)
        : p.canManage && savedTab !== 'security' && pwdForm.formState.isDirty;
  const pending = (update.isPending || saveRoles.isPending || resetPwd.isPending) && !savedTab;
  const guard = useDraftGuard(dirty, pending, dialog.close);

  const prevRef = useRef(account);
  useEffect(() => {
    const prev = prevRef.current;
    if (prev === account) return;
    prevRef.current = account;
    if (!profileForm.formState.isDirty)
      profileForm.reset({ username: account.username, name: account.name });
    const prevKey = sortedKey(prev.roles.map((r) => r.id));
    if (prevKey !== sortedKey(account.roles.map((r) => r.id))) {
      setRoleIds((cur) => (sortedKey(cur) === prevKey ? account.roles.map((r) => r.id) : cur));
    }
  }, [account, profileForm]);

  const runSave = async (kind: InspectorTab, fn: () => Promise<void>, msg: string) => {
    if (pending) return;
    setErrs((e) => ({ ...e, [kind]: undefined }));
    try {
      await fn();
      setSavedTab(kind);
      toastSuccess(msg);
      guard.finish();
    } catch (err) {
      setErrs((e) => ({ ...e, [kind]: errorMessage(err) }));
    }
  };

  const rolesUnavailable = p.roleDir.roles === undefined;
  const footerFormId =
    tab === 'profile' && p.canManage
      ? 'acct-prof'
      : tab === 'roles' && p.canManageRoles
        ? 'acct-roles'
        : null;

  return (
    <>
      <InspectorSheet
        size="md"
        open={dialog.open}
        onOpenChange={(next) => {
          if (!next) guard.close();
        }}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        title={account.name}
        eyebrow={
          <div className="flex items-center gap-1.5">
            <StatusBadge tone={account.status === 'active' ? 'success' : 'default'}>
              {STATUS_LABEL[account.status]}
            </StatusBadge>
            {p.isSelf && <StatusBadge tone="brand">当前账户</StatusBadge>}
          </div>
        }
        description={`@${account.username} · ${account.businessId}`}
        closeDisabled={pending}
        finalFocus={p.finalFocus}
        footer={
          footerFormId ? (
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={pending} onClick={guard.close}>
                取消
              </Button>
              <Button
                type="submit"
                form={footerFormId}
                disabled={pending || (tab === 'roles' && rolesUnavailable)}
                aria-busy={pending}
              >
                {pending ? '正在保存…' : '保存'}
              </Button>
            </div>
          ) : undefined
        }
      >
        <Tabs.Tabs
          value={tab}
          onValueChange={(next: InspectorTab) => {
            if (pending || next === tab) return;
            if (dirty) setPendingTab(next);
            else setTab(next);
          }}
          className="gap-5"
        >
          <div className="border-b border-line pb-1">
            <Tabs.TabsList variant="line" aria-label="账户详情分区">
              <Tabs.TabsTrigger value="profile" disabled={pending}>
                资料
              </Tabs.TabsTrigger>
              <Tabs.TabsTrigger value="roles" disabled={pending}>
                角色
              </Tabs.TabsTrigger>
              {p.canManage && (
                <Tabs.TabsTrigger value="security" disabled={pending}>
                  安全
                </Tabs.TabsTrigger>
              )}
            </Tabs.TabsList>
          </div>

          <Tabs.TabsContent value="profile" className="flex flex-col gap-5">
            <RecordRows
              rows={[
                {
                  label: '业务 ID',
                  mono: true,
                  value: (
                    <span className="inline-flex max-w-full items-center justify-end gap-1.5">
                      <span className="min-w-0 [overflow-wrap:anywhere]">{account.businessId}</span>
                      <CopyButton
                        value={account.businessId}
                        label="复制业务 ID"
                        className="-my-1 -mr-1.5 shrink-0"
                      />
                    </span>
                  ),
                },
                { label: '创建时间', value: formatDateTime(account.createdAt), mono: true },
                ...(!p.canManage
                  ? [
                      { label: '用户名', value: `@${account.username}`, mono: true },
                      { label: '姓名', value: account.name },
                    ]
                  : []),
              ]}
            />
            {p.canManage && (
              <form
                id="acct-prof"
                aria-label="编辑账户"
                noValidate
                className="border-t border-line pt-5"
                onSubmit={(e) => {
                  e.preventDefault();
                  void profileForm.handleSubmit((v) =>
                    runSave(
                      'profile',
                      async () => {
                        await update.mutateAsync({
                          businessId: account.businessId,
                          input: {
                            ...(v.username === account.username ? {} : { username: v.username }),
                            ...(v.name === account.name ? {} : { name: v.name }),
                          },
                        });
                      },
                      '账户资料已更新',
                    ),
                  )();
                }}
              >
                <F.FieldGroup className="gap-4">
                  <F.Field>
                    <F.FieldLabel htmlFor="acct-bid">业务 ID</F.FieldLabel>
                    <Input id="acct-bid" readOnly value={account.businessId} />
                  </F.Field>
                  <FormField
                    control={profileForm.control}
                    name="username"
                    label="用户名"
                    disabled={pending}
                  />
                  <FormField
                    control={profileForm.control}
                    name="name"
                    label="姓名"
                    disabled={pending}
                  />
                  <F.FieldError>{errs.profile}</F.FieldError>
                </F.FieldGroup>
              </form>
            )}
          </Tabs.TabsContent>

          <Tabs.TabsContent value="roles" className="flex flex-col gap-4">
            <p className="text-xs text-muted-foreground">角色决定该账户的页面与操作权限。</p>
            {p.canManageRoles ? (
              <form
                id="acct-roles"
                aria-label="分配角色"
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  if (rolesUnavailable)
                    return setErrs((er) => ({
                      ...er,
                      roles: '角色目录没有加载出来，请重试后再保存。',
                    }));
                  void runSave(
                    'roles',
                    async () => {
                      await saveRoles.mutateAsync({ businessId: account.businessId, roleIds });
                    },
                    '角色已更新',
                  );
                }}
              >
                <F.FieldGroup className="gap-4">
                  <F.FieldSet className="gap-2" disabled={pending}>
                    <F.FieldLegend variant="label" className="mb-2">
                      角色
                    </F.FieldLegend>
                    <RoleChecks
                      dir={p.roleDir}
                      selected={roleIds}
                      disabled={pending}
                      onToggle={(id) =>
                        setRoleIds((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]))
                      }
                    />
                  </F.FieldSet>
                  <F.FieldError>{errs.roles}</F.FieldError>
                </F.FieldGroup>
              </form>
            ) : account.roles.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {account.roles.map((r) => (
                  <Badge key={r.id} variant="secondary">
                    {r.name}
                  </Badge>
                ))}
              </div>
            ) : (
              <EmptyState
                variant="idle"
                scale="inline"
                icon={<Shield aria-hidden="true" />}
                title="暂未分配角色"
              />
            )}
          </Tabs.TabsContent>

          {p.canManage && (
            <Tabs.TabsContent value="security" className="flex flex-col gap-6">
              <section className="flex flex-col gap-4">
                <div>
                  <h3 className="text-sm font-medium text-fg">重置密码</h3>
                  <p className="text-xs text-muted-foreground">
                    重置会立即撤销该账户的全部旧会话。
                  </p>
                </div>
                <form
                  aria-label="重置密码"
                  noValidate
                  onSubmit={(e) => {
                    e.preventDefault();
                    void pwdForm.handleSubmit((v) =>
                      runSave(
                        'security',
                        async () => {
                          await resetPwd.mutateAsync({
                            businessId: account.businessId,
                            password: v.password,
                          });
                        },
                        '密码已重置',
                      ),
                    )();
                  }}
                >
                  <F.FieldGroup className="gap-4">
                    <PwdField
                      control={pwdForm.control}
                      name="password"
                      label="新密码"
                      disabled={pending}
                    />
                    <PwdField
                      control={pwdForm.control}
                      name="confirm"
                      label="确认新密码"
                      disabled={pending}
                    />
                    <F.FieldError>{errs.security}</F.FieldError>
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        disabled={pending}
                        onClick={guard.close}
                      >
                        取消
                      </Button>
                      <Button
                        type="submit"
                        disabled={pending}
                        aria-busy={pending}
                        data-agent-confirm={`重置「${account.name}」的密码并立即撤销全部旧会话`}
                      >
                        {pending ? '正在重置…' : '重置密码'}
                      </Button>
                    </div>
                  </F.FieldGroup>
                </form>
              </section>
              <SecurityAction
                title={account.status === 'active' ? '停用账户' : '启用账户'}
                description={
                  account.status === 'active'
                    ? '停用会立即撤销全部会话；业务数据、角色与授权保留。重新启用后需要重新登录。'
                    : '重新启用后该账户可再次登录，原有角色与业务授权继续生效。'
                }
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={pending}
                    className="shrink-0"
                    onClick={(e) => p.onToggleStatus(account, e.currentTarget)}
                  >
                    {account.status === 'active' ? (
                      <CirclePause data-icon="inline-start" aria-hidden="true" />
                    ) : (
                      <CirclePlay data-icon="inline-start" aria-hidden="true" />
                    )}
                    {account.status === 'active' ? '停用' : '启用'}
                  </Button>
                }
              />
              <SecurityAction
                title="删除登录认证"
                description="只删除登录资料，业务内容、角色、专家归属与个人记忆都会保留；之后可用同一业务 ID 恢复原身份和授权。"
                action={
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={pending}
                    className="shrink-0"
                    onClick={(e) => p.onDelete(account, e.currentTarget)}
                  >
                    <Trash2 data-icon="inline-start" aria-hidden="true" /> 删除认证
                  </Button>
                }
              />
            </Tabs.TabsContent>
          )}
        </Tabs.Tabs>
      </InspectorSheet>
      <DraftGuardDialogs guard={guard} draft="填写的内容会丢失。" pending={pending} />
      <ConfirmDialog
        open={pendingTab !== null}
        onClose={() => setPendingTab(null)}
        title="放弃未保存的更改？"
        description="切换标签页后填写的内容会丢失。"
        confirmLabel="放弃并切换"
        confirmDisabled={pending}
        onConfirm={async () => {
          if (pending || !pendingTab) return;
          setSavedTab(null);
          setErrs((e) => ({ ...e, [tab]: undefined }));
          if (tab === 'profile')
            profileForm.reset({ username: account.username, name: account.name });
          else if (tab === 'roles') setRoleIds(initialRoles);
          else pwdForm.reset({ password: '', confirm: '' });
          setTab(pendingTab);
        }}
      />
    </>
  );
}

function CreateAccountDialog(p: {
  canAssignRoles: boolean;
  roleDir: RoleDir;
  finalFocus?: () => HTMLElement | null;
  onClose: () => void;
}) {
  const dialog = useDialogClose(p.onClose);
  const create = q.useCreateAccount();
  const form = useZodForm(createSchema, {
    defaultValues: { businessId: '', username: '', name: '', password: '', roleIds: [] },
  });
  const roleIds = form.watch('roleIds');
  const [restoreMsg, setRestoreMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = create.isPending && !saved;
  const guard = useDraftGuard(!saved && form.formState.isDirty, pending, dialog.close);
  const rolesUnavailable = p.canAssignRoles && p.roleDir.roles === undefined;

  const submit = async (v: z.infer<typeof createSchema>, restore: boolean) => {
    if (pending) return;
    setError(null);
    if (!restore) setRestoreMsg(null);
    if (rolesUnavailable) return setError('角色目录没有加载出来，请重试后再创建。');
    try {
      await create.mutateAsync({
        businessId: v.businessId,
        username: v.username,
        name: v.name,
        password: v.password,
        restore,
        ...(p.canAssignRoles && v.roleIds.length > 0 ? { roleIds: v.roleIds } : {}),
      });
      setSaved(true);
      toastSuccess(`已创建账户 ${v.name}`);
      guard.finish();
    } catch (err) {
      if (!restore && err instanceof ApiError && err.status === 409) {
        setRestoreMsg(err.message || '该业务 ID 存在历史记录。');
        return;
      }
      setError(errorMessage(err));
    }
  };

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(pending, guard.close)}
    >
      <DialogShell
        title="新建账户"
        description="业务 ID 创建后不可修改，也不会回收给其他人。"
        className="max-w-lg sm:max-w-lg"
        closeDisabled={pending}
        finalFocus={p.finalFocus}
      >
        <form
          aria-label="新建账户"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void form.handleSubmit(
              (v) => submit(v, false),
              () => setError(null),
            )();
          }}
        >
          <F.FieldGroup className="gap-4">
            <FormField
              control={form.control}
              name="businessId"
              label="业务 ID"
              required
              disabled={pending}
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="username"
                label="用户名"
                required
                disabled={pending}
              />
              <FormField
                control={form.control}
                name="name"
                label="姓名"
                required
                disabled={pending}
              />
            </div>
            <PwdField
              control={form.control}
              name="password"
              label="初始密码"
              required
              disabled={pending}
            />
            {p.canAssignRoles && (
              <F.FieldSet className="gap-2" disabled={pending}>
                <F.FieldLegend variant="label" className="mb-2">
                  角色
                </F.FieldLegend>
                <RoleChecks
                  dir={p.roleDir}
                  selected={roleIds}
                  disabled={pending}
                  onToggle={(id) =>
                    form.setValue(
                      'roleIds',
                      roleIds.includes(id) ? roleIds.filter((x) => x !== id) : [...roleIds, id],
                      { shouldDirty: true },
                    )
                  }
                />
              </F.FieldSet>
            )}
            {restoreMsg && (
              <div className="flex flex-col gap-3 rounded-card border p-3 text-sm">
                <p className="whitespace-pre-wrap text-fg">{restoreMsg}</p>
                <p className="text-xs text-muted-foreground">
                  恢复只使用当前填写的业务 ID，不需要其他技术 ID。
                </p>
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={pending}
                    onClick={() => setRestoreMsg(null)}
                  >
                    取消恢复
                  </Button>
                  <Button
                    type="button"
                    disabled={pending || rolesUnavailable}
                    onClick={() =>
                      void form.handleSubmit(
                        (v) => submit(v, true),
                        () => setError(null),
                      )()
                    }
                  >
                    <ShieldCheck data-icon="inline-start" aria-hidden="true" /> 恢复原身份和授权
                  </Button>
                </div>
              </div>
            )}
            <F.FieldError>{error ?? undefined}</F.FieldError>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={pending} onClick={guard.close}>
                取消
              </Button>
              <Button type="submit" disabled={pending || rolesUnavailable} aria-busy={pending}>
                {pending ? '正在创建…' : '创建账户'}
              </Button>
            </div>
          </F.FieldGroup>
        </form>
        <DraftGuardDialogs guard={guard} draft="填写的内容会丢失。" pending={pending} />
      </DialogShell>
    </Dialog>
  );
}
