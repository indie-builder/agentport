import { isSafeOpenUrl } from '@agentport/shared';
import {
  ACTION_STEPS,
  BuiltinActionType,
  builtInValidators,
  type ParsedRule,
  useIsStreaming,
  useSetFieldValue,
  type ValidatorFn,
} from '@openuidev/react-lang';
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
import { Skeleton } from '../../components/ui/skeleton.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table.js';
import { cn } from '../../lib/cn.js';

export type CardSource = { url?: string | undefined; title: string; sourceName: string };
export const CardSourceContext = React.createContext<readonly CardSource[]>([]);
export interface RenderProps<P> {
  props: P;
  renderNode: (value: unknown) => React.ReactNode;
  statementId?: string;
}
export type AnyRenderer = React.ComponentType<RenderProps<never>>;
export const EMPTY_RULES: readonly ParsedRule[] = [];
export const INVALID_DATE = '__openui_invalid_date__';
export const INVALID_DATE_RULES: readonly ParsedRule[] = [{ type: 'validDate' }];

const checkSliderBound = (v: unknown, arg: number | string | undefined, kind: 'min' | 'max') => {
  if (v == null || (Array.isArray(v) && !v.length)) return undefined;
  if (!Array.isArray(v)) return builtInValidators[kind]?.(v, arg);
  const b = Number(arg);
  const fails = v.some((x) => {
    const n = typeof x === 'number' ? x : Number.parseFloat(String(x));
    return !Number.isNaN(n) && (kind === 'min' ? n < b : n > b);
  });
  return fails ? (kind === 'min' ? `Must be at least ${b}` : `Must be no more than ${b}`) : undefined;
};

export const FORM_VALIDATORS: Record<string, ValidatorFn> = {
  validDate: (v) => (v === INVALID_DATE ? '请输入有效的日期' : undefined),
  sliderNumeric: (v) =>
    v == null || (Array.isArray(v) && !v.length)
      ? undefined
      : Array.isArray(v)
        ? v.every((x) => typeof x === 'number' && Number.isFinite(x))
          ? undefined
          : 'Must be a number'
        : builtInValidators.numeric?.(v),
  sliderMin: (v, a) => checkSliderBound(v, a, 'min'),
  sliderMax: (v, a) => checkSliderBound(v, a, 'max'),
};

export const parseItems = <T extends object>(items: unknown[] | undefined, keep?: (x: T) => boolean): T[] =>
  (items ?? []).map((raw) => childProps<T>(raw)).filter((x): x is T => Boolean(x) && (!keep || keep(x as T)));

export interface DefaultSyncEntry {
  formName?: string | undefined;
  componentType?: string | undefined;
  name: string;
  value: unknown;
}

export interface DefaultSyncContextValue {
  runDefaultSync: (fn: () => void, entry?: DefaultSyncEntry) => void;
  syncEpoch: number;
}

export const DefaultSyncContext = React.createContext<DefaultSyncContextValue>({
  runDefaultSync: (fn) => fn(),
  syncEpoch: 0,
});

export function useSyncDefaultValue({
  formName,
  componentType,
  name,
  existingValue,
  defaultValue,
}: {
  formName?: string;
  componentType?: string;
  name: string;
  existingValue: unknown;
  defaultValue: unknown;
}) {
  const setFieldValue = useSetFieldValue();
  const isStreaming = useIsStreaming();
  const { runDefaultSync, syncEpoch } = React.useContext(DefaultSyncContext);
  React.useEffect(() => {
    if (!isStreaming && existingValue === undefined && defaultValue !== undefined) {
      runDefaultSync(() => setFieldValue(formName, componentType, name, defaultValue, false), {
        formName,
        componentType,
        name,
        value: defaultValue,
      });
    }
  }, [
    defaultValue,
    existingValue,
    formName,
    componentType,
    name,
    isStreaming,
    setFieldValue,
    runDefaultSync,
    syncEpoch,
  ]);
}

export const NESTED_CARD_CLS =
  'cds-card-surface bg-surface has-[.cds-card-surface]:transform-none has-[.cds-card-surface]:bg-transparent has-[.cds-card-surface]:p-0 has-[.cds-card-surface]:shadow-none';

export function childProps<T = Record<string, unknown>>(node: unknown): T | undefined {
  if (typeof node !== 'object' || node === null) return undefined;
  const c = node as { type?: unknown; props?: unknown };
  return c.type === 'element' ? ((c.props ?? {}) as T) : undefined;
}

