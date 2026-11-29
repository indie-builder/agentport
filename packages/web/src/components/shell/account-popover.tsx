import { Link } from '@tanstack/react-router';
import { ChevronDown, LogOut } from 'lucide-react';
import type { AuthenticatedMe } from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import { Button } from '../ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.js';
import { Separator } from '../ui/separator.js';
import { type NavGroup, pickAvatarTone } from './nav-config.js';

export function AccountFooter({
  user,
  iconOnly,
  personalContext,
  accountCurrent,
  personalGroups,
  open,
  onOpenChange,
  onNavigate,
  onLogout,
}: {
  user: AuthenticatedMe;
  iconOnly: boolean;
  personalContext: boolean;
  accountCurrent: 'page' | undefined;
  personalGroups: readonly NavGroup[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNavigate: () => void;
  onLogout: () => void;
}) {
  const tone = pickAvatarTone(user.user.username);
  const initial = (
    Array.from(user.user.name.trim())[0] ??
    Array.from(user.user.username)[0] ??
    ''
  ).toUpperCase();
  const displayName = user.user.name || user.user.username;
  const roleNames = user.roles.map((r) => r.name).join('、');
  const avatar = (cls: string) => (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full font-medium text-surface',
        cls,
        tone,
      )}
    >
      {initial}
    </span>
  );
  const label = !iconOnly ? (
    <span className="min-w-0 flex-1 truncate text-left">
      <span className="text-fg">{displayName}</span>
      <span className="text-muted-foreground"> · {roleNames || user.user.username}</span>
    </span>
  ) : null;

  return (
    <div
      className={cn(
        '-mx-2 mt-1 flex items-center gap-1 border-t border-line px-2 pt-2',
        iconOnly && 'flex-col items-start',
      )}
    >
      {personalContext ? (
        <Link
          to="/personal/profile"
          aria-label="个人资料"
          aria-current={accountCurrent}
          onClick={onNavigate}
          className={cn(
            'flex items-center text-sm text-fg hover:bg-sidebar-hover',
            iconOnly
              ? 'size-8 justify-center rounded-full p-0'
              : 'h-8 min-w-0 flex-1 justify-start gap-2 rounded-item border-0 pl-1.5 pr-2',
          )}
        >
          {avatar(iconOnly ? 'size-8 text-2xs' : 'size-5 text-2xs')}
          {label}
        </Link>
      ) : (
        <Popover open={open} onOpenChange={onOpenChange}>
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
                  {avatar(iconOnly ? 'size-8 text-2xs' : 'size-5 text-2xs')}
                  {label}
                  {!iconOnly ? (
                    <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                  ) : null}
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
                  @{user.user.username} · {roleNames || '无角色'}
                </p>
              </div>
            </div>
            <Separator />
            <div className="flex flex-col gap-0.5 p-2">
              {personalGroups.map((group) => (
                <div key={group.label} className="flex flex-col gap-0.5">
                  <div className="px-3 pb-1 pt-1.5 text-xs text-muted-foreground">
                    {group.label}
                  </div>
                  {group.items.map((item) => (
                    <Link
                      key={item.to}
                      to={item.to}
                      onClick={() => {
                        onOpenChange(false);
                        onNavigate();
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
                  onOpenChange(false);
                  onLogout();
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
  );
}
