import { isSafeOpenUrl } from '@agentport/shared';
import { CircleDot, icons, type LucideIcon } from 'lucide-react';
import { useMemo } from 'react';
import { cn } from '../../../lib/cn.js';
import {
  type CardSource,
  CardSourceContext,
  keyedBy,
  metricTone,
  type RenderProps,
  ValueText,
} from '../shared.js';

const CATEGORY_FALLBACKS: Record<string, string> = Object.fromEntries(
  (
    'accessibility:Accessibility,account:User,animals:Cat,arrows:ArrowRight,brands:Box,' +
    'buildings:Building,charts:ChartLine,communication:MessageSquare,connectivity:Wifi,' +
    'cursors:MousePointer,design:Palette,development:Code,devices:Smartphone,' +
    'emoji:FaceSlightlySmiling,files:File,finance:DollarSign,food-beverage:CookingPot,' +
    'gaming:Gamepad,home:House,layout:LayoutGrid,mail:Mail,math:Calculator,' +
    'medical:HeartPulse,multimedia:ListMusic,nature:TreePine,navigation:MapPin,' +
    'notifications:Bell,people:Users,photography:Camera,science:Microscope,' +
    'seasons:Sun,security:Shield,shapes:Circle,shopping:ShoppingCart,social:Share2,' +
    'sports:Trophy,sustainability:Leaf,text:Type,time:Clock,tools:Wrench,' +
    'transportation:Car,travel:Plane,weather:Cloud'
  )
    .split(',')
    .map((entry) => entry.split(':') as [string, string]),
);

function lookupIcon(name: string): LucideIcon | undefined {
  return Object.hasOwn(icons, name) ? icons[name as keyof typeof icons] : undefined;
}

function resolveIcon(name: string, category?: string): LucideIcon {
  const pascal = name
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  const direct = lookupIcon(pascal) ?? lookupIcon(name);
  if (direct) return direct;
  const fallback = category ? CATEGORY_FALLBACKS[category.trim().toLowerCase()] : undefined;
  return (fallback ? lookupIcon(fallback) : undefined) ?? lookupIcon('CircleDot') ?? CircleDot;
}

export function IconRenderer({ props }: RenderProps<{ name: string; category?: string }>) {
  const Icon = resolveIcon(String(props.name ?? ''), props.category);
  return <Icon aria-hidden="true" />;
}

type TextProps = {
  variant: 'text' | 'number';
  value: string;
  subtext?: string;
  subtextVariant: 'text' | 'number' | 'metric';
  size: 'xs' | 'sm' | 'md' | 'lg';
};

function TextBlock({ props, bold }: { props: TextProps; bold: boolean }) {
  return (
    <ValueText
      value={String(props.value ?? '')}
      subtext={props.subtext}
      numeric={props.variant === 'number' || props.subtextVariant === 'number'}
      size={props.size ?? 'md'}
      bold={bold}
      subtextTone={props.subtextVariant === 'metric' ? metricTone(props.subtext) : 'neutral'}
    />
  );
}

export function TextRenderer({ props }: RenderProps<TextProps>) {
  return <TextBlock props={props} bold={false} />;
}

export function BoldTextRenderer({ props }: RenderProps<TextProps>) {
  return <TextBlock props={props} bold />;
}

const ICON_BADGE_TONES = {
  neutral: 'bg-chip text-fg',
  info: 'bg-chip text-fg',
  success: 'bg-chip text-success',
  warning: 'bg-chip text-warning',
  danger: 'bg-chip text-danger',
  inverted: 'bg-ink text-primary-foreground',
  filled: 'bg-chip text-fg',
  soft: 'bg-chip text-muted-foreground',
} as const;

export function IconTextRenderer({
  props,
  renderNode,
}: RenderProps<{
  icon: unknown;
  iconVariant: keyof typeof ICON_BADGE_TONES;
  iconSize: string;
  title: string;
  subtitle?: string;
  bold: boolean;
  layout: 'horizontal' | 'vertical';
}>) {
  return (
    <div
      className={cn(
        'flex min-w-0 gap-2.5',
        props.layout === 'horizontal' ? 'items-center' : 'flex-col items-start',
      )}
    >
      <span
        className={cn(
          'flex size-8 shrink-0 items-center justify-center rounded-icon',
          ICON_BADGE_TONES[props.iconVariant ?? 'neutral'],
        )}
      >
        {renderNode(props.icon)}
      </span>
      <ValueText
        value={props.title}
        subtext={props.subtitle}
        bold={props.bold}
        size={props.layout === 'horizontal' ? 'xs' : 'sm'}
      />
    </div>
  );
}

export function CardRenderer({
  props,
  renderNode,
}: RenderProps<{
  children: unknown[];
  sources?: Array<{ url?: string; title: string; sourceName: string }>;
}>) {
  const sources = useMemo<CardSource[]>(
    () =>
      (props.sources ?? []).map((source) => ({
        title: source.title,
        sourceName: source.sourceName,
        ...(source.url && isSafeOpenUrl(source.url) ? { url: source.url } : {}),
      })),
    [props.sources],
  );
  const keyedSources = keyedBy(sources, (source) => source.title || 'src');
  return (
    <div className="cds-card-surface flex min-w-0 flex-col gap-4 rounded-card bg-surface p-3 has-[.cds-card-surface]:transform-none has-[.cds-card-surface]:bg-transparent has-[.cds-card-surface]:p-0 has-[.cds-card-surface]:shadow-none">
      <CardSourceContext.Provider value={sources}>
        {renderNode(props.children)}
      </CardSourceContext.Provider>
      {keyedSources.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1 border-t border-line pt-3">
          {keyedSources.map(({ item: source, key }, index) => (
            <div key={key} className="flex min-w-0 items-baseline gap-2 text-sm">
              <span className="shrink-0 tabular-nums text-muted-foreground">{index + 1}</span>
              {source.url ? (
                <a
                  href={source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-w-0 break-words font-medium text-fg underline decoration-line-strong underline-offset-2 hover:decoration-fg"
                >
                  {source.title}
                </a>
              ) : (
                <span className="min-w-0 break-words font-medium text-fg">{source.title}</span>
              )}
              <span className="shrink-0 text-muted-foreground">{source.sourceName}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function CardHeaderRenderer({ props }: RenderProps<{ title?: string; subtitle?: string }>) {
  if (!props.title && !props.subtitle) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {props.title ? (
        <h2 className="text-base font-medium break-words text-fg">{props.title}</h2>
      ) : null}
      {props.subtitle ? (
        <p className="text-sm break-words text-muted-foreground">{props.subtitle}</p>
      ) : null}
    </div>
  );
}

export function InlineHeaderRenderer({
  props,
}: RenderProps<{ heading: string; description?: string }>) {
  if (!props.heading && !props.description) return null;
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-base font-medium break-words text-fg">{props.heading}</span>
      {props.description ? (
        <span className="text-sm break-words text-muted-foreground">{props.description}</span>
      ) : null}
    </div>
  );
}
