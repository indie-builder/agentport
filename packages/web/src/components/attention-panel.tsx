import type { AuthMe, NotificationKind } from '@agentport/shared';
import { type QueryClient, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { Bell, Check, CheckCheck, CircleAlert, ShieldAlert, X } from 'lucide-react';
import { useState } from 'react';

import { can } from '../lib/access.js';
import { errorMessage } from '../lib/api.js';
import { safeInternalPath } from '../lib/auth-redirect.js';
import { cn } from '../lib/cn.js';
import { formatRelative } from '../lib/format.js';
import {
  useApproveRun,
  useAttention,
  useDenyRun,
  useMarkAllNotificationsRead,
  useMarkNotificationRead,
} from '../lib/queries.js';
import { attentionQuery, notificationsInfiniteQuery, runApprovalsQuery } from '../lib/queries/preload.js';
import { meQuery } from '../lib/queries/session.js';
import { toast, toastError, toastSuccess } from '../lib/toast.js';
import { InspectorSheet } from './inspector-sheet.js';
import { PageNote, PageSection } from './page.js';
import { EmptyState, ErrorState, LoadingState } from './states.js';
import { StatusBadge } from './status-badge.js';
import { Button, buttonVariants } from './ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from './ui/card.js';

export type AttentionApprovalTarget = {
  runId: string;
  serverId: string;
  toolName: string;
};

export async function resolvePendingApprovalId(
  queryClient: QueryClient,
  target: AttentionApprovalTarget,
): Promise<string | null> {
  const { items } = await queryClient.fetchQuery({
    ...runApprovalsQuery(target.runId),
    staleTime: 0,
  });
  const pending = items.filter((a) => a.approvedAt === null && a.deniedAt === null);
  const exact = pending.find((a) => a.serverId === target.serverId && a.toolName === target.toolName);
  return exact?.id ?? (pending.length === 1 ? (pending[0]?.id ?? null) : null);
}

const NOTIF_KIND_LABEL: Record<NotificationKind, readonly [string, 'default' | 'warn' | 'danger']> = {
  approval: ['审批', 'warn'],
  question: ['提问', 'default'],
  run_failed: ['运行失败', 'danger'],
  schedule_failed: ['定时任务失败', 'danger'],
  budget_alert: ['预算提醒', 'warn'],
  ops_alert: ['运维告警', 'danger'],
  policy_approval: ['外发审批', 'warn'],
  policy_violation: ['违规处置', 'danger'],
};

export function AttentionPanel({
  canOpenRuns = true,
  layout = 'section',
  enabled = true,
  onNavigate,
}: {
  canOpenRuns?: boolean;
  layout?: 'section' | 'card' | undefined;
  enabled?: boolean | undefined;
  onNavigate?: (() => void) | undefined;
}) {
  const location = useLocation();
  const me = useQuery(meQuery);
  const queryClient = useQueryClient();
  const attention = useAttention(enabled);
  const approveMut = useApproveRun();
  const denyMut = useDenyRun();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const canApprove = can(me.data, 'runs.approve');
  const data = attention.data;
  const isEmpty = attention.isSuccess && (data?.total ?? 0) === 0;
  if (layout === 'section' && isEmpty) return null;

  const decide = async (kind: 'approve' | 'deny', item: AttentionApprovalTarget) => {
    const key = `${item.runId}:${item.serverId}:${item.toolName}`;
    if (busyKey !== null) return;
    setBusyKey(`${key}:${kind}`);
    try {
      const approvalId = await resolvePendingApprovalId(queryClient, item);
      if (!approvalId) {
        toast.info('该审批已处理或已过期');
        await queryClient.invalidateQueries({ queryKey: attentionQuery.queryKey });
        return;
      }
      const res =
        kind === 'approve'
          ? await approveMut.mutateAsync({ runId: item.runId, approvalId })
          : await denyMut.mutateAsync({ runId: item.runId, approvalId });
      toastSuccess(
        kind === 'approve'
          ? res.waiting
            ? `已批准 ${item.toolName}，运行已恢复`
            : `已批准 ${item.toolName}`
          : `已拒绝 ${item.toolName}`,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: attentionQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: ['notifications'] }),
      ]);
    } catch (err) {
      toastError(err);
    } finally {
      setBusyKey(null);
    }
  };

  const failedRuns = data?.failedRuns.filter((i) => i.kind === 'failed_run') ?? [];
  const groups = new Map<
    string,
    { sample: (typeof failedRuns)[number]; count: number; latestEndedAt: string | null }
  >();
  for (const item of failedRuns) {
    const k = item.error ?? '';
    const g = groups.get(k);
    if (!g) groups.set(k, { sample: item, count: 1, latestEndedAt: item.endedAt });
    else {
      g.count += 1;
      if (item.endedAt !== null && (g.latestEndedAt === null || Date.parse(item.endedAt) > Date.parse(g.latestEndedAt)))
        g.latestEndedAt = item.endedAt;
    }
  }
  const groupedFailures = [...groups.values()].sort(
    (a, b) =>
      b.count - a.count ||
      (b.latestEndedAt ? Date.parse(b.latestEndedAt) : 0) - (a.latestEndedAt ? Date.parse(a.latestEndedAt) : 0),
  );

  const rowCls = `${layout === 'card' ? '' : '-mx-2 '}flex min-w-0 items-start gap-3 rounded-item px-2 py-2.5`;
  const linkCls = `${rowCls} transition-colors duration-150 ease-out-soft hover:bg-hover`;
  const body = (
    <>
      {attention.isPending && <LoadingState rows={2} />}
      {attention.isError && !data && <ErrorState error={attention.error} onRetry={() => void attention.refetch()} />}
      {attention.isError && data && (
        <PageNote
          tone="danger"
          title="刷新失败，已保留上次结果"
          description={errorMessage(attention.error)}
          action={
            <Button variant="outline" size="sm" onClick={() => void attention.refetch()}>
              重试
            </Button>
          }
        />
      )}
      {isEmpty ? (
        <EmptyState variant="clear" scale="panel" title="暂无待处理事项" description="当前没有待审批工具或失败运行。" />
      ) : (
        data && (
          <ul
            className={
              layout === 'card'
                ? '-mx-2 flex max-h-[300px] flex-col overflow-y-auto overscroll-contain px-2'
                : 'flex flex-col'
            }
          >
            {data.approvals.map((item) => {
              if (item.kind !== 'approval') return null;
              const baseKey = `${item.runId}:${item.serverId}:${item.toolName}`;
              const approving = busyKey === `${baseKey}:approve`;
              const denying = busyKey === `${baseKey}:deny`;
              const rowBusy = busyKey !== null;
              const inner = (
                <>
                  <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-fg">
                      {item.agentName ?? '已删除的专家'} · 等待批准 {item.toolName}
                    </span>
                    <span className="block text-xs text-muted-foreground">{formatRelative(item.createdAt)}</span>
                  </span>
                </>
              );
              return (
                <li
                  key={`approval-${item.runId}-${item.serverId}-${item.toolName}`}
                  className={cn(
                    layout === 'card' ? '' : '-mx-2 ',
                    'flex min-w-0 items-center gap-2 rounded-item px-2 py-2 transition-colors duration-150 ease-out-soft hover:bg-hover',
                  )}
                >
                  {canOpenRuns ? (
                    <Link
                      to="/runs/$runId"
                      params={{ runId: item.runId }}
                      search={{ backTo: location.href }}
                      onClick={onNavigate}
                      className="flex min-w-0 flex-1 items-start gap-3 outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-icon"
                    >
                      {inner}
                    </Link>
                  ) : (
                    <div className="flex min-w-0 flex-1 items-start gap-3">{inner}</div>
                  )}
                  {canApprove && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={rowBusy}
                        aria-busy={denying}
                        aria-label={`拒绝 ${item.toolName}`}
                        onClick={() => void decide('deny', item)}
                      >
                        <X data-icon="inline-start" aria-hidden="true" />
                        {denying ? '拒绝中…' : '拒绝'}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        disabled={rowBusy}
                        aria-busy={approving}
                        aria-label={`批准 ${item.toolName}`}
                        onClick={() => void decide('approve', item)}
                      >
                        <Check data-icon="inline-start" aria-hidden="true" />
                        {approving ? '批准中…' : '批准'}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
            {groupedFailures.map(({ sample, count, latestEndedAt }) => {
              const inner = (
                <>
                  <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-fg">
                      {count > 1 ? `${count} 次运行失败` : `${sample.agentName ?? '已删除的专家'} · 运行失败`}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground" title={sample.error ?? undefined}>
                      {sample.error
                        ? `${sample.error}${count > 1 ? ` · 最近 ${formatRelative(latestEndedAt)}` : ''}`
                        : formatRelative(latestEndedAt)}
                    </span>
                  </span>
                </>
              );
              return (
                <li key={`failed-${sample.error ?? ''}`}>
                  {canOpenRuns ? (
                    <Link
                      {...(count === 1
                        ? { to: '/runs/$runId', params: { runId: sample.runId }, search: { backTo: location.href } }
                        : { to: '/runs', search: { status: 'failed' } })}
                      onClick={onNavigate}
                      className={linkCls}
                    >
                      {inner}
                    </Link>
                  ) : (
                    <div className={rowCls}>{inner}</div>
                  )}
                </li>
              );
            })}
          </ul>
        )
      )}
    </>
  );

  return layout === 'card' ? (
    <Card hover="static" className="flex min-h-0 min-w-0 flex-col">
      <CardHeader>
        <CardTitle>
          <h2 className="text-base font-medium text-fg">需要处理</h2>
        </CardTitle>
        {data && data.total > 0 && (
          <CardAction>
            <StatusBadge tone="danger">{data.total} 项</StatusBadge>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex min-h-0 flex-1 flex-col">{body}</CardContent>
    </Card>
  ) : (
    <PageSection
      title="需要处理"
      divided={false}
      className="overflow-x-clip"
      actions={data ? <StatusBadge tone="danger">{data.total} 项</StatusBadge> : null}
    >
      {body}
    </PageSection>
  );
}

export function InboxSheet({
  open,
  onOpenChange,
  me,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  me: AuthMe | undefined;
}) {
  const navigate = useNavigate();
  const canOpenRuns = can(me, 'runs.read');
  const canAttention = can(me, 'operations.read') || canOpenRuns || can(me, 'runs.approve');
  const unread = useInfiniteQuery({
    ...notificationsInfiniteQuery(true),
    enabled: open && me?.authenticated === true,
    select: (d) => ({ items: d.pages.flatMap((p) => p.items), unreadCount: d.pages[0]?.unreadCount ?? 0 }),
  });
  const markRead = useMarkNotificationRead();
  const markAll = useMarkAllNotificationsRead();
  const items = unread.data?.items ?? [];
  const unreadCount = unread.data?.unreadCount ?? 0;
  const close = () => onOpenChange(false);

  return (
    <InspectorSheet
      open={open}
      onOpenChange={onOpenChange}
      size="md"
      title="待办收件箱"
      eyebrow={unreadCount > 0 ? <StatusBadge tone="warn">{unreadCount} 未读</StatusBadge> : undefined}
      actions={
        unreadCount > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={markAll.isPending}
            aria-busy={markAll.isPending}
            onClick={() => markAll.mutate(undefined, { onSuccess: () => toastSuccess('已全部标为已读') })}
          >
            <CheckCheck data-icon="inline-start" aria-hidden="true" />
            全部已读
          </Button>
        ) : undefined
      }
      footer={
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">快捷键 ⌘⇧I 随时呼出</span>
          <Link to="/notifications" onClick={close} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
            查看全部通知
          </Link>
        </div>
      }
    >
      <div className="flex flex-col gap-6">
        {canAttention && (
          <AttentionPanel canOpenRuns={canOpenRuns} layout="section" enabled={open} onNavigate={close} />
        )}
        <PageSection title="未读待办" divided={canAttention} className="gap-2">
          {unread.isPending ? (
            <LoadingState rows={3} />
          ) : unread.isError && !unread.data ? (
            <ErrorState error={unread.error} onRetry={() => void unread.refetch()} />
          ) : items.length === 0 ? (
            <EmptyState
              variant="clear"
              scale="panel"
              icon={<Bell className="size-4" aria-hidden="true" />}
              title="待办已清空"
              description="当前没有未读通知或审批提醒。"
            />
          ) : (
            <ul aria-label="未读待办列表" className="divide-y divide-line border-y">
              {items.map((item) => {
                const [label, tone] = NOTIF_KIND_LABEL[item.kind];
                const link = safeInternalPath(item.link) ?? null;
                const marking = markRead.isPending && markRead.variables === item.id;
                return (
                  <li
                    key={item.id}
                    className="group relative flex min-w-0 items-start gap-2.5 py-2.5 transition-colors duration-150 ease-out-soft hover:bg-hover"
                  >
                    {link && (
                      <a
                        href={link}
                        aria-label={`打开待办：${item.title}`}
                        onClick={(e) => {
                          e.preventDefault();
                          close();
                          void navigate({ href: link });
                        }}
                        className="absolute inset-0 rounded-item outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      >
                        <span className="sr-only">打开待办：{item.title}</span>
                      </a>
                    )}
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <StatusBadge tone={tone}>{label}</StatusBadge>
                        <span className="min-w-0 truncate text-sm font-medium text-fg group-hover:underline">
                          {item.title}
                        </span>
                      </div>
                      {item.body && <p className="line-clamp-2 text-xs text-muted-foreground">{item.body}</p>}
                      <span className="text-2xs text-subtle">{formatRelative(item.createdAt)}</span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="relative z-10 shrink-0"
                      disabled={marking}
                      aria-busy={marking}
                      aria-label={`标为已读：${item.title}`}
                      onClick={() => markRead.mutate(item.id, { onSuccess: () => toastSuccess('已标为已读') })}
                    >
                      已读
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </PageSection>
      </div>
    </InspectorSheet>
  );
}
