import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { shortcuts, useShortcut, useShortcutHint } from '@ui-sdk/react/shortcuts';
import * as L from 'lucide-react';
import { type ComponentProps, lazy, type ReactElement, Suspense, useEffect, useMemo, useRef, useState } from 'react';

import * as A from '../lib/access.js';
import { cn } from '../lib/cn.js';
import { type DocumentTitleApi, DocumentTitleContext } from '../lib/document-title.js';
import { useUnreadNotificationCount } from '../lib/queries/admin.js';
import { logoutAccount, meQuery } from '../lib/queries/session.js';
import { readStorage, writeStorage } from '../lib/storage.js';
import { animateBrand, Brand } from './brand.js';
import { Page, PageBody, PageHeader, PageTopbar } from './page.js';
import { EmptyState } from './states.js';
import { Button, buttonVariants } from './ui/button.js';
import * as Pop from './ui/popover.js';
import { Separator } from './ui/separator.js';
import * as Sh from './ui/sheet.js';
import { Skeleton } from './ui/skeleton.js';
import * as Tip from './ui/tooltip.js';

type NavItem = A.MenuItem & { navGroup?: 'resources' };
const opsTargets = new Set(A.OPERATIONS_MENU.map((i) => i.to));
const platTargets = new Set(A.PLATFORM_MENU.map((i) => i.to));
const resTargets = new Set<string>(A.RESOURCE_MENU.map((i) => i.to));
const isOpsTo = (to: string) => opsTargets.has(to) || platTargets.has(to);
const COLLAPSE_KEY = 'agentport:nav-collapsed';
const AVATAR_TONES = [
  'bg-avatar-1',
  'bg-avatar-2',
  'bg-avatar-3',
  'bg-avatar-4',
  'bg-avatar-5',
  'bg-avatar-6',
] as const;
const SIDEBAR_EASE = 'duration-[160ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none';
const CLS = {
  railSearch:
    '[&>button]:size-8 [&>button]:justify-center [&>button]:rounded-tag [&>button]:p-0 [&>button>span]:hidden',
  toggleIcon:
    'inline-flex size-8 items-center justify-center rounded-lg text-fg transition-colors group-hover/button:bg-sidebar-hover',
  badge:
    'flex items-center justify-center rounded-full bg-fg text-xs font-medium leading-none text-surface tabular-nums',
  popLink:
    'flex h-9 items-center gap-2.5 rounded-item px-3 text-sm text-fg transition-colors duration-150 ease-out-soft hover:bg-hover',
  popLogout:
    'inline-flex h-9 w-full items-center justify-start gap-2.5 px-3 text-sm font-medium text-danger transition-colors group-hover/button:text-danger',
  acctBtn:
    'inline-flex h-8 items-center text-sm font-normal text-fg transition-colors group-hover/button:bg-sidebar-hover group-aria-expanded/button:bg-sidebar-hover',
  acctExp: 'w-full min-w-0 justify-start gap-2 rounded-lg pl-1.5 pr-2',
  profExp: 'h-8 min-w-0 flex-1 justify-start gap-2 rounded-item border-0 pl-1.5 pr-2',
  sheet: 'w-73.5! max-w-none! gap-0 p-0 sm:max-w-none! lg:hidden',
  errGate: 'flex min-h-screen flex-col items-center justify-center gap-3 bg-canvas text-sm text-muted-foreground',
  grpLbl: 'whitespace-nowrap px-2 pb-1.5 pt-4 text-sm font-medium text-muted-foreground',
  nav: '-mx-2 mt-4 flex-1 overflow-y-auto overflow-x-hidden px-2 pb-2',
  footDiv: '-mx-2 mt-1 flex items-center gap-1 border-t border-line px-2 pt-2',
};
const navCls = (iconOnly: boolean, active?: boolean) =>
  cn(
    'relative flex h-8 items-center text-sm transition-colors duration-150 ease-out-soft',
    iconOnly ? 'w-8 justify-center rounded-tag p-0' : 'gap-2.5 rounded-item px-2',
    active ? 'bg-sidebar-selected text-selected-foreground' : 'text-fg hover:bg-sidebar-hover',
  );

