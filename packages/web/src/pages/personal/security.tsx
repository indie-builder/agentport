import { type PersonalSession, passwordSchema } from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { ChevronRight, KeyRound, RefreshCw } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { ActionConfirm, useActionConfirm } from '../../components/list-scaffold.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import { Page, PageBody, PageHeader, PageSection, PageTopbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '../../components/ui/card.js';
import {
  Field,
  FieldContent,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '../../components/ui/field.js';
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from '../../components/ui/password-input.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { ApiError, errorMessage } from '../../lib/api.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatDateTime } from '../../lib/format.js';
import {
  clearSessionQueries,
  logoutAccount,
  useChangePassword,
  usePersonalSessions,
  useRevokePersonalSession,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const passwordFormSchema = z
  .object({
    currentPassword: z.string().min(1, '请填写当前密码'),
    newPassword: passwordSchema,
    confirmPassword: z.string(),
  })
  .superRefine((values, ctx) => {
    if (values.newPassword !== values.confirmPassword) {
      ctx.addIssue({
        code: 'custom',
        path: ['confirmPassword'],
        message: '两次输入的新密码不一致',
      });
    }
  });

const PASSWORD_FIELDS = [
  {
    name: 'currentPassword',
    id: 'security-current-password',
    label: '当前密码',
    autoComplete: 'current-password',
    autoFocus: true,
  },
  {
    name: 'newPassword',
    id: 'security-new-password',
    label: '新密码',
    autoComplete: 'new-password',
    autoFocus: false,
  },
  {
    name: 'confirmPassword',
    id: 'security-confirm-password',
    label: '确认新密码',
    autoComplete: 'new-password',
    autoFocus: false,
  },
] as const;

const isFreshnessError = (error: unknown) => error instanceof ApiError && error.status === 403;

const byActivity = (a: PersonalSession, b: PersonalSession) =>
  a.current !== b.current
    ? a.current
      ? -1
      : 1
    : Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

const sessionDetails = (s: PersonalSession) => [
  { label: '用户代理', value: s.userAgent || '未记录用户代理' },
  { label: '登录', value: formatDateTime(s.createdAt) },
  { label: '到期', value: formatDateTime(s.expiresAt) },
];

function SessionTrigger({ className }: { className?: string }) {
  return (
    <CollapsibleTrigger render={<Button variant="muted" size="sm" className={className} />}>
      <ChevronRight
        data-icon="inline-start"
        className="transition-transform duration-150 ease-out-soft group-aria-expanded:rotate-90"
        aria-hidden="true"
      />
      会话详情
    </CollapsibleTrigger>
  );
}

function RevokeBtn({
  session,
  disabled,
  onRevoke,
}: {
  session: PersonalSession;
  disabled: boolean;
  onRevoke: (s: PersonalSession) => void;
}) {
  if (session.current) return null;
  return (
    <Button
      variant="destructive"
      size="sm"
      disabled={disabled}
      aria-label={`撤销 ${formatDateTime(session.updatedAt)} 的会话`}
      onClick={() => onRevoke(session)}
    >
      撤销
    </Button>
  );
}

export function PersonalSecurityPage() {
  const search = useSearch({ from: '/_shell/personal/security' });
  const navigate = useNavigate({ from: '/personal/security' });
  const view: ListView = search.view ?? 'cards';
  const sessions = usePersonalSessions();
  const change = useChangePassword();
  const revoke = useRevokePersonalSession();
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const { register, handleSubmit, reset, formState } = useZodForm(passwordFormSchema, {
    defaultValues: { currentPassword: '', newPassword: '', confirmPassword: '' },
  });
  const blocker = useFormBlocker(formState.isDirty, change.isPending, { ignoreSamePath: true });

  const relogin = async () => {
    await logoutAccount();
    await navigate({
      to: '/login',
      search: { returnTo: '/personal/security' },
      ignoreBlocker: true,
    });
  };

  const revokeConfirm = useActionConfirm<PersonalSession>(async (session) => {
    await revoke.mutateAsync(session.id);
    toastSuccess('会话已撤销');
  });

  const submit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      await change.mutateAsync({
        currentPassword: values.currentPassword,
        newPassword: values.newPassword,
      });
      toastSuccess('密码已修改，请重新登录。');
      clearSessionQueries();
      reset();
      await navigate({
        to: '/login',
        search: { returnTo: '/personal/security' },
        ignoreBlocker: true,
      });
    } catch (error) {
      setFormError(errorMessage(error));
      reset(values, { keepDirty: true, keepDefaultValues: true });
    }
  });

  const freshness = isFreshnessError(sessions.error) || isFreshnessError(revoke.error);
  let sessionBody: ReactNode;
  if (sessions.isPending) {
    sessionBody = <LoadingState rows={3} layout={view === 'cards' ? 'cards' : 'rows'} />;
  } else if (freshness) {
    sessionBody = (
      <EmptyState
        variant="permission"
        scale="section"
        icon={<KeyRound className="size-5" aria-hidden="true" />}
        title="需要重新验证身份"
        description="当前登录状态已超过安全操作时限，重新登录后即可管理全部会话。"
        action={<Button onClick={() => void relogin()}>重新登录</Button>}
      />
    );
  } else if (sessions.isError || sessions.data === undefined) {
    sessionBody = <ErrorState error={sessions.error} onRetry={() => void sessions.refetch()} />;
  } else {
    const ordered = [...sessions.data.items].sort(byActivity);
    const groups = [
      { title: '当前会话', items: ordered.filter((s) => s.current) },
      { title: '其他会话', items: ordered.filter((s) => !s.current) },
    ].filter((g) => g.items.length > 0);

    sessionBody = (
      <div className="flex min-w-0 flex-col gap-6">
        {groups.map((group) => (
          <PageSection key={group.title} title={group.title} divided={false} className="gap-3">
            <ul
              className={
                view === 'cards'
                  ? 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2'
                  : 'divide-y border-y'
              }
            >
              {group.items.map((session) =>
                view === 'cards' ? (
                  <li key={session.id} className="min-w-0">
                    <Card size="sm" className="h-full">
                      <Collapsible className="flex min-h-0 flex-1 flex-col gap-(--card-spacing)">
                        <CardHeader>
                          <CardTitle className="flex min-w-0 items-center gap-2">
                            <span className="shrink-0 text-xs font-normal text-muted-foreground">
                              最近活动
                            </span>
                            <span className="min-w-0 truncate" title={session.updatedAt}>
                              {formatDateTime(session.updatedAt)}
                            </span>
                            {session.current ? (
                              <StatusBadge tone="brand">当前设备</StatusBadge>
                            ) : null}
                          </CardTitle>
                        </CardHeader>
                        <CardContent className="flex flex-1 flex-col gap-2">
                          <div className="flex items-baseline justify-between gap-3">
                            <span className="shrink-0 text-xs text-muted-foreground">IP</span>
                            <span className="min-w-0 break-all text-right font-mono text-sm text-fg">
                              {session.ipAddress || '未记录 IP'}
                            </span>
                          </div>
                          <SessionTrigger className="group -ml-2 self-start" />
                          <CollapsibleContent animated>
                            <RecordRows rows={sessionDetails(session)} />
                          </CollapsibleContent>
                        </CardContent>
                        {session.current ? null : (
                          <CardFooter className="justify-end">
                            <RevokeBtn
                              session={session}
                              disabled={revoke.isPending}
                              onRevoke={revokeConfirm.ask}
                            />
                          </CardFooter>
                        )}
                      </Collapsible>
                    </Card>
                  </li>
                ) : (
                  <li key={session.id}>
                    <Collapsible>
                      <div className="flex min-h-16 flex-wrap items-center gap-x-4 gap-y-2 py-3">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                          <span className="text-base text-fg">
                            最近活动 {formatDateTime(session.updatedAt)}
                          </span>
                          <span className="text-sm text-muted-foreground">
                            {session.ipAddress || '未记录 IP'}
                          </span>
                          {session.current ? (
                            <StatusBadge tone="brand">当前设备</StatusBadge>
                          ) : null}
                        </div>
                        <SessionTrigger className="group shrink-0" />
                        <RevokeBtn
                          session={session}
                          disabled={revoke.isPending}
                          onRevoke={revokeConfirm.ask}
                        />
                      </div>
                      <CollapsibleContent animated>
                        <RecordRows className="pb-3" rows={sessionDetails(session)} />
                      </CollapsibleContent>
                    </Collapsible>
                  </li>
                ),
              )}
            </ul>
          </PageSection>
        ))}
      </div>
    );
  }

  return (
    <Page>
      <Collapsible
        open={passwordOpen}
        onOpenChange={(next) => {
          if (!change.isPending) setPasswordOpen(next);
        }}
        className="flex h-full min-h-0 min-w-0 flex-col gap-4"
      >
        <PageTopbar>
          <PageHeader
            title="账号安全"
            actions={
              <>
                <ViewToggle
                  value={view}
                  onChange={(next) =>
                    void navigate({
                      to: '/personal/security',
                      search: (cur) => ({ ...cur, view: next }),
                    })
                  }
                />
                <Button
                  variant="ghost"
                  onClick={() => void sessions.refetch()}
                  disabled={sessions.isFetching}
                >
                  <RefreshCw
                    data-icon="inline-start"
                    className={sessions.isFetching ? 'animate-spin' : undefined}
                    aria-hidden="true"
                  />
                  {sessions.isFetching ? '刷新中…' : '刷新'}
                </Button>
                <CollapsibleTrigger
                  disabled={change.isPending}
                  render={<Button variant={passwordOpen ? 'outline' : 'default'} />}
                >
                  {passwordOpen ? '收起' : '修改密码'}
                </CollapsibleTrigger>
              </>
            }
          />
        </PageTopbar>

        <PageBody>
          <CollapsibleContent animated>
            <PageSection divided={false} className="w-full">
              <div className="flex min-w-0 flex-col gap-1">
                <h2 className="text-base font-medium text-fg">修改密码</h2>
                <p className="min-w-0 break-words text-sm text-muted-foreground">
                  修改后会撤销全部登录会话，需要用新密码重新登录。
                </p>
              </div>
              <form
                aria-label="修改密码"
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit();
                }}
              >
                <FieldGroup className="gap-4">
                  {PASSWORD_FIELDS.map((item) => {
                    const reg = register(item.name);
                    const err = formState.errors[item.name]?.message;
                    const errId = `${item.id}-error`;
                    return (
                      <Field
                        key={item.name}
                        orientation="horizontal"
                        className="items-start gap-x-4"
                        data-disabled={change.isPending}
                        data-invalid={err ? true : undefined}
                      >
                        <FieldContent className="w-24 flex-none pt-2">
                          <FieldLabel htmlFor={item.id}>{item.label}</FieldLabel>
                        </FieldContent>
                        <div className="flex w-full min-w-0 max-w-112 flex-1 flex-col gap-1.5">
                          <PasswordInput
                            name={reg.name}
                            autoComplete={item.autoComplete}
                            disabled={change.isPending}
                          >
                            <PasswordInputControl
                              id={item.id}
                              ref={reg.ref}
                              onChange={reg.onChange}
                              onBlur={reg.onBlur}
                              autoFocus={item.autoFocus}
                              aria-invalid={err ? true : undefined}
                              aria-describedby={err ? errId : undefined}
                            />
                            <PasswordInputToggle />
                          </PasswordInput>
                          <FieldError id={errId}>{err}</FieldError>
                        </div>
                      </Field>
                    );
                  })}
                  {formError ? <FieldError>{formError}</FieldError> : null}
                  <div className="ml-28 flex max-w-112 justify-end">
                    <Button type="submit" disabled={change.isPending} aria-busy={change.isPending}>
                      <KeyRound data-icon="inline-start" aria-hidden="true" />
                      {change.isPending ? '正在修改…' : '保存新密码'}
                    </Button>
                  </div>
                </FieldGroup>
              </form>
            </PageSection>
          </CollapsibleContent>
          <PageSection divided={passwordOpen}>{sessionBody}</PageSection>
        </PageBody>
      </Collapsible>

      <ActionConfirm
        state={revokeConfirm}
        title="撤销这次登录会话？"
        confirmLabel="撤销会话"
        description={(s) =>
          `撤销后，最近活动为 ${formatDateTime(s.updatedAt)}、IP ${s.ipAddress || '未记录'} 的登录会立即失效。`
        }
      >
        {freshness ? (
          <div>
            <Button variant="outline" size="sm" onClick={() => void relogin()}>
              重新登录
            </Button>
          </div>
        ) : null}
      </ActionConfirm>

      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的密码修改？"
        description="离开后，本次输入不会保留。"
        confirmLabel="放弃并离开"
        confirmDisabled={change.isPending}
        onConfirm={async () => blocker.proceed()}
      />
    </Page>
  );
}
