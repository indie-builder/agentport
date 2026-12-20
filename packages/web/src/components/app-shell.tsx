import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { shortcuts, useShortcut, useShortcutHint } from '@ui-sdk/react/shortcuts';
import * as L from 'lucide-react';
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import * as A from '../lib/access.js';
import { cn } from '../lib/cn.js';
import { type DocumentTitleApi, DocumentTitleContext } from '../lib/document-title.js';
import { isImeComposing } from '../lib/ime.js';
import { useUnreadNotificationCount } from '../lib/queries/admin.js';
import { logoutAccount, meQuery } from '../lib/queries/session.js';
import { readStorage, writeStorage } from '../lib/storage.js';
import { useUserEventsStream } from '../lib/user-events.js';
import { AppSidebar, type NavItem, SIDEBAR_EASE } from './app-sidebar.js';
import { Page, PageBody, PageHeader, PageTopbar } from './page.js';
import { EmptyState } from './states.js';
import { Button, buttonVariants } from './ui/button.js';
import * as Sh from './ui/sheet.js';
import { Skeleton } from './ui/skeleton.js';

const opsTargets = new Set(A.OPERATIONS_MENU.map((i) => i.to));
const platTargets = new Set(A.PLATFORM_MENU.map((i) => i.to));
const isOpsTo = (to: string) => opsTargets.has(to) || platTargets.has(to);
const COLLAPSE_KEY = 'agentport:nav-collapsed';
const SHEET_CLS = 'w-(--sidebar-width)! max-w-none! gap-0 p-0 sm:max-w-none! lg:hidden';
const ERR_GATE_CLS =
  'flex min-h-screen flex-col items-center justify-center gap-3 bg-canvas text-sm text-muted-foreground';

const LazyCommandPalette = lazy(() => import('./command-palette.js').then((m) => ({ default: m.CommandPalette })));
const LazyInboxSheet = lazy(() => import('./attention-panel.js').then((m) => ({ default: m.InboxSheet })));
const LazyKeyboardShortcutsDialog = lazy(() =>
  import('./keyboard-shortcuts-dialog.js').then((m) => ({ default: m.KeyboardShortcutsDialog })),
);

const GO_CHORD_ROUTES: Readonly<Record<string, { to: string; perm?: readonly A.MenuItem['permissionIds'][number][] }>> =
  {
    c: { to: '/chat', perm: ['conversations.read'] },
    a: { to: '/agents', perm: ['agents.read'] },
    k: { to: '/knowledge', perm: ['knowledge.read'] },
    d: { to: '/data-domains', perm: ['data_domains.read'] },
    s: { to: '/schedules', perm: ['schedules.read'] },
    i: { to: '/notifications' },
  };

function useLazyOpen() {
  const [state, setState] = useState<[boolean, boolean]>([false, false]);
  return {
    open: state[0],
    mounted: state[1],
    show: () => setState([true, true]),
    setOpen: (o: boolean) => setState(([, m]) => [o, m || o]),
  };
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
  const authenticated = me.data?.authenticated === true;
  useUserEventsStream(authenticated);
  const unread = useUnreadNotificationCount(authenticated);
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
  const [palette, inbox, shortcutsDlg] = [useLazyOpen(), useLazyOpen(), useLazyOpen()];
  const goChordUntilRef = useRef(0);
  const [shortcutItems, setShortcutItems] = useState<ReturnType<typeof shortcuts.list>>([]);
  const searchHint = useShortcutHint('mod+k');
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
  useLayoutEffect(() => {
    titleStateRef.current.base = baseTitle;
    titleStateRef.current.detail = isDetailRoute;
  }, [baseTitle, isDetailRoute]);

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

  const openShortcuts = () => {
    setShortcutItems(shortcuts.list());
    shortcutsDlg.show();
  };
  useShortcut(user ? 'mod+k' : null, palette.show, { description: '打开命令面板' });
  useShortcut(user ? 'mod+shift+i' : null, () => (inbox.open ? inbox.setOpen(false) : inbox.show()), {
    description: '打开待办收件箱',
  });
  useShortcut(
    user ? 'g' : null,
    () => {
      goChordUntilRef.current = Date.now() + 1000;
    },
    { description: '快速跳转（按 G 后按 C/A/K/D/S/I）' },
  );
  useShortcut(user ? 'shift+?' : null, openShortcuts, {
    description: '键盘快捷键',
  });
  useEffect(() => {
    if (!user) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (goChordUntilRef.current < Date.now()) return;
      if (e.metaKey || e.ctrlKey || e.altKey || isImeComposing(e)) return;
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === 'g') return;
      goChordUntilRef.current = 0;
      const dest = GO_CHORD_ROUTES[key];
      if (!dest) return;
      if (dest.perm && !A.canAny(me.data, dest.perm)) return;
      e.preventDefault();
      void navigate({ href: dest.to });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [user, me.data, navigate]);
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
      <div className={ERR_GATE_CLS}>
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

  const toggleSidebar = () => {
    const mode = sidebarMode === 'expanded' ? 'rail' : 'expanded';
    restoreToggleFocus.current = mode !== 'rail' && document.activeElement === sidebarToggle.current;
    setPreviewing(false);
    setSidebarMode(mode);
    writeStorage(COLLAPSE_KEY, mode);
  };

  const sidebarProps = {
    user,
    sidebarMode,
    preview,
    onPreviewChange: setPreviewing,
    onToggleSidebar: toggleSidebar,
    onCloseMobile: () => setMobileOpen(false),
    onOpenPalette: palette.show,
    onLogout: () => void logout(),
    searchHint,
    navGroups,
    bottomEntry,
    personalGroups,
    isPersonal,
    notificationsActive: meta?.notifications,
    accountProfileActive: meta?.accountProfile,
    unreadCount: unread.data?.unreadCount ?? 0,
    accountOpen,
    onAccountOpenChange: setAccountOpen,
    sidebarToggleRef: sidebarToggle,
    sidebarLogoRef: sidebarLogo,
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
      <div className={railSlotCls}>
        <AppSidebar {...sidebarProps} drawer={false} />
      </div>
      <Sh.Sheet side="left" open={mobileOpen} onOpenChange={setMobileOpen}>
        <Sh.SheetContent
          finalFocus={() => navigationTrigger.current}
          showCloseButton={false}
          aria-describedby={undefined}
          className={SHEET_CLS}
        >
          <Sh.SheetTitle className="sr-only">导航</Sh.SheetTitle>
          <Sh.SheetClose
            render={
              <Button
                variant="nav"
                size="icon-sm"
                aria-label="关闭导航"
                className="absolute right-3 top-4 z-10 justify-center"
              >
                <L.X className="text-muted-foreground" />
              </Button>
            }
          />
          <AppSidebar {...sidebarProps} drawer />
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
          <LazyCommandPalette
            me={me.data}
            open={palette.open}
            onOpenChange={palette.setOpen}
            onOpenInbox={inbox.show}
            onOpenShortcuts={openShortcuts}
          />
        </Suspense>
      )}
      {inbox.mounted && (
        <Suspense fallback={null}>
          <LazyInboxSheet open={inbox.open} onOpenChange={inbox.setOpen} me={me.data} />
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
