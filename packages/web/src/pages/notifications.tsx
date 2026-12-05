import type { NotificationKind } from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Bell, CheckCheck } from 'lucide-react';
import { CursorListFooter } from '../components/cursor-list-footer.js';
import {
  Page,
  PageBody,
  PageHeader,
  PageNote,
  PageToolbar,
  PageTopbar,
} from '../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button } from '../components/ui/button.js';
import { SegmentedToggle } from '../components/view-toggle.js';
import { safeInternalPath } from '../lib/auth-redirect.js';
import { cn } from '../lib/cn.js';
import { formatDateTime, formatRelative } from '../lib/format.js';
import {
  useMarkAllNotificationsRead,
  useMarkNotificationRead,
  useNotifications,
} from '../lib/queries.js';
import { toastSuccess } from '../lib/toast.js';

const KIND: Record<NotificationKind, readonly [string, 'default' | 'warn' | 'danger']> = {
  approval: ['审批', 'warn'],
  question: ['提问', 'default'],
  run_failed: ['运行失败', 'danger'],
  schedule_failed: ['定时任务失败', 'danger'],
  budget_alert: ['预算提醒', 'warn'],
  ops_alert: ['运维告警', 'danger'],
  policy_approval: ['外发审批', 'warn'],
  policy_violation: ['违规处置', 'danger'],
};

const FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'unread', label: '待办' },
] as const;

export function NotificationsPage() {
  const unreadOnly = useSearch({ from: '/_shell/notifications' }).filter === 'unread';
  const navigate = useNavigate({ from: '/notifications' });
  const nav = useNavigate();
  const q = useNotifications(unreadOnly);
  const markRead = useMarkNotificationRead();
  const markAll = useMarkAllNotificationsRead();
  const items = q.data?.items ?? [];
  const unreadCount = q.data?.unreadCount ?? 0;
  const setFilter = (f: 'all' | 'unread') =>
    void navigate({
      to: '/notifications',
      search: f === 'unread' ? { filter: 'unread' } : {},
      replace: true,
    });

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="通知与待办"
          {...(unreadCount > 0
            ? {
                description: `${unreadCount} 条待办`,
                actions: (
                  <Button
                    variant="outline"
                    disabled={markAll.isPending}
                    aria-busy={markAll.isPending}
                    onClick={() =>
                      markAll.mutate(undefined, { onSuccess: () => toastSuccess('已全部标为已读') })
                    }
                  >
                    <CheckCheck data-icon="inline-start" aria-hidden="true" />
                    {markAll.isPending ? '处理中…' : '全部已读'}
                  </Button>
                ),
              }
            : {})}
        />
        <PageToolbar>
          <SegmentedToggle
            label="筛选通知"
            value={unreadOnly ? 'unread' : 'all'}
            options={FILTERS}
            onChange={setFilter}
          />
        </PageToolbar>
      </PageTopbar>
      <PageBody>
        {q.isError && q.data && (
          <PageNote
            tone="danger"
            title="刷新失败，保留已加载的通知"
            action={
              <Button variant="outline" size="sm" onClick={() => void q.refetch()}>
                重试
              </Button>
            }
          />
        )}
        {q.isError && !q.data ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : q.isPending ? (
          <LoadingState rows={5} />
        ) : items.length === 0 ? (
          unreadOnly ? (
            <EmptyState
              variant="clear"
              scale="section"
              title="待办已全部清空"
              description="没有需要立即处理的未读通知。"
              secondaryAction={
                <Button variant="outline" size="sm" onClick={() => setFilter('all')}>
                  查看全部通知
                </Button>
              }
            />
          ) : (
            <EmptyState
              variant="clear"
              scale="page"
              icon={<Bell className="size-5" aria-hidden="true" />}
              title="还没有收到通知"
              description="审批提醒、任务结果与系统公告会实时推送到这里。"
            />
          )
        ) : (
          <>
            <ul aria-label="通知列表" className="divide-y divide-line border-y">
              {items.map((item) => {
                const [label, tone] = KIND[item.kind];
                const unread = item.readAt === null;
                const link = safeInternalPath(item.link) ?? null;
                const marking = markRead.isPending && markRead.variables === item.id;
                return (
                  <li
                    key={item.id}
                    className="group relative flex min-w-0 items-start gap-3 py-3 transition-colors duration-150 ease-out-soft hover:bg-hover"
                  >
                    {link && (
                      <a
                        href={link}
                        aria-label={`打开通知：${item.title}`}
                        onClick={(e) => {
                          e.preventDefault();
                          void nav({ href: link });
                        }}
                        className="absolute inset-0 rounded-item outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      >
                        <span className="sr-only">打开通知：{item.title}</span>
                      </a>
                    )}
                    <span
                      aria-hidden="true"
                      className={cn(
                        'mt-1.5 size-1.5 shrink-0 rounded-full',
                        unread ? 'bg-fg' : 'bg-transparent',
                      )}
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <StatusBadge tone={tone}>{label}</StatusBadge>
                        {unread && <span className="sr-only">未读</span>}
                        <span className="min-w-0 truncate text-sm font-medium text-fg underline-offset-2 group-hover:underline">
                          {item.title}
                        </span>
                        <time
                          dateTime={item.createdAt}
                          title={formatDateTime(item.createdAt)}
                          className="ml-auto shrink-0 text-xs text-muted-foreground"
                        >
                          {formatRelative(item.createdAt)}
                        </time>
                      </div>
                      {item.body && (
                        <p className="line-clamp-2 text-sm text-muted-foreground">{item.body}</p>
                      )}
                    </div>
                    {unread && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="relative z-10 shrink-0"
                        disabled={marking}
                        aria-busy={marking}
                        aria-label={`标为已读：${item.title}`}
                        onClick={() =>
                          markRead.mutate(item.id, { onSuccess: () => toastSuccess('已标为已读') })
                        }
                      >
                        标为已读
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
            <CursorListFooter
              className="pt-2"
              query={q}
              errorVariant="note"
              errorTitle="更多通知没有加载出来"
            />
          </>
        )}
      </PageBody>
    </Page>
  );
}
