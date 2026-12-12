import type { AuthMe } from '@agentport/shared';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import * as C from '@ui-sdk/react/command';
import * as I from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import {
  BUILD_MENU,
  can,
  canAny,
  type MenuItem,
  OPERATIONS_MENU,
  PERSONAL_NAV_GROUPS,
  PLATFORM_MENU,
  RESOURCE_MENU,
  WORK_MENU,
} from '../lib/access.js';
import { safeInternalPath } from '../lib/auth-redirect.js';
import { formatRelative } from '../lib/format.js';
import { searchQuery, useApproveRun, useAttention } from '../lib/queries.js';
import { agentsQuery, attentionQuery, notificationsInfiniteQuery } from '../lib/queries/preload.js';
import { SEARCH_KIND_META, SEARCH_KIND_ORDER, searchItemHref } from '../lib/search-meta.js';
import { toast, toastError, toastSuccess } from '../lib/toast.js';
import { useDebouncedValue } from '../lib/use-debounced-value.js';
import { resolvePendingApprovalId } from './attention-panel.js';
import { EmptyState } from './states.js';
import { Button } from './ui/button.js';
import { Dialog, DialogContent, DialogTitle } from './ui/dialog.js';
import { Input } from './ui/input.js';

type PaletteMode = 'default' | 'actions' | 'agents' | 'inbox';
type QuickAction = {
  id: string;
  label: string;
  subtitle: string;
  icon: typeof I.Search;
  keywords: string[];
  allowed: boolean;
  value: string;
};

const SOURCES: readonly { label: string; items: readonly MenuItem[] }[] = [
  { label: '工作', items: WORK_MENU },
  { label: '资源', items: RESOURCE_MENU },
  { label: '构建', items: BUILD_MENU.filter((i) => i.to === '/eval') },
  { label: '运维', items: OPERATIONS_MENU },
  { label: '平台', items: PLATFORM_MENU },
  { label: '个人', items: PERSONAL_NAV_GROUPS.flatMap((g) => g.items) },
];
const ITEM_CLS =
  'flex cursor-default items-center gap-2.5 rounded-item px-2 py-2 text-sm text-fg outline-none select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground';
const ICON_CLS = 'flex size-4 shrink-0 items-center justify-center text-muted-foreground';
const KBD_CLS =
  'inline-flex h-[22px] min-w-[22px] items-center justify-center rounded-tag border border-line bg-sunken px-1.5 font-mono text-2xs leading-none text-fg';
const GROUP_LABEL_CLS = 'px-2 pb-1 pt-3 text-xs font-medium text-muted-foreground';
const HINTS = [
  ['↑↓', '选择'],
  ['↵', '执行'],
  ['>', '动作'],
  ['@', '专家'],
  ['!', '待办'],
  ['esc', '关闭'],
] as const;

function parseMode(raw: string): { mode: PaletteMode; term: string } {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('>')) return { mode: 'actions', term: trimmed.slice(1).trim() };
  if (trimmed.startsWith('@')) return { mode: 'agents', term: trimmed.slice(1).trim() };
  if (trimmed.startsWith('!')) return { mode: 'inbox', term: trimmed.slice(1).trim() };
  return { mode: 'default', term: raw.trim() };
}

