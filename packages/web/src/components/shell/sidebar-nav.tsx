import type { AuthMe } from '@agentport/shared';
import { Link, useRouterState } from '@tanstack/react-router';
import { ArrowLeft, Bell, ChevronDown, LogOut, PanelLeftClose, Wrench } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { type FocusEvent, type PointerEvent, type RefObject, useRef } from 'react';
import {
  type AuthenticatedMe,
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
} from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import { animateBrand, Brand } from '../brand.js';
import { CommandPaletteTrigger } from '../command-palette.js';
import { Button } from '../ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.js';
import { Separator } from '../ui/separator.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';

type NavItem = MenuItem & { navGroup?: 'resources' };
type NavGroup = { label: string; items: readonly NavItem[] };
export type ShellRouteMeta = (typeof ROUTE_META)[string];

const opsNavTargets = new Set([...OPERATIONS_MENU, ...PLATFORM_MENU].map((item) => item.to));
const resourceNavTargets = new Set<string>(RESOURCE_MENU.map((item) => item.to));
const isResourceTarget = (target: string | undefined) =>
  target !== undefined && resourceNavTargets.has(target);

const visibleItems = (me: AuthMe | undefined, items: readonly MenuItem[]) =>
  items.filter((item) => item.permissionIds.length === 0 || canAny(me, item.permissionIds));

const toGroups = (entries: ReadonlyArray<readonly [string, readonly NavItem[]]>): NavGroup[] =>
  entries.flatMap(([label, items]) => (items.length > 0 ? [{ label, items }] : []));

export function resolveShellNav(
  me: AuthMe | undefined,
  user: AuthenticatedMe | null,
  meta: ShellRouteMeta | undefined,
) {
  const home = homePath(me);
  const personalContext = meta?.personal === true;
  const isOps = meta ? opsNavTargets.has(meta.to) : false;
  const resourceTarget = user
    ? (RESOURCE_MENU.find((i) => canAny(user, i.permissionIds))?.to ?? null)
    : null;
  const personalGroups = PERSONAL_NAV_GROUPS.map((g) => ({
    label: g.label,
    items: visibleItems(me, g.items),
  })).filter((g) => g.items.length > 0);
  const buildItems: NavItem[] = visibleItems(me, BUILD_MENU).map((item) =>
    item.navGroup === 'resources' && resourceTarget ? { ...item, to: resourceTarget } : item,
  );
  const navGroups = personalContext
    ? personalGroups
    : isOps
      ? toGroups([
          ['运维', visibleItems(me, OPERATIONS_MENU)],
          ['平台', visibleItems(me, PLATFORM_MENU)],
        ])
      : toGroups([
          ['工作', visibleItems(me, WORK_MENU)],
          ['构建', buildItems],
        ]);
  const firstOps = [...OPERATIONS_MENU, ...PLATFORM_MENU].find((item) =>
    canAny(me, item.permissionIds),
  );
  const backEntry = home !== null ? { to: home, label: '返回工作区', icon: ArrowLeft } : null;
  const bottomEntry = personalContext
    ? backEntry
    : isOps
      ? home !== null && !opsNavTargets.has(home)
        ? backEntry
        : null
      : firstOps
        ? { to: firstOps.to, label: '运维', icon: Wrench }
        : null;
  const allowed =
    meta !== undefined && (meta.permissionIds.length === 0 || canAny(me, meta.permissionIds));
  return { home, personalContext, personalGroups, navGroups, bottomEntry, allowed };
}

type ShellNav = ReturnType<typeof resolveShellNav>;

const AVATAR_TONES =
  'bg-avatar-1 bg-avatar-2 bg-avatar-3 bg-avatar-4 bg-avatar-5 bg-avatar-6'.split(' ');

function pickAvatarTone(seed: string) {
  let n = 0;
  for (const ch of seed) n = (n + (ch.codePointAt(0) ?? 0)) % 9973;
  return AVATAR_TONES[n % AVATAR_TONES.length] ?? 'bg-avatar-1';
}

