import { accountNameSchema, isValidBusinessId, passwordSchema, usernameSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { type FormEvent, type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { type Control, Controller, type FieldPath, type FieldValues } from 'react-hook-form';
import { z } from 'zod';

import { ConfirmDialog } from '../components/confirm-dialog.js';
import { CopyButton } from '../components/copy-button.js';
import * as CC from '../components/crud-collection.js';
import { DraftGuardDialogs, useDraftGuard } from '../components/draft-guard.js';
import { FilterSelect } from '../components/filter-select.js';
import { FormDialog, FormField } from '../components/form-dialog.js';
import { InspectorSheet } from '../components/inspector-sheet.js';
import { type RecordRow, RecordRows } from '../components/record-rows.js';
import { EmptyState, ErrorState, LoadingState } from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import { Avatar, AvatarFallback } from '../components/ui/avatar.js';
import { Badge } from '../components/ui/badge.js';
import { Button, buttonVariants } from '../components/ui/button.js';
import { Checkbox } from '../components/ui/checkbox.js';
import * as F from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import * as Pwd from '../components/ui/password-input.js';
import * as Tabs from '../components/ui/tabs.js';
import { can } from '../lib/access.js';
import { type Account, ApiError, errorMessage } from '../lib/api.js';
import { focusOf, useDialogClose, useTriggerFocus } from '../lib/dialog-guard.js';
import { applyProblemToForm } from '../lib/form.js';
import { formatDate, formatDateTime } from '../lib/format.js';
import * as q from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';
import { useDebouncedValue } from '../lib/use-debounced-value.js';
import { useZodForm } from '../lib/use-zod-form.js';

const PAGE_SIZE = 50;
type Tab = 'profile' | 'roles' | 'security';
type RoleDir = {
  roles?: { id: string; name: string }[] | undefined;
  loading: boolean;
  error: unknown;
  refetch: () => void;
};

const STATUS_LABEL: Record<Account['status'], string> = { active: '启用', disabled: '停用' };
const STATUS_OPTS = CC.toOpts(STATUS_LABEL, '全部状态');
const MSG = {
  disable: '停用会立即撤销全部会话；业务数据、角色与授权保留。重新启用后需要重新登录。',
  enable: '重新启用后该账户可再次登录，原有角色与业务授权继续生效。',
  del: '只删除登录资料，业务内容、角色、专家归属与个人记忆都会保留；之后可用同一业务 ID 恢复原身份和授权。',
};
const initialOf = (n: string, u: string) => Array.from(n.trim() || u.trim())[0]?.toLocaleUpperCase() ?? '?';
const sortedKey = (ids: readonly string[]) => [...ids].sort().join('\u0000');
const toggleId = (ids: readonly string[], id: string) =>
  ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
const onSub = (fn: () => void) => (e: FormEvent) => {
  e.preventDefault();
  fn();
};
const stBadge = (st: Account['status']) => (
  <StatusBadge tone={st === 'active' ? 'success' : 'default'}>{STATUS_LABEL[st]}</StatusBadge>
);
const checkBid = (v: string) => {
  const n = Array.from(v).length;
  if (!n) return '请填写业务 ID。';
  if (n > 160) return '业务 ID 最多 160 个字符。';
  if (/\s/u.test(v)) return '业务 ID 不能包含空白字符。';
  return isValidBusinessId(v) ? null : '业务 ID 不能包含控制字符。';
};
const nameField = z
  .string()
  .refine((v) => v.trim().length > 0, '请填写姓名。')
  .pipe(accountNameSchema);
const createSchema = z.object({
  businessId: z.string().superRefine((v, ctx) => {
    const m = checkBid(v);
    if (m) ctx.addIssue({ code: 'custom', message: m });
  }),
  username: usernameSchema,
  name: nameField,
  password: passwordSchema,
  roleIds: z.array(z.string()),
});
const editSchema = z.object({ username: usernameSchema, name: nameField });
const resetPwdSchema = z
  .object({ password: passwordSchema, confirm: z.string() })
  .refine((v) => v.confirm === v.password, { message: '两次输入的密码不一致。', path: ['confirm'] });

const PwdField = <T extends FieldValues>(p: {
  control: Control<T>;
  name: FieldPath<T>;
  label: string;
  required?: boolean;
  disabled: boolean;
}) => (
  <FormField control={p.control} name={p.name} label={p.label} required={p.required} disabled={p.disabled}>
    {(f, { id, invalid }) => (
      <Pwd.PasswordInput
        name={f.name}
        autoComplete="new-password"
        value={f.value ?? ''}
        onValueChange={f.onChange}
        disabled={p.disabled}
      >
        <Pwd.PasswordInputControl id={id} ref={f.ref} onBlur={f.onBlur} aria-invalid={invalid} />
        <Pwd.PasswordInputToggle />
      </Pwd.PasswordInput>
    )}
  </FormField>
);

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

function RoleFieldSet(p: {
  dir: RoleDir;
  selected: readonly string[];
  onToggle: (id: string) => void;
  disabled: boolean;
}) {
  const { dir } = p;
  let body: ReactNode = null;
  if (dir.error) body = <ErrorState error={dir.error} title="角色目录没有加载出来" onRetry={dir.refetch} />;
  else if (dir.loading && !dir.roles) body = <LoadingState rows={2} />;
  else if (dir.roles && !dir.roles.length) {
    body = (
      <EmptyState
        variant="idle"
        scale="inline"
        icon={<I.Shield aria-hidden="true" />}
        title="还没有可分配的角色"
        action={
          <Link to="/roles" className={buttonVariants({ variant: 'link', size: 'sm' })}>
            前往角色管理
          </Link>
        }
      />
    );
  } else if (dir.roles) {
    body = (
      <div className="flex flex-wrap gap-x-5 gap-y-2.5">
        {dir.roles.map((r) => (
          <label key={r.id} htmlFor={`role-${r.id}`} className="flex items-center gap-2 text-sm">
            <Checkbox
              id={`role-${r.id}`}
              checked={p.selected.includes(r.id)}
              disabled={p.disabled}
              onCheckedChange={() => p.onToggle(r.id)}
            />
            {r.name}
          </label>
        ))}
      </div>
    );
  }
  return (
    <F.FieldSet className="gap-2" disabled={p.disabled}>
      <F.FieldLegend variant="label" className="mb-2">
        角色
      </F.FieldLegend>
      {body}
    </F.FieldSet>
  );
}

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
  const selfId = me?.authenticated ? me.user.businessId : null;
  const roles = q.useRoleMatrix(can(me, 'roles.read'));
  const roleDir: RoleDir = {
    roles: roles.data?.roles,
    loading: roles.isPending,
    error: roles.error,
    refetch: () => void roles.refetch(),
  };

  const [creating, setCreating] = useState(false);
  const [inspected, setInspected] = useState<{ businessId: string; snapshot: Account; tab: Tab } | null>(null);
  const [confirmAct, setConfirmAct] = useState<{ kind: 'disable' | 'delete'; account: Account } | null>(null);
  const [remove, setStatus, rowMenu] = [q.useDeleteAccount(), q.useSetAccountStatus(), CC.useRowActionsMenu<Account>()];
  const [createRef, inspCloseRef] = [useRef<HTMLButtonElement | null>(null), useRef<(() => void) | null>(null)];
  const [menuFocus, inspFocus, confirmFocus] = [useTriggerFocus(), useTriggerFocus(), useTriggerFocus()];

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
  const createBtn = canManage ? (
    <Button ref={createRef} onClick={() => setCreating(true)}>
      <I.Plus data-icon="inline-start" aria-hidden="true" /> 新建账户
    </Button>
  ) : undefined;
  const cellAcct = (r: Account) => (
    <div className="flex min-w-0 items-center gap-2.5">
      <Avatar aria-hidden="true" className="size-7 shrink-0">
        <AvatarFallback>{initialOf(r.name, r.username)}</AvatarFallback>
      </Avatar>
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
      headerActions={!isStageEmpty ? createBtn : undefined}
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
      filters={
        <>
          <FilterSelect
            value={statusFilter}
            onValueChange={(v) => patch({ status: v === 'all' ? undefined : (v as Account['status']), page: 1 })}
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
              finalFocus={focusOf(createRef)}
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

type InspProps = {
  account: Account;
  initialTab: Tab;
  isSelf: boolean;
  canManage: boolean;
  canManageRoles: boolean;
  roleDir: RoleDir;
  finalFocus?: () => HTMLElement | null;
  onAct: (k: 'toggle' | 'delete', a: Account, el: HTMLElement) => void;
  closeRef: RefObject<(() => void) | null>;
  onClosed: () => void;
};

function AccountInspectorSheet(p: InspProps) {
  const { account, closeRef, canManage, canManageRoles, roleDir } = p;
  const [tab, setTab] = useState<Tab>(p.initialTab === 'security' && !canManage ? 'profile' : p.initialTab);
  const [pendingTab, setPendingTab] = useState<Tab | null>(null);
  const dialog = useDialogClose(p.onClosed);
  useEffect(() => {
    closeRef.current = dialog.close;
  }, [closeRef, dialog.close]);
  const [update, saveRoles, resetPwd] = [q.useUpdateAccount(), q.useSetAccountRoles(), q.useResetAccountPassword()];
  const profileForm = useZodForm(editSchema, { defaultValues: { username: account.username, name: account.name } });
  const pwdForm = useZodForm(resetPwdSchema, { defaultValues: { password: '', confirm: '' } });
  const initialRoles = useMemo(() => account.roles.map((r) => r.id), [account.roles]);
  const [roleIds, setRoleIds] = useState(initialRoles);
  const [errs, setErrs] = useState<Partial<Record<Tab, string>>>({});
  const [savedTab, setSavedTab] = useState<Tab | null>(null);

  const dirty =
    (tab === 'profile' && canManage && profileForm.formState.isDirty) ||
    (tab === 'roles' && canManageRoles && sortedKey(roleIds) !== sortedKey(initialRoles)) ||
    (tab === 'security' && canManage && pwdForm.formState.isDirty);
  const pending = (update.isPending || saveRoles.isPending || resetPwd.isPending) && !savedTab;
  const guard = useDraftGuard(savedTab !== tab && dirty, pending, dialog.close);

  const prevRef = useRef(account);
  useEffect(() => {
    const prev = prevRef.current;
    if (prev === account) return;
    prevRef.current = account;
    if (!profileForm.formState.isDirty) profileForm.reset({ username: account.username, name: account.name });
    const prevKey = sortedKey(prev.roles.map((r) => r.id));
    if (prevKey !== sortedKey(account.roles.map((r) => r.id)))
      setRoleIds((c) => (sortedKey(c) === prevKey ? account.roles.map((r) => r.id) : c));
  }, [account, profileForm]);

  const runSave = async (kind: Tab, fn: () => Promise<unknown>, msg: string, onFieldErr?: (e: unknown) => boolean) => {
    if (pending) return;
    setErrs((e) => ({ ...e, [kind]: undefined }));
    try {
      await fn();
      setSavedTab(kind);
      toastSuccess(msg);
      guard.finish();
    } catch (err) {
      if (!onFieldErr?.(err)) setErrs((e) => ({ ...e, [kind]: errorMessage(err) }));
    }
  };

  const rolesUnavail = roleDir.roles === undefined;
  const footerForm =
    tab === 'profile' && canManage ? 'acct-prof' : tab === 'roles' && canManageRoles ? 'acct-roles' : null;
  const isAct = account.status === 'active';
  const tabs: [Tab, string][] = [
    ['profile', '资料'],
    ['roles', '角色'],
    ...(canManage ? ([['security', '安全']] as [Tab, string][]) : []),
  ];
  const profileRows: RecordRow[] = [
    {
      label: '业务 ID',
      mono: true,
      value: (
        <span className="inline-flex max-w-full items-center justify-end gap-1.5">
          <span className="min-w-0 [overflow-wrap:anywhere]">{account.businessId}</span>
          <CopyButton value={account.businessId} label="复制业务 ID" className="-my-1 -mr-1.5 shrink-0" />
        </span>
      ),
    },
    { label: '创建时间', value: formatDateTime(account.createdAt), mono: true },
    ...(!canManage
      ? [
          { label: '用户名', value: `@${account.username}`, mono: true },
          { label: '姓名', value: account.name },
        ]
      : []),
  ];
  const secActions = [
    [
      isAct ? '停用账户' : '启用账户',
      isAct ? MSG.disable : MSG.enable,
      'outline' as const,
      isAct ? I.CirclePause : I.CirclePlay,
      isAct ? '停用' : '启用',
      'toggle' as const,
    ],
    ['删除登录认证', MSG.del, 'destructive' as const, I.Trash2, '删除认证', 'delete' as const],
  ] as const;
  const cancelBtn = (
    <Button type="button" variant="outline" disabled={pending} onClick={guard.close}>
      取消
    </Button>
  );
  const saveProfile = profileForm.handleSubmit((v) =>
    runSave(
      'profile',
      () =>
        update.mutateAsync({
          businessId: account.businessId,
          input: {
            ...(v.username !== account.username && { username: v.username }),
            ...(v.name !== account.name && { name: v.name }),
          },
        }),
      '账户资料已更新',
      (e) => applyProblemToForm(profileForm, e),
    ),
  );
  const savePwd = pwdForm.handleSubmit((v) =>
    runSave(
      'security',
      () => resetPwd.mutateAsync({ businessId: account.businessId, password: v.password }),
      '密码已重置',
      (e) => applyProblemToForm(pwdForm, e),
    ),
  );
  const saveRoleList = () =>
    rolesUnavail
      ? setErrs((e) => ({ ...e, roles: '角色目录没有加载出来，请重试后再保存。' }))
      : void runSave('roles', () => saveRoles.mutateAsync({ businessId: account.businessId, roleIds }), '角色已更新');

  return (
    <>
      <InspectorSheet
        size="md"
        open={dialog.open}
        onOpenChange={(n) => !n && guard.close()}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        title={account.name}
        description={`@${account.username} · ${account.businessId}`}
        closeDisabled={pending}
        finalFocus={p.finalFocus}
        eyebrow={
          <div className="flex items-center gap-1.5">
            {stBadge(account.status)}
            {p.isSelf && <StatusBadge tone="brand">当前账户</StatusBadge>}
          </div>
        }
        footer={
          footerForm ? (
            <div className="flex justify-end gap-2">
              {cancelBtn}
              <Button
                type="submit"
                form={footerForm}
                disabled={pending || (tab === 'roles' && rolesUnavail)}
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
          onValueChange={(n: Tab) =>
            !pending && n !== tab && (savedTab !== tab && dirty ? setPendingTab(n) : setTab(n))
          }
          className="gap-5"
        >
          <div className="border-b border-line pb-1">
            <Tabs.TabsList variant="line" aria-label="账户详情分区">
              {tabs.map(([val, lbl]) => (
                <Tabs.TabsTrigger key={val} value={val} disabled={pending}>
                  {lbl}
                </Tabs.TabsTrigger>
              ))}
            </Tabs.TabsList>
          </div>
          <Tabs.TabsContent value="profile" className="flex flex-col gap-5">
            <RecordRows rows={profileRows} />
            {canManage && (
              <form
                id="acct-prof"
                aria-label="编辑账户"
                noValidate
                className="border-t border-line pt-5"
                onSubmit={onSub(() => void saveProfile())}
              >
                <F.FieldGroup className="gap-4">
                  <F.Field>
                    <F.FieldLabel htmlFor="acct-bid">业务 ID</F.FieldLabel>
                    <Input id="acct-bid" readOnly value={account.businessId} />
                  </F.Field>
                  <FormField control={profileForm.control} name="username" label="用户名" disabled={pending} />
                  <FormField control={profileForm.control} name="name" label="姓名" disabled={pending} />
                  <F.FieldError>{errs.profile}</F.FieldError>
                </F.FieldGroup>
              </form>
            )}
          </Tabs.TabsContent>
          <Tabs.TabsContent value="roles" className="flex flex-col gap-4">
            <p className="text-xs text-muted-foreground">角色决定该账户的页面与操作权限。</p>
            {canManageRoles ? (
              <form id="acct-roles" aria-label="分配角色" noValidate onSubmit={onSub(saveRoleList)}>
                <F.FieldGroup className="gap-4">
                  <RoleFieldSet
                    dir={roleDir}
                    selected={roleIds}
                    disabled={pending}
                    onToggle={(id) => setRoleIds((c) => toggleId(c, id))}
                  />
                  <F.FieldError>{errs.roles}</F.FieldError>
                </F.FieldGroup>
              </form>
            ) : account.roles.length ? (
              <div className="flex flex-wrap gap-1.5">
                {account.roles.map((r) => (
                  <Badge key={r.id} variant="secondary">
                    {r.name}
                  </Badge>
                ))}
              </div>
            ) : (
              <EmptyState variant="idle" scale="inline" icon={<I.Shield aria-hidden="true" />} title="暂未分配角色" />
            )}
          </Tabs.TabsContent>
          {canManage && (
            <Tabs.TabsContent value="security" className="flex flex-col gap-6">
              <section className="flex flex-col gap-4">
                <div>
                  <h3 className="text-sm font-medium text-fg">重置密码</h3>
                  <p className="text-xs text-muted-foreground">重置会立即撤销该账户的全部旧会话。</p>
                </div>
                <form aria-label="重置密码" noValidate onSubmit={onSub(() => void savePwd())}>
                  <F.FieldGroup className="gap-4">
                    <PwdField control={pwdForm.control} name="password" label="新密码" disabled={pending} />
                    <PwdField control={pwdForm.control} name="confirm" label="确认新密码" disabled={pending} />
                    <F.FieldError>{errs.security}</F.FieldError>
                    <div className="flex justify-end gap-2">
                      {cancelBtn}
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
              {secActions.map(([title, desc, variant, Icon, label, kind]) => (
                <section key={title} className="flex items-start justify-between gap-4 border-t border-line pt-5">
                  <div className="flex min-w-0 flex-col gap-1">
                    <h3 className="text-sm font-medium text-fg">{title}</h3>
                    <p className="text-xs text-muted-foreground">{desc}</p>
                  </div>
                  <Button
                    type="button"
                    variant={variant}
                    size="sm"
                    disabled={pending}
                    className="shrink-0"
                    onClick={(e) => p.onAct(kind, account, e.currentTarget)}
                  >
                    <Icon data-icon="inline-start" aria-hidden="true" /> {label}
                  </Button>
                </section>
              ))}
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
          if (tab === 'profile') profileForm.reset({ username: account.username, name: account.name });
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
  const create = q.useCreateAccount();
  const [restoreMsg, setRestoreMsg] = useState<string | null>(null);
  const restoreRef = useRef(false);
  const rolesUnavail = p.canAssignRoles && p.roleDir.roles === undefined;

  return (
    <FormDialog
      onClose={p.onClose}
      finalFocus={p.finalFocus}
      title="新建账户"
      description="业务 ID 创建后不可修改，也不会回收给其他人。"
      className="max-w-lg sm:max-w-lg"
      schema={createSchema}
      defaultValues={{ businessId: '', username: '', name: '', password: '', roleIds: [] }}
      submitLabel="创建账户"
      pendingLabel="正在创建…"
      submitDisabled={rolesUnavail}
      draft="填写的内容会丢失。"
      onSubmit={async (v) => {
        const restore = restoreRef.current;
        restoreRef.current = false;
        if (!restore) setRestoreMsg(null);
        if (rolesUnavail) throw new Error('角色目录没有加载出来，请重试后再创建。');
        try {
          await create.mutateAsync({
            ...v,
            restore,
            ...(p.canAssignRoles && v.roleIds.length ? { roleIds: v.roleIds } : {}),
          });
          toastSuccess(`已创建账户 ${v.name}`);
        } catch (err) {
          if (!restore && err instanceof ApiError && err.status === 409)
            setRestoreMsg(err.message || '该业务 ID 存在历史记录。');
          throw err;
        }
      }}
    >
      {(form, { pending }) => {
        const fp = { control: form.control, disabled: pending, required: true };
        return (
          <>
            <FormField {...fp} name="businessId" label="业务 ID" />
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField {...fp} name="username" label="用户名" />
              <FormField {...fp} name="name" label="姓名" />
            </div>
            <PwdField {...fp} name="password" label="初始密码" />
            {p.canAssignRoles && (
              <Controller
                control={form.control}
                name="roleIds"
                render={({ field: f }) => (
                  <RoleFieldSet
                    dir={p.roleDir}
                    selected={f.value}
                    disabled={pending}
                    onToggle={(id) => f.onChange(toggleId(f.value, id))}
                  />
                )}
              />
            )}
            {restoreMsg && (
              <div className="flex flex-col gap-3 rounded-card border p-3 text-sm">
                <p className="whitespace-pre-wrap text-fg">{restoreMsg}</p>
                <p className="text-xs text-muted-foreground">恢复只使用当前填写的业务 ID，不需要其他技术 ID。</p>
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="outline" disabled={pending} onClick={() => setRestoreMsg(null)}>
                    取消恢复
                  </Button>
                  <Button
                    type="button"
                    disabled={pending || rolesUnavail}
                    onClick={(e) => {
                      restoreRef.current = true;
                      e.currentTarget.closest('form')?.requestSubmit();
                    }}
                  >
                    <I.ShieldCheck data-icon="inline-start" aria-hidden="true" /> 恢复原身份和授权
                  </Button>
                </div>
              </div>
            )}
          </>
        );
      }}
    </FormDialog>
  );
}
