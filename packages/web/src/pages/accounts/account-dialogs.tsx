import {
  accountNameSchema,
  isValidBusinessId,
  passwordSchema,
  usernameSchema,
} from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import type { MenuController } from '@ui-sdk/react/menu';
import {
  CirclePause,
  CirclePlay,
  EllipsisVertical,
  KeyRound,
  Pencil,
  Shield,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { type StatusMapEntry, useEntitySnapshot } from '../../components/list-scaffold.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { FieldError } from '../../components/ui/field.js';
import { type Account, errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { withFieldMessages } from '../../lib/form.js';

export type InspectorTab = 'profile' | 'roles' | 'security';
export type AccountStatusFilter = 'all' | Account['status'];

export const ACCOUNT_STATUS_MAP: Record<Account['status'], StatusMapEntry> = {
  active: { label: '启用', tone: 'success' },
  disabled: { label: '停用', tone: 'default' },
};

export interface RoleDirectory {
  roles: Array<{ id: string; name: string }> | undefined;
  loading: boolean;
  error: unknown;
  refetch: () => void;
}

export function accountInitial(name: string, username: string) {
  const first = Array.from(name.trim() || username.trim())[0];
  return first ? first.toLocaleUpperCase() : '?';
}

export const usernameField = withFieldMessages(z.string(), usernameSchema, {
  tooSmall: '请填写用户名。',
});
export const nameField = z.string().superRefine((value, ctx) => {
  const parsed = accountNameSchema.safeParse(value.trim().length === 0 ? '' : value);
  if (parsed.success) return;
  for (const issue of parsed.error.issues) {
    ctx.addIssue({
      code: 'custom',
      message: issue.code === 'too_small' ? '请填写姓名。' : issue.message,
    });
  }
});
export const passwordField = withFieldMessages(z.string(), passwordSchema, {
  tooSmall: '密码至少 8 个字符。',
});

export function validateBusinessId(value: string) {
  const length = [...value].length;
  if (length === 0) return '请填写业务 ID。';
  if (length > 160) return '业务 ID 最多 160 个字符。';
  if (/\s/u.test(value)) return '业务 ID 不能包含空白字符。';
  if (!isValidBusinessId(value)) return '业务 ID 不能包含控制字符。';
  return null;
}

export function RoleBadges({
  roles,
  limit,
  inTable = false,
}: {
  roles: Account['roles'];
  limit: number;
  inTable?: boolean;
}) {
  if (roles.length === 0) {
    return (
      <span className={cn('text-muted-foreground', !inTable && 'text-xs')}>
        {inTable ? '—' : '未分配角色'}
      </span>
    );
  }
  const visible = roles.slice(0, limit);
  const rest = roles.length - visible.length;
  return (
    <div
      className={cn('flex min-w-0 flex-wrap items-center', inTable ? 'gap-1' : 'gap-1.5')}
      title={roles.map((r) => r.name).join('、')}
    >
      {visible.map((role) => (
        <Badge
          key={role.id}
          variant="secondary"
          className={inTable ? 'h-auto max-w-full' : 'max-w-[120px]'}
        >
          <span
            className={inTable ? 'min-w-0 whitespace-normal [overflow-wrap:anywhere]' : 'truncate'}
          >
            {role.name}
          </span>
        </Badge>
      ))}
      {rest > 0 ? (
        <Badge variant="outline" className="shrink-0">
          <span className="font-mono tabular-nums">+{rest}</span>
        </Badge>
      ) : null}
    </div>
  );
}

export function RoleChecks({
  directory,
  selected,
  onToggle,
  disabled = false,
}: {
  directory: RoleDirectory;
  selected: readonly string[];
  onToggle: (id: string) => void;
  disabled?: boolean;
}) {
  const roles = directory.roles;
  return (
    <div className="flex flex-col gap-3">
      {directory.error ? (
        <ErrorState
          error={directory.error}
          title="角色目录没有加载出来"
          onRetry={directory.refetch}
        />
      ) : null}
      {directory.loading && !roles ? <LoadingState rows={2} /> : null}
      {roles ? (
        roles.length === 0 ? (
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
        ) : (
          <div className="flex flex-wrap gap-x-5 gap-y-2.5">
            {roles.map((role) => (
              <label
                key={role.id}
                htmlFor={`role-${role.id}`}
                className="flex items-center gap-2 text-sm"
              >
                <Checkbox
                  id={`role-${role.id}`}
                  checked={selected.includes(role.id)}
                  disabled={disabled}
                  onCheckedChange={() => onToggle(role.id)}
                />
                {role.name}
              </label>
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}

export function AccountRowActions({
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

export function AccountRowDropdown({
  controller,
  canManage,
  canManageRoles,
  onInspect,
  onToggleStatus,
  onDelete,
}: {
  controller: MenuController<Account>;
  canManage: boolean;
  canManageRoles: boolean;
  onInspect: (account: Account, tab: InspectorTab) => void;
  onToggleStatus: (account: Account) => void;
  onDelete: (account: Account) => void;
}) {
  return (
    <DropdownMenu controller={controller}>
      <DropdownMenuContent align="end" sideOffset={4} className="w-40">
        {(state) => {
          const account = state.payload as Account | undefined;
          if (!account) return null;
          return (
            <>
              <DropdownMenuGroup>
                {canManage ? (
                  <DropdownMenuItem onSelect={() => onInspect(account, 'profile')}>
                    <Pencil aria-hidden="true" /> 编辑资料
                  </DropdownMenuItem>
                ) : null}
                {canManageRoles ? (
                  <DropdownMenuItem onSelect={() => onInspect(account, 'roles')}>
                    <ShieldCheck aria-hidden="true" /> 分配角色
                  </DropdownMenuItem>
                ) : null}
                {canManage ? (
                  <>
                    <DropdownMenuItem onSelect={() => onInspect(account, 'security')}>
                      <KeyRound aria-hidden="true" /> 重置密码
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onToggleStatus(account)}>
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
                  <DropdownMenuItem variant="destructive" onSelect={() => onDelete(account)}>
                    <Trash2 aria-hidden="true" /> 删除认证
                  </DropdownMenuItem>
                </>
              ) : null}
            </>
          );
        }}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AccountConfirmDialogs({
  statusTarget,
  deleting,
  confirmError,
  setConfirmError,
  finalFocus,
  onCloseStatus,
  onConfirmDisable,
  onCloseDelete,
  onConfirmDelete,
}: {
  statusTarget: Account | null;
  deleting: Account | null;
  confirmError: string | null;
  setConfirmError: (err: string | null) => void;
  finalFocus: () => HTMLElement | null;
  onCloseStatus: () => void;
  onConfirmDisable: (account: Account) => Promise<void>;
  onCloseDelete: () => void;
  onConfirmDelete: (account: Account) => Promise<void>;
}) {
  const displayedStatus = useEntitySnapshot(statusTarget);
  const displayedDelete = useEntitySnapshot(deleting);

  return (
    <>
      <ConfirmDialog
        open={statusTarget !== null}
        finalFocus={finalFocus}
        onClose={() => {
          onCloseStatus();
          setConfirmError(null);
        }}
        title={`停用账户「${displayedStatus?.name ?? ''}」`}
        description="停用会立即撤销全部会话；业务数据、角色与授权保留。重新启用后需要重新登录。"
        confirmLabel="停用"
        onConfirm={async () => {
          if (statusTarget) await onConfirmDisable(statusTarget);
        }}
        onError={(err) => setConfirmError(errorMessage(err))}
      >
        {confirmError ? <FieldError>{confirmError}</FieldError> : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={deleting !== null}
        finalFocus={finalFocus}
        onClose={() => {
          onCloseDelete();
          setConfirmError(null);
        }}
        title={`删除「${displayedDelete?.name ?? ''}」的登录认证`}
        description="只删除登录资料，业务内容、角色、专家归属与个人记忆都会保留；之后可用同一业务 ID 恢复原身份和授权。"
        onConfirm={async () => {
          if (deleting) await onConfirmDelete(deleting);
        }}
        onError={(err) => setConfirmError(errorMessage(err))}
      >
        {confirmError ? <FieldError>{confirmError}</FieldError> : null}
      </ConfirmDialog>
    </>
  );
}
