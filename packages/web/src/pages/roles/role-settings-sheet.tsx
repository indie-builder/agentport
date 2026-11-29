import type { AccessScope, PermissionDefinition } from '@agentport/shared';
import { useNavigate } from '@tanstack/react-router';
import { CheckSquare, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type Control, useController, useWatch } from 'react-hook-form';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { SearchInput } from '../../components/search-input.js';
import { EmptyState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import { SCOPE_LABELS, SCOPE_ORDER } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import {
  type Baseline,
  EMPTY_SCOPES,
  type FormValues,
  indexOfPermission,
  type RoleField,
  roleKey,
  useRoleName,
} from './matrix-utils.js';

function groupGrantedByDomain(leaves: readonly PermissionDefinition[]) {
  const domains = [...new Set(leaves.map((leaf) => leaf.treePath[0] ?? '其他'))];
  return domains.map((domain) => ({
    domain,
    leaves: leaves.filter((leaf) => (leaf.treePath[0] ?? '其他') === domain),
  }));
}

export function RoleSettingsSheet(p: {
  open: boolean;
  onOpenChangeComplete: (open: boolean) => void;
  role: RoleField;
  index: number;
  control: Control<FormValues>;
  baseline: Baseline;
  permissions: readonly PermissionDefinition[];
  canManage: boolean;
  pending: boolean;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
  onDelete: (key: string) => void;
  onChangeName: (index: number, name: string) => void;
  onChangeScopes: (index: number, leaf: PermissionDefinition, scopes: AccessScope[]) => void;
}) {
  const { field } = useController({ control: p.control, name: `roles.${p.index}.name` });
  const { name, displayName, error } = useRoleName(p.control, p.index, p.role.roleId, p.baseline);
  const scopes = useWatch({ control: p.control, name: `roles.${p.index}.scopes`, exact: false });
  const [scopeQuery, setScopeQuery] = useState('');
  const granted = useMemo(
    () => p.permissions.filter((leaf) => (scopes[indexOfPermission(leaf.id)]?.length ?? 0) > 0),
    [p.permissions, scopes],
  );
  const needle = scopeQuery.trim().toLowerCase();
  const filteredGranted = useMemo(() => {
    if (!needle) return granted;
    return granted.filter(
      (leaf) =>
        leaf.label.toLowerCase().includes(needle) ||
        leaf.id.toLowerCase().includes(needle) ||
        leaf.treePath.some((s) => s.toLowerCase().includes(needle)),
    );
  }, [granted, needle]);
  const groupedScopes = useMemo(() => groupGrantedByDomain(filteredGranted), [filteredGranted]);
  const disabled = !p.canManage || p.pending;
  const key = roleKey(p.role);

  return (
    <InspectorSheet
      open={p.open}
      onOpenChange={(next) => {
        if (!next) p.onClose();
      }}
      onOpenChangeComplete={p.onOpenChangeComplete}
      size="md"
      title={`角色设置：${displayName}`}
      {...(p.role.systemKey === 'admin'
        ? {
            eyebrow: <Badge variant="secondary">系统内置</Badge>,
            description: '系统管理员权限不可修改',
          }
        : {})}
      closeDisabled={p.pending}
      finalFocus={p.finalFocus}
      footer={
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">修改将在保存更改后生效。</p>
          <Button variant="outline" disabled={p.pending} onClick={p.onClose}>
            完成
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-6">
        <section className="flex flex-col gap-1.5">
          <Field
            orientation="horizontal"
            data-invalid={Boolean(error)}
            data-disabled={disabled ? true : undefined}
            className="gap-3"
          >
            <FieldLabel htmlFor={`role-name-${key}`} tone="muted" className="w-20 shrink-0">
              角色名称
            </FieldLabel>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Input
                ref={field.ref}
                name={field.name}
                onBlur={field.onBlur}
                id={`role-name-${key}`}
                aria-label="角色名称"
                aria-invalid={Boolean(error)}
                aria-describedby={error ? `role-name-error-${key}` : undefined}
                value={name}
                disabled={disabled}
                onChange={(event) => p.onChangeName(p.index, event.target.value)}
                className="min-w-0 flex-1"
              />
              {p.role.systemKey !== 'admin' && p.canManage ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`删除角色 ${displayName}`}
                  title={`删除角色 ${displayName}`}
                  disabled={p.pending}
                  onClick={() => p.onDelete(key)}
                >
                  <span className="inline-flex text-muted-foreground group-hover/button:text-danger">
                    <Trash2 />
                  </span>
                </Button>
              ) : null}
            </div>
          </Field>
          {error ? <FieldError id={`role-name-error-${key}`}>{error}</FieldError> : null}
        </section>
        <section className="flex flex-col gap-4 border-t border-line pt-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-fg">授权范围</h3>
            {granted.length > 0 ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {needle
                  ? `显示 ${filteredGranted.length} / ${granted.length} 项`
                  : `共 ${granted.length} 项`}
              </span>
            ) : null}
          </div>
          {granted.length > 6 || scopeQuery.length > 0 ? (
            <SearchInput
              label="筛选授权范围"
              placeholder="筛选已授权功能…"
              value={scopeQuery}
              onChange={setScopeQuery}
            />
          ) : null}
          {granted.length === 0 ? (
            <EmptyState
              variant="idle"
              scale="inline"
              icon={<CheckSquare aria-hidden="true" />}
              title="尚未为该角色勾选功能权限"
              description="在左侧矩阵中勾选功能后，可在此配置授权范围。"
            />
          ) : groupedScopes.length === 0 ? (
            <EmptyState
              variant="filter"
              scale="inline"
              title="没有匹配的授权项"
              description="换个关键词或清空筛选条件。"
              action={
                <Button variant="outline" size="sm" onClick={() => setScopeQuery('')}>
                  清除筛选
                </Button>
              }
            />
          ) : (
            <div className="flex flex-col gap-5">
              {groupedScopes.map((group) => (
                <div key={group.domain} className="flex flex-col">
                  <div className="flex items-center justify-between gap-2 border-b border-line pb-1.5">
                    <h4 className="text-xs font-medium text-muted-foreground">{group.domain}</h4>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {group.leaves.length}
                    </span>
                  </div>
                  <div className="flex flex-col divide-y divide-line">
                    {group.leaves.map((leaf) => (
                      <div
                        key={leaf.id}
                        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2.5"
                      >
                        <div className="min-w-0">
                          <div className="text-sm text-fg">{leaf.label}</div>
                          {leaf.treePath.length > 2 ? (
                            <div className="text-xs text-muted-foreground">
                              {leaf.treePath.slice(1).join(' / ')}
                            </div>
                          ) : null}
                        </div>
                        <ToggleGroup
                          multiple
                          size="sm"
                          variant="outline"
                          className="flex-wrap"
                          aria-label={`${displayName}：${leaf.label} 授权范围`}
                          value={(scopes[indexOfPermission(leaf.id)] ?? EMPTY_SCOPES).filter(
                            (scope) => leaf.scopes.includes(scope),
                          )}
                          disabled={disabled || p.role.systemKey === 'admin'}
                          onValueChange={(next) =>
                            p.onChangeScopes(p.index, leaf, next as AccessScope[])
                          }
                        >
                          {SCOPE_ORDER.filter((scope) => leaf.scopes.includes(scope)).map(
                            (scope) => (
                              <ToggleGroupItem
                                key={scope}
                                value={scope}
                                aria-label={`${SCOPE_LABELS[scope]}范围`}
                              >
                                {SCOPE_LABELS[scope]}
                              </ToggleGroupItem>
                            ),
                          )}
                        </ToggleGroup>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </InspectorSheet>
  );
}

export function useRoleSheetRoute(p: {
  fields: RoleField[];
  searchRole: string | undefined;
  deleteTarget: string | null;
}) {
  const navigate = useNavigate();
  const [closingRole, setClosingRole] = useState<string>();
  const [addingRole, setAddingRole] = useState(false);
  const settingsTrigger = useRef<HTMLElement | null>(null);
  const newRoleButton = useRef<HTMLButtonElement | null>(null);

  const closeSettings = useCallback(
    (key: string | null | undefined) => {
      void navigate({
        to: '/roles',
        search: (prev) => (prev.role === key ? { ...prev, role: undefined } : prev),
        replace: true,
      });
    },
    [navigate],
  );

  const openSettings = useCallback(
    (key: string, source: HTMLElement | null) => {
      settingsTrigger.current = source;
      void navigate({ to: '/roles', search: (prev) => ({ ...prev, role: key }) });
    },
    [navigate],
  );

  useEffect(() => {
    if (!addingRole) return;
    const role = p.fields.at(-1);
    if (!role) return;
    setAddingRole(false);
    openSettings(roleKey(role), newRoleButton.current);
  }, [addingRole, p.fields, openSettings]);

  const settingsIndex = p.fields.findIndex((role) => roleKey(role) === p.searchRole);
  const settingsRole = p.fields[settingsIndex];
  const roleChangedWhileClosing = closingRole !== undefined && closingRole !== p.searchRole;
  if (roleChangedWhileClosing) setClosingRole(undefined);
  const settingsDialog = useDialogClose(
    () => closeSettings(closingRole),
    settingsRole !== undefined && p.deleteTarget === null && !roleChangedWhileClosing,
  );
  const finalFocus = (): HTMLElement | null =>
    settingsTrigger.current?.isConnected ? settingsTrigger.current : newRoleButton.current;

  return {
    newRoleButton,
    settingsIndex,
    settingsRole,
    settingsDialog,
    finalFocus,
    openSettings,
    closeSettings,
    beginAddRole: () => setAddingRole(true),
    closeDialog: () => {
      setClosingRole(p.searchRole);
      settingsDialog.close();
    },
    setQuery: (next: string) => {
      void navigate({
        to: '/roles',
        search: (prev) => ({ ...prev, q: next || undefined }),
        replace: true,
      });
    },
  };
}

export function RoleMatrixDialogs(p: {
  reloadOpen: boolean;
  reloadError: string | null;
  onCloseReload: () => void;
  onReload: () => Promise<void>;
  onReloadError: (message: string) => void;
  blocker: { status: string; reset?: (() => void) | undefined; proceed: () => void };
  deleteTarget: string | null;
  onCloseDelete: () => void;
  onDelete: () => Promise<void>;
  finalFocus: () => HTMLElement | null;
  saveConfirmOpen: boolean;
  saveChangeCount: number;
  onCloseSave: () => void;
  onSave: () => Promise<void>;
}) {
  const saveDesc =
    p.saveChangeCount > 0
      ? `保存后立即对拥有这些角色的所有成员生效；本次共 ${p.saveChangeCount} 项权限变更。`
      : '保存后立即对拥有这些角色的所有成员生效。';
  return (
    <>
      <ConfirmDialog
        open={p.reloadOpen}
        onClose={p.onCloseReload}
        title="放弃当前草稿并重新加载？"
        description="重新加载会丢弃本次未保存的修改，并采用服务端最新的角色矩阵。"
        confirmLabel="重新加载"
        onConfirm={p.onReload}
        onError={(err) => p.onReloadError(errorMessage(err))}
      >
        {p.reloadError ? <FieldError>{p.reloadError}</FieldError> : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={p.blocker.status === 'blocked'}
        onClose={() => p.blocker.reset?.()}
        title="放弃未保存的角色矩阵？"
        description="离开后本次修改不会保存。"
        onConfirm={async () => p.blocker.proceed()}
      />
      <ConfirmDialog
        open={p.deleteTarget !== null}
        onClose={p.onCloseDelete}
        title="删除这个角色？"
        description="保存后该角色及其实例分配会一并移除。系统管理员角色不能删除。"
        finalFocus={p.finalFocus}
        onConfirm={p.onDelete}
      />
      <ConfirmDialog
        open={p.saveConfirmOpen}
        onClose={p.onCloseSave}
        title="保存角色权限变更？"
        description={saveDesc}
        confirmLabel="保存并生效"
        tone="default"
        onConfirm={p.onSave}
      />
    </>
  );
}