const LazyCommandPalette = lazy(() => import('./command-palette.js').then((m) => ({ default: m.CommandPalette })));
const LazyKeyboardShortcutsDialog = lazy(() =>
  import('./keyboard-shortcuts-dialog.js').then((m) => ({ default: m.KeyboardShortcutsDialog })),
);

function pickAvatarTone(seed: string) {
  let n = 0;
  for (const ch of seed) n = (n + (ch.codePointAt(0) ?? 0)) % 9973;
  return AVATAR_TONES[n % AVATAR_TONES.length] ?? AVATAR_TONES[0];
}

function useLazyOpen() {
  const [state, setState] = useState<[boolean, boolean]>([false, false]);
  return {
    open: state[0],
    mounted: state[1],
    show: () => setState([true, true]),
    setOpen: (o: boolean) => setState(([, m]) => [o, m || o]),
  };
}

const RailTip = ({ disabled, label, render }: { disabled: boolean; label: string; render: ReactElement }) => (
  <Tip.Tooltip disabled={disabled} delay={400}>
    <Tip.TooltipTrigger render={render} />
    <Tip.TooltipContent side="right" sideOffset={8}>
      {label}
    </Tip.TooltipContent>
  </Tip.Tooltip>
);

const PlainBtn = ({
  bRef,
  label,
  expanded,
  current,
  ...rest
}: Omit<
  ComponentProps<typeof Button>,
  'ref' | 'type' | 'variant' | 'size' | 'aria-label' | 'aria-expanded' | 'aria-current'
> & {
  bRef?: ComponentProps<typeof Button>['ref'];
  label: string;
  expanded?: boolean;
  current?: 'page' | undefined;
}) => (
  <Button
    type="button"
    variant="plain"
    size="none"
    aria-label={label}
    {...(bRef ? { ref: bRef } : {})}
    {...(expanded !== undefined ? { 'aria-expanded': expanded } : {})}
    {...(current ? { 'aria-current': current } : {})}
    {...rest}
  />
);

function SidebarLink({
  to,
  label,
  icon: Icon,
  iconOnly,
  navGroup,
  onNavigate,
}: {
  to: string;
  label: string;
  icon: A.MenuItem['icon'];
  iconOnly: boolean;
  navGroup?: 'resources' | undefined;
  onNavigate?: (() => void) | undefined;
}) {
  const activeRoute = useRouterState({ select: (s) => s.matches.at(-1)?.routeId });
  const activeNav = A.ROUTE_META[activeRoute ?? '']?.to;
  const active = navGroup === 'resources' ? activeNav !== undefined && resTargets.has(activeNav) : activeNav === to;
  const link = (
    <Link
      to={to}
      onClick={onNavigate}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      activeOptions={{ exact: true, includeSearch: false }}
      className={navCls(iconOnly, active)}
    >
      <span className="flex size-4 shrink-0 items-center justify-center">
        <Icon aria-hidden="true" />
      </span>
      {!iconOnly && <span className="truncate">{label}</span>}
    </Link>
  );
  return <RailTip disabled={!iconOnly} label={label} render={link} />;
}

function AccessDenied({
  home,
  noPermissions,
  onLogout,
}: {
  home: string | null;
  noPermissions: boolean;
  onLogout: () => void;
}) {
  const client = useQueryClient();
  const refresh = () => void client.invalidateQueries({ queryKey: meQuery.queryKey });
  return (
    <Page>
      <PageTopbar>
        <PageHeader title={noPermissions ? '没有可用权限' : '无权访问'} />
      </PageTopbar>
      <PageBody>
        <EmptyState
          variant="permission"
          scale="page"
          title={noPermissions ? '当前账户还没有分配任何业务权限' : '没有访问此页面的权限'}
          description={
            noPermissions
              ? '请联系管理员分配角色，然后点击「刷新权限」即可生效。'
              : '若管理员刚为你调整过角色，点击「刷新权限」即可生效。'
          }
          action={
            home ? (
              <Link to={home} className={buttonVariants({ variant: 'default' })}>
                返回可用页面
              </Link>
            ) : (
              <Button onClick={refresh}>刷新权限</Button>
            )
          }
          secondaryAction={
            <>
              {home && (
                <Button variant="outline" onClick={refresh}>
                  刷新权限
                </Button>
              )}
              <Button variant="outline" onClick={onLogout}>
                退出登录
              </Button>
            </>
          }
        />
      </PageBody>
    </Page>
  );
}

