import { Link, useRouterState } from '@tanstack/react-router';
import * as L from 'lucide-react';
import { type ComponentProps, type ReactElement, type RefObject, useRef } from 'react';

import * as A from '../lib/access.js';
import { cn } from '../lib/cn.js';
import { animateBrand, Brand } from './brand.js';
import { Button } from './ui/button.js';
import * as Pop from './ui/popover.js';
import { Separator } from './ui/separator.js';
import * as Tip from './ui/tooltip.js';

export type NavItem = A.MenuItem & { navGroup?: 'resources' };
export type NavGroup = { label: string; items: readonly NavItem[] };

const resTargets = new Set<string>(A.RESOURCE_MENU.map((i) => i.to));
const AVATAR_TONES = [
  'bg-avatar-1',
  'bg-avatar-2',
  'bg-avatar-3',
  'bg-avatar-4',
  'bg-avatar-5',
  'bg-avatar-6',
] as const;
export const SIDEBAR_EASE = 'duration-[160ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none';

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

function pickAvatarTone(seed: string) {
  let n = 0;
  for (const ch of seed) n = (n + (ch.codePointAt(0) ?? 0)) % 9973;
  return AVATAR_TONES[n % AVATAR_TONES.length] ?? AVATAR_TONES[0];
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

const AvatarBadge = ({
  initial,
  tone,
  cls,
  decorative,
}: {
  initial: string;
  tone: string;
  cls: string;
  decorative?: boolean;
}) => (
  <span
    aria-hidden={decorative}
    className={cn('flex shrink-0 items-center justify-center rounded-full font-medium text-surface', cls, tone)}
  >
    {initial}
  </span>
);

function AccountMenu({
  user,
  initial,
  avatarTone,
  displayName,
  roleNames,
  iconOnly,
  accountProfile,
  accountOpen,
  onAccountOpenChange,
  personalGroups,
  onNavigate,
  onLogout,
}: {
  user: A.AuthenticatedMe;
  initial: string;
  avatarTone: string;
  displayName: string;
  roleNames: string;
  iconOnly: boolean;
  accountProfile: boolean | undefined;
  accountOpen: boolean;
  onAccountOpenChange: (open: boolean) => void;
  personalGroups: readonly NavGroup[];
  onNavigate: () => void;
  onLogout: () => void;
}) {
  return (
    <Pop.Popover open={accountOpen} onOpenChange={onAccountOpenChange}>
      <Pop.PopoverTrigger
        render={
          <PlainBtn
            label="账户菜单"
            current={accountProfile ? 'page' : undefined}
            className={iconOnly ? undefined : 'min-w-0 flex-1 justify-start'}
          >
            <span className={cn(CLS.acctBtn, iconOnly ? 'size-8 justify-center rounded-full p-0' : CLS.acctExp)}>
              <AvatarBadge initial={initial} tone={avatarTone} cls={iconOnly ? 'size-8 text-2xs' : 'size-5 text-2xs'} />
              {!iconOnly && (
                <>
                  <span className="min-w-0 flex-1 truncate text-left">
                    <span className="text-fg">{displayName}</span>
                    <span className="text-muted-foreground"> · {roleNames || user.user.username}</span>
                  </span>
                  <L.ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                </>
              )}
            </span>
          </PlainBtn>
        }
      />
      <Pop.PopoverContent side="top" align="start" sideOffset={8} padding="none" gap="none" className="w-72">
        <div className="flex min-w-0 items-center gap-3 p-3">
          <AvatarBadge initial={initial} tone={avatarTone} cls="size-9 text-sm" decorative />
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
                  onClick={() => (onAccountOpenChange(false), onNavigate())}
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
            onClick={() => (onAccountOpenChange(false), onLogout())}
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
  );
}

export function AppSidebar({
  drawer,
  user,
  sidebarMode,
  preview,
  onPreviewChange,
  onToggleSidebar,
  onCloseMobile,
  onOpenPalette,
  onLogout,
  searchHint,
  navGroups,
  bottomEntry,
  personalGroups,
  isPersonal,
  notificationsActive,
  accountProfileActive,
  unreadCount,
  accountOpen,
  onAccountOpenChange,
  sidebarToggleRef,
  sidebarLogoRef,
}: {
  drawer: boolean;
  user: A.AuthenticatedMe;
  sidebarMode: 'expanded' | 'rail';
  preview: boolean;
  onPreviewChange: (next: boolean) => void;
  onToggleSidebar: () => void;
  onCloseMobile: () => void;
  onOpenPalette: () => void;
  onLogout: () => void;
  searchHint: { text: string; ariaKeyshortcuts: string };
  navGroups: readonly NavGroup[];
  bottomEntry: { to: string; label: string; icon: A.MenuItem['icon'] } | null;
  personalGroups: readonly NavGroup[];
  isPersonal: boolean;
  notificationsActive: boolean | undefined;
  accountProfileActive: boolean | undefined;
  unreadCount: number;
  accountOpen: boolean;
  onAccountOpenChange: (open: boolean) => void;
  sidebarToggleRef: RefObject<HTMLButtonElement | null>;
  sidebarLogoRef: RefObject<HTMLButtonElement | null>;
}) {
  const pointerInSidebar = useRef(false);
  const avatarTone = pickAvatarTone(user.user.username);
  const initial = (Array.from(user.user.name.trim())[0] ?? Array.from(user.user.username)[0] ?? '').toUpperCase();
  const displayName = user.user.name || user.user.username;
  const roleNames = user.roles.map((r) => r.name).join('、');
  const notifLabel = unreadCount > 0 ? `通知（${unreadCount} 条未读）` : '通知';
  const badge = unreadCount > 99 ? '99+' : unreadCount;

  const [iconOnly, rail] = [!drawer && sidebarMode === 'rail' && !preview, !drawer && sidebarMode === 'rail'];
  const onNav = () => (drawer ? onCloseMobile() : onPreviewChange(false));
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
        onPointerEnter: () => ((pointerInSidebar.current = true), rail && onPreviewChange(true)),
        onPointerLeave: (e: React.PointerEvent<HTMLDivElement>) => (
          (pointerInSidebar.current = false),
          !e.currentTarget.contains(document.activeElement) && onPreviewChange(false)
        ),
        ...(rail
          ? {
              onFocus: (e: React.FocusEvent<HTMLDivElement>) =>
                e.currentTarget.contains(e.target) &&
                !e.currentTarget.contains(e.relatedTarget) &&
                onPreviewChange(true),
              onBlur: (e: React.FocusEvent<HTMLDivElement>) =>
                !pointerInSidebar.current && !e.currentTarget.contains(e.relatedTarget) && onPreviewChange(false),
            }
          : {}),
      };
  const notifLink = (
    <Link
      to="/notifications"
      aria-label={notifLabel}
      aria-current={notificationsActive ? 'page' : undefined}
      onClick={onNav}
      className={navCls(iconOnly, notificationsActive)}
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
              bRef={sidebarToggleRef}
              label={sidebarMode === 'expanded' ? '收起为窄边' : '展开侧栏'}
              expanded={!iconOnly}
              onClick={onToggleSidebar}
              className="shrink-0"
            >
              <span className={CLS.toggleIcon}>
                <L.PanelLeftClose className="size-4" />
              </span>
            </PlainBtn>
            {!iconOnly && (
              <PlainBtn
                bRef={sidebarLogoRef}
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
            onClick={onOpenPalette}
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
            <PlainBtn label="退出登录" onClick={onLogout} className={iconOnly ? 'self-start' : 'w-full justify-start'}>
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
                aria-current={accountProfileActive ? 'page' : undefined}
                onClick={onNav}
                className={cn(
                  'flex items-center text-sm text-fg hover:bg-sidebar-hover',
                  iconOnly ? 'size-8 justify-center rounded-full p-0' : CLS.profExp,
                )}
              >
                <AvatarBadge
                  initial={initial}
                  tone={avatarTone}
                  cls={iconOnly ? 'size-8 text-2xs' : 'size-5 text-2xs'}
                />
                {!iconOnly && (
                  <span className="min-w-0 flex-1 truncate text-left">
                    <span className="text-fg">{displayName}</span>
                    <span className="text-muted-foreground"> · {roleNames || user.user.username}</span>
                  </span>
                )}
              </Link>
            ) : (
              <AccountMenu
                user={user}
                initial={initial}
                avatarTone={avatarTone}
                displayName={displayName}
                roleNames={roleNames}
                iconOnly={iconOnly}
                accountProfile={accountProfileActive}
                accountOpen={accountOpen}
                onAccountOpenChange={onAccountOpenChange}
                personalGroups={personalGroups}
                onNavigate={onNav}
                onLogout={onLogout}
              />
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
