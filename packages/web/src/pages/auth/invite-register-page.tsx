import { accountNameSchema, passwordSchema, usernameSchema } from '@agentport/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { AlertCircle, ArrowLeft, Calendar, ShieldCheck, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';

import { animateBrand, Brand } from '../../components/brand.js';
import { EmptyState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '../../components/ui/password-input.js';
import { errorMessage } from '../../lib/api.js';
import { formatDateTime } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const registerFormSchema = z
  .object({
    name: accountNameSchema,
    username: usernameSchema,
    password: passwordSchema,
    confirmPassword: z.string().min(1, '请再次输入密码'),
  })
  .refine((v) => v.password === v.confirmPassword, {
    message: '两次输入的密码不一致',
    path: ['confirmPassword'],
  });

const Logo = ({ size, className }: { size: string; className?: string }) => (
  <Button
    type="button"
    variant="plain"
    size="none"
    aria-label="切换 PACE Logo"
    className={className}
    onClick={animateBrand}
  >
    <Brand className={size} />
  </Button>
);

export function InviteRegisterPage() {
  const { code } = useParams({ from: '/invite/$code' });
  const navigate = useNavigate();
  const [submitError, setSubmitError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    document.title = '受邀注册 · PACE';
  }, []);

  const invite = useQuery({
    queryKey: ['public', 'invite-info', code],
    queryFn: ({ signal }) => rpc.auth.getInviteInfo({ params: { code } }, { signal }),
    retry: false,
    staleTime: 0,
  });

  const valid = invite.isSuccess && invite.data.valid;

  useEffect(() => {
    if (valid) nameRef.current?.focus();
  }, [valid]);

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useZodForm(registerFormSchema, {
    defaultValues: { name: '', username: '', password: '', confirmPassword: '' },
  });

  const clearErr = { onChange: () => setSubmitError(null) };
  const { ref: regNameRef, ...nameField } = register('name', clearErr);
  const usernameField = register('username', clearErr);
  const { name: pwName, ...pwField } = register('password', clearErr);
  const { name: confirmPwName, ...confirmPwField } = register('confirmPassword', clearErr);

  const registerMut = useMutation({
    mutationFn: (v: z.infer<typeof registerFormSchema>) =>
      rpc.auth.registerByInvite({
        body: {
          code,
          name: v.name,
          username: v.username,
          password: v.password,
        },
      }),
    onSuccess: (res) => {
      toastSuccess(`账号「${res.username}」注册成功，请登录`);
      void navigate({ to: '/login', search: {}, replace: true });
    },
    onError: (cause) => setSubmitError(errorMessage(cause)),
  });

  const pending = registerMut.isPending;

  return (
    <main className="min-h-dvh min-w-0 bg-surface">
      <div className="grid min-h-dvh grid-cols-1 lg:grid-cols-2">
        <aside className="relative hidden flex-col justify-between overflow-hidden border-r border-line bg-sidebar p-12 lg:flex">
          <Logo size="h-9" className="self-start" />
          <div className="flex flex-1 items-center justify-center py-8">
            <div className="w-[86%] overflow-hidden rounded-xl border border-line bg-surface shadow-panel">
              <img src="/brand/product-showcase.png" alt="PACE 工作台界面预览" className="block w-full" />
            </div>
          </div>
          <p className="text-sm text-muted-foreground">PACE · 内部智能体工作台</p>
        </aside>

        <section className="flex min-h-dvh min-w-0 items-center justify-center px-6 py-12">
          <div className="w-full min-w-0 max-w-sm">
            <div className="mb-8 lg:hidden">
              <Logo size="h-8" />
            </div>

            {invite.isPending ? (
              <div className="flex flex-col gap-4">
                <h1 className="text-2xl font-medium tracking-display text-fg">验证邀请链接</h1>
                <LoadingState rows={4} />
              </div>
            ) : invite.isError || !invite.data.valid ? (
              <div className="flex flex-col gap-6">
                <h1 className="sr-only">邀请链接无效</h1>
                <EmptyState
                  variant="permission"
                  scale="panel"
                  icon={<AlertCircle className="size-5" aria-hidden="true" />}
                  title="邀请链接无效或已过期"
                  description={
                    invite.isError
                      ? errorMessage(invite.error)
                      : '该邀请链接可能已达到使用上限、超过有效期或已被管理员撤销，请联系管理员重新获取。'
                  }
                  action={
                    <Link to="/login" search={{}} className={buttonVariants({ variant: 'default' })}>
                      <ArrowLeft data-icon="inline-start" aria-hidden="true" /> 返回登录
                    </Link>
                  }
                />
              </div>
            ) : (
              <>
                <h1 className="text-2xl font-medium tracking-display text-fg">受邀注册 PACE</h1>
                <p className="mt-2 text-sm text-muted-foreground">
                  {invite.data.label
                    ? `通过邀请「${invite.data.label}」创建工作台账号。`
                    : '填写账号信息完成受邀注册。'}
                </p>

                <div className="mt-4 flex flex-wrap items-center gap-2 rounded-card border border-line bg-sunken px-3.5 py-2.5 text-xs text-muted-foreground">
                  {invite.data.roleName && (
                    <StatusBadge>
                      <ShieldCheck className="size-3 shrink-0" aria-hidden="true" />
                      角色：{invite.data.roleName}
                    </StatusBadge>
                  )}
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <Users className="size-3.5 shrink-0" aria-hidden="true" />
                    {invite.data.remainingUses === null ? '不限名额' : `剩余 ${invite.data.remainingUses} 次`}
                  </span>
                  {invite.data.expiresAt && (
                    <span className="inline-flex items-center gap-1 tabular-nums">
                      <Calendar className="size-3.5 shrink-0" aria-hidden="true" />
                      有效期至 {formatDateTime(invite.data.expiresAt)}
                    </span>
                  )}
                </div>

                <form
                  className="mt-6"
                  aria-label="受邀注册"
                  aria-busy={pending}
                  noValidate
                  onSubmit={handleSubmit((v) => {
                    if (!pending) {
                      setSubmitError(null);
                      registerMut.mutate(v);
                    }
                  })}
                >
                  <FieldGroup className="gap-4">
                    <Field data-disabled={pending} data-invalid={Boolean(errors.name)}>
                      <FieldLabel htmlFor="invite-name">姓名</FieldLabel>
                      <Input
                        id="invite-name"
                        className="h-10"
                        required
                        autoComplete="name"
                        placeholder="请输入真实姓名或昵称"
                        disabled={pending}
                        aria-invalid={Boolean(errors.name)}
                        {...nameField}
                        ref={(el) => {
                          regNameRef(el);
                          nameRef.current = el;
                        }}
                      />
                      <FieldError>{errors.name?.message}</FieldError>
                    </Field>

                    <Field data-disabled={pending} data-invalid={Boolean(errors.username)}>
                      <FieldLabel htmlFor="invite-username">用户名</FieldLabel>
                      <Input
                        id="invite-username"
                        className="h-10"
                        required
                        autoComplete="username"
                        placeholder="用于登录工作台"
                        disabled={pending}
                        aria-invalid={Boolean(errors.username)}
                        {...usernameField}
                      />
                      <FieldDescription>字母、数字、下划线或连字符，创建后作为登录凭据。</FieldDescription>
                      <FieldError>{errors.username?.message}</FieldError>
                    </Field>

                    <Field data-disabled={pending} data-invalid={Boolean(errors.password)}>
                      <FieldLabel htmlFor="invite-password">设置密码</FieldLabel>
                      <PasswordInput
                        className="h-10"
                        name={pwName}
                        required
                        autoComplete="new-password"
                        disabled={pending}
                      >
                        <PasswordInputControl
                          id="invite-password"
                          aria-invalid={Boolean(errors.password)}
                          {...pwField}
                        />
                        <PasswordInputToggle />
                      </PasswordInput>
                      <FieldError>{errors.password?.message}</FieldError>
                    </Field>

                    <Field data-disabled={pending} data-invalid={Boolean(errors.confirmPassword)}>
                      <FieldLabel htmlFor="invite-confirm-password">确认密码</FieldLabel>
                      <PasswordInput
                        className="h-10"
                        name={confirmPwName}
                        required
                        autoComplete="new-password"
                        disabled={pending}
                      >
                        <PasswordInputControl
                          id="invite-confirm-password"
                          aria-invalid={Boolean(errors.confirmPassword)}
                          {...confirmPwField}
                        />
                        <PasswordInputToggle />
                      </PasswordInput>
                      <FieldError>{errors.confirmPassword?.message}</FieldError>
                    </Field>

                    {submitError && <FieldError className="break-words">{submitError}</FieldError>}

                    <Button
                      type="submit"
                      variant="default"
                      className="mt-1 h-11 w-full"
                      disabled={pending}
                      aria-busy={pending}
                    >
                      {pending ? '正在注册…' : '完成注册'}
                    </Button>

                    <p className="text-center text-xs text-muted-foreground">
                      已有账号？{' '}
                      <Link to="/login" search={{}} className="text-link underline underline-offset-2">
                        返回登录
                      </Link>
                    </p>
                  </FieldGroup>
                </form>
              </>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
