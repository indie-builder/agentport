import {
  ACTION_STEPS,
  BuiltinActionType,
  useIsStreaming,
  useTriggerAction,
} from '@openuidev/react-lang';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { type CSSProperties, createContext, type ReactNode } from 'react';
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
  CarouselViewport,
} from '../../components/ui/carousel.js';
import { cn } from '../../lib/cn.js';

export type CardSource = { url?: string | undefined; title: string; sourceName: string };
export const CardSourceContext = createContext<readonly CardSource[]>([]);

export interface RenderProps<P> {
  props: P;
  renderNode: (value: unknown) => ReactNode;
  statementId?: string;
}

export const finiteNum = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

export function childProps<T = Record<string, unknown>>(node: unknown): T | undefined {
  if (typeof node !== 'object' || node === null) return undefined;
  const candidate = node as { type?: unknown; props?: unknown };
  return candidate.type === 'element' ? ((candidate.props ?? {}) as T) : undefined;
}

export function childItems<T = Record<string, unknown>>(
  nodes: unknown,
  keep?: (item: T) => boolean,
): T[] {
  return asArray(nodes)
    .map((node) => childProps<T>(node))
    .filter((item): item is T => item !== undefined && (!keep || keep(item)));
}

export const asArray = <T,>(value: T | T[] | null | undefined): T[] =>
  value == null ? [] : Array.isArray(value) ? value : [value];

export function keyedBy<T>(
  items: readonly T[],
  baseOf: (item: T) => string,
  separator = '-',
): Array<{ item: T; key: string }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = baseOf(item);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { item, key: count === 1 ? base : `${base}${separator}${count}` };
  });
}

export const isActionPlan = (
  action: unknown,
): action is { steps: Array<Record<string, unknown>> } =>
  typeof action === 'object' &&
  action !== null &&
  Array.isArray((action as { steps?: unknown }).steps);

/** 与官方 cardActionUtils 同语义：把点中的卡片信息附加到 ToAssistant 动作上下文。 */
function withItemContext(action: unknown, context: Record<string, unknown>): unknown {
  const filled = Object.fromEntries(Object.entries(context).filter(([, v]) => v !== undefined));
  if (action == null) return { type: BuiltinActionType.ContinueConversation, params: filled };
  if (isActionPlan(action)) {
    if (Object.keys(filled).length === 0) return action;
    const suffix = `Selected item: ${JSON.stringify(filled)}`;
    return {
      ...action,
      steps: action.steps.map((step) => {
        if (step.type !== ACTION_STEPS.ToAssistant) return step;
        if (step.context == null) return { ...step, context: suffix };
        const existing =
          typeof step.context === 'string' ? step.context : JSON.stringify(step.context);
        return { ...step, context: `${existing}\n${suffix}` };
      }),
    };
  }
  const legacy = action as { type?: string; params?: Record<string, unknown>; url?: string };
  return {
    type: legacy.type ?? BuiltinActionType.ContinueConversation,
    params: {
      ...(legacy.params ?? {}),
      ...(legacy.url !== undefined ? { url: legacy.url } : {}),
      ...filled,
    },
  };
}

const TEXT_SIZES = { xs: 'text-xs', sm: 'text-sm', md: 'text-base', lg: 'text-lg' } as const;
export type TextSize = keyof typeof TEXT_SIZES;

export function ValueText({
  value,
  subtext,
  numeric,
  size = 'md',
  bold = false,
  subtextTone,
  className,
}: {
  value: string;
  subtext?: string | undefined;
  numeric?: boolean;
  size?: TextSize;
  bold?: boolean;
  subtextTone?: 'neutral' | 'positive' | 'negative';
  className?: string;
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-0.5', className)}>
      <span
        className={cn(
          TEXT_SIZES[size],
          bold ? 'font-semibold text-fg' : 'font-normal text-fg',
          numeric && 'font-mono tabular-nums',
          'break-words',
        )}
      >
        {value}
      </span>
      {subtext ? (
        <span
          className={cn(
            'text-sm',
            subtextTone === 'positive'
              ? 'text-success'
              : subtextTone === 'negative'
                ? 'text-danger'
                : 'text-muted-foreground',
            numeric && 'font-mono tabular-nums',
          )}
        >
          {subtext}
        </span>
      ) : null}
    </div>
  );
}

export const metricTone = (subtext: string | undefined): 'neutral' | 'positive' | 'negative' =>
  !subtext
    ? 'neutral'
    : subtext.startsWith('+')
      ? 'positive'
      : subtext.startsWith('-')
        ? 'negative'
        : 'neutral';

