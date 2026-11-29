import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import {
  Activity,
  BookOpen,
  Bot,
  Brain,
  CalendarClock,
  Check,
  Container,
  Cpu,
  Database,
  FileOutput,
  FileText,
  FlaskConical,
  Hash,
  KeyRound,
  Lock,
  type LucideIcon,
  Plug,
  Puzzle,
  Scale,
  SearchX,
  Share2,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Users,
  X,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn.js';
import { Button } from './ui/button.js';

type EmptyStateVariant = 'stage' | 'filter' | 'clear' | 'permission' | 'idle';
type EmptyStateScale = 'page' | 'section' | 'panel' | 'inline';

const SPECIMEN_ICON = {
  agents: Bot,
  channels: Hash,
  schedules: CalendarClock,
  skills: Sparkles,
  connectors: Plug,
  plugins: Puzzle,
  knowledge: BookOpen,
  documents: FileText,
  'data-domains': Database,
  runs: Activity,
  models: Cpu,
  eval: FlaskConical,
  memory: Brain,
  outputs: FileOutput,
  shares: Share2,
  security: ShieldCheck,
  governance: Scale,
  accounts: Users,
  integrations: KeyRound,
  environments: Container,
  trend: TrendingUp,
} as const satisfies Record<string, LucideIcon>;

export interface EmptyFilterChip {
  key: string;
  label: string;
  value: string;
  onRemove?: (() => void) | undefined;
}

const SCALE_CLASSES = {
  page: 'min-h-[360px] flex-1 px-6 py-12',
  section: 'min-h-[220px] px-6 py-12',
  panel: 'px-5 py-10',
} as const;
const VARIANT_ICON = { filter: SearchX, clear: Check, permission: Lock } as const;

export function ActiveFilterChips({
  filters,
  onClearAll,
  className,
}: {
  filters: readonly EmptyFilterChip[];
  onClearAll?: (() => void) | undefined;
  className?: string | undefined;
}) {
  if (filters.length === 0) return null;
  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', className)}>
      {filters.map((chip) => (
        <span
          key={chip.key}
          className="inline-flex h-6 items-center gap-1.5 rounded-tag bg-chip px-2 text-xs text-fg"
        >
          <span className="text-muted-foreground">{chip.label}:</span>
          <span className="max-w-[180px] truncate">{chip.value}</span>
          {chip.onRemove && (
            <ButtonPrimitive
              onClick={chip.onRemove}
              aria-label={`移除筛选：${chip.label} ${chip.value}`}
              className="grid size-3.5 place-items-center rounded text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-selected hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-3" aria-hidden="true" />
            </ButtonPrimitive>
          )}
        </span>
      ))}
      {onClearAll && (
        <Button variant="ghost" size="sm" onClick={onClearAll}>
          清除筛选
        </Button>
      )}
    </div>
  );
}

export function EmptyState({
  variant = 'idle',
  scale,
  specimen,
  icon,
  illustration,
  title,
  description,
  activeFilters,
  action,
  secondaryAction,
  footer,
  className,
}: {
  variant?: EmptyStateVariant | undefined;
  scale?: EmptyStateScale | undefined;
  specimen?: keyof typeof SPECIMEN_ICON | undefined;
  icon?: ReactNode;
  illustration?: ReactNode;
  title: string;
  description?: ReactNode;
  activeFilters?: readonly EmptyFilterChip[] | undefined;
  action?: ReactNode;
  secondaryAction?: ReactNode;
  footer?: ReactNode;
  className?: string | undefined;
}) {
  const resolvedScale =
    scale ??
    (variant === 'stage' || variant === 'permission'
      ? 'page'
      : variant === 'filter' || variant === 'clear'
        ? 'section'
        : 'panel');
  const inline = resolvedScale === 'inline';
  const IconComp = specimen
    ? SPECIMEN_ICON[specimen]
    : VARIANT_ICON[variant as keyof typeof VARIANT_ICON];
  const resolvedIcon = icon ?? (IconComp ? <IconComp aria-hidden="true" /> : null);

  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center text-center',
        inline ? 'gap-1.5 px-4 py-6' : SCALE_CLASSES[resolvedScale],
        className,
      )}
    >
      {inline ? (
        <div className="flex items-center justify-center gap-2 text-sm font-medium text-fg">
          {resolvedIcon && (
            <span
              aria-hidden="true"
              className={cn(
                'inline-flex shrink-0 items-center justify-center [&_svg]:size-4',
                variant === 'clear' ? 'text-success' : 'text-muted-foreground',
              )}
            >
              {resolvedIcon}
            </span>
          )}
          <span>{title}</span>
        </div>
      ) : (
        <>
          {illustration ? (
            <div className="mb-4">{illustration}</div>
          ) : resolvedIcon ? (
            <div
              aria-hidden="true"
              className={cn(
                'mb-3 flex size-9 items-center justify-center rounded-popover [&_svg]:size-4',
                variant === 'clear'
                  ? 'bg-success-soft text-success'
                  : 'border border-line bg-surface text-muted-foreground shadow-xs',
              )}
            >
              {resolvedIcon}
            </div>
          ) : null}
          <div className="text-base font-medium text-fg">{title}</div>
        </>
      )}
      {description && (
        <div
          className={cn('max-w-[360px] text-muted-foreground', inline ? 'text-xs' : 'mt-1 text-sm')}
        >
          {description}
        </div>
      )}
      {activeFilters && (
        <ActiveFilterChips filters={activeFilters} className="mt-3 max-w-[440px] justify-center" />
      )}
      {(action || secondaryAction) && (
        <div
          className={cn(
            'flex flex-wrap items-center justify-center gap-2',
            inline ? 'mt-2' : 'mt-4',
          )}
        >
          {action}
          {secondaryAction}
        </div>
      )}
      {footer && (
        <div className={cn('text-xs text-muted-foreground', inline ? 'mt-2' : 'mt-3')}>
          {footer}
        </div>
      )}
    </div>
  );
}
