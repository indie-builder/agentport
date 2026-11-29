import {
  accountNameSchema,
  isValidBusinessId,
  passwordSchema,
  usernameSchema,
} from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { Shield, ShieldCheck } from 'lucide-react';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { FormDialog, FormField, RhfInput } from '../../components/form-fields.js';
import type { StatusMapEntry } from '../../components/list-scaffold.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { FieldGroup, FieldLegend, FieldSet } from '../../components/ui/field.js';
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from '../../components/ui/password-input.js';
import { type Account, ApiError, errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { withFieldMessages } from '../../lib/form.js';
import { useCreateAccount } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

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

function validateBusinessId(value: string) {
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

const accountFormSchema = z.object({
  businessId: z.string().superRefine((value, ctx) => {
    const message = validateBusinessId(value);
    if (message) ctx.addIssue({ code: 'custom', message });
  }),
  username: usernameField,
  name: nameField,
  password: passwordField,
  roleIds: z.array(z.string()),
});

type AccountFormValues = z.infer<typeof accountFormSchema>;

export function CreateAccountDialog({
  canAssignRoles,
  roleDirectory,
  finalFocus,
  onClose,
}: {
  canAssignRoles: boolean;
  roleDirectory: RoleDirectory;
  finalFocus?: (() => HTMLElement | null) | undefined;
  onClose: () => void;
}) {
  const create = useCreateAccount();
  const finishRef = useRef<() => void>(onClose);
  const { control, register, handleSubmit, watch, setValue, formState } = useZodForm(
    accountFormSchema,
    {
      defaultValues: { businessId: '', username: '', name: '', password: '', roleIds: [] },
    },
  );
  const { errors, isDirty } = formState;
  const roleIds = watch('roleIds');
  const [restorePrompt, setRestorePrompt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = create.isPending && !saved;
  const rolesUnavailable = canAssignRoles && roleDirectory.roles === undefined;
  const pwd = register('password');

  const doCreate = async (values: AccountFormValues, asRestore: boolean) => {
    if (pending) return;
    setError(null);
    if (!asRestore) setRestorePrompt(null);
    if (rolesUnavailable) {
      setError('角色目录没有加载出来，请重试后再创建。');
      return;
    }
    try {
      await create.mutateAsync({
        businessId: values.businessId,
        username: values.username,
        name: values.name,
        password: values.password,
        restore: asRestore,
        ...(canAssignRoles && values.roleIds.length > 0 ? { roleIds: values.roleIds } : {}),
      });
      setSaved(true);
      toastSuccess(`已创建账户 ${values.name}`);
      finishRef.current();
    } catch (cause) {
      if (!asRestore && cause instanceof ApiError && cause.status === 409) {
        setRestorePrompt(cause.message || '该业务 ID 存在历史记录。');
        return;
      }
      setError(errorMessage(cause));
    }
  };

  return (
    <FormDialog
      onClose={onClose}
      title="新建账户"
      description="业务 ID 创建后不可修改，也不会回收给其他人。"
      size="md"
      isDirty={!saved && isDirty}
      isSubmitting={pending}
      submitDisabled={rolesUnavailable}
      submitLabel="创建账户"
      submittingLabel="正在创建…"
      error={error}
      {...(finalFocus === undefined ? {} : { finalFocus })}
      onSubmit={handleSubmit(
        (values) => doCreate(values, false),
        () => setError(null),
      )}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FieldGroup className="gap-5">
            <RhfInput
              control={control}
              name="businessId"
              id="account-business-id"
              label="业务 ID"
              required
              autoComplete="off"
              disabled={pending}
            />
            <div className="grid gap-5 sm:grid-cols-2">
              <RhfInput
                control={control}
                name="username"
                id="account-username"
                label="用户名"
                required
                autoComplete="off"
                disabled={pending}
              />
              <RhfInput
                control={control}
                name="name"
                id="account-name"
                label="姓名"
                required
                autoComplete="off"
                disabled={pending}
              />
            </div>
            <FormField
              label="初始密码"
              htmlFor="account-password"
              required
              disabled={pending}
              error={errors.password?.message}
              errorId="account-password-error"
            >
              <PasswordInput name={pwd.name} autoComplete="new-password" disabled={pending}>
                <PasswordInputControl
                  id="account-password"
                  ref={pwd.ref}
                  onChange={pwd.onChange}
                  onBlur={pwd.onBlur}
                  aria-invalid={Boolean(errors.password)}
                />
                <PasswordInputToggle />
              </PasswordInput>
            </FormField>
            {canAssignRoles ? (
              <FieldSet className="gap-2" disabled={pending}>
                <FieldLegend variant="label" className="mb-2">
                  角色
                </FieldLegend>
                <RoleChecks
                  directory={roleDirectory}
                  selected={roleIds}
                  disabled={pending}
                  onToggle={(id) =>
                    setValue(
                      'roleIds',
                      roleIds.includes(id) ? roleIds.filter((i) => i !== id) : [...roleIds, id],
                      { shouldDirty: true },
                    )
                  }
                />
              </FieldSet>
            ) : null}
            {restorePrompt ? (
              <div className="flex flex-col gap-3 rounded-card border p-3 text-sm">
                <p className="whitespace-pre-wrap text-fg">
                  {restorePrompt ||
                    '该业务 ID 已有历史记录。恢复会新建登录资料，并保留原角色与业务授权。'}
                </p>
                <p className="text-xs text-muted-foreground">
                  恢复只使用当前填写的业务 ID，不需要其他技术 ID。
                </p>
                <div className="flex items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={pending}
                    onClick={() => setRestorePrompt(null)}
                  >
                    取消恢复
                  </Button>
                  <Button
                    type="button"
                    disabled={pending || rolesUnavailable}
                    onClick={() =>
                      void handleSubmit(
                        (values) => doCreate(values, true),
                        () => setError(null),
                      )()
                    }
                  >
                    <ShieldCheck data-icon="inline-start" aria-hidden="true" /> 恢复原身份和授权
                  </Button>
                </div>
              </div>
            ) : null}
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
