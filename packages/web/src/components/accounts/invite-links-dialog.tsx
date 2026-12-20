import type { InviteLink } from '@agentport/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Ban, Check, Copy, Link2, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { errorMessage } from '../../lib/api.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { formatDateTime } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { DialogShell } from '../dialog-shell.js';
import { FilterSelect } from '../filter-select.js';
import { PageNote } from '../page.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button, buttonVariants } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
import { Field, FieldError, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Progress, ProgressIndicator, ProgressTrack } from '../ui/progress.js';

const INVITE_LINKS_KEY = ['governance', 'invite-links'] as const;
const SYSTEM_SETTINGS_KEY = ['governance', 'system-settings'] as const;

type ExpiryPreset = '24h' | '7d' | '30d' | 'custom_hours' | 'never';

const EXPIRY_OPTIONS = [
  { value: '24h', label: '24 小时' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: 'custom_hours', label: '自定义小时' },
  { value: 'never', label: '永不过期' },
] as const;

function inviteUrlOf(code: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/invite/${encodeURIComponent(code)}`;
}

function inviteStatus(
  link: InviteLink,
  nowMs: number,
): {
  label: string;
  tone: 'success' | 'danger' | 'warn' | 'outline';
  active: boolean;
} {
  if (link.revokedAt) return { label: '已撤销', tone: 'outline', active: false };
  if (link.expiresAt && Date.parse(link.expiresAt) <= nowMs) {
    return { label: '已过期', tone: 'danger', active: false };
  }
  if (link.maxUses !== null && link.usedCount >= link.maxUses) {
    return { label: '已用尽', tone: 'warn', active: false };
  }
  return { label: '有效', tone: 'success', active: true };
}

function computeExpiresAt(
  preset: ExpiryPreset,
  customHoursText: string,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (preset === 'never') return { ok: true, value: null };
  let hours = 24;
  if (preset === '7d') hours = 24 * 7;
  else if (preset === '30d') hours = 24 * 30;
  else if (preset === 'custom_hours') {
    const parsed = Number(customHoursText.trim());
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 24 * 365) {
      return { ok: false, error: '自定义有效期需为 1 至 8760 之间的小时数' };
    }
    hours = parsed;
  }
  return { ok: true, value: new Date(Date.now() + hours * 3_600_000).toISOString() };
}

export function InviteLinksDialog({
  canManage,
  roles,
  finalFocus,
  onClose,
}: {
  canManage: boolean;
  roles: readonly { id: string; name: string }[];
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const dialog = useDialogClose(onClose);
  const [creating, setCreating] = useState(false);
  const [label, setLabel] = useState('');
  const [roleId, setRoleId] = useState(() => roles[0]?.id ?? '');
  const [departmentId, setDepartmentId] = useState('none');
  const [maxUsesText, setMaxUsesText] = useState('');
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>('7d');
  const [customHoursText, setCustomHoursText] = useState('48');
  const [formError, setFormError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<InviteLink | null>(null);
  const [openedAt] = useState(() => Date.now());
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const links = useQuery({
    queryKey: INVITE_LINKS_KEY,
    queryFn: ({ signal }) => rpc.governance.inviteLinks.list({ query: { limit: 100 } }, { signal }),
    staleTime: 0,
  });

  const systemSettings = useQuery({
    queryKey: SYSTEM_SETTINGS_KEY,
    queryFn: ({ signal }) => rpc.governance.systemSettings.get(undefined, { signal }),
    staleTime: 10_000,
  });

  const departments = Q.useDepartments(canManage);

  const createLink = useMutation({
    mutationFn: (body: Parameters<typeof rpc.governance.inviteLinks.create>[0]['body']) =>
      rpc.governance.inviteLinks.create({ body }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: INVITE_LINKS_KEY });
      setCreating(false);
      setLabel('');
      setMaxUsesText('');
      setDepartmentId('none');
      setFormError(null);
      toastSuccess('邀请链接已生成');
      void copyLink(created);
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const revokeLink = useMutation({
    mutationFn: (id: string) => rpc.governance.inviteLinks.revoke({ params: { id } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: INVITE_LINKS_KEY });
      toastSuccess('邀请链接已撤销');
    },
    onError: toastError,
  });

  const copyLink = async (link: InviteLink) => {
    const url = inviteUrlOf(link.code);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(link.id);
      toastSuccess('已复制邀请链接');
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 2000);
    } catch {
      toastError(new Error(`复制失败，请手动复制：${url}`));
    }
  };

  const effectiveRoleId = roleId || roles[0]?.id || '';

  const handleCreate = () => {
    if (!effectiveRoleId) {
      setFormError('请先选择受邀成员的角色');
      return;
    }
    let maxUses: number | null = null;
    if (maxUsesText.trim() !== '') {
      const parsed = Number(maxUsesText.trim());
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100_000) {
        setFormError('最大使用次数需为 1 至 100000 的整数，或留空表示不限');
        return;
      }
      maxUses = parsed;
    }
    const exp = computeExpiresAt(expiryPreset, customHoursText);
    if (!exp.ok) {
      setFormError(exp.error);
      return;
    }
    setFormError(null);
    createLink.mutate({
      label: label.trim() || null,
      roleId: effectiveRoleId,
      departmentId: departmentId === 'none' ? null : departmentId,
      maxUses,
      expiresAt: exp.value,
    });
  };

  const busy = createLink.isPending || revokeLink.isPending;
  const items = links.data?.items ?? [];
  const nowMs = links.dataUpdatedAt || openedAt;
  const registerDisabled = systemSettings.data !== undefined && !systemSettings.data.inviteRegisterEnabled;
  const roleOptions = roles.map((r) => ({ value: r.id, label: r.name }));
  const deptOptions = [
    { value: 'none', label: '不加入部门' },
    ...(departments.data ?? []).map((d) => ({ value: d.id, label: d.name })),
  ];

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChangeComplete={dialog.onOpenChangeComplete}
        onOpenChange={guardedOpenChange(busy, dialog.close)}
      >
        <DialogShell
          title="邀请链接管理"
          description="创建并分发自助注册邀请链接，受邀成员注册后将自动获得对应角色与部门归属。"
          className="max-h-[85dvh] max-w-3xl sm:max-w-3xl"
          closeDisabled={busy}
          finalFocus={finalFocus}
        >
          <div className="flex min-w-0 flex-col gap-4">
            {registerDisabled && (
              <PageNote
                title="邀请自助注册当前已关闭"
                description="成员访问邀请链接时将无法完成注册，请先在平台系统设置中开启总开关。"
                action={
                  <Link
                    to="/governance"
                    search={{ tab: 'system' }}
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                    onClick={() => dialog.close()}
                  >
                    前往系统设置
                  </Link>
                }
              />
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                {links.isPending ? '加载中…' : `共 ${items.length} 条邀请链接`}
              </span>
              {canManage && !creating && (
                <Button size="sm" disabled={!roles.length} onClick={() => setCreating(true)}>
                  <Plus data-icon="inline-start" aria-hidden="true" />
                  新建邀请链接
                </Button>
              )}
            </div>

            {creating && canManage && (
              <form
                className="flex flex-col gap-3 rounded-card border border-line bg-sunken/50 p-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  handleCreate();
                }}
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field className="gap-1">
                    <FieldLabel htmlFor="invite-label">备注标签（可选）</FieldLabel>
                    <Input
                      id="invite-label"
                      value={label}
                      maxLength={120}
                      disabled={createLink.isPending}
                      placeholder="例如：研发部新成员 2026Q2"
                      onChange={(e) => setLabel(e.target.value)}
                    />
                  </Field>
                  <Field className="gap-1">
                    <FieldLabel>分配角色</FieldLabel>
                    <FilterSelect
                      label="选择角色"
                      value={effectiveRoleId}
                      options={roleOptions}
                      className="w-full"
                      onValueChange={setRoleId}
                    />
                  </Field>
                  <Field className="gap-1">
                    <FieldLabel>归属部门（可选）</FieldLabel>
                    <FilterSelect
                      label="选择部门"
                      value={departmentId}
                      options={deptOptions}
                      className="w-full"
                      onValueChange={setDepartmentId}
                    />
                  </Field>
                  <Field className="gap-1">
                    <FieldLabel htmlFor="invite-max-uses">最大使用次数（留空不限）</FieldLabel>
                    <Input
                      id="invite-max-uses"
                      type="number"
                      min={1}
                      max={100000}
                      step={1}
                      value={maxUsesText}
                      disabled={createLink.isPending}
                      placeholder="不限次数"
                      onChange={(e) => setMaxUsesText(e.target.value)}
                    />
                  </Field>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <Field className="gap-1">
                    <FieldLabel>有效期</FieldLabel>
                    <FilterSelect
                      label="有效期"
                      value={expiryPreset}
                      options={EXPIRY_OPTIONS}
                      className="w-full"
                      onValueChange={(v) => setExpiryPreset(v as ExpiryPreset)}
                    />
                  </Field>
                  {expiryPreset === 'custom_hours' && (
                    <Field className="gap-1">
                      <FieldLabel htmlFor="invite-custom-hours">自定义有效期（小时）</FieldLabel>
                      <Input
                        id="invite-custom-hours"
                        type="number"
                        min={1}
                        max={8760}
                        step={1}
                        value={customHoursText}
                        disabled={createLink.isPending}
                        onChange={(e) => setCustomHoursText(e.target.value)}
                      />
                    </Field>
                  )}
                </div>

                {formError && <FieldError>{formError}</FieldError>}

                <div className="flex items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={createLink.isPending}
                    onClick={() => {
                      setCreating(false);
                      setFormError(null);
                    }}
                  >
                    取消
                  </Button>
                  <Button type="submit" size="sm" disabled={createLink.isPending} aria-busy={createLink.isPending}>
                    {createLink.isPending ? '生成中…' : '生成并复制链接'}
                  </Button>
                </div>
              </form>
            )}

            {links.isPending ? (
              <LoadingState rows={3} />
            ) : links.isError ? (
              <ErrorState error={links.error} onRetry={() => void links.refetch()} />
            ) : items.length === 0 ? (
              <EmptyState
                variant="stage"
                scale="section"
                icon={<Link2 aria-hidden="true" />}
                title="还没有邀请链接"
                description="创建邀请链接后，成员可直接通过链接完成自助注册。"
                action={
                  canManage && !creating && roles.length > 0 ? (
                    <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
                      <Plus data-icon="inline-start" aria-hidden="true" />
                      新建邀请链接
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <ul className="divide-y divide-line rounded-card border border-line bg-surface">
                {items.map((link) => {
                  const st = inviteStatus(link, nowMs);
                  const url = inviteUrlOf(link.code);
                  const pct =
                    link.maxUses !== null && link.maxUses > 0
                      ? Math.min(100, Math.round((link.usedCount / link.maxUses) * 100))
                      : null;
                  return (
                    <li key={link.id} className="flex flex-col gap-2 px-4 py-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="min-w-0 truncate text-sm font-medium text-fg">
                              {link.label || `邀请码 ${link.code.slice(0, 8)}`}
                            </span>
                            <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
                            {link.roleName && <StatusBadge tone="outline">{link.roleName}</StatusBadge>}
                            {link.departmentName && <StatusBadge tone="outline">{link.departmentName}</StatusBadge>}
                          </div>
                          <span className="truncate font-mono text-2xs text-muted-foreground" title={url}>
                            {url}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button type="button" variant="outline" size="sm" onClick={() => void copyLink(link)}>
                            {copiedId === link.id ? (
                              <Check data-icon="inline-start" aria-hidden="true" />
                            ) : (
                              <Copy data-icon="inline-start" aria-hidden="true" />
                            )}
                            {copiedId === link.id ? '已复制' : '复制链接'}
                          </Button>
                          {canManage && !link.revokedAt && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={revokeLink.isPending}
                              onClick={() => setRevoking(link)}
                            >
                              <Ban data-icon="inline-start" aria-hidden="true" />
                              撤销
                            </Button>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
                        <div className="flex items-center gap-2">
                          <span className="font-mono tabular-nums">
                            已用 {link.usedCount} / {link.maxUses ?? '不限'}
                          </span>
                          {pct !== null && (
                            <Progress value={pct} aria-label="使用进度" className="w-20">
                              <ProgressTrack>
                                <ProgressIndicator />
                              </ProgressTrack>
                            </Progress>
                          )}
                        </div>
                        <span>{link.expiresAt ? `有效期至 ${formatDateTime(link.expiresAt)}` : '永不过期'}</span>
                        <span>创建于 {formatDateTime(link.createdAt)}</span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </DialogShell>
      </Dialog>

      <ConfirmDialog
        open={revoking !== null}
        title="撤销邀请链接？"
        description={
          revoking
            ? `撤销「${revoking.label || revoking.code.slice(0, 8)}」后，任何人都无法再通过该链接注册，已注册成员不受影响。`
            : ''
        }
        confirmLabel="撤销"
        confirmDisabled={revokeLink.isPending}
        onClose={() => setRevoking(null)}
        onConfirm={async () => {
          if (!revoking) return;
          await revokeLink.mutateAsync(revoking.id);
          setRevoking(null);
        }}
      />
    </>
  );
}
