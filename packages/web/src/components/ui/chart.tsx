'use client';

import * as React from 'react';
import type { TooltipValueType } from 'recharts';
import * as R from 'recharts';

import { cn } from '@/lib/cn';

const INITIAL_DIM = { width: 320, height: 200 } as const;
const SAFE_KEY = /^[A-Za-z0-9_-]+$/;
const CHART_CLS =
  "flex aspect-video justify-center text-xs [&_.recharts-cartesian-axis-tick_text]:fill-muted-foreground [&_.recharts-cartesian-grid_line[stroke='#ccc']]:stroke-border/50 [&_.recharts-curve.recharts-tooltip-cursor]:stroke-border [&_.recharts-dot[stroke='#fff']]:stroke-transparent [&_.recharts-layer]:outline-hidden [&_.recharts-polar-grid_[stroke='#ccc']]:stroke-border [&_.recharts-radial-bar-background-sector]:fill-muted [&_.recharts-rectangle.recharts-tooltip-cursor]:fill-muted [&_.recharts-reference-line_[stroke='#ccc']]:stroke-border [&_.recharts-sector]:outline-hidden [&_.recharts-sector[stroke='#fff']]:stroke-transparent [&_.recharts-surface:focus-visible]:outline-2 [&_.recharts-surface:focus-visible]:outline-offset-2 [&_.recharts-surface:focus-visible]:outline-ring";

export type ChartConfig = Record<
  string,
  { label?: React.ReactNode; icon?: React.ComponentType } & (
    { color?: string; theme?: never } | { color?: never; theme: { light: string; dark?: string } }
  )
>;

const ChartContext = React.createContext<{ config: ChartConfig } | null>(null);
const useChart = () => {
  const ctx = React.useContext(ChartContext);
  if (!ctx) throw new Error('useChart must be used within a <ChartContainer />');
  return ctx;
};

export const ChartTooltip = R.Tooltip;
export const ChartLegend = R.Legend;

export function ChartContainer({
  id,
  className,
  children,
  config,
  initialDimension = INITIAL_DIM,
  style,
  ...props
}: React.ComponentProps<'div'> & {
  config: ChartConfig;
  children: React.ComponentProps<typeof R.ResponsiveContainer>['children'];
  initialDimension?: { width: number; height: number };
}) {
  const uid = React.useId();
  const chartId = `chart-${id ?? uid.replace(/:/g, '')}`;
  const colorStyle: Record<string, string> = {};
  for (const [k, c] of Object.entries(config)) {
    if (!SAFE_KEY.test(k)) continue;
    const col = c.theme?.light ?? c.color;
    if (col) colorStyle[`--color-${k}`] = col;
  }
  const mergedStyle = Object.keys(colorStyle).length ? ({ ...colorStyle, ...style } as React.CSSProperties) : style;
  return (
    <ChartContext.Provider value={{ config }}>
      <div data-slot="chart" data-chart={chartId} className={cn(CHART_CLS, className)} style={mergedStyle} {...props}>
        <R.ResponsiveContainer initialDimension={initialDimension}>{children}</R.ResponsiveContainer>
      </div>
    </ChartContext.Provider>
  );
}

const pickKey = (...cs: unknown[]): string => {
  for (const c of cs) if (typeof c === 'string' || typeof c === 'number') return String(c);
  return 'value';
};

function resolveCfgKey(payload: unknown, key: string): string {
  if (typeof payload !== 'object' || payload === null) return key;
  const p = payload as Record<string, unknown>;
  const inner =
    typeof p.payload === 'object' && p.payload !== null ? (p.payload as Record<string, unknown>) : undefined;
  return typeof p[key] === 'string' ? p[key] : inner && typeof inner[key] === 'string' ? inner[key] : key;
}

function getCfg(config: ChartConfig, payload: unknown, key: string) {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const lk = resolveCfgKey(payload, key);
  return lk in config ? config[lk] : config[key];
}

const keyPart = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');

