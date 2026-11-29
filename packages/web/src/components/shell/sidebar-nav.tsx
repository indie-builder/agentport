import { Link } from '@tanstack/react-router';
import { Bell, LogOut, PanelLeftClose } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { type FocusEvent, type PointerEvent, type RefObject, useRef } from 'react';
import type { AuthenticatedMe } from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import { animateBrand, Brand } from '../brand.js';
import { CommandPaletteTrigger } from '../command-palette.js';
import { Button } from '../ui/button.js';
import { AccountFooter } from './account-popover.js';
import type { ShellNav, ShellRouteMeta } from './nav-config.js';
import { SidebarLink } from './sidebar-link.js';

export function SidebarNav({
  drawer,
  user,
  expanded,
  preview,
  nav,
  meta,
  unreadCount,
  accountOpen,
  onAccountOpenChange,
  toggleRef,
  logoRef,
  onToggle,
  onPreviewChange,
  onNavigate,
  onLogout,
}: {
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
  const iconOnly = !drawer && !expanded && !preview;
  const interactiveRail = !drawer && !expanded;
  const notificationsLabel = unreadCount > 0 ? `通知（${unreadCount} 条未读）` : '通知';

  const asideHandlers = drawer
    ? {}
    : {
        onPointerEnter: () => {
          pointerInside.current = true;
          if (interactiveRail) onPreviewChange(true);
        },
        onPointerLeave: (e: PointerEvent<HTMLElement>) => {
          pointerInside.current = false;
          if (!e.currentTarget.contains(document.activeElement)) onPreviewChange(false);
        },
        ...(interactiveRail
          ? {
              onFocus: (e: FocusEvent<HTMLElement>) => {
                if (
                  e.currentTarget.contains(e.target) &&
                  !e.currentTarget.contains(e.relatedTarget)
                ) {
                  onPreviewChange(true);
                }
              },
              onBlur: (e: FocusEvent<HTMLElement>) => {
                if (!pointerInside.current && !e.currentTarget.contains(e.relatedTarget)) {
                  onPreviewChange(false);
                }
              },
            }
          : {}),
      };

  return (
    <motion.aside
      className={cn(
        'flex h-full flex-col overflow-hidden bg-sidebar',
        drawer ? 'px-3 py-4' : 'absolute inset-y-0 left-0 border-r border-line',
        !drawer && preview && 'shadow-overlay',
      )}
      initial={false}
      animate={
        drawer
          ? { width: '100%' }
          : {
              width: iconOnly ? 'var(--sidebar-collapsed)' : 'var(--sidebar-width)',
              padding: iconOnly ? 'var(--sidebar-pad-collapsed)' : 'var(--sidebar-pad)',
            }
      }
      transition={reduceMotion ? { duration: 0 } : { duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
      {...asideHandlers}
    >
      {drawer ? (
        <Link
          to="/"
          aria-label="返回首页"
          onClick={onNavigate}
          className="flex h-8 items-center rounded-icon"
        >
          <Brand className="h-8 self-center" />
        </Link>
      ) : (
        <div className="flex h-8 shrink-0 items-center gap-2">
          <Button
            ref={toggleRef}
            type="button"
            variant="plain"
            size="none"
            aria-label={expanded ? '收起为窄边' : '展开侧栏'}
            aria-expanded={!iconOnly}
            onClick={onToggle}
            className="shrink-0"
          >
            <span className="inline-flex size-8 items-center justify-center rounded-lg text-fg transition-colors group-hover/button:bg-sidebar-hover">
              <PanelLeftClose className="size-4" />
            </span>
          </Button>
          {!iconOnly ? (
            <Button
              ref={logoRef}
              type="button"
              variant="plain"
              size="none"
              aria-label="切换 PACE Logo"
              onClick={animateBrand}
              className="h-8 min-w-0 flex-1 justify-start"
            >
              <Brand className="h-8 self-center" />
            </Button>
          ) : null}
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
        {nav.navGroups.map((group) => (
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
              {group.items.map((item) => (
                <SidebarLink
                  key={item.to}
                  to={item.to}
                  label={item.label}
                  icon={item.icon}
                  iconOnly={iconOnly}
                  navGroup={item.navGroup}
                  onNavigate={onNavigate}
                />
              ))}
            </div>
          </div>
        ))}
      </nav>

      <div className="flex flex-col gap-1 pt-4">
        {nav.bottomEntry ? (
          <SidebarLink
            to={nav.bottomEntry.to}
            label={nav.bottomEntry.label}
            icon={nav.bottomEntry.icon}
            iconOnly={iconOnly}
            onNavigate={onNavigate}
          />
        ) : null}
        <SidebarLink
          to="/notifications"
          label="通知"
          ariaLabel={notificationsLabel}
          icon={Bell}
          iconOnly={iconOnly}
          activeOverride={meta?.notifications === true}
          badge={unreadCount}
          onNavigate={onNavigate}
        />
        {nav.personalContext ? (
          <Button
            type="button"
            variant="plain"
            size="none"
            aria-label="退出登录"
            onClick={onLogout}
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
              {!iconOnly ? <span>退出登录</span> : null}
            </span>
          </Button>
        ) : null}
        <AccountFooter
          user={user}
          iconOnly={iconOnly}
          personalContext={nav.personalContext}
          accountCurrent={meta?.accountProfile ? 'page' : undefined}
          personalGroups={nav.personalGroups}
          open={accountOpen}
          onOpenChange={onAccountOpenChange}
          onNavigate={onNavigate}
          onLogout={onLogout}
        />
      </div>
    </motion.aside>
  );
}
