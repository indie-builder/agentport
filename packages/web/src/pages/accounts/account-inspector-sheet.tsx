import { CirclePause, CirclePlay, Shield, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { CopyButton } from '../../components/copy-button.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import { FormField, RhfInput } from '../../components/form-fields.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import {
  ActionConfirm,
  MappedStatusBadge,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { EmptyState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { FieldError, FieldGroup, FieldLegend, FieldSet } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from '../../components/ui/password-input.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { type Account, errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { formatDateTime } from '../../lib/format.js';
import {
  useResetAccountPassword,
  useSetAccountRoles,
  useUpdateAccount,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  ACCOUNT_STATUS_MAP,
  type InspectorTab,
  nameField,
  passwordField,
  RoleChecks,
  type RoleDirectory,
  usernameField,
} from './dialogs.js';

const PROFILE_FORM_ID = 'account-inspector-profile-form';
const ROLES_FORM_ID = 'account-inspector-roles-form';

const accountEditSchema = z.object({ username: usernameField, name: nameField });
const resetPasswordSchema = z
  .object({ password: passwordField, confirm: z.string() })
  .refine((v) => v.confirm === v.password, {
    message: '两次输入的密码不一致。',
    path: ['confirm'],
  });

export function AccountInspectorSheet({
  account,
  initialTab,
  isSelf,
  canManage,
  canManageRoles,
  roleDirectory,
  finalFocus,
  onRequestToggleStatus,
  onRequestDelete,
  onClosed,
}: {
  account: Account;
  initialTab: InspectorTab;
  isSelf: boolean;
  canManage: boolean;
  canManageRoles: boolean;
  roleDirectory: RoleDirectory;
  finalFocus?: (() => HTMLElement | null) | undefined;
  onRequestToggleStatus: (account: Account, trigger: HTMLElement) => void;
  onRequestDelete: (account: Account, trigger: HTMLElement) => void;
  onClosed: () => void;
}) {
  const [activeTab, setActiveTab] = useState<InspectorTab>(
    initialTab === 'security' && !canManage ? 'profile' : initialTab,
  );
  const dialog = useDialogClose(onClosed);
  const updateAccount = useUpdateAccount();
  const saveRoles = useSetAccountRoles();
  const resetPassword = useResetAccountPassword();

  const profileForm = useZodForm(accountEditSchema, {
    defaultValues: { username: account.username, name: account.name },
  });
  const initialRoleIds = useMemo(() => account.roles.map((r) => r.id), [account.roles]);
  const [selectedRoleIds, setSelectedRoleIds] = useState<string[]>(initialRoleIds);
  const passwordForm = useZodForm(resetPasswordSchema, {
    defaultValues: { password: '', confirm: '' },
  });

  const [tabErrors, setTabErrors] = useState<Partial<Record<InspectorTab, string>>>({});
  const [savedTabs, setSavedTabs] = useState<Partial<Record<InspectorTab, boolean>>>({});

  const profileDirty = canManage && !savedTabs.profile && profileForm.formState.isDirty;
  const rolesDirty =
    canManageRoles &&
    !savedTabs.roles &&
    [...selectedRoleIds].sort().join('\u0000') !== [...initialRoleIds].sort().join('\u0000');
  const passwordDirty = canManage && !savedTabs.security && passwordForm.formState.isDirty;

  const profilePending = updateAccount.isPending && !savedTabs.profile;
  const rolesPending = saveRoles.isPending && !savedTabs.roles;
  const passwordPending = resetPassword.isPending && !savedTabs.security;
  const pending = profilePending || rolesPending || passwordPending;
  const activeDirty =
    activeTab === 'profile' ? profileDirty : activeTab === 'roles' ? rolesDirty : passwordDirty;
  const guard = useDraftGuard(activeDirty, pending, dialog.close);

  const tabConfirm = useActionConfirm<InspectorTab>(async (nextTab) => {
    if (pending) return;
    if (activeTab === 'profile')
      profileForm.reset({ username: account.username, name: account.name });
    else if (activeTab === 'roles') setSelectedRoleIds(initialRoleIds);
    else passwordForm.reset({ password: '', confirm: '' });
    setTabErrors((e) => ({ ...e, [activeTab]: undefined }));
    setSavedTabs((s) => ({ ...s, [activeTab]: false }));
    setActiveTab(nextTab);
  });

  const prevRef = useRef(account);
  useEffect(() => {
    const prev = prevRef.current;
    if (prev === account) return;
    prevRef.current = account;
    if (!profileForm.formState.isDirty)
      profileForm.reset({ username: account.username, name: account.name });
    const prevKey = prev.roles
      .map((r) => r.id)
      .sort()
      .join('\u0000');
    const nextKey = account.roles
      .map((r) => r.id)
      .sort()
      .join('\u0000');
    if (prevKey !== nextKey) {
      setSelectedRoleIds((cur) =>
        [...cur].sort().join('\u0000') === prevKey ? account.roles.map((r) => r.id) : cur,
      );
    }
  }, [account, profileForm]);

  const rolesUnavailable = roleDirectory.roles === undefined;
  const runSave = async (tab: InspectorTab, fn: () => Promise<unknown>, successText: string) => {
    if (pending) return;
    setTabErrors((e) => ({ ...e, [tab]: undefined }));
    try {
      await fn();
      setSavedTabs((s) => ({ ...s, [tab]: true }));
      toastSuccess(successText);
      guard.finish();
    } catch (cause) {
      setTabErrors((e) => ({ ...e, [tab]: errorMessage(cause) }));
    }
  };

  const clearTabError = (tab: InspectorTab) => setTabErrors(({ [tab]: _, ...rest }) => rest);

  const submitProfile = profileForm.handleSubmit(
    (values) =>
      runSave(
        'profile',
        () =>
          updateAccount.mutateAsync({
            businessId: account.businessId,
            input: {
              ...(values.username === account.username ? {} : { username: values.username }),
              ...(values.name === account.name ? {} : { name: values.name }),
            },
          }),
        '账户资料已更新',
      ),
    () => clearTabError('profile'),
  );

  const submitRoles = () => {
    if (rolesUnavailable) {
      setTabErrors((e) => ({ ...e, roles: '角色目录没有加载出来，请重试后再保存。' }));
      return;
    }
    return runSave(
      'roles',
      () => saveRoles.mutateAsync({ businessId: account.businessId, roleIds: selectedRoleIds }),
      '角色已更新',
    );
  };

  const submitPassword = passwordForm.handleSubmit(
    (values) =>
      runSave(
        'security',
        () =>
          resetPassword.mutateAsync({ businessId: account.businessId, password: values.password }),
        '密码已重置',
      ),
    () => clearTabError('security'),
  );

  const pwdReg = passwordForm.register('password', { deps: ['confirm'] });
  const confirmReg = passwordForm.register('confirm');
  const footer =
    (activeTab === 'profile' && canManage) || (activeTab === 'roles' && canManageRoles) ? (
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" disabled={pending} onClick={guard.close}>
          取消
        </Button>
        <Button
          type="submit"
          form={activeTab === 'profile' ? PROFILE_FORM_ID : ROLES_FORM_ID}
          disabled={pending || (activeTab === 'roles' && rolesUnavailable)}
          aria-busy={activeTab === 'profile' ? profilePending : rolesPending}
        >
          {(activeTab === 'profile' ? profilePending : rolesPending) ? '正在保存…' : '保存'}
        </Button>
      </div>
    ) : undefined;

  return (
    <>
      <InspectorSheet
        size="md"
        open={dialog.open}
        onOpenChange={(next) => {
          if (!next) guard.close();
        }}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        title={account.name}
        eyebrow={
          <div className="flex items-center gap-1.5">
            <MappedStatusBadge value={account.status} map={ACCOUNT_STATUS_MAP} />
            {isSelf ? <StatusBadge tone="brand">当前账户</StatusBadge> : null}
          </div>
        }
        description={`@${account.username} · ${account.businessId}`}
        closeDisabled={pending}
        {...(finalFocus === undefined ? {} : { finalFocus })}
        {...(footer === undefined ? {} : { footer })}
      >
        <Tabs
          value={activeTab}
          onValueChange={(next: InspectorTab) => {
            if (pending || next === activeTab) return;
            if (activeDirty) tabConfirm.ask(next);
            else setActiveTab(next);
          }}
          className="gap-5"
        >
          <div className="border-b border-line pb-1">
            <TabsList variant="line" aria-label="账户详情分区">
              <TabsTrigger value="profile" disabled={pending}>
                资料
              </TabsTrigger>
              <TabsTrigger value="roles" disabled={pending}>
                角色
              </TabsTrigger>
              {canManage ? (
                <TabsTrigger value="security" disabled={pending}>
                  安全
                </TabsTrigger>
              ) : null}
            </TabsList>
          </div>

          <TabsContent value="profile" className="flex flex-col gap-5">
            <dl className="grid grid-cols-[80px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2.5 text-xs">
              <dt className="text-muted-foreground">业务 ID</dt>
              <dd className="flex min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 [overflow-wrap:anywhere] font-mono text-fg">
                  {account.businessId}
                </span>
                <CopyButton
                  value={account.businessId}
                  label="复制业务 ID"
                  className="-my-1 -mr-1.5 shrink-0"
                />
              </dd>
              <dt className="text-muted-foreground">创建时间</dt>
              <dd className="min-w-0 font-mono tabular-nums text-fg">
                {formatDateTime(account.createdAt)}
              </dd>
              {!canManage ? (
                <>
                  <dt className="text-muted-foreground">用户名</dt>
                  <dd className="min-w-0 font-mono text-fg">@{account.username}</dd>
                  <dt className="text-muted-foreground">姓名</dt>
                  <dd className="min-w-0 text-fg">{account.name}</dd>
                </>
              ) : null}
            </dl>
            {canManage ? (
              <form
                id={PROFILE_FORM_ID}
                aria-label="编辑账户"
                noValidate
                className="border-t border-line pt-5"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitProfile();
                }}
              >
                <FieldGroup className="gap-5">
                  <FormField label="业务 ID" htmlFor="account-edit-business-id">
                    <Input id="account-edit-business-id" readOnly value={account.businessId} />
                  </FormField>
                  <RhfInput
                    control={profileForm.control}
                    name="username"
                    id="account-edit-username"
                    label="用户名"
                    autoComplete="off"
                    disabled={pending}
                  />
                  <RhfInput
                    control={profileForm.control}
                    name="name"
                    id="account-edit-name"
                    label="姓名"
                    autoComplete="off"
                    disabled={pending}
                  />
                  <FieldError>{tabErrors.profile}</FieldError>
                </FieldGroup>
              </form>
            ) : null}
          </TabsContent>

          <TabsContent value="roles" className="flex flex-col gap-4">
            <p className="text-xs text-muted-foreground">角色决定该账户的页面与操作权限。</p>
            {canManageRoles ? (
              <form
                id={ROLES_FORM_ID}
                aria-label="分配角色"
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitRoles();
                }}
              >
                <FieldGroup className="gap-5">
                  <FieldSet className="gap-2" disabled={pending}>
                    <FieldLegend variant="label" className="mb-2">
                      角色
                    </FieldLegend>
                    <RoleChecks
                      directory={roleDirectory}
                      selected={selectedRoleIds}
                      disabled={pending}
                      onToggle={(id) =>
                        setSelectedRoleIds((cur) =>
                          cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id],
                        )
                      }
                    />
                  </FieldSet>
                  <FieldError>{tabErrors.roles}</FieldError>
                </FieldGroup>
              </form>
            ) : account.roles.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {account.roles.map((r) => (
                  <Badge key={r.id} variant="secondary">
                    {r.name}
                  </Badge>
                ))}
              </div>
            ) : (
              <EmptyState
                variant="idle"
                scale="inline"
                icon={<Shield aria-hidden="true" />}
                title="暂未分配角色"
              />
            )}
          </TabsContent>

          {canManage ? (
            <TabsContent value="security" className="flex flex-col gap-6">
              <section className="flex flex-col gap-4">
                <div className="flex flex-col gap-1">
                  <h3 className="text-sm font-medium text-fg">重置密码</h3>
                  <p className="text-xs text-muted-foreground">
                    重置会立即撤销该账户的全部旧会话。
                  </p>
                </div>
                <form
                  aria-label="重置密码"
                  noValidate
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitPassword();
                  }}
                >
                  <FieldGroup className="gap-4">
                    {[
                      {
                        id: 'account-reset-password',
                        label: '新密码',
                        reg: pwdReg,
                        err: passwordForm.formState.errors.password?.message,
                      },
                      {
                        id: 'account-reset-confirm',
                        label: '确认新密码',
                        reg: confirmReg,
                        err: passwordForm.formState.errors.confirm?.message,
                      },
                    ].map((f) => (
                      <FormField
                        key={f.id}
                        label={f.label}
                        htmlFor={f.id}
                        disabled={pending}
                        error={f.err}
                        errorId={`${f.id}-error`}
                      >
                        <PasswordInput
                          name={f.reg.name}
                          autoComplete="new-password"
                          disabled={pending}
                        >
                          <PasswordInputControl
                            id={f.id}
                            ref={f.reg.ref}
                            onChange={f.reg.onChange}
                            onBlur={f.reg.onBlur}
                            aria-invalid={Boolean(f.err)}
                          />
                          <PasswordInputToggle />
                        </PasswordInput>
                      </FormField>
                    ))}
                    <FieldError>{tabErrors.security}</FieldError>
                    <div className="flex items-center justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        disabled={pending}
                        onClick={guard.close}
                      >
                        取消
                      </Button>
                      <Button
                        type="submit"
                        disabled={pending}
                        aria-busy={passwordPending}
                        data-agent-confirm={`重置「${account.name}」的密码并立即撤销全部旧会话`}
                      >
                        {passwordPending ? '正在重置…' : '重置密码'}
                      </Button>
                    </div>
                  </FieldGroup>
                </form>
              </section>
              {[
                {
                  title: account.status === 'active' ? '停用账户' : '启用账户',
                  desc:
                    account.status === 'active'
                      ? '停用会立即撤销全部会话；业务数据、角色与授权保留。重新启用后需要重新登录。'
                      : '重新启用后该账户可再次登录，原有角色与业务授权继续生效。',
                  variant: 'outline' as const,
                  icon:
                    account.status === 'active' ? (
                      <CirclePause data-icon="inline-start" aria-hidden="true" />
                    ) : (
                      <CirclePlay data-icon="inline-start" aria-hidden="true" />
                    ),
                  label: account.status === 'active' ? '停用' : '启用',
                  onClick: (el: HTMLElement) => onRequestToggleStatus(account, el),
                },
                {
                  title: '删除登录认证',
                  desc: '只删除登录资料，业务内容、角色、专家归属与个人记忆都会保留；之后可用同一业务 ID 恢复原身份和授权。',
                  variant: 'destructive' as const,
                  icon: <Trash2 data-icon="inline-start" aria-hidden="true" />,
                  label: '删除认证',
                  onClick: (el: HTMLElement) => onRequestDelete(account, el),
                },
              ].map((sec) => (
                <section key={sec.title} className="flex flex-col gap-3 border-t border-line pt-5">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex min-w-0 flex-col gap-1">
                      <h3 className="text-sm font-medium text-fg">{sec.title}</h3>
                      <p className="text-xs text-muted-foreground">{sec.desc}</p>
                    </div>
                    <Button
                      type="button"
                      variant={sec.variant}
                      size="sm"
                      disabled={pending}
                      className="shrink-0"
                      onClick={(e) => sec.onClick(e.currentTarget)}
                    >
                      {sec.icon}
                      {sec.label}
                    </Button>
                  </div>
                </section>
              ))}
            </TabsContent>
          ) : null}
        </Tabs>
      </InspectorSheet>
      <DraftGuardDialogs guard={guard} draft="填写的内容会丢失。" pending={pending} />
      <ActionConfirm
        state={tabConfirm}
        title="放弃未保存的更改？"
        description="切换标签页后填写的内容会丢失。"
        confirmLabel="放弃并切换"
        tone="default"
      />
    </>
  );
}
