import * as I from 'lucide-react';
import { type FormEvent, type RefObject, useEffect, useMemo, useRef, useState } from 'react';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CopyButton } from '../../components/copy-button.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import { FormField } from '../../components/form-dialog.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { type RecordRow, RecordRows } from '../../components/record-rows.js';
import { EmptyState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import * as F from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import * as Tabs from '../../components/ui/tabs.js';
import { type Account, errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { applyProblemToForm } from '../../lib/form.js';
import { formatDateTime } from '../../lib/format.js';
import * as q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  editSchema,
  MSG,
  PwdField,
  resetPwdSchema,
  type RoleDir,
  RoleFieldSet,
  stBadge,
  type Tab,
  toggleId,
} from './shared.js';

const sortedKey = (ids: readonly string[]) => [...ids].sort().join('\u0000');
const onSub = (fn: () => void) => (e: FormEvent) => {
  e.preventDefault();
  fn();
};

type InspProps = {
  account: Account;
  initialTab: Tab;
  isSelf: boolean;
  canManage: boolean;
  canManageRoles: boolean;
  roleDir: RoleDir;
  finalFocus?: () => HTMLElement | null;
  onAct: (k: 'toggle' | 'delete', a: Account, el: HTMLElement) => void;
  closeRef: RefObject<(() => void) | null>;
  onClosed: () => void;
};

export function AccountInspectorSheet(p: InspProps) {
  const { account, closeRef, canManage, canManageRoles, roleDir } = p;
  const [tab, setTab] = useState<Tab>(p.initialTab === 'security' && !canManage ? 'profile' : p.initialTab);
  const [pendingTab, setPendingTab] = useState<Tab | null>(null);
  const dialog = useDialogClose(p.onClosed);
  useEffect(() => {
    closeRef.current = dialog.close;
  }, [closeRef, dialog.close]);
  const [update, saveRoles, resetPwd] = [q.useUpdateAccount(), q.useSetAccountRoles(), q.useResetAccountPassword()];
  const profileForm = useZodForm(editSchema, { defaultValues: { username: account.username, name: account.name } });
  const pwdForm = useZodForm(resetPwdSchema, { defaultValues: { password: '', confirm: '' } });
  const initialRoles = useMemo(() => account.roles.map((r) => r.id), [account.roles]);
  const [roleIds, setRoleIds] = useState(initialRoles);
  const [errs, setErrs] = useState<Partial<Record<Tab, string>>>({});
  const [savedTab, setSavedTab] = useState<Tab | null>(null);

  const dirty =
    (tab === 'profile' && canManage && profileForm.formState.isDirty) ||
    (tab === 'roles' && canManageRoles && sortedKey(roleIds) !== sortedKey(initialRoles)) ||
    (tab === 'security' && canManage && pwdForm.formState.isDirty);
  const pending = (update.isPending || saveRoles.isPending || resetPwd.isPending) && !savedTab;
  const guard = useDraftGuard(savedTab !== tab && dirty, pending, dialog.close);

  const prevRef = useRef(account);
  useEffect(() => {
    const prev = prevRef.current;
    if (prev === account) return;
    prevRef.current = account;
    if (!profileForm.formState.isDirty) profileForm.reset({ username: account.username, name: account.name });
    const prevKey = sortedKey(prev.roles.map((r) => r.id));
    if (prevKey !== sortedKey(account.roles.map((r) => r.id)))
      setRoleIds((c) => (sortedKey(c) === prevKey ? account.roles.map((r) => r.id) : c));
  }, [account, profileForm]);

  const runSave = async (kind: Tab, fn: () => Promise<unknown>, msg: string, onFieldErr?: (e: unknown) => boolean) => {
    if (pending) return;
    setErrs((e) => ({ ...e, [kind]: undefined }));
    try {
      await fn();
      setSavedTab(kind);
      toastSuccess(msg);
      guard.finish();
    } catch (err) {
      if (!onFieldErr?.(err)) setErrs((e) => ({ ...e, [kind]: errorMessage(err) }));
    }
  };

  const rolesUnavail = roleDir.roles === undefined;
  const footerForm =
    tab === 'profile' && canManage ? 'acct-prof' : tab === 'roles' && canManageRoles ? 'acct-roles' : null;
  const isAct = account.status === 'active';
  const tabs: [Tab, string][] = [
    ['profile', '资料'],
    ['roles', '角色'],
    ...(canManage ? ([['security', '安全']] as [Tab, string][]) : []),
  ];
  const profileRows: RecordRow[] = [
    {
      label: '业务 ID',
      mono: true,
      value: (
        <span className="inline-flex max-w-full items-center justify-end gap-1.5">
          <span className="min-w-0 [overflow-wrap:anywhere]">{account.businessId}</span>
          <CopyButton value={account.businessId} label="复制业务 ID" className="-my-1 -mr-1.5 shrink-0" />
        </span>
      ),
    },
    { label: '创建时间', value: formatDateTime(account.createdAt), mono: true },
    ...(!canManage
      ? [
          { label: '用户名', value: `@${account.username}`, mono: true },
          { label: '姓名', value: account.name },
        ]
      : []),
  ];
  const secActions = [
    [
      isAct ? '停用账户' : '启用账户',
      isAct ? MSG.disable : MSG.enable,
      'outline' as const,
      isAct ? I.CirclePause : I.CirclePlay,
      isAct ? '停用' : '启用',
      'toggle' as const,
    ],
    ['删除登录认证', MSG.del, 'destructive' as const, I.Trash2, '删除认证', 'delete' as const],
  ] as const;
  const cancelBtn = (
    <Button type="button" variant="outline" disabled={pending} onClick={guard.close}>
      取消
    </Button>
  );
  const saveProfile = profileForm.handleSubmit((v) =>
    runSave(
      'profile',
      () =>
        update.mutateAsync({
          businessId: account.businessId,
          input: {
            ...(v.username !== account.username && { username: v.username }),
            ...(v.name !== account.name && { name: v.name }),
          },
        }),
      '账户资料已更新',
      (e) => applyProblemToForm(profileForm, e),
    ),
  );
  const savePwd = pwdForm.handleSubmit((v) =>
    runSave(
      'security',
      () => resetPwd.mutateAsync({ businessId: account.businessId, password: v.password }),
      '密码已重置',
      (e) => applyProblemToForm(pwdForm, e),
    ),
  );
  const saveRoleList = () =>
    rolesUnavail
      ? setErrs((e) => ({ ...e, roles: '角色目录没有加载出来，请重试后再保存。' }))
      : void runSave('roles', () => saveRoles.mutateAsync({ businessId: account.businessId, roleIds }), '角色已更新');

  return (
    <>
      <InspectorSheet
        size="md"
        open={dialog.open}
        onOpenChange={(n) => !n && guard.close()}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        title={account.name}
        description={`@${account.username} · ${account.businessId}`}
        closeDisabled={pending}
        finalFocus={p.finalFocus}
        eyebrow={
          <div className="flex items-center gap-1.5">
            {stBadge(account.status)}
            {p.isSelf && <StatusBadge tone="brand">当前账户</StatusBadge>}
          </div>
        }
        footer={
          footerForm ? (
            <div className="flex justify-end gap-2">
              {cancelBtn}
              <Button
                type="submit"
                form={footerForm}
                disabled={pending || (tab === 'roles' && rolesUnavail)}
                aria-busy={pending}
              >
                {pending ? '正在保存…' : '保存'}
              </Button>
            </div>
          ) : undefined
        }
      >
        <Tabs.Tabs
          value={tab}
          onValueChange={(n: Tab) =>
            !pending && n !== tab && (savedTab !== tab && dirty ? setPendingTab(n) : setTab(n))
          }
          className="gap-5"
        >
          <div className="border-b border-line pb-1">
            <Tabs.TabsList variant="line" aria-label="账户详情分区">
              {tabs.map(([val, lbl]) => (
                <Tabs.TabsTrigger key={val} value={val} disabled={pending}>
                  {lbl}
                </Tabs.TabsTrigger>
              ))}
            </Tabs.TabsList>
          </div>
          <Tabs.TabsContent value="profile" className="flex flex-col gap-5">
            <RecordRows rows={profileRows} />
            {canManage && (
              <form
                id="acct-prof"
                aria-label="编辑账户"
                noValidate
                className="border-t border-line pt-5"
                onSubmit={onSub(() => void saveProfile())}
              >
                <F.FieldGroup className="gap-4">
                  <F.Field>
                    <F.FieldLabel htmlFor="acct-bid">业务 ID</F.FieldLabel>
                    <Input id="acct-bid" readOnly value={account.businessId} />
                  </F.Field>
                  <FormField control={profileForm.control} name="username" label="用户名" disabled={pending} />
                  <FormField control={profileForm.control} name="name" label="姓名" disabled={pending} />
                  <F.FieldError>{errs.profile}</F.FieldError>
                </F.FieldGroup>
              </form>
            )}
          </Tabs.TabsContent>
          <Tabs.TabsContent value="roles" className="flex flex-col gap-4">
            <p className="text-xs text-muted-foreground">角色决定该账户的页面与操作权限。</p>
            {canManageRoles ? (
              <form id="acct-roles" aria-label="分配角色" noValidate onSubmit={onSub(saveRoleList)}>
                <F.FieldGroup className="gap-4">
                  <RoleFieldSet
                    dir={roleDir}
                    selected={roleIds}
                    disabled={pending}
                    onToggle={(id) => setRoleIds((c) => toggleId(c, id))}
                  />
                  <F.FieldError>{errs.roles}</F.FieldError>
                </F.FieldGroup>
              </form>
            ) : account.roles.length ? (
              <div className="flex flex-wrap gap-1.5">
                {account.roles.map((r) => (
                  <Badge key={r.id} variant="secondary">
                    {r.name}
                  </Badge>
                ))}
              </div>
            ) : (
              <EmptyState variant="idle" scale="inline" icon={<I.Shield aria-hidden="true" />} title="暂未分配角色" />
            )}
          </Tabs.TabsContent>
          {canManage && (
            <Tabs.TabsContent value="security" className="flex flex-col gap-6">
              <section className="flex flex-col gap-4">
                <div>
                  <h3 className="text-sm font-medium text-fg">重置密码</h3>
                  <p className="text-xs text-muted-foreground">重置会立即撤销该账户的全部旧会话。</p>
                </div>
                <form aria-label="重置密码" noValidate onSubmit={onSub(() => void savePwd())}>
                  <F.FieldGroup className="gap-4">
                    <PwdField control={pwdForm.control} name="password" label="新密码" disabled={pending} />
                    <PwdField control={pwdForm.control} name="confirm" label="确认新密码" disabled={pending} />
                    <F.FieldError>{errs.security}</F.FieldError>
                    <div className="flex justify-end gap-2">
                      {cancelBtn}
                      <Button
                        type="submit"
                        disabled={pending}
                        aria-busy={pending}
                        data-agent-confirm={`重置「${account.name}」的密码并立即撤销全部旧会话`}
                      >
                        {pending ? '正在重置…' : '重置密码'}
                      </Button>
                    </div>
                  </F.FieldGroup>
                </form>
              </section>
              {secActions.map(([title, desc, variant, Icon, label, kind]) => (
                <section key={title} className="flex items-start justify-between gap-4 border-t border-line pt-5">
                  <div className="flex min-w-0 flex-col gap-1">
                    <h3 className="text-sm font-medium text-fg">{title}</h3>
                    <p className="text-xs text-muted-foreground">{desc}</p>
                  </div>
                  <Button
                    type="button"
                    variant={variant}
                    size="sm"
                    disabled={pending}
                    className="shrink-0"
                    onClick={(e) => p.onAct(kind, account, e.currentTarget)}
                  >
                    <Icon data-icon="inline-start" aria-hidden="true" /> {label}
                  </Button>
                </section>
              ))}
            </Tabs.TabsContent>
          )}
        </Tabs.Tabs>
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
          if (pending || !pendingTab) return;
          setSavedTab(null);
          setErrs((e) => ({ ...e, [tab]: undefined }));
          if (tab === 'profile') profileForm.reset({ username: account.username, name: account.name });
          else if (tab === 'roles') setRoleIds(initialRoles);
          else pwdForm.reset({ password: '', confirm: '' });
          setTab(pendingTab);
        }}
      />
    </>
  );
}
