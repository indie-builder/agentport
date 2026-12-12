import { accountNameSchema, isValidBusinessId, passwordSchema, usernameSchema } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import * as I from 'lucide-react';
import type { ReactNode } from 'react';
import type { Control, FieldPath, FieldValues } from 'react-hook-form';
import { z } from 'zod';

import { FormField } from '../../components/form-dialog.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { buttonVariants } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import * as F from '../../components/ui/field.js';
import * as Pwd from '../../components/ui/password-input.js';
import type { Account } from '../../lib/api.js';

export type Tab = 'profile' | 'roles' | 'security';
export type RoleDir = {
  roles?: { id: string; name: string }[] | undefined;
  loading: boolean;
  error: unknown;
  refetch: () => void;
};

export const STATUS_LABEL: Record<Account['status'], string> = { active: '启用', disabled: '停用' };
export const MSG = {
  disable: '停用会立即撤销全部会话；业务数据、角色与授权保留。重新启用后需要重新登录。',
  enable: '重新启用后该账户可再次登录，原有角色与业务授权继续生效。',
  del: '只删除登录资料，业务内容、角色、专家归属与个人记忆都会保留；之后可用同一业务 ID 恢复原身份和授权。',
};

export const toggleId = (ids: readonly string[], id: string) =>
  ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];

export const stBadge = (st: Account['status']) => (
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

export const createSchema = z.object({
  businessId: z.string().superRefine((v, ctx) => {
    const m = checkBid(v);
    if (m) ctx.addIssue({ code: 'custom', message: m });
  }),
  username: usernameSchema,
  name: nameField,
  password: passwordSchema,
  roleIds: z.array(z.string()),
});
export const editSchema = z.object({ username: usernameSchema, name: nameField });
export const resetPwdSchema = z
  .object({ password: passwordSchema, confirm: z.string() })
  .refine((v) => v.confirm === v.password, { message: '两次输入的密码不一致。', path: ['confirm'] });

export const PwdField = <T extends FieldValues>(p: {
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

export function RoleFieldSet(p: {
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
