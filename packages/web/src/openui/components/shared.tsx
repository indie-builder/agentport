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
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from '../../components/ui/number-input.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select.js';
import { Skeleton } from '../../components/ui/skeleton.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table.js';
import { cn } from '../../lib/cn.js';

export type CardSource = { url?: string | undefined; title: string; sourceName: string };
export type RenderProps<P> = { props: P; renderNode: (value: unknown) => React.ReactNode; statementId?: string };
export type AnyRenderer = React.ComponentType<RenderProps<never>>;
export type DefaultSyncEntry = {
  formName?: string | undefined;
  componentType?: string | undefined;
  name: string;
  value: unknown;
};

export const CardSourceContext = React.createContext<readonly CardSource[]>([]);
export const DefaultSyncContext = React.createContext<{
  runDefaultSync: (fn: () => void, entry?: DefaultSyncEntry) => void;
  subscribeSync: (listener: () => void) => () => void;
  getSyncEpoch: () => number;
}>({
  runDefaultSync: (fn) => fn(),
  subscribeSync: () => () => undefined,
  getSyncEpoch: () => 0,
});
export const NESTED_CARD_CLS =
  'cds-card-surface bg-surface has-[.cds-card-surface]:transform-none has-[.cds-card-surface]:bg-transparent has-[.cds-card-surface]:p-0 has-[.cds-card-surface]:shadow-none';

export const childProps = <T = Record<string, unknown>,>(node: unknown): T | undefined => {
  const c = typeof node === 'object' && node !== null ? (node as { type?: unknown; props?: unknown }) : undefined;
  return c?.type === 'element' ? ((c.props ?? {}) as T) : undefined;
};
export const parseItems = <T extends object>(items: unknown[] | undefined, keep?: (x: T) => boolean): T[] =>
  (items ?? []).map((raw) => childProps<T>(raw)).filter((x): x is T => Boolean(x) && (!keep || keep(x as T)));
export const asArray = <T,>(v: T | T[] | null | undefined): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
export const safeUrl = (v: unknown): string | null => (typeof v === 'string' && v && isSafeOpenUrl(v) ? v : null);
export const str = (v: unknown, fallback = ''): string =>
  typeof v === 'string'
    ? v
    : typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint'
      ? String(v)
      : fallback;
export const isActionPlan = (a: unknown): a is { steps: Array<Record<string, unknown>> } =>
  typeof a === 'object' && a !== null && Array.isArray((a as { steps?: unknown }).steps);

export function uniqueKeys<T>(items: readonly T[], baseOf: (x: T, i: number) => string, sep = '-') {
  const seen = new Map<string, number>();
  return items.map((x, i) => {
    const b = baseOf(x, i);
    const n = (seen.get(b) ?? 0) + 1;
    seen.set(b, n);
    return n === 1 ? b : `${b}${sep}${n}`;
  });
}

export function withItemContext(action: unknown, context: Record<string, unknown>): unknown {
  const filled = Object.fromEntries(Object.entries(context).filter(([, v]) => v !== undefined));
  if (action == null) return { type: BuiltinActionType.ContinueConversation, params: filled };
  if (isActionPlan(action)) {
    if (!Object.keys(filled).length) return action;
    const suffix = `Selected item: ${JSON.stringify(filled)}`;
    const append = (c: unknown) => (c == null ? suffix : `${typeof c === 'string' ? c : JSON.stringify(c)}\n${suffix}`);
    return {
      ...action,
      steps: action.steps.map((s) => (s.type === ACTION_STEPS.ToAssistant ? { ...s, context: append(s.context) } : s)),
    };
  }
  const l = action as { type?: string; params?: Record<string, unknown>; url?: string };
  return {
    type: l.type ?? BuiltinActionType.ContinueConversation,
    params: { ...l.params, ...(l.url !== undefined ? { url: l.url } : {}), ...filled },
  };
}

const TEXT_SIZES = { xs: 'text-xs', sm: 'text-sm', md: 'text-base', lg: 'text-lg' } as const;
const SUBTEXT_TONES = { positive: 'text-success', negative: 'text-danger', neutral: 'text-muted-foreground' } as const;
export type TextSize = keyof typeof TEXT_SIZES;
export const metricTone = (s?: string): keyof typeof SUBTEXT_TONES =>
  s?.startsWith('+') ? 'positive' : s?.startsWith('-') ? 'negative' : 'neutral';

export const ValueText = (p: {
  value: string;
  subtext?: string | undefined;
  numeric?: boolean;
  size?: TextSize;
  bold?: boolean;
  subtextTone?: keyof typeof SUBTEXT_TONES;
  className?: string;
}) => (
  <div className={cn('flex min-w-0 flex-col gap-0.5', p.className)}>
    <span
      className={cn(
        TEXT_SIZES[p.size ?? 'md'],
        p.bold ? 'font-semibold' : 'font-normal',
        'text-fg break-words',
        p.numeric && 'font-mono tabular-nums',
      )}
    >
      {p.value}
    </span>
    {p.subtext ? (
      <span className={cn('text-sm', SUBTEXT_TONES[p.subtextTone ?? 'neutral'], p.numeric && 'font-mono tabular-nums')}>
        {p.subtext}
      </span>
    ) : null}
  </div>
);

