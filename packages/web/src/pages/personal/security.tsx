import { passwordSchema, type PersonalSession, type UserEnvVarScope } from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { ChevronRight, KeyRound, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Control } from 'react-hook-form';
import { z } from 'zod';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FilterSelect } from '../../components/filter-select.js';
import { FormDialog, FormField } from '../../components/form-dialog.js';
import * as Col from '../../components/motion-collapsible.js';
import * as P from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { RowActionsMenu, RowActionTrigger, useRowActionsMenu } from '../../components/row-actions-menu.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import * as C from '../../components/ui/card.js';
import { FieldError } from '../../components/ui/field.js';
import * as PW from '../../components/ui/password-input.js';
import * as Tabs from '../../components/ui/tabs.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { ApiError, errorMessage } from '../../lib/api.js';
import { formatDateTime } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import {
  ANY_ENV_SCOPE,
  ENV_SCOPE_FILTER_OPTS,
  type EnvScopeFilter,
  PersonalEnvVarsSection,
  usePersonalEnvVars,
} from './env-vars-section.js';

const pwSchema = z
  .object({ currentPassword: z.string().min(1), newPassword: passwordSchema, confirmPassword: z.string() })
  .refine((v) => v.newPassword === v.confirmPassword, { path: ['confirmPassword'], message: '两次输入的新密码不一致' });

const PW_FIELDS = [
  ['currentPassword', '当前密码', 'current-password', true],
  ['newPassword', '新密码', 'new-password', false],
  ['confirmPassword', '确认新密码', 'new-password', false],
] as const;

function PasswordFields({ control, pending }: { control: Control<z.infer<typeof pwSchema>>; pending: boolean }) {
  const currentRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    currentRef.current?.focus();
  }, []);
  return PW_FIELDS.map(([name, label, ac, af]) => (
    <FormField key={name} control={control} name={name} label={label} disabled={pending}>
      {(f, m) => (
        <PW.PasswordInput name={f.name} value={f.value} onValueChange={f.onChange} autoComplete={ac} disabled={pending}>
          <PW.PasswordInputControl
            id={m.id}
            ref={
              af
                ? (el) => {
                    f.ref(el);
                    currentRef.current = el;
                  }
                : f.ref
            }
            onBlur={f.onBlur}
            aria-invalid={m.invalid}
            aria-describedby={m.describedBy}
          />
          <PW.PasswordInputToggle />
        </PW.PasswordInput>
      )}
    </FormField>
  ));
}

const isFresh = (e: unknown) => e instanceof ApiError && e.status === 403;
const byAct = (a: PersonalSession, b: PersonalSession) =>
  a.current !== b.current ? (a.current ? -1 : 1) : Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
const detailRows = (s: PersonalSession) => [
  { label: '用户代理', value: s.userAgent || '未记录用户代理' },
  { label: '登录', value: formatDateTime(s.createdAt) },
  { label: '到期', value: formatDateTime(s.expiresAt) },
];

