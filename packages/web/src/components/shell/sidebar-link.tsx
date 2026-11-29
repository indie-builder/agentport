import { Link, useRouterState } from '@tanstack/react-router';
import { type MenuItem, ROUTE_META } from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';
import { isResourceTarget } from './nav-config.js';

export function SidebarLink({
  to,
  label,
  ariaLabel = label,
  icon: Icon,
  iconOnly,
  navGroup,
  activeOverride,
  badge = 0,
  onNavigate,
}: {
  to: string;
  label: string;
  ariaLabel?: string;
  icon: MenuItem['icon'];
  iconOnly: boolean;
  navGroup?: 'resources' | undefined;
  activeOverride?: boolean | undefined;
  badge?: number;
  onNavigate: () => void;
}) {
  const activeRoute = useRouterState({ select: (state) => state.matches.at(-1)?.routeId });
  const activeNav = ROUTE_META[activeRoute ?? '']?.to;
  const active =
    activeOverride ?? (navGroup === 'resources' ? isResourceTarget(activeNav) : activeNav === to);

  return (
    <Tooltip disabled={!iconOnly} delay={400}>
      <TooltipTrigger
        render={
          <Link
            to={to}
            onClick={onNavigate}
            aria-label={ariaLabel}
            aria-current={active ? 'page' : undefined}
            {...(activeOverride === undefined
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
            {!iconOnly ? <span className="truncate">{label}</span> : null}
            {badge > 0 ? (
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
            ) : null}
          </Link>
        }
      />
      <TooltipContent side="right" sideOffset={8}>
        {ariaLabel}
      </TooltipContent>
    </Tooltip>
  );
}
