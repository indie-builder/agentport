import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { animateBrand, Brand } from '../components/brand.js';
import { Button } from '../components/ui/button.js';
import { Field, FieldError, FieldGroup, FieldLabel } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from '../components/ui/password-input.js';
import { ApiError, api, errorMessage } from '../lib/api.js';
import { resolveReturnTo } from '../lib/auth-redirect.js';
import { clearSessionQueries, meQuery, queryClient } from '../lib/queries.js';
import { useZodForm } from '../lib/use-zod-form.js';

const schema = z.object({
  username: z.string().min(1, '请填写用户名。'),
  password: z.string().min(1, '请填写密码。'),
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

export function LoginPage() {
  const navigate = useNavigate();
  const { returnTo, reason } = useSearch({ from: '/login' });
  const target = resolveReturnTo(returnTo);
  const me = useQuery({ ...meQuery, staleTime: 0 });
  const checked = useRef(false);
  const authenticated = me.isSuccess && me.data.authenticated;
  const [expired] = useState(reason === 'expired');
  const [error, setError] = useState<string | null>(null);
  const [capsLock, setCapsLock] = useState(false);

  useEffect(() => {
    document.title = 'PACE';
    if (reason === 'expired') void navigate({ to: '/login', search: { returnTo }, replace: true });
  }, [reason, returnTo, navigate]);
  useEffect(() => {
    if (checked.current || !me.isFetchedAfterMount) return;
    checked.current = true;
    if (authenticated) void navigate({ href: target, replace: true });
  }, [authenticated, me.isFetchedAfterMount, navigate, target]);

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useZodForm(schema, {
    defaultValues: { username: '', password: '' },
  });
  const clearErr = { onChange: () => setError(null) };
  const userField = register('username', clearErr);
  const { name: pwName, ...pwField } = register('password', clearErr);
  const login = useMutation({
    mutationFn: ({ username, password }: z.infer<typeof schema>) => api.login(username, password),
    onSuccess: async () => {
      clearSessionQueries();
      try {
        const identity = await queryClient.fetchQuery({ ...meQuery, staleTime: 0 });
        if (!identity.authenticated) return setError('登录状态确认失败，请重试。');
        await navigate({ href: target, replace: true });
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    onError: (cause) =>
      setError(
        cause instanceof ApiError && cause.status === 401
          ? '用户名或密码错误，请检查后重试。'
          : errorMessage(cause),
      ),
  });
  const pending = login.isPending;
  const describedBy =
    [expired && 'login-expired', error && 'login-error'].filter(Boolean).join(' ') || undefined;
  const onCaps = (e: React.KeyboardEvent) => setCapsLock(e.getModifierState('CapsLock'));

  return (
    <main className="min-h-dvh min-w-0 bg-surface">
      <div className="grid min-h-dvh grid-cols-1 lg:grid-cols-2">
        <aside className="relative hidden flex-col justify-between overflow-hidden border-r border-line bg-sidebar p-12 lg:flex">
          <Logo size="h-9" className="self-start" />
          <div className="flex flex-1 items-center justify-center py-8">
            <div className="w-[86%] overflow-hidden rounded-xl border border-line bg-surface shadow-panel">
              <img
                src="/brand/product-showcase.png"
                alt="PACE 工作台界面预览"
                className="block w-full"
              />
            </div>
          </div>
          <p className="text-sm text-muted-foreground">PACE · 内部智能体工作台</p>
        </aside>
        <section className="flex min-h-dvh min-w-0 items-center justify-center px-6 py-12">
          <div className="w-full min-w-0 max-w-sm">
            <div className="mb-8 lg:hidden">
              <Logo size="h-8" />
            </div>
            <h1 className="text-2xl font-medium tracking-display text-fg">登录 PACE</h1>
            <p className="mt-2 text-sm text-muted-foreground">使用账号登录，继续你的智能体工作。</p>
            <form
              className="mt-8"
              aria-label="登录"
              aria-busy={pending}
              aria-describedby={describedBy}
              noValidate
              onSubmit={handleSubmit((v) => {
                if (!pending) {
                  setError(null);
                  login.mutate(v);
                }
              })}
            >
              <FieldGroup className="gap-5">
                {expired && (
                  <p id="login-expired" role="status" className="text-sm text-muted-foreground">
                    登录已过期，请重新登录。
                  </p>
                )}
                <Field data-disabled={pending} data-invalid={Boolean(errors.username)}>
                  <FieldLabel htmlFor="username">用户名</FieldLabel>
                  <Input
                    id="username"
                    className="h-11"
                    required
                    autoComplete="username"
                    autoFocus
                    disabled={pending}
                    aria-invalid={Boolean(errors.username)}
                    {...userField}
                  />
                  <FieldError id="username-error">{errors.username?.message}</FieldError>
                </Field>
                <Field data-disabled={pending} data-invalid={Boolean(errors.password)}>
                  <FieldLabel htmlFor="password">密码</FieldLabel>
                  <div>
                    <PasswordInput
                      className="h-11"
                      name={pwName}
                      required
                      autoComplete="current-password"
                      disabled={pending}
                    >
                      <PasswordInputControl
                        id="password"
                        aria-invalid={Boolean(errors.password)}
                        onKeyDown={onCaps}
                        onKeyUp={onCaps}
                        {...pwField}
                      />
                      <PasswordInputToggle />
                    </PasswordInput>
                    {capsLock && (
                      <p
                        role="status"
                        aria-live="polite"
                        className="mt-1.5 text-xs text-muted-foreground"
                      >
                        大写锁定已开启
                      </p>
                    )}
                  </div>
                  <FieldError id="password-error">{errors.password?.message}</FieldError>
                </Field>
                <FieldError id="login-error" className="break-words">
                  {error ?? undefined}
                </FieldError>
                <Button
                  type="submit"
                  variant="solid"
                  className="h-11 w-full"
                  disabled={pending}
                  aria-busy={pending}
                >
                  {pending ? '正在登录…' : error ? '重试' : '登录'}
                </Button>
              </FieldGroup>
            </form>
          </div>
        </section>
      </div>
    </main>
  );
}