export const SimpleTable = (p: {
  headers: ReadonlyArray<{ key: string; label: string; numeric?: boolean }>;
  rows: ReadonlyArray<{ key: string; cells: React.ReactNode[] }>;
  headCls?: string;
}) => (
  <Table>
    <TableHeader>
      <TableRow>
        {p.headers.map((h) => (
          <TableHead key={h.key} className={cn(p.headCls, 'text-muted-foreground', h.numeric && 'text-right')}>
            {h.label}
          </TableHead>
        ))}
      </TableRow>
    </TableHeader>
    <TableBody>
      {p.rows.map((r) => (
        <TableRow key={r.key} hover="none">
          {p.headers.map((h, ci) => (
            <TableCell
              key={h.key}
              className={
                h.numeric ? 'text-right font-mono tabular-nums whitespace-nowrap' : 'break-words whitespace-normal'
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

export const CarouselShell = (p: {
  label: string;
  gap?: 'variable';
  style?: React.CSSProperties;
  children: React.ReactNode;
}) => (
  <Carousel aria-label={p.label} align="start" className="@container min-w-0">
    <CarouselViewport>
      <CarouselContent
        padding="y"
        {...(p.gap ? { gap: p.gap } : {})}
        {...(p.style ? { style: p.style } : {})}
        className="ml-0"
      >
        {p.children}
      </CarouselContent>
    </CarouselViewport>
    <div className="mt-2 flex items-center justify-end gap-1">
      <CarouselPrevious position="inline" />
      <CarouselNext position="inline" />
    </div>
  </Carousel>
);

const CAROUSEL_BASIS = {
  overview: 'basis-60 @max-[30rem]:basis-50',
  medium: 'basis-80',
  small: 'basis-70',
} as const;

export function CardBlockGrid(p: {
  layout: 'grid' | 'carousel';
  responsive: boolean;
  gap?: number | string | undefined;
  count: number;
  size?: keyof typeof CAROUSEL_BASIS;
  children: React.ReactNode;
}) {
  const gapVal = p.gap === undefined ? undefined : typeof p.gap === 'number' ? `${p.gap}px` : p.gap;
  if (p.layout === 'carousel') {
    const size = p.size ?? 'small';
    const itemCls =
      size === 'overview'
        ? CAROUSEL_BASIS.overview
        : p.responsive
          ? 'basis-4/5 @min-[481px]:basis-[calc((100%_-_var(--carousel-gap))/2)]'
          : CAROUSEL_BASIS[size];
    const items = React.Children.toArray(p.children);
    const keys = uniqueKeys(items, (c) => (React.isValidElement(c) && c.key != null ? String(c.key) : str(c, 'item')));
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
  const colsCls = p.responsive
    ? cn(
        'grid-cols-1 @min-[481px]:grid-cols-2',
        p.count % 2 === 1 && p.count > 1 && '@min-[481px]:[&>*:last-child]:col-span-2',
      )
    : p.count > 1
      ? 'grid-cols-2'
      : 'grid-cols-1';
  return (
    <div className="@container min-w-0 pt-2">
      <div
        className={cn('grid', gapVal !== undefined ? 'gap-(--openui-card-gap)' : 'gap-3', colsCls)}
        style={gapVal !== undefined ? ({ '--openui-card-gap': gapVal } as React.CSSProperties) : undefined}
      >
        {p.children}
      </div>
    </div>
  );
}

export function BlockCard(p: {
  clickable: boolean;
  onActivate?: (() => void) | undefined;
  children: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
}) {
  const surface = cn(
    'cds-card-surface flex h-full min-w-0 flex-col gap-3 rounded-card bg-surface p-3 text-left',
    p.className,
  );
  if (!p.clickable)
    return (
      <div className={surface}>
        {p.children}
        {p.footer}
      </div>
    );
  const split = p.footer !== undefined && p.footer !== null && p.footer !== false;
  const body = (
    <ButtonPrimitive
      render={<div />}
      className={cn(
        split
          ? 'flex min-w-0 flex-1 cursor-pointer flex-col gap-3 rounded-card text-left'
          : cn(surface, 'cursor-pointer'),
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
      )}
      onClick={(e) =>
        !(e.target instanceof Element && e.target.closest('button, a, input, textarea, select')) && p.onActivate?.()
      }
    >
      {p.children}
    </ButtonPrimitive>
  );
  return split ? (
    <div className={surface}>
      {body}
      {p.footer}
    </div>
  ) : (
    body
  );
}

const IMG = {
  reserved: [
    'aspect-[3/2] w-full overflow-hidden rounded-card bg-sunken',
    'aspect-[3/2] w-full overflow-y-auto rounded-card bg-sunken p-3',
    'h-full w-full object-contain',
    'text-xs',
  ],
  preview: [
    'flex max-h-[65vh] w-full items-center justify-center overflow-hidden rounded-card bg-sunken',
    'flex min-h-48 w-full items-center justify-center rounded-card bg-sunken p-4',
    'max-h-[65vh] w-auto max-w-full object-contain',
    'text-sm',
  ],
  thumb: [
    '',
    'flex aspect-square w-full items-center justify-center overflow-y-auto rounded-card bg-sunken p-3',
    'aspect-square w-full rounded-card object-cover',
    'text-xs',
  ],
  block: [
    'grid min-w-0 overflow-hidden rounded-card',
    'rounded-card bg-sunken p-3 text-center text-xs text-muted-foreground [overflow-wrap:anywhere]',
    'col-start-1 row-start-1 block h-auto w-full',
    '',
  ],
  icon: [
    'shrink-0 overflow-hidden rounded-icon bg-sunken',
    'shrink-0 rounded-icon bg-sunken',
    'h-full w-full object-cover',
    '',
  ],
} as const;

export function SafeImage(p: {
  src: string;
  alt: string;
  variant: keyof typeof IMG;
  className?: string;
  style?: React.CSSProperties;
}) {
  const [failed, setFailed] = React.useState(false);
  const [loaded, setLoaded] = React.useState(false);
  const url = safeUrl(p.src);
  const [wrapCls, fbCls, imgCls, altCls] = IMG[p.variant];
  if (failed || !url) {
    if (p.variant === 'icon') {
      return (
        <div
          role={p.alt ? 'img' : undefined}
          aria-label={p.alt || undefined}
          aria-hidden={p.alt ? undefined : true}
          className={cn(fbCls, p.className)}
          style={p.style}
        />
      );
    }
    if (p.variant === 'block') return p.alt ? <p className={fbCls}>{p.alt}</p> : null;
    return (
      <div className={fbCls}>
        {p.alt ? (
          <span className={cn('block text-center text-muted-foreground [overflow-wrap:anywhere]', altCls)}>
            {p.alt}
          </span>
        ) : null}
      </div>
    );
  }
  const img = (
    <img
      src={url}
      alt={p.alt}
      loading={p.variant === 'preview' ? undefined : 'lazy'}
      onLoad={p.variant === 'block' ? () => setLoaded(true) : undefined}
      onError={() => setFailed(true)}
      className={imgCls}
    />
  );
  if (!wrapCls) return img;
  return (
    <div className={cn(wrapCls, p.className)} style={p.style}>
      {p.variant === 'block' && !loaded ? (
        <Skeleton
          role="status"
          aria-busy="true"
          aria-label="图片加载中"
          className="col-start-1 row-start-1 h-48 w-full rounded-card"
        />
      ) : null}
      {img}
    </div>
  );
}

export const OpenUiSelect = (p: {
  value: string | null;
  items: Array<{ value: string; label: string }>;
  disabled: boolean;
  onChange: (v: string) => void;
  placeholder?: string;
  triggerProps: React.ComponentProps<typeof SelectTrigger>;
}) => (
  <Select
    value={p.value}
    items={p.items}
    disabled={p.disabled}
    onValueChange={(v) => p.onChange(typeof v === 'string' ? v : '')}
  >
    <SelectTrigger {...p.triggerProps} className="w-full">
      <SelectValue {...(p.placeholder !== undefined ? { placeholder: p.placeholder } : {})} />
    </SelectTrigger>
    <SelectContent>
      {p.items.map((o) => (
        <SelectItem key={o.value} value={o.value}>
          {o.label}
        </SelectItem>
      ))}
    </SelectContent>
  </Select>
);

export function OpenUiNumberInput(p: {
  value: unknown;
  onChange: (v: string) => void;
  onCommit?: (v: string) => void;
  disabled: boolean;
  bare?: boolean;
  name?: string;
  controlProps: Omit<React.ComponentProps<typeof NumberInputControl>, 'ref'>;
}) {
  const numRef = React.useRef<HTMLInputElement | null>(null);
  const num =
    typeof p.value === 'number'
      ? p.value
      : typeof p.value === 'string' && p.value.trim()
        ? Number(p.value.trim())
        : Number.NaN;
  return (
    <NumberInput
      {...(p.name ? { name: p.name } : {})}
      value={Number.isFinite(num) ? num : null}
      format={{ useGrouping: false, maximumFractionDigits: 12 }}
      disabled={p.disabled}
      cancelInputCommit={false}
      onValueChange={(next, d) => {
        const raw = numRef.current?.value.trim() ?? '';
        if (d.reason === 'input-commit' && raw && Number.isFinite(Number(raw))) return d.cancel();
        p.onChange(next === null ? '' : String(next));
      }}
      {...(p.onCommit ? { onValueCommit: (next) => p.onCommit?.(next === null ? '' : String(next)) } : {})}
    >
      <NumberInputGroup {...(p.bare ? { variant: 'bare' as const } : {})}>
        {p.bare ? null : <NumberInputDecrement />}
        <NumberInputControl ref={numRef} {...p.controlProps} />
        {p.bare ? null : <NumberInputIncrement />}
      </NumberInputGroup>
    </NumberInput>
  );
}
