import type { NotificationKind } from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useShortcut } from '@ui-sdk/react/shortcuts';
import { Bell, CheckCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { CursorListFooter } from '../components/cursor-list-footer.js';
import { Page, PageBody, PageHeader, PageNote, PageToolbar, PageTopbar } from '../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button } from '../components/ui/button.js';
import { Tabs, TabsList, TabsTrigger } from '../components/ui/tabs.js';
import { SegmentedToggle } from '../components/view-toggle.js';
import { safeInternalPath } from '../lib/auth-redirect.js';
import { cn } from '../lib/cn.js';
import { formatDateTime, formatRelative } from '../lib/format.js';
import { useMarkAllNotificationsRead, useMarkNotificationRead, useNotifications } from '../lib/queries.js';
import { toastSuccess } from '../lib/toast.js';

type NotificationCategory = 'all' | 'action' | 'alert' | 'other';

const KIND: Record<
  NotificationKind,
  readonly [string, 'default' | 'warn' | 'danger', Exclude<NotificationCategory, 'all'>]
> = {
  approval: ['审批', 'warn', 'action'],
  question: ['提问', 'default', 'action'],
  policy_approval: ['外发审批', 'warn', 'action'],
  run_failed: ['运行失败', 'danger', 'alert'],
  schedule_failed: ['定时任务失败', 'danger', 'alert'],
  budget_alert: ['预算提醒', 'warn', 'alert'],
  ops_alert: ['运维告警', 'danger', 'alert'],
  policy_violation: ['违规处置', 'danger', 'other'],
};

const FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'unread', label: '待办' },
] as const;

const CATEGORIES: readonly { id: NotificationCategory; label: string }[] = [
  { id: 'all', label: '全部类型' },
  { id: 'action', label: '审批与提问' },
  { id: 'alert', label: '运行告警' },
  { id: 'other', label: '其他' },
];

export function NotificationsPage() {
  const unreadOnly = useSearch({ from: '/_shell/notifications' }).filter === 'unread';
  const navigate = useNavigate({ from: '/notifications' });
  const nav = useNavigate();
  const [q, markRead, markAll] = [
    useNotifications(unreadOnly),
    useMarkNotificationRead(),
    useMarkAllNotificationsRead(),
  ];
  const [category, setCategory] = useState<NotificationCategory>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());

  const items = q.data?.items ?? [];
  const visible = category === 'all' ? items : items.filter((item) => KIND[item.kind][2] === category);
  const unreadCount = q.data?.unreadCount ?? 0;
  const activeIdx = selectedId ? visible.findIndex((item) => item.id === selectedId) : -1;

  useEffect(() => {
    if (selectedId === null) return;
    const el = rowRefs.current.get(selectedId);
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  const move = (delta: 1 | -1) => {
    if (!visible.length) return;
    const nextIdx =
      activeIdx < 0
        ? delta > 0
          ? 0
          : visible.length - 1
        : Math.max(0, Math.min(visible.length - 1, activeIdx + delta));
    const next = visible[nextIdx];
    if (next) setSelectedId(next.id);
  };

  useShortcut(visible.length > 0 ? 'j' : null, () => move(1), { repeat: true, description: '下一条通知' });
  useShortcut(visible.length > 0 ? 'k' : null, () => move(-1), { repeat: true, description: '上一条通知' });
  useShortcut(
    activeIdx >= 0 ? 'enter' : null,
    () => {
      const target = visible[activeIdx];
      if (!target) return;
      const link = safeInternalPath(target.link);
      if (link) void nav({ href: link });
    },
    {
      when: () => {
        const el = document.activeElement;
        return !(el instanceof HTMLButtonElement || el instanceof HTMLAnchorElement);
      },
      description: '打开选中通知',
    },
  );

  const setFilter = (f: 'all' | 'unread') =>
    void navigate({ to: '/notifications', search: f === 'unread' ? { filter: 'unread' } : {}, replace: true });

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
                    onClick={() => markAll.mutate(undefined, { onSuccess: () => toastSuccess('已全部标为已读') })}
                  >
                    <CheckCheck data-icon="inline-start" aria-hidden="true" />
                    {markAll.isPending ? '处理中…' : '全部标为已读'}
                  </Button>
                ),
              }
            : {})}
        />
        <PageToolbar className="flex-wrap justify-between gap-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <SegmentedToggle
              label="筛选通知"
              value={unreadOnly ? 'unread' : 'all'}
              options={FILTERS}
              onChange={setFilter}
            />
            <Tabs value={category} onValueChange={(next) => setCategory(next as NotificationCategory)}>
              <TabsList variant="line" aria-label="按通知类型筛选">
                {CATEGORIES.map((c) => (
                  <TabsTrigger key={c.id} value={c.id}>
                    {c.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
          {visible.length > 0 && (
            <span className="hidden text-xs text-muted-foreground sm:inline">J/K 选择 · ↵ 打开</span>
          )}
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
        ) : visible.length === 0 ? (
          category !== 'all' ? (
            <EmptyState
              variant="filter"
              scale="section"
              title="当前分类下没有通知"
              description="切换到其他分类或查看全部通知。"
              action={
                <Button variant="outline" size="sm" onClick={() => setCategory('all')}>
                  查看全部类型
                </Button>
              }
            />
          ) : unreadOnly ? (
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
              {visible.map((item) => {
                const [label, tone] = KIND[item.kind];
                const unread = item.readAt === null;
                const link = safeInternalPath(item.link) ?? null;
                const marking = markRead.isPending && markRead.variables === item.id;
                const selected = item.id === selectedId;
                return (
                  <li
                    key={item.id}
                    ref={(node) => {
                      if (node) rowRefs.current.set(item.id, node);
                      else rowRefs.current.delete(item.id);
                    }}
                    data-selected={selected ? 'true' : undefined}
                    className={cn(
                      'group relative flex min-w-0 items-start gap-3 px-2 py-3 transition-colors duration-150 ease-out-soft',
                      selected ? 'bg-accent' : 'hover:bg-hover',
                    )}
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
                      className={cn('mt-1.5 size-1.5 shrink-0 rounded-full', unread ? 'bg-fg' : 'bg-transparent')}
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
                      {item.body && <p className="line-clamp-2 text-sm text-muted-foreground">{item.body}</p>}
                    </div>
                    {unread && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="relative z-10 shrink-0"
                        disabled={marking}
                        aria-busy={marking}
                        aria-label={`标为已读：${item.title}`}
                        onClick={() => markRead.mutate(item.id, { onSuccess: () => toastSuccess('已标为已读') })}
                      >
                        标为已读
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
            <CursorListFooter className="pt-2" query={q} errorVariant="note" errorTitle="更多通知没有加载出来" />
          </>
        )}
      </PageBody>
    </Page>
  );
}