export function CommandPalette({
  me,
  open,
  onOpenChange,
  onOpenInbox,
  onOpenShortcuts,
}: {
  me: AuthMe | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenInbox?: (() => void) | undefined;
  onOpenShortcuts?: (() => void) | undefined;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const approveMut = useApproveRun();
  const [query, setQuery] = useState('');
  const composing = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const { mode, term } = parseMode(query);
  const authed = me?.authenticated === true;
  const dq = useDebouncedValue(mode === 'default' ? term.slice(0, 128) : '', 200);
  const search = useQuery({ ...searchQuery(dq, 5), enabled: open && authed && dq.length > 0 });
  const canReadAgents = authed && can(me, 'agents.read') && can(me, 'conversations.read');
  const canAttention = authed && (can(me, 'operations.read') || can(me, 'runs.read') || can(me, 'runs.approve'));
  const canApprove = authed && can(me, 'runs.approve');

  const agentsRes = useQuery({ ...agentsQuery, enabled: open && mode === 'agents' && canReadAgents });
  const attentionRes = useAttention(open && mode === 'inbox' && canAttention);
  const unreadRes = useInfiniteQuery({
    ...notificationsInfiniteQuery(true),
    enabled: open && mode === 'inbox' && authed,
    select: (d) => d.pages.flatMap((p) => p.items),
  });

  const searchGroups = SEARCH_KIND_ORDER.map((kind) => ({
    kind,
    ...SEARCH_KIND_META[kind],
    items: (search.data?.items ?? []).filter((i) => i.kind === kind),
  })).filter((g) => g.items.length > 0);

  const quickActions: QuickAction[] = [
    {
      id: 'new-chat',
      label: '新建对话',
      subtitle: '开始一段新的专家对话',
      icon: I.MessageSquarePlus,
      keywords: ['chat', 'new', '对话', '新建'],
      allowed: authed && can(me, 'conversations.create'),
      value: '/chat',
    },
    {
      id: 'new-agent',
      label: '新建专家',
      subtitle: '前往找专家并创建或导入专家',
      icon: I.Bot,
      keywords: ['agent', 'create', '专家', '新建'],
      allowed: authed && can(me, 'agents.create'),
      value: '/agents',
    },
    {
      id: 'open-inbox',
      label: '打开待办收件箱',
      subtitle: '集中处理审批、提问与未读提醒 (⌘⇧I)',
      icon: I.Inbox,
      keywords: ['inbox', 'todo', 'approval', '待办', '收件箱', '审批'],
      allowed: authed,
      value: 'action:inbox',
    },
    {
      id: 'go-schedules',
      label: '进入定时任务',
      subtitle: '管理自动执行计划与运行记录',
      icon: I.CalendarClock,
      keywords: ['schedule', 'cron', '定时', '计划'],
      allowed: authed && can(me, 'schedules.read'),
      value: '/schedules',
    },
    {
      id: 'go-knowledge',
      label: '进入知识库',
      subtitle: '管理文档、来源与检索调优',
      icon: I.LibraryBig,
      keywords: ['kb', 'knowledge', '知识库', '文档'],
      allowed: authed && can(me, 'knowledge.read'),
      value: '/knowledge',
    },
    {
      id: 'go-data-domains',
      label: '进入数据域',
      subtitle: '管理语义建模、SQL 审批与查数',
      icon: I.Database,
      keywords: ['wren', 'mdl', 'sql', '数据域'],
      allowed: authed && can(me, 'data_domains.read'),
      value: '/data-domains',
    },
    {
      id: 'open-shortcuts',
      label: '查看键盘快捷键',
      subtitle: '列出当前可用快捷键 (?)',
      icon: I.Keyboard,
      keywords: ['shortcuts', 'hotkey', '快捷键', '帮助'],
      allowed: authed && Boolean(onOpenShortcuts),
      value: 'action:shortcuts',
    },
  ].filter((a) => a.allowed);

  const lowerTerm = term.toLowerCase();
  const filteredActions =
    mode !== 'actions'
      ? quickActions
      : quickActions.filter(
          (a) => !lowerTerm || `${a.label} ${a.subtitle} ${a.keywords.join(' ')}`.toLowerCase().includes(lowerTerm),
        );

  const enabledAgents = (agentsRes.data?.items ?? []).filter((a) => a.enabled);
  const filteredAgents = !lowerTerm
    ? enabledAgents
    : enabledAgents.filter((a) =>
        `${a.name} ${a.slug ?? ''} ${a.role ?? ''} ${a.description}`.toLowerCase().includes(lowerTerm),
      );

  const pendingApprovals = (attentionRes.data?.approvals ?? []).filter((a) => a.kind === 'approval');
  const approvalList = !lowerTerm
    ? pendingApprovals
    : pendingApprovals.filter((a) => `${a.agentName ?? ''} ${a.toolName} ${a.runId}`.toLowerCase().includes(lowerTerm));

  const unreadItems = unreadRes.data ?? [];
  const unreadList = !lowerTerm
    ? unreadItems
    : unreadItems.filter((n) => `${n.title} ${n.body ?? ''}`.toLowerCase().includes(lowerTerm));

  const seen = new Set<string>();
  const groups = SOURCES.map((g) => ({
    label: g.label,
    items: g.items.filter((i) => {
      if (!authed || (i.permissionIds.length > 0 && !canAny(me, i.permissionIds)) || seen.has(i.to)) return false;
      seen.add(i.to);
      return true;
    }),
  })).filter((g) => g.items.length > 0);

  const changeOpen = (next: boolean) => {
    onOpenChange(next);
    if (!next) setQuery('');
  };

  const handleAction = (val: string) => {
    changeOpen(false);
    if (val === 'action:inbox') {
      if (onOpenInbox) onOpenInbox();
      else void navigate({ to: '/notifications' });
      return;
    }
    if (val === 'action:shortcuts') {
      onOpenShortcuts?.();
      return;
    }
    if (val.startsWith('action:approve:')) {
      const [, , runId, serverId, ...toolRest] = val.split(':');
      const toolName = toolRest.join(':');
      if (!runId || !serverId || !toolName) return;
      void (async () => {
        try {
          const approvalId = await resolvePendingApprovalId(queryClient, { runId, serverId, toolName });
          if (!approvalId) {
            toast.info('该审批已处理或已过期');
            await queryClient.invalidateQueries({ queryKey: attentionQuery.queryKey });
            return;
          }
          await approveMut.mutateAsync({ runId, approvalId });
          toastSuccess(`已批准 ${toolName}`);
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: attentionQuery.queryKey }),
            queryClient.invalidateQueries({ queryKey: ['notifications'] }),
          ]);
        } catch (err) {
          toastError(err);
        }
      })();
      return;
    }
    void navigate({ href: val });
  };

  const trimmed = query.trim();
  const prefixKw = mode !== 'default' ? [query, trimmed] : [];
  const inboxLoading = mode === 'inbox' && ((canAttention && attentionRes.isPending) || unreadRes.isPending);
  const agentsLoading = mode === 'agents' && canReadAgents && agentsRes.isPending;

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent
        showCloseButton={false}
        animated={false}
        initialFocus={() => inputRef.current}
        aria-describedby={undefined}
        className="top-[12%] flex max-h-[min(72vh,36rem)] w-full max-w-[calc(100%-2rem)] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-[36rem]"
      >
        <DialogTitle className="sr-only">命令面板</DialogTitle>
        <C.Command
          filter="contains"
          query={query}
          onQueryChange={setQuery}
          onAction={handleAction}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex shrink-0 items-center gap-2.5 border-b border-line px-4 transition-colors focus-within:border-subtle">
            <I.Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <C.CommandInput
              ref={inputRef}
              aria-label="搜索页面、专家或输入前缀命令"
              placeholder="搜索内容，或输入 > 动作、@ 专家、! 待办…"
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={() => {
                composing.current = false;
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') return;
                e.preventDefault();
                if (!composing.current && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229)
                  changeOpen(false);
              }}
              render={<Input variant="bare" className="h-11 flex-1" />}
            />
            <span
              aria-hidden="true"
              className="hidden h-[22px] min-w-[22px] items-center justify-center rounded-tag border border-line bg-sunken px-1.5 font-mono text-2xs leading-none text-muted-foreground sm:inline-flex"
            >
              esc
            </span>
          </div>
          <C.CommandEmpty>
            {!((dq !== '' && (search.isFetching || search.isError)) || inboxLoading || agentsLoading) && (
              <EmptyState
                variant="filter"
                scale="inline"
                title={
                  mode === 'agents'
                    ? '没有匹配的专家'
                    : mode === 'inbox'
                      ? '当前没有待处理事项'
                      : trimmed
                        ? `没有匹配「${trimmed}」的页面或动作`
                        : '没有匹配的结果'
                }
                description={
                  mode === 'default'
                    ? '尝试输入 > 动作、@ 专家、! 待办，或按 Esc 关闭。'
                    : '尝试更换关键词，或清空前缀。'
                }
                action={
                  trimmed ? (
                    <Button type="button" variant="outline" size="sm" onClick={() => setQuery('')}>
                      清空输入
                    </Button>
                  ) : undefined
                }
                secondaryAction={
                  mode === 'default' && trimmed ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        changeOpen(false);
                        void navigate({ href: `/search?${new URLSearchParams({ q: trimmed }).toString()}` });
                      }}
                    >
                      在搜索页查看全部
                    </Button>
                  ) : undefined
                }
              />
            )}
          </C.CommandEmpty>
          {(dq !== '' && search.isFetching) || inboxLoading || agentsLoading ? (
            <div role="status" className="shrink-0 px-4 py-2 text-xs text-muted-foreground">
              加载中…
            </div>
          ) : null}
          {dq !== '' && !search.isFetching && search.isError && (
            <div
              role="alert"
              className="flex shrink-0 items-center justify-between gap-2 px-4 py-2 text-xs text-danger"
            >
              <span>搜索暂时不可用</span>
              <Button type="button" variant="ghost" size="xs" onClick={() => void search.refetch()}>
                重试
              </Button>
            </div>
          )}
          <C.CommandList className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
            {mode === 'actions' && filteredActions.length > 0 && (
              <C.CommandGroup>
                <C.CommandGroupLabel className={GROUP_LABEL_CLS}>快捷动作</C.CommandGroupLabel>
                {filteredActions.map((act) => (
                  <C.CommandItem
                    key={act.id}
                    value={act.value}
                    label={act.label}
                    keywords={[...act.keywords, act.subtitle, ...prefixKw]}
                    className={ITEM_CLS}
                  >
                    <C.CommandItemIcon className={ICON_CLS}>
                      <act.icon aria-hidden="true" />
                    </C.CommandItemIcon>
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{act.label}</span>
                      <span className="truncate text-xs text-muted-foreground">{act.subtitle}</span>
                    </span>
                  </C.CommandItem>
                ))}
              </C.CommandGroup>
            )}

            {mode === 'agents' && canReadAgents && filteredAgents.length > 0 && (
              <C.CommandGroup>
                <C.CommandGroupLabel className={GROUP_LABEL_CLS}>速唤专家对话</C.CommandGroupLabel>
                {filteredAgents.map((a) => (
                  <C.CommandItem
                    key={a.id}
                    value={a.isDefault ? '/chat' : `/chat?${new URLSearchParams({ agent: a.id }).toString()}`}
                    label={a.name}
                    keywords={[a.slug ?? '', a.role ?? '', a.description, ...prefixKw]}
                    className={ITEM_CLS}
                  >
                    <C.CommandItemIcon className={ICON_CLS}>
                      <I.Bot aria-hidden="true" />
                    </C.CommandItemIcon>
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{a.name}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        {a.role || a.slug}
                        {a.description ? ` · ${a.description}` : ''}
                      </span>
                    </span>
                  </C.CommandItem>
                ))}
              </C.CommandGroup>
            )}

            {mode === 'inbox' && (
              <>
                {approvalList.length > 0 && (
                  <C.CommandGroup>
                    <C.CommandGroupLabel className={GROUP_LABEL_CLS}>
                      {canApprove ? '待审批工具（回车直接批准）' : '待审批工具'}
                    </C.CommandGroupLabel>
                    {approvalList.map((ap) => (
                      <C.CommandItem
                        key={`ap-${ap.runId}-${ap.serverId}-${ap.toolName}`}
                        value={
                          canApprove ? `action:approve:${ap.runId}:${ap.serverId}:${ap.toolName}` : `/runs/${ap.runId}`
                        }
                        label={`${canApprove ? '批准 ' : ''}${ap.agentName ?? '专家'} · ${ap.toolName}`}
                        keywords={[ap.toolName, ap.agentName ?? '', ap.runId, ...prefixKw]}
                        className={ITEM_CLS}
                      >
                        <C.CommandItemIcon className={ICON_CLS}>
                          <I.ShieldAlert aria-hidden="true" className="text-warning" />
                        </C.CommandItemIcon>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate">
                            {canApprove ? '立即批准：' : ''}
                            {ap.agentName ?? '已删除的专家'} · {ap.toolName}
                          </span>
                          <span className="truncate text-xs text-muted-foreground">{formatRelative(ap.createdAt)}</span>
                        </span>
                      </C.CommandItem>
                    ))}
                  </C.CommandGroup>
                )}
                {unreadList.length > 0 && (
                  <C.CommandGroup>
                    <C.CommandGroupLabel className={GROUP_LABEL_CLS}>未读待办</C.CommandGroupLabel>
                    {unreadList.map((n) => (
                      <C.CommandItem
                        key={n.id}
                        value={safeInternalPath(n.link) ?? '/notifications'}
                        label={n.title}
                        keywords={[n.body ?? '', ...prefixKw]}
                        className={ITEM_CLS}
                      >
                        <C.CommandItemIcon className={ICON_CLS}>
                          <I.Bell aria-hidden="true" />
                        </C.CommandItemIcon>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate">{n.title}</span>
                          {n.body && <span className="truncate text-xs text-muted-foreground">{n.body}</span>}
                        </span>
                      </C.CommandItem>
                    ))}
                  </C.CommandGroup>
                )}
                <C.CommandGroup>
                  <C.CommandGroupLabel className={GROUP_LABEL_CLS}>收件箱</C.CommandGroupLabel>
                  <C.CommandItem
                    value="action:inbox"
                    label="打开待办收件箱抽屉"
                    keywords={['inbox', '待办', ...prefixKw]}
                    className={ITEM_CLS}
                  >
                    <C.CommandItemIcon className={ICON_CLS}>
                      <I.Inbox aria-hidden="true" />
                    </C.CommandItemIcon>
                    <span className="truncate">打开待办收件箱抽屉</span>
                  </C.CommandItem>
                </C.CommandGroup>
              </>
            )}

            {mode === 'default' && (
              <>
                {dq !== '' &&
                  searchGroups.map((g) => (
                    <C.CommandGroup key={g.kind}>
                      <C.CommandGroupLabel className={GROUP_LABEL_CLS}>{g.label}</C.CommandGroupLabel>
                      {g.items.map((item) => (
                        <C.CommandItem
                          key={item.id}
                          value={searchItemHref(item)}
                          label={item.title}
                          keywords={item.subtitle ? [item.subtitle, dq] : [dq]}
                          className={ITEM_CLS}
                        >
                          <C.CommandItemIcon className={ICON_CLS}>
                            <g.icon aria-hidden="true" />
                          </C.CommandItemIcon>
                          <span className="flex min-w-0 flex-col">
                            <span className="truncate">{item.title}</span>
                            {item.subtitle && (
                              <span className="truncate text-xs text-muted-foreground">{item.subtitle}</span>
                            )}
                          </span>
                        </C.CommandItem>
                      ))}
                    </C.CommandGroup>
                  ))}
                {dq !== '' && (
                  <C.CommandGroup>
                    <C.CommandItem
                      value={`/search?${new URLSearchParams({ q: dq }).toString()}`}
                      label="查看全部搜索结果"
                      keywords={[dq]}
                      className={ITEM_CLS}
                    >
                      <C.CommandItemIcon className={ICON_CLS}>
                        <I.Search aria-hidden="true" />
                      </C.CommandItemIcon>
                      <span className="truncate">查看全部搜索结果</span>
                    </C.CommandItem>
                  </C.CommandGroup>
                )}
                {quickActions.length > 0 && (
                  <C.CommandGroup>
                    <C.CommandGroupLabel className={GROUP_LABEL_CLS}>快捷动作</C.CommandGroupLabel>
                    {quickActions.map((act) => (
                      <C.CommandItem
                        key={act.id}
                        value={act.value}
                        label={act.label}
                        keywords={[...act.keywords, act.subtitle]}
                        className={ITEM_CLS}
                      >
                        <C.CommandItemIcon className={ICON_CLS}>
                          <act.icon aria-hidden="true" />
                        </C.CommandItemIcon>
                        <span className="truncate">{act.label}</span>
                      </C.CommandItem>
                    ))}
                  </C.CommandGroup>
                )}
                {groups.map((g) => (
                  <C.CommandGroup key={g.label}>
                    <C.CommandGroupLabel className={GROUP_LABEL_CLS}>{g.label}</C.CommandGroupLabel>
                    {g.items.map((item) => (
                      <C.CommandItem key={item.to} value={item.to} label={item.label} className={ITEM_CLS}>
                        <C.CommandItemIcon className={ICON_CLS}>
                          <item.icon aria-hidden="true" />
                        </C.CommandItemIcon>
                        <span className="truncate">{item.label}</span>
                      </C.CommandItem>
                    ))}
                  </C.CommandGroup>
                ))}
              </>
            )}
          </C.CommandList>
          <div
            aria-hidden="true"
            className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-4 py-2 text-xs text-muted-foreground"
          >
            {HINTS.map(([k, text]) => (
              <span key={k} className="flex items-center gap-1.5">
                <kbd className={KBD_CLS}>{k}</kbd>
                {text}
              </span>
            ))}
          </div>
        </C.Command>
      </DialogContent>
    </Dialog>
  );
}
