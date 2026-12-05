import { isSafeOpenUrl } from '@agentport/shared';
import { ACTION_STEPS, BuiltinActionType } from '@openuidev/react-lang';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import * as React from 'react';
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
  CarouselViewport,
} from '../../components/ui/carousel.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table.js';
import { cn } from '../../lib/cn.js';

export type CardSource = { url?: string | undefined; title: string; sourceName: string };
export const CardSourceContext = React.createContext<readonly CardSource[]>([]);
export interface RenderProps<P> {
  props: P;
  renderNode: (value: unknown) => React.ReactNode;
  statementId?: string;
}
export type AnyRenderer = React.ComponentType<RenderProps<never>>;
export const NESTED_CARD_CLS =
  'cds-card-surface bg-surface has-[.cds-card-surface]:transform-none has-[.cds-card-surface]:bg-transparent has-[.cds-card-surface]:p-0 has-[.cds-card-surface]:shadow-none';

export function childProps<T = Record<string, unknown>>(node: unknown): T | undefined {
  if (typeof node !== 'object' || node === null) return undefined;
  const c = node as { type?: unknown; props?: unknown };
  return c.type === 'element' ? ((c.props ?? {}) as T) : undefined;
}

export const asArray = <T,>(v: T | T[] | null | undefined): T[] =>
  v == null ? [] : Array.isArray(v) ? v : [v];
export const safeUrl = (v: unknown): string | null =>
  typeof v === 'string' && v && isSafeOpenUrl(v) ? v : null;

export function uniqueKeys<T>(items: readonly T[], baseOf: (x: T, i: number) => string, sep = '-') {
  const seen = new Map<string, number>();
  return items.map((x, i) => {
    const b = baseOf(x, i);
    const n = (seen.get(b) ?? 0) + 1;
    seen.set(b, n);
    return n === 1 ? b : `${b}${sep}${n}`;
  });
}

export const isActionPlan = (a: unknown): a is { steps: Array<Record<string, unknown>> } =>
  typeof a === 'object' && a !== null && Array.isArray((a as { steps?: unknown }).steps);

