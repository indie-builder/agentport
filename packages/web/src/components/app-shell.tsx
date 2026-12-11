import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { shortcuts, useShortcut, useShortcutHint } from '@ui-sdk/react/shortcuts';
import { ArrowLeft, Bell, ChevronDown, LogOut, Menu, PanelLeftClose, Search, Wrench, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';

import {
  authenticated,
  BUILD_MENU,
  canAny,
  homePath,
  type MenuItem,
  OPERATIONS_MENU,
  PERSONAL_NAV_GROUPS,
  PLATFORM_MENU,
  RESOURCE_MENU,
  ROUTE_META,
  WORK_MENU,
} from '../lib/access.js';
import { cn } from '../lib/cn.js';
import { logoutAccount, meQuery, useUnreadNotificationCount } from '../lib/queries.js';
import { readStorage, writeStorage } from '../lib/storage.js';
import { animateBrand, Brand } from './brand.js';
import { Page, PageBody, PageHeader, PageTopbar } from './page.js';
import { EmptyState } from './states.js';
import { Button, buttonVariants } from './ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.js';
import { Separator } from './ui/separator.js';
import { Sheet, SheetClose, SheetContent, SheetTitle } from './ui/sheet.js';
import { Skeleton } from './ui/skeleton.js';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.js';

type NavItem = MenuItem & { navGroup?: 'resources' };
const opsTargets = new Set(OPERATIONS_MENU.map((i) => i.to));
const resTargets = new Set<string>(RESOURCE_MENU.map((i) => i.to));
const COLLAPSE_KEY = 'agentport:nav-collapsed';
const AVATAR_TONES = [
  'bg-avatar-1',
  'bg-avatar-2',
  'bg-avatar-3',
  'bg-avatar-4',
  'bg-avatar-5',
  'bg-avatar-6',
] as const;

const LazyCommandPalette = lazy(() => import('./command-palette.js').then((m) => ({ default: m.CommandPalette })));
const LazyKeyboardShortcutsDialog = lazy(() =>
  import('./keyboard-shortcuts-dialog.js').then((m) => ({ default: m.KeyboardShortcutsDialog })),
);

function pickAvatarTone(seed: string): string {
  let n = 0;
  for (const ch of seed) n = (n + (ch.codePointAt(0) ?? 0)) % 9973;
  return AVATAR_TONES[n % AVATAR_TONES.length] ?? AVATAR_TONES[0];
}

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
  icon: MenuItem['icon'];
  iconOnly: boolean;
  navGroup?: 'resources' | undefined;
  onNavigate?: (() => void) | undefined;
}) {
  const activeRoute = useRouterState({ select: (s) => s.matches.at(-1)?.routeId });
  const activeNav = ROUTE_META[activeRoute ?? '']?.to;
  const active = navGroup === 'resources' ? activeNav !== undefined && resTargets.has(activeNav) : activeNav === to;
  return (
    <Tooltip disabled={!iconOnly} delay={400}>
      <TooltipTrigger
        render={
          <Link
            to={to}
            onClick={onNavigate}
            aria-label={label}
            aria-current={active ? 'page' : undefined}
            activeOptions={{ exact: true, includeSearch: false }}
            className={cn(
              'relative flex h-8 items-center text-sm transition-colors duration-150 ease-out-soft',
              iconOnly ? 'w-8 justify-center rounded-tag' : 'gap-2.5 rounded-item px-2',
              active ? 'bg-sidebar-selected text-selected-foreground' : 'text-fg hover:bg-sidebar-hover',
            )}
          >
            <span className="flex size-4 shrink-0 items-center justify-center">
              <Icon aria-hidden="true" />
            </span>
            {!iconOnly && <span className="truncate">{label}</span>}
          </Link>
        }
      />
      <TooltipContent side="right" sideOffset={8}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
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
  const refresh = () => {
    void client.invalidateQueries({ queryKey: meQuery.queryKey });
  };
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
  const meta = matchedRoute ? ROUTE_META[matchedRoute] : undefined;
  const pageTitle = meta?.label ?? '页面不存在';
  const baseTitle = `${pageTitle} · PACE`;
  const isDetailRoute = Boolean(meta && matchedRoute !== '/_shell/$' && matchedRoute?.includes('$'));
  const user = authenticated(me.data);
  const home = homePath(me.data);
  const byPerm = <T extends MenuItem>(list: readonly T[]) => list.filter((i) => canAny(me.data, i.permissionIds));
  const firstOps = [...OPERATIONS_MENU, ...PLATFORM_MENU].find((i) => canAny(me.data, i.permissionIds));
  const isOps = Boolean(meta && (opsTargets.has(meta.to) || PLATFORM_MENU.some((i) => i.to === meta.to)));
  const isPersonal = meta?.personal === true;
  const visiblePersonalGroups = PERSONAL_NAV_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter((i) => i.permissionIds.length === 0 || canAny(me.data, i.permissionIds)),
  })).filter((g) => g.items.length > 0);
  const resTarget = user ? (RESOURCE_MENU.find((i) => canAny(user, i.permissionIds))?.to ?? null) : null;
  const buildItems: NavItem[] = byPerm(BUILD_MENU).map((i) =>
    i.navGroup === 'resources' && resTarget ? { ...i, to: resTarget } : i,
  );
  const navGroups: { label: string; items: readonly NavItem[] }[] = (
    isPersonal
      ? visiblePersonalGroups
      : isOps
        ? [
            { label: '运维', items: byPerm(OPERATIONS_MENU) },
            { label: '平台', items: byPerm(PLATFORM_MENU) },
          ]
        : [
            { label: '工作', items: byPerm(WORK_MENU) },
            { label: '构建', items: buildItems },
          ]
  ).filter((g) => g.items.length > 0);
  const bottomEntry = isPersonal
    ? home !== null
      ? { to: home, label: '返回工作区', icon: ArrowLeft }
      : null
    : isOps
      ? home !== null && !opsTargets.has(home) && !PLATFORM_MENU.some((i) => i.to === home)
        ? { to: home, label: '返回工作区', icon: ArrowLeft }
        : null
      : firstOps
        ? { to: firstOps.to, label: '运维', icon: Wrench }
        : null;
  const allowed = meta !== undefined && (meta.permissionIds.length === 0 || canAny(me.data, meta.permissionIds));
  const [sidebarMode, setSidebarMode] = useState<'expanded' | 'rail'>(() =>
    readStorage(COLLAPSE_KEY) === 'rail' ? 'rail' : 'expanded',
  );
  const [previewing, setPreviewing] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteMounted, setPaletteMounted] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutsMounted, setShortcutsMounted] = useState(false);
  const [shortcutItems, setShortcutItems] = useState<ReturnType<typeof shortcuts.list>>([]);
  const searchHint = useShortcutHint('mod+k');
  const pointerInSidebar = useRef(false);
  const sidebarLogo = useRef<HTMLButtonElement>(null);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const restoreToggleFocus = useRef(false);
  const navigationTrigger = useRef<HTMLButtonElement>(null);
  const preview = sidebarMode === 'rail' && previewing;

  const logout = async () => {
    await logoutAccount();
    await navigate({ to: '/login' });
  };

  useEffect(() => {
    if (!me.data || me.data.authenticated || /^\/login(?:[?#]|$)/.test(locationHref)) return;
    void navigate({ to: '/login', search: { returnTo: locationHref }, replace: true });
  }, [me.data, navigate, locationHref]);

  useEffect(() => {
    const apply = (h?: string) => {
      const next = h ? `${h} · PACE` : baseTitle;
      if (document.title !== next) document.title = next;
    };
    apply();
    if (!isDetailRoute) return;
    const main = document.getElementById('main-content');
    if (!main) return;
    const sync = () => apply(main.querySelector('h1')?.textContent?.trim() || undefined);
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(main, { childList: true, characterData: true, subtree: true });
    return () => obs.disconnect();
  }, [baseTitle, isDetailRoute, pathname, me.isPending]);

  useEffect(() => {
    document.getElementById('main-content')?.focus();
  }, [pathname]);

  useEffect(() => {
    if (sidebarMode === 'rail' || !restoreToggleFocus.current) return;
    restoreToggleFocus.current = false;
    sidebarToggle.current?.focus();
  }, [sidebarMode]);

  const openPalette = () => {
    setPaletteMounted(true);
    setPaletteOpen(true);
  };
  const openShortcuts = () => {
    setShortcutItems(shortcuts.list());
    setShortcutsMounted(true);
    setShortcutsOpen(true);
  };

  useShortcut(user ? 'mod+k' : null, openPalette, { description: '打开命令面板' });
  useShortcut(user ? 'shift+?' : null, openShortcuts, { description: '键盘快捷键' });
  useShortcut(preview && !mobileOpen && !accountOpen ? 'escape' : null, () => {
    if (document.activeElement === sidebarLogo.current) sidebarToggle.current?.focus();
    setPreviewing(false);
  });

  if (me.isPending) {
    return (
      <div className="flex min-h-screen bg-canvas" aria-busy="true" role="status" aria-label="加载中">
        <PageHeader title={pageTitle} className="sr-only" />
        <div
          className={cn(
            'hidden shrink-0 bg-sidebar lg:block',
            sidebarMode === 'rail'
              ? 'w-(--sidebar-collapsed) p-(--sidebar-pad-collapsed)'
              : 'w-(--sidebar-width) p-(--sidebar-pad)',
          )}
        >
          <Skeleton className="mb-3 h-8 w-full" />
          <div className="flex flex-col gap-2">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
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
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-canvas text-sm text-muted-foreground">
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
  const toggleSidebar = () => {
    const mode = sidebarMode === 'expanded' ? 'rail' : 'expanded';
    restoreToggleFocus.current = mode !== 'rail' && document.activeElement === sidebarToggle.current;
    setPreviewing(false);
    setSidebarMode(mode);
    writeStorage(COLLAPSE_KEY, mode);
  };

  const sidebar = (drawer: boolean) => {
    const iconOnly = !drawer && sidebarMode === 'rail' && !preview;
    const interactiveRail = !drawer && sidebarMode === 'rail';
    const initial = (Array.from(user.user.name.trim())[0] ?? Array.from(user.user.username)[0] ?? '').toUpperCase();
    const displayName = user.user.name || user.user.username;
    const roleNames = user.roles.map((r) => r.name).join('、');
    const unreadCount = unread.data?.unreadCount ?? 0;
    const notifLabel = unreadCount > 0 ? `通知（${unreadCount} 条未读）` : '通知';
    const badge = unreadCount > 99 ? '99+' : unreadCount;
    const avatar = (
      <span
        className={cn(
          'flex shrink-0 items-center justify-center rounded-full text-2xs font-medium text-surface',
          iconOnly ? 'size-8' : 'size-5',
          avatarTone,
        )}
      >
        {initial}
      </span>
    );
    const label = !iconOnly && (
      <span className="min-w-0 flex-1 truncate text-left">
        <span className="text-fg">{displayName}</span>
        <span className="text-muted-foreground"> · {roleNames || user.user.username}</span>
      </span>
    );
    const onNav = () => (drawer ? setMobileOpen(false) : setPreviewing(false));
    return (
      <aside
        className={cn(
          'flex h-full flex-col overflow-hidden bg-sidebar',
          drawer
            ? 'w-full'
            : cn(
                'absolute inset-y-0 left-0 border-r border-line transition-[width] duration-[160ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
                iconOnly ? 'w-(--sidebar-collapsed)' : 'w-(--sidebar-width)',
              ),
          !drawer && preview && 'shadow-overlay',
        )}
      >
        <div
          className={cn(
            'flex h-full min-h-0 flex-col',
            drawer
              ? 'px-3 py-4'
              : cn(
                  'transition-[padding] duration-[160ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
                  iconOnly ? 'p-(--sidebar-pad-collapsed)' : 'p-(--sidebar-pad)',
                ),
          )}
          onPointerEnter={
            drawer
              ? undefined
              : () => {
                  pointerInSidebar.current = true;
                  if (interactiveRail) setPreviewing(true);
                }
          }
          onPointerLeave={
            drawer
              ? undefined
              : (e) => {
                  pointerInSidebar.current = false;
                  if (!e.currentTarget.contains(document.activeElement)) setPreviewing(false);
                }
          }
          onFocus={
            interactiveRail
              ? (e) => {
                  if (e.currentTarget.contains(e.target) && !e.currentTarget.contains(e.relatedTarget))
                    setPreviewing(true);
                }
              : undefined
          }
          onBlur={
            interactiveRail
              ? (e) => {
                  if (!pointerInSidebar.current && !e.currentTarget.contains(e.relatedTarget)) setPreviewing(false);
                }
              : undefined
          }
        >
          {drawer ? (
            <Link to="/" aria-label="返回首页" onClick={onNav} className="flex h-8 items-center rounded-icon">
              <Brand className="h-8 self-center" />
            </Link>
          ) : (
            <div className="flex h-8 shrink-0 items-center gap-2">
              <Button
                ref={sidebarToggle}
                type="button"
                variant="plain"
                size="none"
                aria-label={sidebarMode === 'expanded' ? '收起为窄边' : '展开侧栏'}
                aria-expanded={!iconOnly}
                onClick={toggleSidebar}
                className="shrink-0"
              >
                <span className="inline-flex size-8 items-center justify-center rounded-lg text-fg transition-colors group-hover/button:bg-sidebar-hover">
                  <PanelLeftClose className="size-4" />
                </span>
              </Button>
              {!iconOnly && (
                <Button
                  ref={sidebarLogo}
                  type="button"
                  variant="plain"
                  size="none"
                  aria-label="切换 PACE Logo"
                  onClick={animateBrand}
                  className="h-8 min-w-0 flex-1 justify-start"
                >
                  <Brand className="h-8 self-center" />
                </Button>
              )}
            </div>
          )}
          <div
            className={cn(
              'mt-3',
              iconOnly &&
                '[&>button]:size-8 [&>button]:justify-center [&>button]:rounded-tag [&>button]:p-0 [&>button>span]:hidden',
            )}
          >
            <Button
              variant="nav"
              size="nav"
              aria-label={`搜索（${searchHint.text}）`}
              aria-keyshortcuts={searchHint.ariaKeyshortcuts}
              onClick={openPalette}
              className="w-full"
            >
              <span className="flex w-full min-w-0 items-center gap-2.5">
                <Search aria-hidden="true" className="shrink-0" />
                <span className="truncate">搜索…</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{searchHint.text}</span>
              </span>
            </Button>
          </div>
          <nav
            aria-label="主导航"
            className={cn(
              '-mx-2 mt-4 flex-1 overflow-y-auto overflow-x-hidden px-2 pb-2',
              iconOnly && '[scrollbar-width:none]',
            )}
          >
            {navGroups.map((g) => (
              <div key={g.label} className="mt-0.5">
                <div
                  className={cn(
                    'whitespace-nowrap px-2 pb-1.5 pt-4 text-sm font-medium text-muted-foreground',
                    iconOnly && 'invisible',
                  )}
                >
                  {g.label}
                </div>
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
            <Tooltip disabled={!iconOnly} delay={400}>
              <TooltipTrigger
                render={
                  <Link
                    to="/notifications"
                    aria-label={notifLabel}
                    aria-current={meta?.notifications ? 'page' : undefined}
                    onClick={onNav}
                    className={cn(
                      'flex h-8 items-center text-sm transition-colors duration-150 ease-out-soft',
                      iconOnly ? 'relative w-8 justify-center rounded-tag p-0' : 'gap-2.5 rounded-item px-2',
                      meta?.notifications
                        ? 'bg-sidebar-selected text-selected-foreground'
                        : 'text-fg hover:bg-sidebar-hover',
                    )}
                  >
                    <Bell aria-hidden="true" className="shrink-0" />
                    {!iconOnly && <span className="truncate">通知</span>}
                    {unreadCount > 0 && (
                      <span
                        aria-hidden="true"
                        className={cn(
                          'flex items-center justify-center rounded-full bg-fg text-xs font-medium leading-none text-surface tabular-nums',
                          iconOnly ? 'absolute -top-0.5 -right-0.5 h-4 min-w-4 px-1' : 'ml-auto h-5 min-w-5 px-1.5',
                        )}
                      >
                        {badge}
                      </span>
                    )}
                  </Link>
                }
              />
              <TooltipContent side="right" sideOffset={8}>
                {notifLabel}
              </TooltipContent>
            </Tooltip>
            {isPersonal && (
              <Button
                type="button"
                variant="plain"
                size="none"
                aria-label="退出登录"
                onClick={() => void logout()}
                className={iconOnly ? 'self-start' : 'w-full justify-start'}
              >
                <span
                  className={cn(
                    'flex h-8 items-center text-sm font-normal text-fg transition-colors duration-150 ease-out-soft group-hover/button:bg-sidebar-hover',
                    iconOnly ? 'w-8 justify-center rounded-tag p-0' : 'w-full gap-2.5 rounded-item px-2',
                  )}
                >
                  <LogOut aria-hidden="true" />
                  {!iconOnly && <span>退出登录</span>}
                </span>
              </Button>
            )}
            <div
              className={cn(
                '-mx-2 mt-1 flex items-center gap-1 border-t border-line px-2 pt-2',
                iconOnly && 'flex-col items-start',
              )}
            >
              {isPersonal ? (
                <Link
                  to="/personal/profile"
                  aria-label="个人资料"
                  aria-current={meta?.accountProfile ? 'page' : undefined}
                  onClick={onNav}
                  className={cn(
                    'flex items-center text-sm text-fg hover:bg-sidebar-hover',
                    iconOnly
                      ? 'size-8 justify-center rounded-full p-0'
                      : 'h-8 min-w-0 flex-1 justify-start gap-2 rounded-item border-0 pl-1.5 pr-2',
                  )}
                >
                  {avatar}
                  {label}
                </Link>
              ) : (
                <Popover open={accountOpen} onOpenChange={setAccountOpen}>
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        variant="plain"
                        size="none"
                        aria-label="账户菜单"
                        aria-current={meta?.accountProfile ? 'page' : undefined}
                        className={iconOnly ? undefined : 'min-w-0 flex-1 justify-start'}
                      >
                        <span
                          className={cn(
                            'inline-flex h-8 items-center text-sm font-normal text-fg transition-colors group-hover/button:bg-sidebar-hover group-aria-expanded/button:bg-sidebar-hover',
                            iconOnly
                              ? 'size-8 justify-center rounded-full p-0'
                              : 'w-full min-w-0 justify-start gap-2 rounded-lg pl-1.5 pr-2',
                          )}
                        >
                          {avatar}
                          {label}
                          {!iconOnly && <ChevronDown className="size-3 shrink-0 text-muted-foreground" />}
                        </span>
                      </Button>
                    }
                  />
                  <PopoverContent side="top" align="start" sideOffset={8} padding="none" gap="none" className="w-72">
                    <div className="flex min-w-0 items-center gap-3 p-3">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'flex size-9 shrink-0 items-center justify-center rounded-full text-sm font-medium text-surface',
                          avatarTone,
                        )}
                      >
                        {initial}
                      </span>
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <p className="min-w-0 truncate text-sm font-medium text-fg">{displayName}</p>
                        <p className="min-w-0 truncate text-xs text-muted-foreground">
                          @{user.user.username} · {roleNames || '无角色'}
                        </p>
                      </div>
                    </div>
                    <Separator />
                    <div className="flex flex-col gap-0.5 p-2">
                      {visiblePersonalGroups.map((g) => (
                        <div key={g.label} className="flex flex-col gap-0.5">
                          <div className="px-3 pb-1 pt-1.5 text-xs text-muted-foreground">{g.label}</div>
                          {g.items.map((item) => (
                            <Link
                              key={item.to}
                              to={item.to}
                              onClick={() => {
                                setAccountOpen(false);
                                onNav();
                              }}
                              className="flex h-9 items-center gap-2.5 rounded-item px-3 text-sm text-fg transition-colors duration-150 ease-out-soft hover:bg-hover"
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
                        onClick={() => {
                          setAccountOpen(false);
                          void logout();
                        }}
                        className="w-full justify-start"
                      >
                        <span className="inline-flex h-9 w-full items-center justify-start gap-2.5 px-3 text-sm font-medium text-danger transition-colors group-hover/button:text-danger">
                          <LogOut aria-hidden="true" className="shrink-0" />
                          退出登录
                        </span>
                      </Button>
                    </div>
                  </PopoverContent>
                </Popover>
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

  return (
    <div className="flex h-dvh bg-canvas text-fg">
      <a href="#main-content" className="skip-link">
        跳到主要内容
      </a>
      <div
        className={cn(
          'relative z-20 hidden shrink-0 transition-[width] duration-[160ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none lg:block',
          sidebarMode === 'expanded' ? 'w-(--sidebar-width)' : 'w-(--sidebar-collapsed)',
        )}
      >
        {sidebar(false)}
      </div>
      <Sheet side="left" open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent
          finalFocus={() => navigationTrigger.current}
          showCloseButton={false}
          aria-describedby={undefined}
          className="w-73.5! max-w-none! gap-0 p-0 sm:max-w-none! lg:hidden"
        >
          <SheetTitle className="sr-only">导航</SheetTitle>
          <SheetClose
            render={
              <Button
                variant="nav"
                size="icon-sm"
                aria-label="关闭导航"
                className="absolute right-3 top-6 z-10 justify-center"
              >
                <X className="size-3 text-muted-foreground" />
              </Button>
            }
          />
          {sidebar(true)}
        </SheetContent>
      </Sheet>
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
            <Menu aria-hidden="true" />
          </Button>
        </header>
        <main id="main-content" tabIndex={-1} className="min-h-0 flex-1 overflow-hidden">
          {meta?.immersive ? (
            <div className={cn('h-full', denied && 'p-6')}>{content}</div>
          ) : (
            <div className="h-full min-h-0 w-full px-6 pb-6">
              <div className="h-full min-h-0 w-full min-w-0">{content}</div>
            </div>
          )}
        </main>
      </div>
      {paletteMounted && (
        <Suspense fallback={null}>
          <LazyCommandPalette me={me.data} open={paletteOpen} onOpenChange={setPaletteOpen} />
        </Suspense>
      )}
      {shortcutsMounted && (
        <Suspense fallback={null}>
          <LazyKeyboardShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} items={shortcutItems} />
        </Suspense>
      )}
    </div>
  );
}