export function SidebarNav(p: {
  drawer: boolean;
  user: AuthenticatedMe;
  expanded: boolean;
  preview: boolean;
  nav: ShellNav;
  meta: ShellRouteMeta | undefined;
  unreadCount: number;
  accountOpen: boolean;
  onAccountOpenChange: (open: boolean) => void;
  toggleRef: RefObject<HTMLButtonElement | null>;
  logoRef: RefObject<HTMLButtonElement | null>;
  onToggle: () => void;
  onPreviewChange: (next: boolean) => void;
  onNavigate: () => void;
  onLogout: () => void;
}) {
  const pointerInside = useRef(false);
  const reduceMotion = useReducedMotion();
  const activeRoute = useRouterState({ select: (s) => s.matches.at(-1)?.routeId });
  const activeNav = ROUTE_META[activeRoute ?? '']?.to;
  const iconOnly = !p.drawer && !p.expanded && !p.preview;
  const rail = !p.drawer && !p.expanded;

  const asideHandlers = p.drawer
    ? {}
    : {
        onPointerEnter: () => {
          pointerInside.current = true;
          if (rail) p.onPreviewChange(true);
        },
        onPointerLeave: (e: PointerEvent<HTMLElement>) => {
          pointerInside.current = false;
          if (!e.currentTarget.contains(document.activeElement)) p.onPreviewChange(false);
        },
        ...(rail && {
          onFocus: (e: FocusEvent<HTMLElement>) => {
            if (e.currentTarget.contains(e.target) && !e.currentTarget.contains(e.relatedTarget))
              p.onPreviewChange(true);
          },
          onBlur: (e: FocusEvent<HTMLElement>) => {
            if (!pointerInside.current && !e.currentTarget.contains(e.relatedTarget))
              p.onPreviewChange(false);
          },
        }),
      };

  const renderLink = (
    to: string,
    label: string,
    Icon: MenuItem['icon'],
    o: {
      ariaLabel?: string;
      navGroup?: 'resources' | undefined;
      activeOverride?: boolean | undefined;
      badge?: number;
    } = {},
  ) => {
    const ariaLabel = o.ariaLabel ?? label;
    const badge = o.badge ?? 0;
    const active =
      o.activeOverride ??
      (o.navGroup === 'resources' ? isResourceTarget(activeNav) : activeNav === to);
    return (
      <Tooltip key={to} disabled={!iconOnly} delay={400}>
        <TooltipTrigger
          render={
            <Link
              to={to}
              onClick={p.onNavigate}
              aria-label={ariaLabel}
              aria-current={active ? 'page' : undefined}
              {...(o.activeOverride === undefined
                ? { activeOptions: { exact: true, includeSearch: false } }
                : {})}
              className={cn(
                'relative flex h-8 items-center text-sm transition-colors duration-150 ease-out-soft',
                iconOnly ? 'w-8 justify-center rounded-tag' : 'gap-2.5 rounded-item px-2',
                active
                  ? 'bg-sidebar-selected text-selected-foreground'
                  : 'text-fg hover:bg-sidebar-hover',
              )}
            >
              <span className="flex size-4 shrink-0 items-center justify-center">
                <Icon aria-hidden="true" />
              </span>
              {!iconOnly && <span className="truncate">{label}</span>}
              {badge > 0 && (
                <span
                  aria-hidden="true"
                  className={cn(
                    'flex items-center justify-center rounded-full bg-fg text-xs font-medium leading-none text-surface tabular-nums',
                    iconOnly
                      ? 'absolute -top-0.5 -right-0.5 h-4 min-w-4 px-1'
                      : 'ml-auto h-5 min-w-5 px-1.5',
                  )}
                >
                  {badge > 99 ? '99+' : badge}
                </span>
              )}
            </Link>
          }
        />
        <TooltipContent side="right" sideOffset={8}>
          {ariaLabel}
        </TooltipContent>
      </Tooltip>
    );
  };

  const { username, name } = p.user.user;
  const tone = pickAvatarTone(username);
  const initial = (Array.from(name.trim())[0] ?? Array.from(username)[0] ?? '').toUpperCase();
  const displayName = name || username;
  const roleNames = p.user.roles.map((r) => r.name).join('、');
  const accountCurrent = p.meta?.accountProfile ? 'page' : undefined;
  const avatar = (size: string) => (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full font-medium text-surface',
        size,
        tone,
      )}
    >
      {initial}
    </span>
  );
  const triggerInner = (
    <>
      {avatar(iconOnly ? 'size-8 text-2xs' : 'size-5 text-2xs')}
      {!iconOnly && (
        <span className="min-w-0 flex-1 truncate text-left">
          <span className="text-fg">{displayName}</span>
          <span className="text-muted-foreground"> · {roleNames || username}</span>
        </span>
      )}
    </>
  );

  return (
    <motion.aside
      className={cn(
        'flex h-full flex-col overflow-hidden bg-sidebar',
        p.drawer ? 'px-3 py-4' : 'absolute inset-y-0 left-0 border-r border-line',
        !p.drawer && p.preview && 'shadow-overlay',
      )}
      initial={false}
      animate={
        p.drawer
          ? { width: '100%' }
          : {
              width: iconOnly ? 'var(--sidebar-collapsed)' : 'var(--sidebar-width)',
              padding: iconOnly ? 'var(--sidebar-pad-collapsed)' : 'var(--sidebar-pad)',
            }
      }
      transition={reduceMotion ? { duration: 0 } : { duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
      {...asideHandlers}
    >
      {p.drawer ? (
        <Link
          to="/"
          aria-label="返回首页"
          onClick={p.onNavigate}
          className="flex h-8 items-center rounded-icon"
        >
          <Brand className="h-8 self-center" />
        </Link>
      ) : (
        <div className="flex h-8 shrink-0 items-center gap-2">
          <Button
            ref={p.toggleRef}
            type="button"
            variant="plain"
            size="none"
            aria-label={p.expanded ? '收起为窄边' : '展开侧栏'}
            aria-expanded={!iconOnly}
            onClick={p.onToggle}
            className="shrink-0"
          >
            <span className="inline-flex size-8 items-center justify-center rounded-lg text-fg transition-colors group-hover/button:bg-sidebar-hover">
              <PanelLeftClose className="size-4" />
            </span>
          </Button>
          {!iconOnly && (
            <Button
              ref={p.logoRef}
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
        <CommandPaletteTrigger />
      </div>

      <nav
        aria-label="主导航"
        className={cn(
          '-mx-2 mt-4 flex-1 overflow-y-auto overflow-x-hidden px-2 pb-2',
          iconOnly && '[scrollbar-width:none]',
        )}
      >
        {p.nav.navGroups.map((group) => (
          <div key={group.label} className="mt-0.5">
            <div
              className={cn(
                'whitespace-nowrap px-2 pb-1.5 pt-4 text-sm font-medium text-muted-foreground',
                iconOnly && 'invisible',
              )}
            >
              {group.label}
            </div>
            <div className="flex flex-col gap-0.5">
              {group.items.map((item) =>
                renderLink(item.to, item.label, item.icon, { navGroup: item.navGroup }),
              )}
            </div>
          </div>
        ))}
      </nav>

      <div className="flex flex-col gap-1 pt-4">
        {p.nav.bottomEntry &&
          renderLink(p.nav.bottomEntry.to, p.nav.bottomEntry.label, p.nav.bottomEntry.icon)}
        {renderLink('/notifications', '通知', Bell, {
          ariaLabel: p.unreadCount > 0 ? `通知（${p.unreadCount} 条未读）` : '通知',
          activeOverride: p.meta?.notifications === true,
          badge: p.unreadCount,
        })}
        {p.nav.personalContext && (
          <Button
            type="button"
            variant="plain"
            size="none"
            aria-label="退出登录"
            onClick={p.onLogout}
            className={iconOnly ? 'self-start' : 'w-full justify-start'}
          >
            <span
              className={cn(
                'flex h-8 items-center text-sm font-normal text-fg transition-colors duration-150 ease-out-soft group-hover/button:bg-sidebar-hover',
                iconOnly
                  ? 'w-8 justify-center rounded-tag p-0'
                  : 'w-full gap-2.5 rounded-item px-2',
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
          {p.nav.personalContext ? (
            <Link
              to="/personal/profile"
              aria-label="个人资料"
              aria-current={accountCurrent}
              onClick={p.onNavigate}
              className={cn(
                'flex items-center text-sm text-fg hover:bg-sidebar-hover',
                iconOnly
                  ? 'size-8 justify-center rounded-full p-0'
                  : 'h-8 min-w-0 flex-1 justify-start gap-2 rounded-item border-0 pl-1.5 pr-2',
              )}
            >
              {triggerInner}
            </Link>
          ) : (
            <Popover open={p.accountOpen} onOpenChange={p.onAccountOpenChange}>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    variant="plain"
                    size="none"
                    aria-label="账户菜单"
                    aria-current={accountCurrent}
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
                      {triggerInner}
                      {!iconOnly && (
                        <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                      )}
                    </span>
                  </Button>
                }
              />
              <PopoverContent
                side="top"
                align="start"
                sideOffset={8}
                padding="none"
                gap="none"
                className="w-72"
              >
                <div className="flex min-w-0 items-center gap-3 p-3">
                  {avatar('size-9 text-sm')}
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <p className="min-w-0 truncate text-sm font-medium text-fg">{displayName}</p>
                    <p className="min-w-0 truncate text-xs text-muted-foreground">
                      @{username} · {roleNames || '无角色'}
                    </p>
                  </div>
                </div>
                <Separator />
                <div className="flex flex-col gap-0.5 p-2">
                  {p.nav.personalGroups.map((group) => (
                    <div key={group.label} className="flex flex-col gap-0.5">
                      <div className="px-3 pb-1 pt-1.5 text-xs text-muted-foreground">
                        {group.label}
                      </div>
                      {group.items.map((item) => (
                        <Link
                          key={item.to}
                          to={item.to}
                          onClick={() => {
                            p.onAccountOpenChange(false);
                            p.onNavigate();
                          }}
                          className="flex h-9 items-center gap-2.5 rounded-item px-3 text-sm text-fg transition-colors duration-150 ease-out-soft hover:bg-hover"
                        >
                          <item.icon
                            aria-hidden="true"
                            className="shrink-0 text-muted-foreground"
                          />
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
                      p.onAccountOpenChange(false);
                      p.onLogout();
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
    </motion.aside>
  );
}
