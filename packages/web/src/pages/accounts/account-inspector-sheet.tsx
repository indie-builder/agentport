import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { MappedStatusBadge } from '../../components/list-scaffold.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { type Account, errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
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
  type RoleDirectory,
  usernameField,
} from './account-dialogs.js';
import {
  AccountProfileTab,
  AccountRolesTab,
  AccountSecurityTab,
  PROFILE_FORM_ID,
  ROLES_FORM_ID,
} from './account-inspector-tabs.js';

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
  const [pendingTab, setPendingTab] = useState<InspectorTab | null>(null);

  const dialog = useDialogClose(onClosed);
  const updateAccount = useUpdateAccount();
  const saveRoles = useSetAccountRoles();
  const resetPassword = useResetAccountPassword();

  const profileForm = useZodForm(accountEditSchema, {
    defaultValues: { username: account.username, name: account.name },
  });
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profileSaved, setProfileSaved] = useState(false);

  const initialRoleIds = useMemo(() => account.roles.map((r) => r.id), [account.roles]);
  const [selectedRoleIds, setSelectedRoleIds] = useState<string[]>(initialRoleIds);
  const [rolesError, setRolesError] = useState<string | null>(null);
  const [rolesSaved, setRolesSaved] = useState(false);

  const passwordForm = useZodForm(resetPasswordSchema, {
    defaultValues: { password: '', confirm: '' },
  });
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSaved, setPasswordSaved] = useState(false);

  const profileDirty = canManage && !profileSaved && profileForm.formState.isDirty;
  const rolesDirty =
    canManageRoles &&
    !rolesSaved &&
    [...selectedRoleIds].sort().join('\u0000') !== [...initialRoleIds].sort().join('\u0000');
  const passwordDirty = canManage && !passwordSaved && passwordForm.formState.isDirty;

  const profilePending = updateAccount.isPending && !profileSaved;
  const rolesPending = saveRoles.isPending && !rolesSaved;
  const passwordPending = resetPassword.isPending && !passwordSaved;
  const pending = profilePending || rolesPending || passwordPending;
  const activeDirty =
    activeTab === 'profile' ? profileDirty : activeTab === 'roles' ? rolesDirty : passwordDirty;
  const guard = useDraftGuard(activeDirty, pending, dialog.close);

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

  const discardActiveDraft = (tab: InspectorTab) => {
    if (tab === 'profile') {
      profileForm.reset({ username: account.username, name: account.name });
      setProfileError(null);
      setProfileSaved(false);
    } else if (tab === 'roles') {
      setSelectedRoleIds(initialRoleIds);
      setRolesError(null);
      setRolesSaved(false);
    } else {
      passwordForm.reset({ password: '', confirm: '' });
      setPasswordError(null);
      setPasswordSaved(false);
    }
  };

  const rolesUnavailable = roleDirectory.roles === undefined;

  const submitProfile = profileForm.handleSubmit(
    async (values) => {
      if (pending) return;
      setProfileError(null);
      try {
        await updateAccount.mutateAsync({
          businessId: account.businessId,
          input: {
            ...(values.username === account.username ? {} : { username: values.username }),
            ...(values.name === account.name ? {} : { name: values.name }),
          },
        });
        setProfileSaved(true);
        toastSuccess('账户资料已更新');
        guard.finish();
      } catch (cause) {
        setProfileError(errorMessage(cause));
      }
    },
    () => setProfileError(null),
  );

  const submitRoles = async () => {
    if (pending) return;
    setRolesError(null);
    if (rolesUnavailable) {
      setRolesError('角色目录没有加载出来，请重试后再保存。');
      return;
    }
    try {
      await saveRoles.mutateAsync({ businessId: account.businessId, roleIds: selectedRoleIds });
      setRolesSaved(true);
      toastSuccess('角色已更新');
      guard.finish();
    } catch (cause) {
      setRolesError(errorMessage(cause));
    }
  };

  const submitPassword = passwordForm.handleSubmit(
    async (values) => {
      if (pending) return;
      setPasswordError(null);
      try {
        await resetPassword.mutateAsync({
          businessId: account.businessId,
          password: values.password,
        });
        setPasswordSaved(true);
        toastSuccess('密码已重置');
        guard.finish();
      } catch (cause) {
        setPasswordError(errorMessage(cause));
      }
    },
    () => setPasswordError(null),
  );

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
            if (activeDirty) setPendingTab(next);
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
          <AccountProfileTab
            account={account}
            canManage={canManage}
            pending={pending}
            profileForm={profileForm}
            profileError={profileError}
            onSubmit={submitProfile}
          />
          <AccountRolesTab
            account={account}
            canManageRoles={canManageRoles}
            pending={pending}
            roleDirectory={roleDirectory}
            selectedRoleIds={selectedRoleIds}
            onToggleRole={(id) =>
              setSelectedRoleIds((cur) =>
                cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id],
              )
            }
            rolesError={rolesError}
            onSubmit={submitRoles}
          />
          {canManage ? (
            <AccountSecurityTab
              account={account}
              pending={pending}
              passwordPending={passwordPending}
              passwordForm={passwordForm}
              passwordError={passwordError}
              onSubmitPassword={submitPassword}
              onCancel={guard.close}
              onRequestToggleStatus={onRequestToggleStatus}
              onRequestDelete={onRequestDelete}
            />
          ) : null}
        </Tabs>
      </InspectorSheet>
      <DraftGuardDialogs guard={guard} draft="填写的内容会丢失。" pending={pending} />
      <ConfirmDialog
        open={pendingTab !== null}
        onClose={() => setPendingTab(null)}
        title="放弃未保存的更改？"
        description="切换标签页后填写的内容会丢失。"
        confirmLabel="放弃并切换"
        confirmDisabled={pending}
        onConfirm={async () => {
          if (pending || pendingTab === null) return;
          discardActiveDraft(activeTab);
          setActiveTab(pendingTab);
        }}
      />
    </>
  );
}
