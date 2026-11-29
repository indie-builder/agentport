import { ShieldCheck } from 'lucide-react';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { Button } from '../../components/ui/button.js';
import { FieldGroup, FieldLegend, FieldSet } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from '../../components/ui/password-input.js';
import { ApiError, errorMessage } from '../../lib/api.js';
import { useCreateAccount } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  nameField,
  passwordField,
  RoleChecks,
  type RoleDirectory,
  usernameField,
  validateBusinessId,
} from './account-dialogs.js';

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
  const { register, handleSubmit, watch, setValue, formState } = useZodForm(accountFormSchema, {
    defaultValues: { businessId: '', username: '', name: '', password: '', roleIds: [] },
  });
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
            <FormField
              label="业务 ID"
              htmlFor="account-business-id"
              required
              disabled={pending}
              error={errors.businessId?.message}
              errorId="account-business-id-error"
            >
              <Input
                id="account-business-id"
                autoComplete="off"
                disabled={pending}
                aria-invalid={Boolean(errors.businessId)}
                {...register('businessId')}
              />
            </FormField>
            <div className="grid gap-5 sm:grid-cols-2">
              <FormField
                label="用户名"
                htmlFor="account-username"
                required
                disabled={pending}
                error={errors.username?.message}
                errorId="account-username-error"
              >
                <Input
                  id="account-username"
                  autoComplete="off"
                  disabled={pending}
                  aria-invalid={Boolean(errors.username)}
                  {...register('username')}
                />
              </FormField>
              <FormField
                label="姓名"
                htmlFor="account-name"
                required
                disabled={pending}
                error={errors.name?.message}
                errorId="account-name-error"
              >
                <Input
                  id="account-name"
                  autoComplete="off"
                  disabled={pending}
                  aria-invalid={Boolean(errors.name)}
                  {...register('name')}
                />
              </FormField>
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