export function AppShell() {
  const me = useQuery(meQuery);
  const unread = useUnreadNotificationCount(me.data?.authenticated === true);
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const matchedRoute = useRouterState({ select: (s) => s.matches.at(-1)?.routeId });
  const locationHref = useRouterState({ select: (s) => s.location.href });
  const meta = matchedRoute ? A.ROUTE_META[matchedRoute] : undefined;
  const pageTitle = meta?.label ?? '页面不存在';
  const baseTitle = `${pageTitle} · PACE`;
  const isDetailRoute = Boolean(meta && matchedRoute !== '/_shell/$' && matchedRoute?.includes('$'));
  const [user, home] = [A.authenticated(me.data), A.homePath(me.data)];
  const byPerm = <T extends A.MenuItem>(list: readonly T[]) => list.filter((i) => A.canAny(me.data, i.permissionIds));
  const firstOps = [...A.OPERATIONS_MENU, ...A.PLATFORM_MENU].find((i) => A.canAny(me.data, i.permissionIds));
  const [isOps, isPersonal] = [Boolean(meta && isOpsTo(meta.to)), meta?.personal === true];
  const personalGroups = A.PERSONAL_NAV_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter((i) => !i.permissionIds.length || A.canAny(me.data, i.permissionIds)),
  })).filter((g) => g.items.length > 0);
  const resTarget = user ? (A.RESOURCE_MENU.find((i) => A.canAny(user, i.permissionIds))?.to ?? null) : null;
  const buildItems: NavItem[] = byPerm(A.BUILD_MENU).map((i) =>
    i.navGroup === 'resources' && resTarget ? { ...i, to: resTarget } : i,
  );
  const navGroups: { label: string; items: readonly NavItem[] }[] = (
    isPersonal
      ? personalGroups
      : isOps
        ? [
            { label: '运维', items: byPerm(A.OPERATIONS_MENU) },
            { label: '平台', items: byPerm(A.PLATFORM_MENU) },
          ]
        : [
            { label: '工作', items: byPerm(A.WORK_MENU) },
            { label: '构建', items: buildItems },
          ]
  ).filter((g) => g.items.length > 0);
  const bottomEntry =
    isPersonal || isOps
      ? home !== null && (isPersonal || !isOpsTo(home))
        ? { to: home, label: '返回工作区', icon: L.ArrowLeft }
        : null
      : firstOps
        ? { to: firstOps.to, label: '运维', icon: L.Wrench }
        : null;
  const allowed = meta !== undefined && (!meta.permissionIds.length || A.canAny(me.data, meta.permissionIds));
  const [sidebarMode, setSidebarMode] = useState<'expanded' | 'rail'>(() =>
    readStorage(COLLAPSE_KEY) === 'rail' ? 'rail' : 'expanded',
  );
  const [previewing, setPreviewing] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [palette, shortcutsDlg] = [useLazyOpen(), useLazyOpen()];
  const [shortcutItems, setShortcutItems] = useState<ReturnType<typeof shortcuts.list>>([]);
  const searchHint = useShortcutHint('mod+k');
  const pointerInSidebar = useRef(false);
  const restoreToggleFocus = useRef(false);
  const sidebarLogo = useRef<HTMLButtonElement>(null);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const navigationTrigger = useRef<HTMLButtonElement>(null);
  const preview = sidebarMode === 'rail' && previewing;

  const logout = async () => {
    await logoutAccount();
    await navigate({ to: '/login' });
  };

  useEffect(() => {
    if (me.data && !me.data.authenticated && !/^\/login(?:[?#]|$)/.test(locationHref))
      void navigate({ to: '/login', search: { returnTo: locationHref }, replace: true });
  }, [me.data, navigate, locationHref]);

  const titleStateRef = useRef<{ base: string; detail: boolean; owner: symbol | null; override: string | null }>({
    base: baseTitle,
    detail: isDetailRoute,
    owner: null,
    override: null,
  });
  titleStateRef.current.base = baseTitle;
  titleStateRef.current.detail = isDetailRoute;

  useEffect(() => {
    const st = titleStateRef.current;
    st.owner = null;
    st.override = null;
    if (document.title !== baseTitle) document.title = baseTitle;
  }, [baseTitle, isDetailRoute, pathname]);

  const titleApi = useMemo<DocumentTitleApi>(
    () => ({
      active: isDetailRoute,
      setTitle: (owner, title) => {
        const st = titleStateRef.current;
        if (title === null) {
          if (st.owner !== owner) return;
          st.owner = null;
          st.override = null;
        } else {
          st.owner = owner;
          st.override = title;
        }
        const next = st.detail && st.override ? `${st.override} · PACE` : st.base;
        if (document.title !== next) document.title = next;
      },
    }),
    [isDetailRoute],
  );

  const prevPathname = useRef<string | null>(null);
  const [routeAnnouncement, setRouteAnnouncement] = useState('');

  useEffect(() => {
    if (prevPathname.current !== null && prevPathname.current !== pathname) {
      setRouteAnnouncement(`已切换到${pageTitle}`);
    }
    prevPathname.current = pathname;
  }, [pathname, pageTitle]);

  useEffect(() => {
    const main = document.getElementById('main-content');
    if (!main) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== main && main.contains(active)) return;
    main.focus();
  }, [pathname]);
  useEffect(() => {
    if (sidebarMode !== 'rail' && restoreToggleFocus.current) {
      restoreToggleFocus.current = false;
      sidebarToggle.current?.focus();
    }
  }, [sidebarMode]);

  useShortcut(user ? 'mod+k' : null, palette.show, { description: '打开命令面板' });
  useShortcut(user ? 'shift+?' : null, () => (setShortcutItems(shortcuts.list()), shortcutsDlg.show()), {
    description: '键盘快捷键',
  });
  useShortcut(preview && !mobileOpen && !accountOpen ? 'escape' : null, () => {
    if (document.activeElement === sidebarLogo.current) sidebarToggle.current?.focus();
    setPreviewing(false);
  });

  if (me.isPending) {
    const skSide =
      sidebarMode === 'rail'
        ? 'w-(--sidebar-collapsed) p-(--sidebar-pad-collapsed)'
        : 'w-(--sidebar-width) p-(--sidebar-pad)';
    return (
      <div className="flex min-h-screen bg-canvas" aria-busy="true" role="status" aria-label="加载中">
        <PageHeader title={pageTitle} className="sr-only" />
        <div className={cn('hidden shrink-0 bg-sidebar lg:block', skSide)}>
          <Skeleton className="mb-3 h-8 w-full" />
          <div className="flex flex-col gap-2">
            {[0, 1, 2].map((n) => (
              <Skeleton key={n} className="h-8 w-full" />
            ))}
          </div>
        </div>
        <div className="flex flex-1 flex-col gap-4 bg-surface px-6 pb-6">
          <Skeleton className="h-6 w-40" />
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      </div>
    );
  }
  if (me.isError || !me.data?.authenticated) {
    return (
      <div className={CLS.errGate}>
        <PageHeader title={pageTitle} className="sr-only" />
        {me.isError ? (
          <>
            <span>无法验证登录状态</span>
            <Button variant="outline" size="sm" onClick={() => void me.refetch()}>
              重试
            </Button>
          </>
        ) : (
          '正在跳转登录…'
        )}
      </div>
    );
  }
  if (!user) return null;

  const avatarTone = pickAvatarTone(user.user.username);
  const initial = (Array.from(user.user.name.trim())[0] ?? Array.from(user.user.username)[0] ?? '').toUpperCase();
  const [displayName, roleNames, unreadCount] = [
    user.user.name || user.user.username,
    user.roles.map((r) => r.name).join('、'),
    unread.data?.unreadCount ?? 0,
  ];
  const [notifLabel, badge] = [
    unreadCount > 0 ? `通知（${unreadCount} 条未读）` : '通知',
    unreadCount > 99 ? '99+' : unreadCount,
  ];

  const toggleSidebar = () => {
    const mode = sidebarMode === 'expanded' ? 'rail' : 'expanded';
    restoreToggleFocus.current = mode !== 'rail' && document.activeElement === sidebarToggle.current;
    setPreviewing(false);
    setSidebarMode(mode);
    writeStorage(COLLAPSE_KEY, mode);
  };

  const renderAvatar = (cls: string, decorative?: boolean) => (
    <span
      aria-hidden={decorative}
      className={cn('flex shrink-0 items-center justify-center rounded-full font-medium text-surface', cls, avatarTone)}
    >
      {initial}
    </span>
  );

  const renderSidebar = (drawer: boolean) => {
    const [iconOnly, rail] = [!drawer && sidebarMode === 'rail' && !preview, !drawer && sidebarMode === 'rail'];
    const onNav = () => (drawer ? setMobileOpen(false) : setPreviewing(false));
    const avatar = renderAvatar(iconOnly ? 'size-8 text-2xs' : 'size-5 text-2xs');
    const label = !iconOnly && (
      <span className="min-w-0 flex-1 truncate text-left">
        <span className="text-fg">{displayName}</span>
        <span className="text-muted-foreground"> · {roleNames || user.user.username}</span>
      </span>
    );
    const asideCls = cn(
      'flex h-full flex-col overflow-hidden bg-sidebar',
      drawer
        ? 'w-full'
        : cn(
            'absolute inset-y-0 left-0 border-r border-line transition-[width]',
            SIDEBAR_EASE,
            iconOnly ? 'w-(--sidebar-collapsed)' : 'w-(--sidebar-width)',
          ),
      !drawer && preview && 'shadow-overlay',
    );
    const innerCls = cn(
      'flex h-full min-h-0 flex-col',
      drawer
        ? 'px-3 py-4'
        : cn('transition-[padding]', SIDEBAR_EASE, iconOnly ? 'p-(--sidebar-pad-collapsed)' : 'p-(--sidebar-pad)'),
    );
    const railEvents = drawer
      ? {}
      : {
          onPointerEnter: () => ((pointerInSidebar.current = true), rail && setPreviewing(true)),
          onPointerLeave: (e: React.PointerEvent<HTMLDivElement>) => (
            (pointerInSidebar.current = false),
            !e.currentTarget.contains(document.activeElement) && setPreviewing(false)
          ),
          ...(rail
            ? {
                onFocus: (e: React.FocusEvent<HTMLDivElement>) =>
                  e.currentTarget.contains(e.target) &&
                  !e.currentTarget.contains(e.relatedTarget) &&
                  setPreviewing(true),
                onBlur: (e: React.FocusEvent<HTMLDivElement>) =>
                  !pointerInSidebar.current && !e.currentTarget.contains(e.relatedTarget) && setPreviewing(false),
              }
            : {}),
        };
    const notifLink = (
      <Link
        to="/notifications"
        aria-label={notifLabel}
        aria-current={meta?.notifications ? 'page' : undefined}
        onClick={onNav}
        className={navCls(iconOnly, meta?.notifications)}
      >
        <L.Bell aria-hidden="true" className="shrink-0" />
        {!iconOnly && <span className="truncate">通知</span>}
        {unreadCount > 0 && (
          <span
            aria-hidden="true"
            className={cn(
              CLS.badge,
              iconOnly ? 'absolute -top-0.5 -right-0.5 h-4 min-w-4 px-1' : 'ml-auto h-5 min-w-5 px-1.5',
            )}
          >
            {badge}
          </span>
        )}
      </Link>
    );
    return (
      <aside className={asideCls}>
        <div className={innerCls} {...railEvents}>
          {drawer ? (
            <Link to="/" aria-label="返回首页" onClick={onNav} className="flex h-8 items-center rounded-icon">
              <Brand className="h-8 self-center" />
            </Link>
          ) : (
            <div className="flex h-8 shrink-0 items-center gap-2">
              <PlainBtn
                bRef={sidebarToggle}
                label={sidebarMode === 'expanded' ? '收起为窄边' : '展开侧栏'}
                expanded={!iconOnly}
                onClick={toggleSidebar}
                className="shrink-0"
              >
                <span className={CLS.toggleIcon}>
                  <L.PanelLeftClose className="size-4" />
                </span>
              </PlainBtn>
              {!iconOnly && (
                <PlainBtn
                  bRef={sidebarLogo}
                  label="切换 PACE Logo"
                  onClick={animateBrand}
                  className="h-8 min-w-0 flex-1 justify-start"
                >
                  <Brand className="h-8 self-center" />
                </PlainBtn>
              )}
            </div>
          )}
          <div className={cn('mt-3', iconOnly && CLS.railSearch)}>
            <Button
              variant="nav"
              size="nav"
              aria-label={`搜索（${searchHint.text}）`}
              aria-keyshortcuts={searchHint.ariaKeyshortcuts}
              onClick={palette.show}
              className="w-full"
            >
              <span className="flex w-full min-w-0 items-center gap-2.5">
                <L.Search aria-hidden="true" className="shrink-0" />
                <span className="truncate">搜索…</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{searchHint.text}</span>
              </span>
            </Button>
          </div>
          <nav aria-label="主导航" className={cn(CLS.nav, iconOnly && '[scrollbar-width:none]')}>
            {navGroups.map((g) => (
              <div key={g.label} className="mt-0.5">
                <div className={cn(CLS.grpLbl, iconOnly && 'invisible')}>{g.label}</div>
                <div className="flex flex-col gap-0.5">
                  {g.items.map((item) => (
                    <SidebarLink key={item.to} {...item} iconOnly={iconOnly} onNavigate={onNav} />
                  ))}
                </div>
              </div>
            ))}
          </nav>
          <div className="flex flex-col gap-1 pt-4">
            {bottomEntry && <SidebarLink {...bottomEntry} iconOnly={iconOnly} onNavigate={onNav} />}
            <RailTip disabled={!iconOnly} label={notifLabel} render={notifLink} />
            {isPersonal && (
              <PlainBtn
                label="退出登录"
                onClick={() => void logout()}
                className={iconOnly ? 'self-start' : 'w-full justify-start'}
              >
                <span
                  className={cn(
                    navCls(iconOnly),
                    !iconOnly && 'w-full',
                    'font-normal group-hover/button:bg-sidebar-hover',
                  )}
                >
                  <L.LogOut aria-hidden="true" />
                  {!iconOnly && <span>退出登录</span>}
                </span>
              </PlainBtn>
            )}
            <div className={cn(CLS.footDiv, iconOnly && 'flex-col items-start')}>
              {isPersonal ? (
                <Link
                  to="/personal/profile"
                  aria-label="个人资料"
                  aria-current={meta?.accountProfile ? 'page' : undefined}
                  onClick={onNav}
                  className={cn(
                    'flex items-center text-sm text-fg hover:bg-sidebar-hover',
                    iconOnly ? 'size-8 justify-center rounded-full p-0' : CLS.profExp,
                  )}
                >
                  {avatar}
                  {label}
                </Link>
              ) : (
                <Pop.Popover open={accountOpen} onOpenChange={setAccountOpen}>
                  <Pop.PopoverTrigger
                    render={
                      <PlainBtn
                        label="账户菜单"
                        current={meta?.accountProfile ? 'page' : undefined}
                        className={iconOnly ? undefined : 'min-w-0 flex-1 justify-start'}
                      >
                        <span
                          className={cn(CLS.acctBtn, iconOnly ? 'size-8 justify-center rounded-full p-0' : CLS.acctExp)}
                        >
                          {avatar}
                          {label}
                          {!iconOnly && <L.ChevronDown className="size-3 shrink-0 text-muted-foreground" />}
                        </span>
                      </PlainBtn>
                    }
                  />
                  <Pop.PopoverContent
                    side="top"
                    align="start"
                    sideOffset={8}
                    padding="none"
                    gap="none"
                    className="w-72"
                  >
                    <div className="flex min-w-0 items-center gap-3 p-3">
                      {renderAvatar('size-9 text-sm', true)}
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <p className="min-w-0 truncate text-sm font-medium text-fg">{displayName}</p>
                        <p className="min-w-0 truncate text-xs text-muted-foreground">
                          @{user.user.username} · {roleNames || '无角色'}
                        </p>
                      </div>
                    </div>
                    <Separator />
                    <div className="flex flex-col gap-0.5 p-2">
                      {personalGroups.map((g) => (
                        <div key={g.label} className="flex flex-col gap-0.5">
                          <div className="px-3 pb-1 pt-1.5 text-xs text-muted-foreground">{g.label}</div>
                          {g.items.map((item) => (
                            <Link
                              key={item.to}
                              to={item.to}
                              onClick={() => (setAccountOpen(false), onNav())}
                              className={CLS.popLink}
                            >
                              <item.icon aria-hidden="true" className="shrink-0 text-muted-foreground" />
                              <span className="min-w-0 truncate">{item.label}</span>
                            </Link>
                          ))}
                        </div>
                      ))}
                    </div>
                    <Separator />
                    <div className="p-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="none"
                        onClick={() => (setAccountOpen(false), void logout())}
                        className="w-full justify-start"
                      >
                        <span className={CLS.popLogout}>
                          <L.LogOut aria-hidden="true" className="shrink-0" />
                          退出登录
                        </span>
                      </Button>
                    </div>
                  </Pop.PopoverContent>
                </Pop.Popover>
              )}
            </div>
          </div>
        </div>
      </aside>
    );
  };

  const denied = (!meta?.selfService && home === null) || !allowed;
  const content = denied ? (
    <AccessDenied home={home} noPermissions={home === null} onLogout={() => void logout()} />
  ) : (
    <Outlet />
  );
  const railSlotCls = cn(
    'relative z-20 hidden shrink-0 transition-[width] lg:block',
    SIDEBAR_EASE,
    sidebarMode === 'expanded' ? 'w-(--sidebar-width)' : 'w-(--sidebar-collapsed)',
  );

  return (
    <div className="flex h-dvh bg-canvas text-fg">
      <a href="#main-content" className="skip-link">
        跳到主要内容
      </a>
      <div aria-live="polite" aria-atomic="true" role="status" className="sr-only">
        {routeAnnouncement}
      </div>
      <div className={railSlotCls}>{renderSidebar(false)}</div>
      <Sh.Sheet side="left" open={mobileOpen} onOpenChange={setMobileOpen}>
        <Sh.SheetContent
          finalFocus={() => navigationTrigger.current}
          showCloseButton={false}
          aria-describedby={undefined}
          className={CLS.sheet}
        >
          <Sh.SheetTitle className="sr-only">导航</Sh.SheetTitle>
          <Sh.SheetClose
            render={
              <Button
                variant="nav"
                size="icon-sm"
                aria-label="关闭导航"
                className="absolute right-3 top-6 z-10 justify-center"
              >
                <L.X className="size-3 text-muted-foreground" />
              </Button>
            }
          />
          {renderSidebar(true)}
        </Sh.SheetContent>
      </Sh.Sheet>
      <div className="relative isolate flex min-w-0 flex-1 flex-col overflow-hidden bg-surface">
        <header className="flex h-11 shrink-0 items-center gap-3 px-3 lg:hidden">
          <Button
            variant="ghost"
            size="icon"
            ref={navigationTrigger}
            aria-label="打开导航"
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen(true)}
            className="-ml-1"
          >
            <L.Menu aria-hidden="true" />
          </Button>
        </header>
        <main id="main-content" tabIndex={-1} className="min-h-0 flex-1 overflow-hidden">
          <DocumentTitleContext.Provider value={titleApi}>
            {meta?.immersive ? (
              <div className={cn('h-full', denied && 'p-6')}>{content}</div>
            ) : (
              <div className="h-full min-h-0 w-full px-6 pb-6">
                <div className="h-full min-h-0 w-full min-w-0">{content}</div>
              </div>
            )}
          </DocumentTitleContext.Provider>
        </main>
      </div>
      {palette.mounted && (
        <Suspense fallback={null}>
          <LazyCommandPalette me={me.data} open={palette.open} onOpenChange={palette.setOpen} />
        </Suspense>
      )}
      {shortcutsDlg.mounted && (
        <Suspense fallback={null}>
          <LazyKeyboardShortcutsDialog
            open={shortcutsDlg.open}
            onOpenChange={shortcutsDlg.setOpen}
            items={shortcutItems}
          />
        </Suspense>
      )}
    </div>
  );
}