export function OpenUICarousel({
  ariaLabel,
  carouselGap,
  padding,
  items,
  itemClassName,
}: {
  ariaLabel: string;
  carouselGap?: string;
  padding?: 'y';
  items: Array<{ key: string; node: ReactNode }>;
  itemClassName: string;
}) {
  return (
    <Carousel aria-label={ariaLabel} align="start" className="@container min-w-0">
      <CarouselViewport>
        <CarouselContent
          {...(carouselGap
            ? {
                gap: 'variable' as const,
                style: { '--carousel-gap': carouselGap } as CSSProperties,
              }
            : {})}
          {...(padding ? { padding } : {})}
          className="ml-0"
        >
          {items.map(({ key, node }) => (
            <CarouselItem key={key} className={itemClassName}>
              {node}
            </CarouselItem>
          ))}
        </CarouselContent>
      </CarouselViewport>
      <div className="mt-2 flex items-center justify-end gap-1">
        <CarouselPrevious position="inline" />
        <CarouselNext position="inline" />
      </div>
    </Carousel>
  );
}

export type BlockLayoutProps = {
  layout: 'grid' | 'carousel';
  responsive: boolean;
  action?: unknown;
  gap?: number | string;
};

type BlockActivate = (label: string, context: Record<string, unknown>) => void;

export function BlockCardGrid({
  layoutProps,
  items,
  size = 'small',
  renderItem,
}: {
  layoutProps: BlockLayoutProps;
  items: unknown[];
  size?: 'small' | 'medium' | 'overview';
  renderItem: (
    item: unknown,
    index: number,
    card: { clickable: boolean; activate: BlockActivate },
  ) => ReactNode;
}) {
  const trigger = useTriggerAction();
  const streaming = useIsStreaming();
  const clickable = layoutProps.action != null && !streaming;
  if (items.length === 0) return null;

  const activate: BlockActivate = (label, context) => {
    if (clickable) {
      void trigger(
        label || 'Open',
        undefined,
        withItemContext(layoutProps.action, context) as Parameters<typeof trigger>[2],
      );
    }
  };
  const rendered = items.map((item, index) => renderItem(item, index, { clickable, activate }));
  const responsive = layoutProps.responsive !== false;
  const gapValue = typeof layoutProps.gap === 'number' ? `${layoutProps.gap}px` : layoutProps.gap;

  if (layoutProps.layout === 'carousel') {
    const itemClassName = cn(
      size === 'overview'
        ? 'basis-60 @max-[30rem]:basis-50'
        : responsive
          ? 'basis-4/5 @min-[481px]:basis-[calc((100%_-_var(--carousel-gap))/2)]'
          : size === 'medium'
            ? 'basis-80'
            : 'basis-70',
    );
    const slideItems = keyedBy(rendered, (node) =>
      typeof node === 'object' && node !== null && 'key' in node && node.key != null
        ? String(node.key)
        : 'slide',
    ).map(({ item, key }) => ({ key, node: item }));
    return (
      <OpenUICarousel
        ariaLabel="卡片轮播"
        carouselGap={gapValue ?? 'calc(var(--spacing) * 3)'}
        items={slideItems}
        itemClassName={itemClassName}
      />
    );
  }

  return (
    <div className="@container min-w-0">
      <div
        className={cn(
          'grid',
          gapValue !== undefined ? 'gap-(--openui-card-gap)' : 'gap-3',
          responsive
            ? cn(
                'grid-cols-1 @min-[481px]:grid-cols-2',
                items.length % 2 === 1 &&
                  items.length > 1 &&
                  '@min-[481px]:[&>*:last-child]:col-span-2',
              )
            : items.length > 1
              ? 'grid-cols-2'
              : 'grid-cols-1',
        )}
        style={
          gapValue !== undefined ? ({ '--openui-card-gap': gapValue } as CSSProperties) : undefined
        }
      >
        {rendered}
      </div>
    </div>
  );
}

export function BlockCard({
  clickable,
  onActivate,
  children,
  footer,
  className,
}: {
  clickable: boolean;
  onActivate?: (() => void) | undefined;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  const surface = cn(
    'cds-card-surface flex h-full min-w-0 flex-col gap-3 rounded-card bg-surface p-3 text-left',
    className,
  );
  if (!clickable) {
    return (
      <div className={surface}>
        {children}
        {footer}
      </div>
    );
  }
  const splitFooter = footer !== undefined && footer !== null && footer !== false;
  const body = (
    <ButtonPrimitive
      render={<div />}
      className={cn(
        splitFooter ? 'flex min-w-0 flex-1 flex-col gap-3 rounded-card text-left' : surface,
        'cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
      )}
      onClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('button, a, input, textarea, select') !== null
        )
          return;
        onActivate?.();
      }}
    >
      {children}
    </ButtonPrimitive>
  );
  return splitFooter ? (
    <div className={surface}>
      {body}
      {footer}
    </div>
  ) : (
    body
  );
}
