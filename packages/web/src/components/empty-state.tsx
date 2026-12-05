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

type Variant = 'stage' | 'filter' | 'clear' | 'permission' | 'idle';
type EmptyScale = 'page' | 'section' | 'panel' | 'inline';
export interface EmptyFilterChip {
  key: string;
  label: string;
  value: string;
  onRemove?: (() => void) | undefined;
}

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
} satisfies Record<string, LucideIcon>;
type Specimen = keyof typeof SPECIMEN_ICON;

const VARIANT_SCALE: Record<Variant, EmptyScale> = {
  stage: 'page',
  permission: 'page',
  filter: 'section',
  clear: 'section',
  idle: 'panel',
};
const VARIANT_ICON: Partial<Record<Variant, LucideIcon>> = {
  filter: SearchX,
  clear: Check,
  permission: Lock,
};

export function ActiveFilterChips({
  filters,
  onClearAll,
  className,
}: {
  filters: readonly EmptyFilterChip[];
  onClearAll?: (() => void) | undefined;
  className?: string | undefined;
}) {
  if (!filters.length) return null;
  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', className)}>
      {filters.map((c) => (
        <span
          key={c.key}
          className="inline-flex h-6 items-center gap-1.5 rounded-tag bg-chip px-2 text-xs text-fg"
        >
          <span className="text-muted-foreground">{c.label}:</span>
          <span className="max-w-[180px] truncate">{c.value}</span>
          {c.onRemove && (
            <ButtonPrimitive
              onClick={c.onRemove}
              aria-label={`移除筛选：${c.label} ${c.value}`}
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
  variant?: Variant | undefined;
  scale?: EmptyScale | undefined;
  specimen?: Specimen | undefined;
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
  const resolvedScale = scale ?? VARIANT_SCALE[variant];
  const Icon = specimen ? SPECIMEN_ICON[specimen] : VARIANT_ICON[variant];
  const resolvedIcon = icon ?? (Icon ? <Icon aria-hidden="true" /> : null);
  const actions = (action || secondaryAction) && (
    <div
      className={cn(
        'flex flex-wrap items-center justify-center gap-2',
        resolvedScale === 'inline' ? 'mt-2' : 'mt-4',
      )}
    >
      {action}
      {secondaryAction}
    </div>
  );
  const chips = activeFilters && (
    <ActiveFilterChips filters={activeFilters} className="mt-3 max-w-[440px] justify-center" />
  );

  if (resolvedScale === 'inline') {
    return (
      <div
        className={cn(
          'flex flex-col items-center justify-center gap-1.5 px-4 py-6 text-center',
          className,
        )}
      >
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
        {description && (
          <div className="max-w-[360px] text-xs text-muted-foreground">{description}</div>
        )}
        {chips}
        {actions}
        {footer && <div className="mt-2 text-xs text-muted-foreground">{footer}</div>}
      </div>
    );
  }
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center text-center',
        resolvedScale === 'page'
          ? 'min-h-[360px] flex-1 px-6 py-12'
          : resolvedScale === 'section'
            ? 'min-h-[220px] px-6 py-12'
            : 'px-5 py-10',
        className,
      )}
    >
      {illustration ? (
        <div className="mb-4">{illustration}</div>
      ) : (
        resolvedIcon && (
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
        )
      )}
      <div className="text-base font-medium text-fg">{title}</div>
      {description && (
        <div className="mt-1 max-w-[360px] text-sm text-muted-foreground">{description}</div>
      )}
      {chips}
      {actions}
      {footer && <div className="mt-3 text-xs text-muted-foreground">{footer}</div>}
    </div>
  );
}
