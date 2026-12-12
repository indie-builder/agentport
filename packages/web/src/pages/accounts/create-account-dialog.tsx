import * as I from 'lucide-react';
import { useRef, useState } from 'react';
import { Controller } from 'react-hook-form';

import { FormDialog, FormField } from '../../components/form-dialog.js';
import { Button } from '../../components/ui/button.js';
import { ApiError } from '../../lib/api.js';
import * as q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { createSchema, PwdField, type RoleDir, RoleFieldSet, toggleId } from './shared.js';

export function CreateAccountDialog(p: {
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
