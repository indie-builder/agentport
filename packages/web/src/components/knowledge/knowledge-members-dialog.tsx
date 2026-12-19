import type { Department, ResourceGrant } from '@agentport/shared';
import { Building2, ShieldCheck, UserPlus } from 'lucide-react';
import { useState } from 'react';

import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import * as Q from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { DialogShell } from '../dialog-shell.js';
import { SearchInput } from '../search-input.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Dialog } from '../ui/dialog.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.js';

export function KnowledgeMembersDialog({
  baseId,
  baseName,
  canManage,
  finalFocus,
  onClose,
}: {
  baseId: string;
  baseName: string;
  canManage: boolean;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const dialog = useDialogClose(onClose);
  const grants = Q.useResourceGrants('knowledge_base', baseId);
  const upsert = Q.useUpsertResourceGrant();
  const revoke = Q.useDeleteResourceGrant();
  const [memberQuery, setMemberQuery] = useState('');
  const settledQuery = useDebouncedValue(memberQuery.trim(), 300);
  const identities = Q.useGovernanceIdentities(settledQuery, canManage);
  const departments = Q.useDepartments(canManage);
  const [grantingDeptId, setGrantingDeptId] = useState<string | null>(null);

  const grantList = grants.data ?? [];
  const existingIds = new Set(grantList.map((g) => g.businessId));
  const busy = upsert.isPending || revoke.isPending || grantingDeptId !== null;

  const updatePerm = (grant: ResourceGrant, key: 'canUse' | 'canManage', checked: boolean) => {
    const nextUse = key === 'canUse' ? checked : grant.canUse;
    const nextManage = key === 'canManage' ? checked : grant.canManage;
    if (!nextUse && !nextManage) {
      toastError(new Error('至少保留「可使用」或「可管理」其中一项，如需完全撤销请点击移除。'));
      return;
    }
    upsert.mutate(
      {
        resourceKind: 'knowledge_base',
        resourceId: baseId,
        businessId: grant.businessId,
        canUse: nextUse,
        canManage: nextManage,
      },
      { onError: toastError },
    );
  };

  const removeGrant = (grant: ResourceGrant) => {
    const label = grant.name || grant.businessId;
    revoke.mutate(grant, {
      onSuccess: () =>
        toast.success(`已移除「${label}」的共享权限`, {
          duration: 6000,
          action: {
            label: '撤销',
            onAction: async () => {
              try {
                await upsert.mutateAsync({
                  resourceKind: 'knowledge_base',
                  resourceId: baseId,
                  businessId: grant.businessId,
                  canUse: grant.canUse,
                  canManage: grant.canManage,
                });
              } catch (e) {
                toastError(e);
                throw e;
              }
            },
          },
        }),
      onError: toastError,
    });
  };

  const grantDepartment = async (dept: Department, canManageGrant: boolean) => {
    const candidates = dept.members.filter((m) => m.accountActive && !existingIds.has(m.businessId));
    if (!candidates.length) {
      toastSuccess(`部门「${dept.name}」的活跃成员均已拥有访问权限`);
      return;
    }
    setGrantingDeptId(dept.id);
    try {
      for (const m of candidates) {
        await upsert.mutateAsync({
          resourceKind: 'knowledge_base',
          resourceId: baseId,
          businessId: m.businessId,
          canUse: true,
          canManage: canManageGrant,
        });
      }
      toastSuccess(`已为部门「${dept.name}」的 ${candidates.length} 名成员授予${canManageGrant ? '管理' : '使用'}权限`);
    } catch (e) {
      toastError(e);
    } finally {
      setGrantingDeptId(null);
    }
  };

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(busy, dialog.close)}
    >
      <DialogShell
        title={`共享权限 · ${baseName}`}
        description="管理可访问或维护本知识库的成员与部门授权。"
        className="max-w-xl sm:max-w-xl"
        closeDisabled={busy}
        finalFocus={finalFocus}
      >
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-fg">已授权成员</h3>
              <span className="text-xs text-muted-foreground tabular-nums">{grantList.length} 人</span>
            </div>
            {grants.isPending && <LoadingState rows={2} />}
            {grants.isError && <ErrorState error={grants.error} onRetry={() => void grants.refetch()} />}
            {grants.data && grantList.length === 0 && (
              <EmptyState
                variant="clear"
                scale="inline"
                icon={<ShieldCheck aria-hidden="true" />}
                title="暂未配置额外共享成员"
                description="当前仅知识库所有者与平台管理员可访问。"
              />
            )}
            {grantList.length > 0 && (
              <ul
                aria-label="知识库共享成员列表"
                className="m-0 max-h-60 list-none divide-y divide-line overflow-y-auto p-0"
              >
                {grantList.map((g) => {
                  const label = g.name || g.businessId;
                  return (
                    <li key={g.businessId} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5 text-sm">
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-fg">{label}</span>
                          {!g.accountActive && <StatusBadge tone="danger">停用</StatusBadge>}
                        </span>
                        <span className="block truncate font-mono text-xs text-muted-foreground">{g.businessId}</span>
                      </span>
                      <label htmlFor={`kb-grant-${g.businessId}-use`} className="flex items-center gap-1.5 text-xs">
                        <Checkbox
                          id={`kb-grant-${g.businessId}-use`}
                          checked={g.canUse}
                          disabled={!canManage || busy}
                          onCheckedChange={(c) => updatePerm(g, 'canUse', Boolean(c))}
                        />
                        可使用
                      </label>
                      <label htmlFor={`kb-grant-${g.businessId}-manage`} className="flex items-center gap-1.5 text-xs">
                        <Checkbox
                          id={`kb-grant-${g.businessId}-manage`}
                          checked={g.canManage}
                          disabled={!canManage || busy}
                          onCheckedChange={(c) => updatePerm(g, 'canManage', Boolean(c))}
                        />
                        可管理
                      </label>
                      {canManage && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          aria-label={`移除 ${label}`}
                          onClick={() => removeGrant(g)}
                        >
                          <span className="text-danger">移除</span>
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {canManage && (
            <div className="flex flex-col gap-3 border-t border-line pt-4">
              <Tabs defaultValue="member" className="gap-3">
                <TabsList variant="line" aria-label="添加授权方式">
                  <TabsTrigger value="member">
                    <UserPlus className="size-3.5" aria-hidden="true" />
                    按成员添加
                  </TabsTrigger>
                  <TabsTrigger value="department">
                    <Building2 className="size-3.5" aria-hidden="true" />
                    按部门批量授权
                  </TabsTrigger>
                </TabsList>
                <TabsContent value="member" className="flex flex-col gap-2">
                  <SearchInput
                    label="搜索成员"
                    placeholder="搜索姓名或业务 ID…"
                    value={memberQuery}
                    onChange={setMemberQuery}
                  />
                  {identities.isPending && <LoadingState rows={2} />}
                  {identities.isError && (
                    <ErrorState error={identities.error} onRetry={() => void identities.refetch()} />
                  )}
                  {identities.data && identities.data.length === 0 && (
                    <p className="text-xs text-muted-foreground">没有匹配的成员</p>
                  )}
                  {(identities.data ?? []).length > 0 && (
                    <ul
                      aria-label="可添加成员列表"
                      className="m-0 max-h-52 list-none divide-y divide-line overflow-y-auto p-0"
                    >
                      {(identities.data ?? []).map((item) => {
                        const added = existingIds.has(item.businessId);
                        return (
                          <li key={item.businessId} className="flex items-center gap-2 py-2 text-sm">
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-fg">{item.name || item.businessId}</span>
                              <span className="block truncate font-mono text-xs text-muted-foreground">
                                {item.businessId}
                                {!item.accountActive ? ' · 已停用' : ''}
                              </span>
                            </span>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={added || busy}
                              onClick={() =>
                                upsert.mutate(
                                  {
                                    resourceKind: 'knowledge_base',
                                    resourceId: baseId,
                                    businessId: item.businessId,
                                    canUse: true,
                                    canManage: false,
                                  },
                                  {
                                    onSuccess: () => toastSuccess(`已授予「${item.name || item.businessId}」使用权限`),
                                    onError: toastError,
                                  },
                                )
                              }
                            >
                              {added ? '已授权' : '添加'}
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </TabsContent>
                <TabsContent value="department" className="flex flex-col gap-2">
                  {departments.isPending && <LoadingState rows={2} />}
                  {departments.isError && (
                    <ErrorState error={departments.error} onRetry={() => void departments.refetch()} />
                  )}
                  {departments.data && departments.data.length === 0 && (
                    <p className="text-xs text-muted-foreground">尚未创建部门</p>
                  )}
                  {(departments.data ?? []).length > 0 && (
                    <ul
                      aria-label="部门列表"
                      className="m-0 max-h-52 list-none divide-y divide-line overflow-y-auto p-0"
                    >
                      {(departments.data ?? []).map((dept) => {
                        const activeMembers = dept.members.filter((m) => m.accountActive);
                        const ungranted = activeMembers.filter((m) => !existingIds.has(m.businessId)).length;
                        return (
                          <li key={dept.id} className="flex flex-wrap items-center gap-2 py-2.5 text-sm">
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-medium text-fg">{dept.name}</span>
                              <span className="block text-xs text-muted-foreground">
                                {activeMembers.length} 名活跃成员
                                {ungranted > 0 ? ` · ${ungranted} 人待授权` : ' · 均已授权'}
                              </span>
                            </span>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={busy || ungranted === 0}
                              aria-busy={grantingDeptId === dept.id}
                              onClick={() => void grantDepartment(dept, false)}
                            >
                              授予使用
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={busy || ungranted === 0}
                              onClick={() => void grantDepartment(dept, true)}
                            >
                              授予管理
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </TabsContent>
              </Tabs>
            </div>
          )}
        </div>
      </DialogShell>
    </Dialog>
  );
}