export function ChartTooltipContent({
  active,
  payload,
  className,
  indicator = 'dot',
  hideLabel = false,
  hideIndicator = false,
  label,
  labelFormatter,
  labelClassName,
  formatter,
  color,
  nameKey,
  nameFormatter,
  labelKey,
  style,
}: React.ComponentProps<typeof R.Tooltip> &
  React.ComponentProps<'div'> & {
    hideLabel?: boolean;
    hideIndicator?: boolean;
    indicator?: 'line' | 'dot' | 'dashed';
    nameKey?: string;
    nameFormatter?: (name: string) => string;
    labelKey?: string;
  } & Omit<R.DefaultTooltipContentProps<TooltipValueType, number | string>, 'accessibilityLayer'>) {
  const { config } = useChart();
  const tooltipLabel = React.useMemo(() => {
    if (hideLabel || !payload?.length) return null;
    const [item] = payload;
    const val =
      !labelKey && typeof label === 'string'
        ? (config[label]?.label ?? label)
        : getCfg(config, item, pickKey(labelKey, item?.dataKey, item?.name))?.label;
    const node = labelFormatter ? labelFormatter(val, payload) : val;
    return node ? <div className={cn('font-medium', labelClassName)}>{node}</div> : null;
  }, [label, labelFormatter, payload, hideLabel, labelClassName, config, labelKey]);

  if (!active || !payload?.length) return null;
  const nest = payload.length === 1 && indicator !== 'dot';
  const seen = new Map<string, number>();
  const rows = [];
  for (const item of payload) {
    if (item.type === 'none') continue;
    const k = pickKey(nameKey, item.name, item.dataKey);
    const base = `${resolveCfgKey(item, k)}-${keyPart(item.dataKey)}-${keyPart(item.name)}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    rows.push({ item, cfg: getCfg(config, item, k), rowKey: count === 1 ? base : `${base}#${count}` });
  }

  return (
    <div
      className={cn(
        'grid min-w-32 items-start gap-1.5 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-md',
        className,
      )}
      style={style}
    >
      {!nest && tooltipLabel}
      <div className="grid gap-1.5">
        {rows.map(({ item, cfg, rowKey }, idx) => {
          const c = color ?? item.payload?.fill ?? item.color;
          return (
            <div
              key={rowKey}
              className={cn(
                'flex w-full flex-wrap items-stretch gap-2 [&>svg]:h-2.5 [&>svg]:w-2.5 [&>svg]:text-muted-foreground',
                indicator === 'dot' && 'items-center',
              )}
            >
              {formatter && item?.value !== undefined && item.name ? (
                formatter(item.value, item.name, item, idx, item.payload)
              ) : (
                <>
                  {cfg?.icon ? (
                    <cfg.icon />
                  ) : (
                    !hideIndicator && (
                      <div
                        className={cn('shrink-0 rounded-[2px] border-(--color-border) bg-(--color-bg)', {
                          'h-2.5 w-2.5': indicator === 'dot',
                          'w-1': indicator === 'line',
                          'w-0 border-[1.5px] border-dashed bg-transparent': indicator === 'dashed',
                          'my-0.5': nest && indicator === 'dashed',
                        })}
                        style={{ '--color-bg': c, '--color-border': c } as React.CSSProperties}
                      />
                    )
                  )}
                  <div className={cn('flex flex-1 justify-between', nest ? 'items-end' : 'items-center')}>
                    <div className="grid gap-1.5">
                      {nest && tooltipLabel}
                      <span className="text-muted-foreground">
                        {nameFormatter ? nameFormatter(`${item.name ?? ''}`) : (cfg?.label ?? item.name)}
                      </span>
                    </div>
                    {item.value != null && (
                      <span className="font-mono font-medium text-foreground tabular-nums">
                        {typeof item.value === 'number' ? item.value.toLocaleString() : String(item.value)}
                      </span>
                    )}
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ChartLegendContent({
  className,
  hideIcon = false,
  payload,
  verticalAlign = 'bottom',
  nameKey,
}: React.ComponentProps<'div'> & { hideIcon?: boolean; nameKey?: string } & R.DefaultLegendContentProps) {
  const { config } = useChart();
  if (!payload?.length) return null;
  const seen = new Map<string, number>();
  const rows = [];
  for (const item of payload) {
    if (item.type === 'none') continue;
    const k = pickKey(nameKey, item.dataKey);
    const base = `${resolveCfgKey(item, k)}-${keyPart(item.dataKey)}-${keyPart(item.value)}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    rows.push({ item, cfg: getCfg(config, item, k), rowKey: count === 1 ? base : `${base}#${count}` });
  }
  return (
    <div className={cn('flex items-center justify-center gap-4', verticalAlign === 'top' ? 'pb-3' : 'pt-3', className)}>
      {rows.map(({ item, cfg, rowKey }) => (
        <div
          key={rowKey}
          className="flex items-center gap-1.5 text-muted-foreground [&>svg]:h-3 [&>svg]:w-3 [&>svg]:text-muted-foreground"
        >
          {cfg?.icon && !hideIcon ? (
            <cfg.icon />
          ) : (
            <div className="h-2 w-2 shrink-0 rounded-[2px]" style={{ backgroundColor: item.color }} />
          )}
          {cfg?.label}
        </div>
      ))}
    </div>
  );
}
