import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { useShortcut } from '@ui-sdk/react/shortcuts';
import { Menu, X } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { authenticated, ROUTE_META } from '../lib/access.js';
import { cn } from '../lib/cn.js';
import { logoutAccount, meQuery, useUnreadNotificationCount } from '../lib/queries.js';
import { readStorage, writeStorage } from '../lib/storage.js';
import { CommandPalette } from './command-palette.js';
import { KeyboardShortcutsDialog } from './keyboard-shortcuts-dialog.js';
import { Page, PageBody, PageHeader, PageTopbar } from './page.js';
import { resolveShellNav, SidebarNav } from './shell/sidebar-nav.js';
import { EmptyState } from './states.js';
import { Button, buttonVariants } from './ui/button.js';
import { Sheet, SheetClose, SheetContent, SheetTitle } from './ui/sheet.js';
import { Skeleton } from './ui/skeleton.js';

const COLLAPSE_KEY = 'agentport:nav-collapsed';

function AccessDenied({ home, onLogout }: { home: string | null; onLogout: () => void }) {
  const client = useQueryClient();
  const refresh = () => void client.invalidateQueries({ queryKey: meQuery.queryKey });
  const noPerms = home === null;
  return (
    <Page>
      <PageTopbar>
        <PageHeader title={noPerms ? '没有可用权限' : '无权访问'} />
      </PageTopbar>
      <PageBody>
        <EmptyState
          variant="permission"
          scale="page"
          title={noPerms ? '当前账户还没有分配任何业务权限' : '没有访问此页面的权限'}
          description={
            noPerms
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
              {home ? (
                <Button variant="outline" onClick={refresh}>
                  刷新权限
                </Button>
              ) : null}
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

const ShellPending = ({ pageTitle, rail }: { pageTitle: string; rail: boolean }) => (
  <div className="flex min-h-screen bg-canvas" aria-busy="true" role="status" aria-label="加载中">
    <PageHeader title={pageTitle} className="sr-only" />
    <div
      className={cn(
        'hidden shrink-0 bg-sidebar lg:block',
        rail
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

type SidebarMode = 'expanded' | 'rail';

export function AppShell() {
  const me = useQuery(meQuery);
  const unreadNotifications = useUnreadNotificationCount(me.data?.authenticated === true);
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const locationHref = useRouterState({ select: (s) => s.location.href });
  const matchedRoute = useRouterState({ select: (s) => s.matches.at(-1)?.routeId });
  const meta = matchedRoute ? ROUTE_META[matchedRoute] : undefined;
  const pageTitle = meta?.label ?? '页面不存在';
  const baseTitle = `${pageTitle} · PACE`;
  // 详情页共用同一个路由模板，固定名称无法区分实体（WCAG 2.4.2），改由页面实际 h1 命名。
  const isDetailRoute = Boolean(
    meta && matchedRoute !== '/_shell/$' && matchedRoute?.includes('$'),
  );
  const user = authenticated(me.data);
  const nav = resolveShellNav(me.data, user, meta);

  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(() =>
    readStorage(COLLAPSE_KEY) === 'rail' ? 'rail' : 'expanded',
  );
  const [previewing, setPreviewing] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const sidebarLogo = useRef<HTMLButtonElement>(null);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const restoreToggleFocus = useRef(false);
  const navigationTrigger = useRef<HTMLButtonElement>(null);
  const reduce = useReducedMotion();
  const preview = sidebarMode === 'rail' && previewing;

  const logout = async () => {
    await logoutAccount();
    await navigate({ to: '/login' });
  };

  useEffect(() => {
    if (!me.data || me.data.authenticated || /^\/login(?:[?#]|$)/.test(locationHref)) return;
    void navigate({ to: '/login', search: { returnTo: locationHref }, replace: true });
  }, [me.data, navigate, locationHref]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname 变化要重置基础标题并重接观察；认证就绪后主内容才挂载。
  useEffect(() => {
    const apply = (heading?: string) => {
      const next = heading ? `${heading} · PACE` : baseTitle;
      if (document.title !== next) document.title = next;
    };
    apply();
    if (!isDetailRoute) return;
    const main = document.getElementById('main-content');
    if (!main) return;
    const sync = () => apply(main.querySelector('h1')?.textContent?.trim() || undefined);
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(main, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [baseTitle, isDetailRoute, pathname, me.isPending]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 每次路径变化都要把焦点移入新页面，即使标题相同。
  useEffect(() => {
    document.getElementById('main-content')?.focus();
  }, [pathname]);

  useEffect(() => {
    if (sidebarMode === 'rail' || !restoreToggleFocus.current) return;
    restoreToggleFocus.current = false;
    sidebarToggle.current?.focus();
  }, [sidebarMode]);

  useShortcut(preview && !mobileOpen && !accountOpen ? 'escape' : null, () => {
    if (document.activeElement === sidebarLogo.current) sidebarToggle.current?.focus();
    setPreviewing(false);
  });

  if (me.isPending) return <ShellPending pageTitle={pageTitle} rail={sidebarMode === 'rail'} />;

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

  const sharedSidebar = {
    user,
    expanded: sidebarMode === 'expanded',
    preview,
    nav,
    meta,
    unreadCount: unreadNotifications.data?.unreadCount ?? 0,
    accountOpen,
    onAccountOpenChange: setAccountOpen,
    toggleRef: sidebarToggle,
    logoRef: sidebarLogo,
    onToggle: () => {
      const mode = sidebarMode === 'expanded' ? 'rail' : 'expanded';
      restoreToggleFocus.current =
        mode !== 'rail' && document.activeElement === sidebarToggle.current;
      setPreviewing(false);
      setSidebarMode(mode);
      writeStorage(COLLAPSE_KEY, mode);
    },
    onPreviewChange: setPreviewing,
    onLogout: () => void logout(),
  };

  const denied = (meta?.selfService !== true && nav.home === null) || !nav.allowed;
  const content = denied ? (
    <AccessDenied home={nav.home} onLogout={() => void logout()} />
  ) : (
    <Outlet />
  );

  return (
    <div className="flex h-dvh bg-canvas text-fg">
      <a href="#main-content" className="skip-link">
        跳到主要内容
      </a>
      <motion.div
        className="relative z-20 hidden shrink-0 lg:block"
        initial={false}
        animate={{
          width: sidebarMode === 'expanded' ? 'var(--sidebar-width)' : 'var(--sidebar-collapsed)',
        }}
        transition={reduce ? { duration: 0 } : { duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
      >
        <SidebarNav {...sharedSidebar} drawer={false} onNavigate={() => setPreviewing(false)} />
      </motion.div>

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
          <SidebarNav {...sharedSidebar} drawer onNavigate={() => setMobileOpen(false)} />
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
          {meta?.immersive === true ? (
            <div className={cn('h-full', denied && 'p-6')}>{content}</div>
          ) : (
            <div className="h-full min-h-0 w-full px-6 pb-6">
              <div className="h-full min-h-0 w-full min-w-0">{content}</div>
            </div>
          )}
        </main>
      </div>

      <CommandPalette me={me.data} />
      <KeyboardShortcutsDialog />
    </div>
  );
}
