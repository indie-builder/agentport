import { passwordSchema } from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { KeyRound, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import { Page, PageBody, PageHeader, PageSection, PageTopbar } from '../../components/page.js';
import { Button } from '../../components/ui/button.js';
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
import { ViewToggle } from '../../components/view-toggle.js';
import { errorMessage } from '../../lib/api.js';
import { useFormBlocker } from '../../lib/form.js';
import {
  clearSessionQueries,
  logoutAccount,
  useChangePassword,
  usePersonalSessions,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { SessionSection } from './session-section.js';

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

export function PersonalSecurityPage() {
  const search = useSearch({ from: '/_shell/personal/security' });
  const navigate = useNavigate({ from: '/personal/security' });
  const view = search.view ?? 'cards';
  const sessions = usePersonalSessions();
  const change = useChangePassword();
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const form = useZodForm(passwordFormSchema, {
    defaultValues: { currentPassword: '', newPassword: '', confirmPassword: '' },
  });
  const { register, handleSubmit, reset, formState } = form;
  const blocker = useFormBlocker(formState.isDirty, change.isPending, { ignoreSamePath: true });

  const relogin = async (): Promise<void> => {
    await logoutAccount();
    await navigate({
      to: '/login',
      search: { returnTo: '/personal/security' },
      ignoreBlocker: true,
    });
  };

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
                      search: (current) => ({ ...current, view: next }),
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

          <SessionSection
            sessions={sessions}
            view={view}
            onRelogin={relogin}
            divided={passwordOpen}
          />
        </PageBody>
      </Collapsible>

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
