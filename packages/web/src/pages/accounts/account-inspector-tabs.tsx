import { CirclePause, CirclePlay, Shield, Trash2 } from 'lucide-react';
import type { UseFormReturn } from 'react-hook-form';
import { CopyButton } from '../../components/copy-button.js';
import { FormField } from '../../components/form-fields.js';
import { EmptyState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { FieldError, FieldGroup, FieldLegend, FieldSet } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from '../../components/ui/password-input.js';
import { TabsContent } from '../../components/ui/tabs.js';
import type { Account } from '../../lib/api.js';
import { formatDateTime } from '../../lib/format.js';
import { RoleChecks, type RoleDirectory } from './account-dialogs.js';

export const PROFILE_FORM_ID = 'account-inspector-profile-form';
export const ROLES_FORM_ID = 'account-inspector-roles-form';

export function AccountProfileTab({
  account,
  canManage,
  pending,
  profileForm,
  profileError,
  onSubmit,
}: {
  account: Account;
  canManage: boolean;
  pending: boolean;
  profileForm: UseFormReturn<{ username: string; name: string }>;
  profileError: string | null;
  onSubmit: () => Promise<void>;
}) {
  return (
    <TabsContent value="profile" className="flex flex-col gap-5">
      <dl className="grid grid-cols-[80px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2.5 text-xs">
        <dt className="text-muted-foreground">业务 ID</dt>
        <dd className="flex min-w-0 items-center justify-between gap-2">
          <span className="min-w-0 [overflow-wrap:anywhere] font-mono text-fg">
            {account.businessId}
          </span>
          <CopyButton
            value={account.businessId}
            label="复制业务 ID"
            className="-my-1 -mr-1.5 shrink-0"
          />
        </dd>
        <dt className="text-muted-foreground">创建时间</dt>
        <dd className="min-w-0 font-mono tabular-nums text-fg">
          {formatDateTime(account.createdAt)}
        </dd>
        {!canManage ? (
          <>
            <dt className="text-muted-foreground">用户名</dt>
            <dd className="min-w-0 font-mono text-fg">@{account.username}</dd>
            <dt className="text-muted-foreground">姓名</dt>
            <dd className="min-w-0 text-fg">{account.name}</dd>
          </>
        ) : null}
      </dl>
      {canManage ? (
        <form
          id={PROFILE_FORM_ID}
          aria-label="编辑账户"
          noValidate
          className="border-t border-line pt-5"
          onSubmit={(e) => {
            e.preventDefault();
            void onSubmit();
          }}
        >
          <FieldGroup className="gap-5">
            <FormField label="业务 ID" htmlFor="account-edit-business-id">
              <Input id="account-edit-business-id" readOnly value={account.businessId} />
            </FormField>
            <FormField
              label="用户名"
              htmlFor="account-edit-username"
              disabled={pending}
              error={profileForm.formState.errors.username?.message}
              errorId="account-edit-username-error"
            >
              <Input
                id="account-edit-username"
                autoComplete="off"
                disabled={pending}
                aria-invalid={Boolean(profileForm.formState.errors.username)}
                {...profileForm.register('username')}
              />
            </FormField>
            <FormField
              label="姓名"
              htmlFor="account-edit-name"
              disabled={pending}
              error={profileForm.formState.errors.name?.message}
              errorId="account-edit-name-error"
            >
              <Input
                id="account-edit-name"
                autoComplete="off"
                disabled={pending}
                aria-invalid={Boolean(profileForm.formState.errors.name)}
                {...profileForm.register('name')}
              />
            </FormField>
            <FieldError>{profileError ?? undefined}</FieldError>
          </FieldGroup>
        </form>
      ) : null}
    </TabsContent>
  );
}

export function AccountRolesTab({
  account,
  canManageRoles,
  pending,
  roleDirectory,
  selectedRoleIds,
  onToggleRole,
  rolesError,
  onSubmit,
}: {
  account: Account;
  canManageRoles: boolean;
  pending: boolean;
  roleDirectory: RoleDirectory;
  selectedRoleIds: readonly string[];
  onToggleRole: (id: string) => void;
  rolesError: string | null;
  onSubmit: () => Promise<void>;
}) {
  return (
    <TabsContent value="roles" className="flex flex-col gap-4">
      <p className="text-xs text-muted-foreground">角色决定该账户的页面与操作权限。</p>
      {canManageRoles ? (
        <form
          id={ROLES_FORM_ID}
          aria-label="分配角色"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void onSubmit();
          }}
        >
          <FieldGroup className="gap-5">
            <FieldSet className="gap-2" disabled={pending}>
              <FieldLegend variant="label" className="mb-2">
                角色
              </FieldLegend>
              <RoleChecks
                directory={roleDirectory}
                selected={selectedRoleIds}
                disabled={pending}
                onToggle={onToggleRole}
              />
            </FieldSet>
            <FieldError>{rolesError ?? undefined}</FieldError>
          </FieldGroup>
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
    </TabsContent>
  );
}

export function AccountSecurityTab({
  account,
  pending,
  passwordPending,
  passwordForm,
  passwordError,
  onSubmitPassword,
  onCancel,
  onRequestToggleStatus,
  onRequestDelete,
}: {
  account: Account;
  pending: boolean;
  passwordPending: boolean;
  passwordForm: UseFormReturn<{ password: string; confirm: string }>;
  passwordError: string | null;
  onSubmitPassword: () => Promise<void>;
  onCancel: () => void;
  onRequestToggleStatus: (account: Account, trigger: HTMLElement) => void;
  onRequestDelete: (account: Account, trigger: HTMLElement) => void;
}) {
  const pwdReg = passwordForm.register('password', { deps: ['confirm'] });
  const confirmReg = passwordForm.register('confirm');

  return (
    <TabsContent value="security" className="flex flex-col gap-6">
      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-sm font-medium text-fg">重置密码</h3>
          <p className="text-xs text-muted-foreground">重置会立即撤销该账户的全部旧会话。</p>
        </div>
        <form
          aria-label="重置密码"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void onSubmitPassword();
          }}
        >
          <FieldGroup className="gap-4">
            {[
              {
                id: 'account-reset-password',
                label: '新密码',
                reg: pwdReg,
                err: passwordForm.formState.errors.password?.message,
              },
              {
                id: 'account-reset-confirm',
                label: '确认新密码',
                reg: confirmReg,
                err: passwordForm.formState.errors.confirm?.message,
              },
            ].map((f) => (
              <FormField
                key={f.id}
                label={f.label}
                htmlFor={f.id}
                disabled={pending}
                error={f.err}
                errorId={`${f.id}-error`}
              >
                <PasswordInput name={f.reg.name} autoComplete="new-password" disabled={pending}>
                  <PasswordInputControl
                    id={f.id}
                    ref={f.reg.ref}
                    onChange={f.reg.onChange}
                    onBlur={f.reg.onBlur}
                    aria-invalid={Boolean(f.err)}
                  />
                  <PasswordInputToggle />
                </PasswordInput>
              </FormField>
            ))}
            <FieldError>{passwordError ?? undefined}</FieldError>
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
                取消
              </Button>
              <Button
                type="submit"
                disabled={pending}
                aria-busy={passwordPending}
                data-agent-confirm={`重置「${account.name}」的密码并立即撤销全部旧会话`}
              >
                {passwordPending ? '正在重置…' : '重置密码'}
              </Button>
            </div>
          </FieldGroup>
        </form>
      </section>
      {[
        {
          title: account.status === 'active' ? '停用账户' : '启用账户',
          desc:
            account.status === 'active'
              ? '停用会立即撤销全部会话；业务数据、角色与授权保留。重新启用后需要重新登录。'
              : '重新启用后该账户可再次登录，原有角色与业务授权继续生效。',
          variant: 'outline' as const,
          icon:
            account.status === 'active' ? (
              <CirclePause data-icon="inline-start" aria-hidden="true" />
            ) : (
              <CirclePlay data-icon="inline-start" aria-hidden="true" />
            ),
          label: account.status === 'active' ? '停用' : '启用',
          onClick: (el: HTMLElement) => onRequestToggleStatus(account, el),
        },
        {
          title: '删除登录认证',
          desc: '只删除登录资料，业务内容、角色、专家归属与个人记忆都会保留；之后可用同一业务 ID 恢复原身份和授权。',
          variant: 'destructive' as const,
          icon: <Trash2 data-icon="inline-start" aria-hidden="true" />,
          label: '删除认证',
          onClick: (el: HTMLElement) => onRequestDelete(account, el),
        },
      ].map((sec) => (
        <section key={sec.title} className="flex flex-col gap-3 border-t border-line pt-5">
          <div className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-1">
              <h3 className="text-sm font-medium text-fg">{sec.title}</h3>
              <p className="text-xs text-muted-foreground">{sec.desc}</p>
            </div>
            <Button
              type="button"
              variant={sec.variant}
              size="sm"
              disabled={pending}
              className="shrink-0"
              onClick={(e) => sec.onClick(e.currentTarget)}
            >
              {sec.icon}
              {sec.label}
            </Button>
          </div>
        </section>
      ))}
    </TabsContent>
  );
}