export function withItemContext(action: unknown, context: Record<string, unknown>): unknown {
  const filled = Object.fromEntries(Object.entries(context).filter(([, v]) => v !== undefined));
  if (action == null) return { type: BuiltinActionType.ContinueConversation, params: filled };
  if (isActionPlan(action)) {
    if (!Object.keys(filled).length) return action;
    const suffix = `Selected item: ${JSON.stringify(filled)}`;
    return {
      ...action,
      steps: action.steps.map((s) =>
        s.type !== ACTION_STEPS.ToAssistant
          ? s
          : {
              ...s,
              context:
                s.context == null
                  ? suffix
                  : `${typeof s.context === 'string' ? s.context : JSON.stringify(s.context)}\n${suffix}`,
            },
      ),
    };
  }
  const l = action as { type?: string; params?: Record<string, unknown>; url?: string };
  return {
    type: l.type ?? BuiltinActionType.ContinueConversation,
    params: { ...(l.params ?? {}), ...(l.url !== undefined ? { url: l.url } : {}), ...filled },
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
  const tone =
    subtextTone === 'positive'
      ? 'text-success'
      : subtextTone === 'negative'
        ? 'text-danger'
        : subtextTone === undefined && 'text-muted-foreground';
  return (
    <div className={cn('flex min-w-0 flex-col gap-0.5', className)}>
      <span
        className={cn(
          TEXT_SIZES[size],
          bold ? 'font-semibold' : 'font-normal',
          'text-fg break-words',
          numeric && 'font-mono tabular-nums',
        )}
      >
        {value}
      </span>
      {subtext ? (
        <span className={cn('text-sm', tone, numeric && 'font-mono tabular-nums')}>{subtext}</span>
      ) : null}
    </div>
  );
}

export const metricTone = (s?: string): 'neutral' | 'positive' | 'negative' =>
  !s ? 'neutral' : s.startsWith('+') ? 'positive' : s.startsWith('-') ? 'negative' : 'neutral';

export function SimpleTable({
  headers,
  rows,
  headCls,
}: {
  headers: ReadonlyArray<{ key: string; label: string; numeric?: boolean }>;
  rows: ReadonlyArray<{ key: string; cells: React.ReactNode[] }>;
  headCls?: string;
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {headers.map((h) => (
            <TableHead
              key={h.key}
              className={cn(headCls, 'text-muted-foreground', h.numeric && 'text-right')}
            >
              {h.label}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.key} hover="none">
            {headers.map((h, ci) => (
              <TableCell
                key={h.key}
                className={
                  h.numeric
                    ? 'text-right font-mono tabular-nums whitespace-nowrap'
                    : 'break-words whitespace-normal'
                }
              >
                {r.cells[ci]}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function CarouselShell({
  label,
  gap,
  style,
  children,
}: {
  label: string;
  gap?: 'variable';
  style?: React.CSSProperties;
  children: React.ReactNode;
}) {
  return (
    <Carousel aria-label={label} align="start" className="@container min-w-0">
      <CarouselViewport>
        <CarouselContent
          padding="y"
          {...(gap ? { gap } : {})}
          {...(style ? { style } : {})}
          className="ml-0"
        >
          {children}
        </CarouselContent>
      </CarouselViewport>
      <div className="mt-2 flex items-center justify-end gap-1">
        <CarouselPrevious position="inline" />
        <CarouselNext position="inline" />
      </div>
    </Carousel>
  );
}

export function CardBlockGrid({
  layout,
  responsive,
  gap,
  count,
  size = 'small',
  children,
}: {
  layout: 'grid' | 'carousel';
  responsive: boolean;
  gap?: number | string | undefined;
  count: number;
  size?: 'small' | 'medium' | 'overview';
  children: React.ReactNode;
}) {
  const gapVal = gap === undefined ? undefined : typeof gap === 'number' ? `${gap}px` : gap;
  if (layout === 'carousel') {
    const itemCls =
      size === 'overview'
        ? 'basis-60 @max-[30rem]:basis-50'
        : responsive
          ? 'basis-4/5 @min-[481px]:basis-[calc((100%_-_var(--carousel-gap))/2)]'
          : size === 'medium'
            ? 'basis-80'
            : 'basis-70';
    const items = React.Children.toArray(children);
    const keys = uniqueKeys(items, (c) =>
      React.isValidElement(c) && c.key != null ? String(c.key) : String(c),
    );
    return (
      <CarouselShell
        label="卡片轮播"
        gap="variable"
        style={{ '--carousel-gap': gapVal ?? 'calc(var(--spacing) * 3)' } as React.CSSProperties}
      >
        {items.map((child, i) => (
          <CarouselItem key={keys[i]} className={itemCls}>
            {child}
          </CarouselItem>
        ))}
      </CarouselShell>
    );
  }
  const colsCls = responsive
    ? cn(
        'grid-cols-1 @min-[481px]:grid-cols-2',
        count % 2 === 1 && count > 1 && '@min-[481px]:[&>*:last-child]:col-span-2',
      )
    : count > 1
      ? 'grid-cols-2'
      : 'grid-cols-1';
  return (
    <div className="@container min-w-0 pt-2">
      <div
        className={cn('grid', gapVal !== undefined ? 'gap-(--openui-card-gap)' : 'gap-3', colsCls)}
        style={
          gapVal !== undefined
            ? ({ '--openui-card-gap': gapVal } as React.CSSProperties)
            : undefined
        }
      >
        {children}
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
  children: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
}) {
  const surface = cn(
    'cds-card-surface flex h-full min-w-0 flex-col gap-3 rounded-card bg-surface p-3 text-left',
    className,
  );
  if (!clickable)
    return (
      <div className={surface}>
        {children}
        {footer}
      </div>
    );
  const split = footer !== undefined && footer !== null && footer !== false;
  const body = (
    <ButtonPrimitive
      render={<div />}
      className={cn(
        split
          ? 'flex min-w-0 flex-1 cursor-pointer flex-col gap-3 rounded-card text-left'
          : cn(surface, 'cursor-pointer'),
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
      )}
      onClick={(e) => {
        if (e.target instanceof Element && e.target.closest('button, a, input, textarea, select'))
          return;
        onActivate?.();
      }}
    >
      {children}
    </ButtonPrimitive>
  );
  return split ? (
    <div className={surface}>
      {body}
      {footer}
    </div>
  ) : (
    body
  );
}