export function PersonalSecurityPage() {
  const search = useSearch({ from: '/_shell/personal/security' });
  const view: ListView = search.view ?? 'cards';
  const section: 'sessions' | 'env' = search.tab ?? 'sessions';
  const nav = useNavigate({ from: '/personal/security' });
  const [sessions, change, revoke] = [Q.usePersonalSessions(), Q.useChangePassword(), Q.useRevokePersonalSession()];
  const [envScope, setEnvScope] = useState<EnvScopeFilter>(ANY_ENV_SCOPE);
  const [creatingEnv, setCreatingEnv] = useState(false);
  const envQuery = usePersonalEnvVars(envScope, section === 'env');
  const sessionMenu = useRowActionsMenu<PersonalSession>();
  const [pwOpen, setPwOpen] = useState(false);
  const [target, setTarget] = useState<PersonalSession | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const pwBtnRef = useRef<HTMLButtonElement>(null);
  const addEnvBtnRef = useRef<HTMLButtonElement>(null);
  const freshness = isFresh(sessions.error) || isFresh(revoke.error);
  const goLogin = () => nav({ to: '/login', search: { returnTo: '/personal/security' }, ignoreBlocker: true });
  const relogin = async () => {
    await Q.logoutAccount();
    await goLogin();
  };

  const renderSession = (x: PersonalSession) => {
    const ip = x.ipAddress || '未记录 IP';
    const badge = x.current ? <StatusBadge tone="brand">当前设备</StatusBadge> : null;
    const trig = (cls: string) => (
      <Col.CollapsibleTrigger render={<Button variant="muted" size="sm" className={cls} />}>
        <ChevronRight
          data-icon="inline-start"
          className="transition-transform duration-150 ease-out-soft group-aria-expanded:rotate-90"
          aria-hidden="true"
        />
        会话详情
      </Col.CollapsibleTrigger>
    );
    const moreBtn = !x.current && (
      <RowActionTrigger menu={sessionMenu} row={x} label={`${formatDateTime(x.updatedAt)} 的会话更多操作`} />
    );
    if (view === 'cards')
      return (
        <C.Card size="sm" className="h-full">
          <Col.Collapsible className="flex min-h-0 flex-1 flex-col gap-(--card-spacing)">
            <C.CardHeader>
              <C.CardTitle className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-xs font-normal text-muted-foreground">最近活动</span>
                <span className="min-w-0 truncate" title={x.updatedAt}>
                  {formatDateTime(x.updatedAt)}
                </span>
                {badge}
              </C.CardTitle>
              {moreBtn && <C.CardAction>{moreBtn}</C.CardAction>}
            </C.CardHeader>
            <C.CardContent className="flex flex-1 flex-col gap-2">
              <RecordRows rows={[{ label: 'IP', value: ip, mono: true }]} />
              {trig('group -ml-2 self-start')}
              <Col.CollapsibleContent animated>
                <RecordRows rows={detailRows(x)} />
              </Col.CollapsibleContent>
            </C.CardContent>
          </Col.Collapsible>
        </C.Card>
      );
    return (
      <Col.Collapsible>
        <div className="flex min-h-16 flex-wrap items-center gap-x-4 gap-y-2 py-3">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-sm text-fg">最近活动 {formatDateTime(x.updatedAt)}</span>
            <span className="text-sm text-muted-foreground">{ip}</span>
            {badge}
          </div>
          {trig('group shrink-0')}
          {moreBtn}
        </div>
        <Col.CollapsibleContent animated>
          <RecordRows className="pb-3" rows={detailRows(x)} />
        </Col.CollapsibleContent>
      </Col.Collapsible>
    );
  };

  const ordered = sessions.data ? [...sessions.data.items].sort(byAct) : [];
  const groups = (
    [
      ['当前会话', ordered.filter((x) => x.current)],
      ['其他会话', ordered.filter((x) => !x.current)],
    ] as const
  ).filter(([, list]) => list.length > 0);

  return (
    <P.Page>
      <Tabs.Tabs
        value={section}
        onValueChange={(v) => {
          const next = v === 'env' ? 'env' : 'sessions';
          if (next !== 'env') setCreatingEnv(false);
          void nav({
            to: '/personal/security',
            search: (c) => ({ ...c, tab: next === 'sessions' ? undefined : next }),
            replace: true,
          });
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <P.PageTopbar>
          <P.PageHeader
            title="账号安全"
            actions={
              section === 'sessions' ? (
                <>
                  <Button variant="outline" onClick={() => void sessions.refetch()} disabled={sessions.isFetching}>
                    <RefreshCw
                      data-icon="inline-start"
                      className={sessions.isFetching ? 'animate-spin' : undefined}
                      aria-hidden="true"
                    />
                    {sessions.isFetching ? '刷新中…' : '刷新'}
                  </Button>
                  <Button ref={pwBtnRef} onClick={() => setPwOpen(true)}>
                    <KeyRound data-icon="inline-start" aria-hidden="true" />
                    修改密码
                  </Button>
                </>
              ) : (
                <Button ref={addEnvBtnRef} onClick={() => setCreatingEnv(true)}>
                  <Plus data-icon="inline-start" aria-hidden="true" />
                  添加变量
                </Button>
              )
            }
          />
          <Tabs.TabsList variant="line" bordered aria-label="账号安全分区">
            <Tabs.TabsTrigger value="sessions">登录会话</Tabs.TabsTrigger>
            <Tabs.TabsTrigger value="env">环境变量与密钥</Tabs.TabsTrigger>
          </Tabs.TabsList>
          {section === 'sessions' && ordered.length > 0 && (
            <P.PageToolbar>
              <div className="ml-auto">
                <ViewToggle
                  value={view}
                  onChange={(v) => void nav({ to: '/personal/security', search: (c) => ({ ...c, view: v }) })}
                />
              </div>
            </P.PageToolbar>
          )}
          {section === 'env' && (
            <P.PageToolbar>
              <FilterSelect
                value={envScope}
                onValueChange={(v) => setEnvScope(v === ANY_ENV_SCOPE ? ANY_ENV_SCOPE : (v as UserEnvVarScope))}
                options={ENV_SCOPE_FILTER_OPTS}
                label="按生效范围筛选"
                className="w-36"
              />
              {envQuery.isSuccess && (
                <span role="status" className="ml-auto text-xs text-muted-foreground">
                  共 {envQuery.data.items.length} 项
                </span>
              )}
            </P.PageToolbar>
          )}
        </P.PageTopbar>
        <P.PageBody>
          <Tabs.TabsContent value={section} className="min-w-0">
            {section === 'env' ? (
              <PersonalEnvVarsSection
                scopeFilter={envScope}
                onResetScope={() => setEnvScope(ANY_ENV_SCOPE)}
                creating={section === 'env' && creatingEnv}
                onCreatingChange={setCreatingEnv}
                createTriggerRef={addEnvBtnRef}
              />
            ) : sessions.isPending ? (
              <LoadingState rows={3} layout={view === 'cards' ? 'cards' : 'rows'} />
            ) : freshness ? (
              <EmptyState
                variant="permission"
                scale="section"
                icon={<KeyRound className="size-5" aria-hidden="true" />}
                title="需要重新验证身份"
                description="当前登录状态已超过安全操作时限，重新登录后即可管理全部会话。"
                action={<Button onClick={() => void relogin()}>重新登录</Button>}
              />
            ) : sessions.isError || !sessions.data ? (
              <ErrorState error={sessions.error} onRetry={() => void sessions.refetch()} />
            ) : (
              <div className="flex min-w-0 flex-col gap-6">
                {groups.map(([title, list]) => (
                  <P.PageSection key={title} title={title} divided={false} className="gap-3">
                    <ul
                      className={
                        view === 'cards'
                          ? 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2'
                          : 'divide-y border-y'
                      }
                    >
                      {list.map((x) => (
                        <li key={x.id} className={view === 'cards' ? 'min-w-0' : undefined}>
                          {renderSession(x)}
                        </li>
                      ))}
                    </ul>
                  </P.PageSection>
                ))}
              </div>
            )}
          </Tabs.TabsContent>
        </P.PageBody>
      </Tabs.Tabs>

      <RowActionsMenu
        menu={sessionMenu}
        items={(s) => [
          {
            label: '撤销会话',
            icon: Trash2,
            danger: true,
            disabled: revoke.isPending,
            onSelect: () => {
              setModalError(null);
              setTarget(s);
            },
          },
        ]}
      />

      {pwOpen && (
        <FormDialog
          onClose={() => setPwOpen(false)}
          triggerRef={pwBtnRef}
          title="修改密码"
          description="修改后会撤销全部登录会话，需要用新密码重新登录。"
          schema={pwSchema}
          defaultValues={{ currentPassword: '', newPassword: '', confirmPassword: '' }}
          draft="本次密码输入不会保留。"
          submitLabel="保存新密码"
          pendingLabel="正在修改…"
          onSubmit={async ({ currentPassword, newPassword }) => {
            await change.mutateAsync({ currentPassword, newPassword });
            toastSuccess('密码已修改，请重新登录。');
            Q.clearSessionQueries();
            await goLogin();
          }}
        >
          {(form, { pending }) => <PasswordFields control={form.control} pending={pending} />}
        </FormDialog>
      )}

      <ConfirmDialog
        open={target !== null}
        onClose={() => {
          setTarget(null);
          setModalError(null);
        }}
        title="撤销这次登录会话？"
        description={
          target
            ? `撤销后，最近活动为 ${formatDateTime(target.updatedAt)}、IP ${target.ipAddress || '未记录'} 的登录会立即失效。`
            : ''
        }
        confirmLabel="撤销会话"
        confirmDisabled={revoke.isPending}
        onConfirm={async () => {
          if (!target) return;
          await revoke.mutateAsync(target.id);
          setTarget(null);
          setModalError(null);
          toastSuccess('会话已撤销');
        }}
        onError={(e) =>
          setModalError(isFresh(e) ? '当前登录状态已过期，请重新登录后再撤销这次会话。' : errorMessage(e))
        }
      >
        {modalError && <FieldError>{modalError}</FieldError>}
        {freshness && (
          <div>
            <Button variant="outline" size="sm" onClick={() => void relogin()}>
              重新登录
            </Button>
          </div>
        )}
      </ConfirmDialog>
    </P.Page>
  );
}