export const asArray = <T,>(v: T | T[] | null | undefined): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
export const safeUrl = (v: unknown): string | null => (typeof v === 'string' && v && isSafeOpenUrl(v) ? v : null);
export const str = (v: unknown, fallback = ''): string =>
  typeof v === 'string'
    ? v
    : typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint'
      ? String(v)
      : fallback;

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
    params: { ...l.params, ...(l.url !== undefined ? { url: l.url } : {}), ...filled },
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
        : (subtextTone === undefined || subtextTone === 'neutral') && 'text-muted-foreground';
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
      {subtext ? <span className={cn('text-sm', tone, numeric && 'font-mono tabular-nums')}>{subtext}</span> : null}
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
            <TableHead key={h.key} className={cn(headCls, 'text-muted-foreground', h.numeric && 'text-right')}>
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
        <CarouselContent padding="y" {...(gap ? { gap } : {})} {...(style ? { style } : {})} className="ml-0">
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
        style={gapVal !== undefined ? ({ '--openui-card-gap': gapVal } as React.CSSProperties) : undefined}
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
        if (e.target instanceof Element && e.target.closest('button, a, input, textarea, select')) return;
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

const IMG_STYLES = {
  reserved: {
    wrap: 'aspect-[3/2] w-full overflow-hidden rounded-card bg-sunken',
    fb: 'aspect-[3/2] w-full overflow-y-auto rounded-card bg-sunken p-3',
    img: 'h-full w-full object-contain',
    alt: 'text-xs',
  },
  preview: {
    wrap: 'flex max-h-[65vh] w-full items-center justify-center overflow-hidden rounded-card bg-sunken',
    fb: 'flex min-h-48 w-full items-center justify-center rounded-card bg-sunken p-4',
    img: 'max-h-[65vh] w-auto max-w-full object-contain',
    alt: 'text-sm',
  },
  thumb: {
    wrap: '',
    fb: 'flex aspect-square w-full items-center justify-center overflow-y-auto rounded-card bg-sunken p-3',
    img: 'aspect-square w-full rounded-card object-cover',
    alt: 'text-xs',
  },
} as const;

export function SafeImage({
  src,
  alt,
  variant,
  className,
  style,
}: {
  src: string;
  alt: string;
  variant: 'reserved' | 'block' | 'thumb' | 'preview' | 'icon';
  className?: string;
  style?: React.CSSProperties;
}) {
  const [failed, setFailed] = React.useState(false);
  const [loaded, setLoaded] = React.useState(false);
  const url = safeUrl(src);
  if (failed || !url) {
    if (variant === 'icon') {
      return (
        <div
          role={alt ? 'img' : undefined}
          aria-label={alt || undefined}
          aria-hidden={alt ? undefined : true}
          className={cn('shrink-0 rounded-icon bg-sunken', className)}
          style={style}
        />
      );
    }
    if (variant === 'block')
      return alt ? (
        <p className="rounded-card bg-sunken p-3 text-center text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {alt}
        </p>
      ) : null;
    const s = IMG_STYLES[variant];
    return (
      <div className={s.fb}>
        {alt ? (
          <span className={cn('block text-center text-muted-foreground [overflow-wrap:anywhere]', s.alt)}>{alt}</span>
        ) : null}
      </div>
    );
  }
  if (variant === 'icon') {
    return (
      <div className={cn('shrink-0 overflow-hidden rounded-icon bg-sunken', className)} style={style}>
        <img
          src={url}
          alt={alt}
          loading="lazy"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      </div>
    );
  }
  if (variant === 'block') {
    return (
      <div className="grid min-w-0 overflow-hidden rounded-card">
        {!loaded ? (
          <Skeleton
            role="status"
            aria-busy="true"
            aria-label="图片加载中"
            className="col-start-1 row-start-1 h-48 w-full rounded-card"
          />
        ) : null}
        <img
          src={url}
          alt={alt}
          loading="lazy"
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          className="col-start-1 row-start-1 block h-auto w-full"
        />
      </div>
    );
  }
  const s = IMG_STYLES[variant];
  const img = (
    <img
      src={url}
      alt={alt}
      loading={variant === 'preview' ? undefined : 'lazy'}
      onError={() => setFailed(true)}
      className={s.img}
    />
  );
  return s.wrap ? <div className={s.wrap}>{img}</div> : img;
}
