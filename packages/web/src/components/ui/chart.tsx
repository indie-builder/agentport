'use client';

import * as React from 'react';
import type { TooltipValueType } from 'recharts';
import * as R from 'recharts';
import { cn } from '@/lib/cn';

const THEMES = { light: '', dark: '.dark' } as const;
const INITIAL_DIM = { width: 320, height: 200 } as const;
const SAFE_KEY = /^[A-Za-z0-9_-]+$/;
const CHART_CLS =
  "flex aspect-video justify-center text-xs [&_.recharts-cartesian-axis-tick_text]:fill-muted-foreground [&_.recharts-cartesian-grid_line[stroke='#ccc']]:stroke-border/50 [&_.recharts-curve.recharts-tooltip-cursor]:stroke-border [&_.recharts-dot[stroke='#fff']]:stroke-transparent [&_.recharts-layer]:outline-hidden [&_.recharts-polar-grid_[stroke='#ccc']]:stroke-border [&_.recharts-radial-bar-background-sector]:fill-muted [&_.recharts-rectangle.recharts-tooltip-cursor]:fill-muted [&_.recharts-reference-line_[stroke='#ccc']]:stroke-border [&_.recharts-sector]:outline-hidden [&_.recharts-sector[stroke='#fff']]:stroke-transparent [&_.recharts-surface:focus-visible]:outline-2 [&_.recharts-surface:focus-visible]:outline-offset-2 [&_.recharts-surface:focus-visible]:outline-ring";

export type ChartConfig = Record<
  string,
  { label?: React.ReactNode; icon?: React.ComponentType } & (
    | { color?: string; theme?: never }
    | { color?: never; theme: Record<keyof typeof THEMES, string> }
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
  ...props
}: React.ComponentProps<'div'> & {
  config: ChartConfig;
  children: React.ComponentProps<typeof R.ResponsiveContainer>['children'];
  initialDimension?: { width: number; height: number };
}) {
  const uid = React.useId();
  const chartId = `chart-${id ?? uid.replace(/:/g, '')}`;
  const entries = Object.entries(config).filter(
    ([k, c]) => SAFE_KEY.test(k) && (c.theme ?? c.color),
  );
  const css = entries.length
    ? Object.entries(THEMES)
        .map(
          ([t, p]) =>
            `${p} [data-chart=${chartId}] {\n${entries
              .map(([k, c]) => {
                const col = c.theme?.[t as keyof typeof c.theme] ?? c.color;
                return col ? `  --color-${k}: ${col};` : null;
              })
              .join('\n')}\n}`,
        )
        .join('\n')
    : null;
  return (
    <ChartContext.Provider value={{ config }}>
      <div data-slot="chart" data-chart={chartId} className={cn(CHART_CLS, className)} {...props}>
        {css && <style dangerouslySetInnerHTML={{ __html: css }} />}
        <R.ResponsiveContainer initialDimension={initialDimension}>
          {children}
        </R.ResponsiveContainer>
      </div>
    </ChartContext.Provider>
  );
}

function getCfg(config: ChartConfig, payload: unknown, key: string) {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const inner =
    'payload' in payload && typeof payload.payload === 'object' && payload.payload !== null
      ? payload.payload
      : undefined;
  const lk =
    key in payload && typeof payload[key as keyof typeof payload] === 'string'
      ? (payload[key as keyof typeof payload] as string)
      : inner && key in inner && typeof inner[key as keyof typeof inner] === 'string'
        ? (inner[key as keyof typeof inner] as string)
        : key;
  return lk in config ? config[lk] : config[key];
}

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
        : getCfg(config, item, `${labelKey ?? item?.dataKey ?? item?.name ?? 'value'}`)?.label;
    if (labelFormatter)
      return (
        <div className={cn('font-medium', labelClassName)}>{labelFormatter(val, payload)}</div>
      );
    return val ? <div className={cn('font-medium', labelClassName)}>{val}</div> : null;
  }, [label, labelFormatter, payload, hideLabel, labelClassName, config, labelKey]);

  if (!active || !payload?.length) return null;
  const nest = payload.length === 1 && indicator !== 'dot';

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
        {payload
          .filter((i) => i.type !== 'none')
          .map((item, idx) => {
            const cfg = getCfg(config, item, `${nameKey ?? item.name ?? item.dataKey ?? 'value'}`);
            const c = color ?? item.payload?.fill ?? item.color;
            return (
              <div
                key={idx}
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
                          className={cn(
                            'shrink-0 rounded-[2px] border-(--color-border) bg-(--color-bg)',
                            {
                              'h-2.5 w-2.5': indicator === 'dot',
                              'w-1': indicator === 'line',
                              'w-0 border-[1.5px] border-dashed bg-transparent':
                                indicator === 'dashed',
                              'my-0.5': nest && indicator === 'dashed',
                            },
                          )}
                          style={{ '--color-bg': c, '--color-border': c } as React.CSSProperties}
                        />
                      )
                    )}
                    <div
                      className={cn(
                        'flex flex-1 justify-between',
                        nest ? 'items-end' : 'items-center',
                      )}
                    >
                      <div className="grid gap-1.5">
                        {nest && tooltipLabel}
                        <span className="text-muted-foreground">
                          {nameFormatter
                            ? nameFormatter(`${item.name ?? ''}`)
                            : (cfg?.label ?? item.name)}
                        </span>
                      </div>
                      {item.value != null && (
                        <span className="font-mono font-medium text-foreground tabular-nums">
                          {typeof item.value === 'number'
                            ? item.value.toLocaleString()
                            : String(item.value)}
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
}: React.ComponentProps<'div'> & {
  hideIcon?: boolean;
  nameKey?: string;
} & R.DefaultLegendContentProps) {
  const { config } = useChart();
  if (!payload?.length) return null;
  return (
    <div
      className={cn(
        'flex items-center justify-center gap-4',
        verticalAlign === 'top' ? 'pb-3' : 'pt-3',
        className,
      )}
    >
      {payload
        .filter((i) => i.type !== 'none')
        .map((item, idx) => {
          const cfg = getCfg(config, item, `${nameKey ?? item.dataKey ?? 'value'}`);
          return (
            <div
              key={idx}
              className="flex items-center gap-1.5 text-muted-foreground [&>svg]:h-3 [&>svg]:w-3 [&>svg]:text-muted-foreground"
            >
              {cfg?.icon && !hideIcon ? (
                <cfg.icon />
              ) : (
                <div
                  className="h-2 w-2 shrink-0 rounded-[2px]"
                  style={{ backgroundColor: item.color }}
                />
              )}
              {cfg?.label}
            </div>
          );
        })}
    </div>
  );
}
