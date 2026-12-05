import { updatePersonalProfileInputSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowRight, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormField } from '../../components/form-dialog.js';
import * as P from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { EmptyState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import * as C from '../../components/ui/card.js';
import { FieldError, FieldGroup } from '../../components/ui/field.js';
import { Separator } from '../../components/ui/separator.js';
import { authenticated } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatDateTime } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

export function PersonalProfilePage() {
  const me = useQuery(Q.meQuery);
  const user = authenticated(me.data);
  const update = Q.useUpdatePersonalProfile();
  const sessions = Q.usePersonalSessions();
  const [formError, setFormError] = useState<string | null>(null);
  const form = useZodForm(updatePersonalProfileInputSchema, {
    defaultValues: { name: user?.user.name ?? '' },
  });
  const dirty = form.formState.isDirty;
  const blocker = useFormBlocker(dirty, update.isPending);
  if (!user) return null;

  const initial = (
    Array.from(user.user.name.trim())[0] ??
    Array.from(user.user.username)[0] ??
    ''
  ).toUpperCase();
  const roleLabel = user.roles.map((r) => r.name).join('、') || '无角色';
  const current =
    sessions.isError || sessions.isRefetchError
      ? undefined
      : sessions.data?.items.find((s) => s.current);
  const submit = form.handleSubmit(async (values) => {
    setFormError(null);
    try {
      form.reset({ name: (await update.mutateAsync(values)).name });
      toastSuccess('姓名已保存');
    } catch (e) {
      setFormError(errorMessage(e));
    }
  });
  const linkCls = buttonVariants({
    variant: 'link',
    size: 'sm',
    className: 'self-start px-0 underline',
  });

  return (
    <P.Page>
      <P.PageTopbar>
        <P.PageHeader title="个人资料" />
      </P.PageTopbar>
      <P.PageBody>
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_320px] items-start gap-6">
          <C.Card className="min-w-0">
            <C.CardContent className="flex flex-col gap-4">
              <div className="flex min-w-0 items-center gap-4">
                <div
                  aria-hidden="true"
                  className="flex size-12 shrink-0 items-center justify-center rounded-full bg-sunken text-lg font-medium text-fg"
                >
                  {initial}
                </div>
                <div className="flex min-w-0 flex-col gap-0.5">
                  <p className="min-w-0 truncate text-base font-medium text-fg">{user.user.name}</p>
                  <p className="min-w-0 break-words text-sm text-muted-foreground">
                    @{user.user.username} · {roleLabel}
                  </p>
                </div>
              </div>
              <Separator />
              <h2 className="text-base font-medium text-fg">基本资料</h2>
              <form
                aria-label="个人资料"
                noValidate
                className="flex w-full min-w-0 max-w-112 flex-col gap-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit();
                }}
              >
                <FieldGroup>
                  <FormField
                    control={form.control}
                    name="name"
                    label="显示姓名"
                    disabled={update.isPending}
                  />
                  {formError && <FieldError>{formError}</FieldError>}
                </FieldGroup>
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!dirty || update.isPending}
                    onClick={() => {
                      setFormError(null);
                      form.reset({ name: user.user.name });
                    }}
                  >
                    取消
                  </Button>
                  <Button
                    type="submit"
                    disabled={!dirty || update.isPending}
                    aria-busy={update.isPending}
                  >
                    {update.isPending ? '保存中…' : '保存'}
                  </Button>
                </div>
              </form>
            </C.CardContent>
          </C.Card>
          <div className="flex min-w-0 flex-col gap-4">
            <C.Card className="min-w-0">
              <C.CardContent className="flex flex-col gap-3">
                <h2 className="text-base font-medium text-fg">账号</h2>
                <RecordRows
                  rows={[
                    { label: '角色', value: roleLabel },
                    { label: '业务 ID', value: user.user.businessId, mono: true },
                  ]}
                />
                <p className="text-xs text-muted-foreground">业务 ID 由管理员分配，不可修改。</p>
              </C.CardContent>
            </C.Card>
            <C.Card className="min-w-0">
              <C.CardContent className="flex flex-col gap-3">
                <h2 className="text-base font-medium text-fg">登录安全</h2>
                {current ? (
                  <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-fg">
                    <StatusBadge tone="brand">当前设备</StatusBadge>
                    <span className="min-w-0 break-words">
                      最近活动 {formatDateTime(current.updatedAt)}
                    </span>
                  </p>
                ) : (
                  <EmptyState
                    variant="idle"
                    scale="inline"
                    icon={<ShieldAlert className="size-4" aria-hidden="true" />}
                    title="暂时无法获取当前登录会话"
                    className="py-4"
                  />
                )}
                <Link to="/personal/security" className={linkCls}>
                  前往账号安全
                  <ArrowRight data-icon="inline-end" aria-hidden="true" />
                </Link>
              </C.CardContent>
            </C.Card>
          </div>
        </div>
      </P.PageBody>
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的姓名？"
        description="离开后，本次输入不会保留。"
        confirmLabel="放弃并离开"
        confirmDisabled={update.isPending}
        onConfirm={async () => blocker.proceed()}
      />
    </P.Page>
  );
}
