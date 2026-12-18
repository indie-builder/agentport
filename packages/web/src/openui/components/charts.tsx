import { useIsQueryLoading } from '@openuidev/react-lang';
import * as React from 'react';
import * as R from 'recharts';

import { cn } from '@/lib/cn';

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/motion-collapsible.js';
import {
  type ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from '../../components/ui/chart.js';
import { Skeleton } from '../../components/ui/skeleton.js';
import { type AnyRenderer, asArray, childProps, type RenderProps, SimpleTable, str } from './shared.js';

const DEFAULT_H = 256;
const TONES = [
  'var(--color-chart-runs)',
  'color-mix(in srgb, var(--color-fg) 80%, var(--color-surface))',
  'var(--color-muted-foreground)',
  'color-mix(in srgb, var(--color-fg) 62%, var(--color-surface))',
  'color-mix(in srgb, var(--color-fg) 50%, var(--color-surface))',
] as const;
const SCATTER_SHAPES = ['circle', 'square', 'triangle', 'diamond', 'cross', 'star', 'wye'] as const;
const AXIS = {
  tickLine: false,
  axisLine: false,
  tick: { fontSize: 'var(--text-xs)' },
  tickMargin: 6,
  minTickGap: 8,
} as const;
const ACTIVE_DOT = { r: 4, strokeWidth: 2, stroke: 'var(--color-surface)' };

const tone = (i: number) => TONES[i % TONES.length] ?? TONES[0];
const dash = (i: number) => (i === 0 ? undefined : `${i + 2} 3`);
const finiteVal = (v: unknown) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};

const HatchPattern = (p: { id: string; index: number }) => {
  const size = 6 + (p.index % 3) * 2;
  return (
    <pattern
      id={p.id}
      width={size}
      height={size}
      patternUnits="userSpaceOnUse"
      patternTransform={`rotate(${45 + p.index * 15})`}
    >
      <rect width={size} height={size} fill="var(--color-surface)" />
      <line x1={0} y1={0} x2={0} y2={size} stroke={tone(p.index)} strokeWidth={2} />
    </pattern>
  );
};

function useChartMedia(count: number, kind: 'line' | 'fill') {
  const uid = `openui-c-${React.useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return React.useMemo(() => {
    const icons: React.ComponentType[] = Array.from({ length: count }, (_, i) => () => {
      const d = dash(i);
      const w = kind === 'line' && d ? d.split(' ').reduce((t, x) => t + Number(x), 0) : 12;
      const pid = `${uid}-l-${i}`;
      return (
        <svg width={12} height={12} viewBox={`0 0 ${w} 12`} aria-hidden="true">
          {kind === 'line' ? (
            <line x1={0} y1={6} x2={w} y2={6} stroke={tone(i)} strokeWidth={2} strokeDasharray={d} />
          ) : i === 0 ? (
            <rect width={12} height={12} rx={2} fill={tone(i)} />
          ) : (
            <>
              <defs>
                <HatchPattern id={pid} index={i} />
              </defs>
              <rect width={12} height={12} rx={2} fill={`url(#${pid})`} />
            </>
          )}
        </svg>
      );
    });
    const patterns = (
      <defs>
        {Array.from({ length: count }, (_, i) => (
          <HatchPattern key={`${uid}-h-${i}`} id={`${uid}-h-${i}`} index={i} />
        ))}
      </defs>
    );
    return { icons, patterns, fill: (i: number) => (i > 0 ? `url(#${uid}-h-${i})` : tone(i)) };
  }, [count, kind, uid]);
}

type SeriesEntry = { key: string; label: string; sortKey: string; category: string; values: (number | null)[] };
type ChartRow = { category: string; [key: string]: string | number | null };
type XYProps = {
  labels: string[];
  series: unknown[];
  variant?: string;
  xLabel?: string;
  yLabel?: string;
  height?: number;
  stackGroups?: Record<string, string>;
};
type SliceProps = {
  labels: string[];
  values: number[];
  variant?: 'pie' | 'donut';
  appearance?: 'circular' | 'semiCircular';
};

function dedupeEntries<T>(items: readonly T[], nameOf: (x: T) => string) {
  const seen = new Map<string, number>();
  return items.map((item, i) => {
    const cat = nameOf(item);
    const n = (seen.get(cat) ?? 0) + 1;
    seen.set(cat, n);
    return { item, key: `s${i}`, label: n === 1 ? cat : `${cat} (${n})`, sortKey: n === 1 ? cat : `${cat}·${n}` };
  });
}

function normalizeXY(rawLabels: unknown, rawSeries: unknown): { labels: string[]; series: SeriesEntry[] } {
  const inLabels = asArray(rawLabels ?? []).map((l) => str(l));
  const rows = asArray(rawSeries ?? []);
  const isTab = rows.length > 0 && Array.isArray(rows[0]);
  const tab = isTab ? rows.filter((r): r is unknown[] => Array.isArray(r)) : [];
  const items = isTab
    ? Array.from({ length: Math.max(inLabels.length - 1, ...tab.map((r) => Math.max(0, r.length - 1))) }, (_, i) => ({
        category: inLabels[i + 1] ?? `系列 ${i + 1}`,
        values: tab.map((r) => finiteVal(r[i + 1])),
      }))
    : rows
        .map((n) => childProps<{ category: string; values: unknown }>(n))
        .filter((s): s is { category: string; values: unknown } => !!s && typeof s.category === 'string')
        .map((s) => ({ category: s.category, values: asArray(s.values ?? []).map(finiteVal) }));
  return {
    labels: isTab ? tab.map((r) => str(r[0])) : inLabels,
    series: dedupeEntries(items, (s) => s.category).map(({ item, key, label, sortKey }) => ({
      key,
      label,
      sortKey,
      category: item.category,
      values: item.values,
    })),
  };
}

const buildConfig = (
  entries: ReadonlyArray<{ key: string; label: string }>,
  icons: readonly React.ComponentType[],
): ChartConfig =>
  Object.fromEntries(
    entries.map((e, i) => [e.key, { label: e.label, color: tone(i), icon: icons[i] ?? (() => null) }]),
  );

const chartLegend = (config: ChartConfig, opts?: { series?: SeriesEntry[]; nameKey?: string; sort?: boolean }) => {
  const map = new Map((opts?.series ?? []).map((s) => [s.key, s.sortKey]));
  const itemSorter = (item: R.LegendPayload) => {
    const v = `${item.value ?? ''}`;
    const k = typeof item.dataKey === 'string' ? item.dataKey : v;
    return map.get(k) ?? map.get(v) ?? str(config[k]?.label ?? config[v]?.label ?? item.value);
  };
  return (
    <ChartLegend
      {...(opts?.sort === false ? {} : { itemSorter })}
      content={
        <ChartLegendContent
          {...(opts?.nameKey ? { nameKey: opts.nameKey } : {})}
          className="flex-wrap gap-x-4 gap-y-1"
        />
      }
    />
  );
};

const FrameCtx = React.createContext<{
  anchor: React.RefObject<HTMLDivElement | null>;
  portal: HTMLElement | null;
} | null>(null);

function fixedTooltipStyle(anchor: HTMLElement | null, coord?: { x?: number; y?: number }): React.CSSProperties {
  const base: React.CSSProperties = {
    position: 'fixed',
    zIndex: 50,
    pointerEvents: 'none',
    overflowWrap: 'anywhere',
    maxWidth: 'min(18rem, calc(100vw - 2rem))',
  };
  if (!anchor || typeof coord?.x !== 'number' || typeof coord?.y !== 'number' || typeof window === 'undefined')
    return { ...base, top: 8, left: 8 };
  const r = anchor.getBoundingClientRect();
  const [x, y, iw, ih] = [r.left + coord.x, r.top + coord.y, window.innerWidth, window.innerHeight];
  const [xOff, yOff] = [
    Math.max(8, Math.round(x > iw / 2 ? iw - x + 12 : x + 12)),
    Math.max(8, Math.round(y > ih / 2 ? ih - y + 12 : y - 12)),
  ];
  return {
    ...base,
    [x > iw / 2 ? 'right' : 'left']: xOff,
    maxWidth: Math.max(0, Math.min(288, iw - xOff - 8)),
    [y > ih / 2 ? 'bottom' : 'top']: yOff,
    maxHeight: Math.max(80, ih - yOff - 8),
    overflowY: 'auto',
  };
}

function FixedTooltipContent({
  coordinate,
  className,
  label,
  ...props
}: React.ComponentProps<typeof ChartTooltipContent> & { coordinate?: { x?: number; y?: number } }) {
  const tooltipStyle = fixedTooltipStyle(React.useContext(FrameCtx)?.anchor.current ?? null, coordinate);
  return (
    <ChartTooltipContent
      {...props}
      label={label}
      {...(typeof label === 'string' ? { labelFormatter: () => label } : {})}
      className={cn('min-w-0', className)}
      style={tooltipStyle}
    />
  );
}

const TooltipPortal = (props: React.ComponentProps<typeof ChartTooltip>) => (
  <ChartTooltip {...props} portal={React.useContext(FrameCtx)?.portal ?? null} />
);
const tip = (props?: React.ComponentProps<typeof FixedTooltipContent>) => (
  <TooltipPortal content={<FixedTooltipContent {...props} />} />
);

function ChartFrame(p: {
  empty: boolean;
  config: ChartConfig;
  height?: number | undefined;
  xLabel?: string | undefined;
  yLabel?: string | undefined;
  dataAppearance?: string | undefined;
  dataVariant?: string | undefined;
  columns: Array<{ key: string; label: string }>;
  rows: ChartRow[];
  rowLabel?: string;
  children: React.ComponentProps<typeof ChartContainer>['children'];
}) {
  const loading = useIsQueryLoading();
  const anchor = React.useRef<HTMLDivElement | null>(null);
  const portal = typeof document !== 'undefined' ? document.body : null;
  const frame = React.useMemo(() => ({ anchor, portal }), [portal]);
  const h = p.height ?? DEFAULT_H;
  const hStyle = { '--chart-h': `${h}px` } as React.CSSProperties;
  if (p.empty) {
    return loading ? (
      <Skeleton
        role="status"
        aria-busy="true"
        aria-label="图表数据加载中"
        className="h-(--chart-h) w-full rounded-card"
        style={hStyle}
      />
    ) : null;
  }
  const headers = [{ key: '_cat', label: p.rowLabel ?? '类别' }, ...p.columns.map((c) => ({ ...c, numeric: true }))];
  const tableRows = p.rows.map((r, i) => ({
    key: `${r.category}-${i}`,
    cells: [
      r.category,
      ...p.columns.map((c) =>
        r[c.key] == null ? '—' : typeof r[c.key] === 'number' ? Number(r[c.key]).toLocaleString() : r[c.key],
      ),
    ],
  }));
  return (
    <FrameCtx.Provider value={frame}>
      <div
        aria-busy={loading || undefined}
        className={cn('flex min-w-0 flex-col gap-1', loading && 'opacity-70 transition-opacity')}
      >
        {p.yLabel ? <span className="text-xs text-muted-foreground">{p.yLabel}</span> : null}
        <div
          ref={anchor}
          data-openui-chart-frame=""
          {...(p.dataAppearance ? { 'data-appearance': p.dataAppearance } : {})}
          {...(p.dataVariant ? { 'data-variant': p.dataVariant } : {})}
          className="h-(--chart-h) w-full min-w-0"
          style={hStyle}
        >
          <ChartContainer
            config={p.config}
            initialDimension={{ width: 320, height: h }}
            className="aspect-auto h-full w-full"
          >
            {p.children}
          </ChartContainer>
        </div>
        {p.xLabel ? <span className="text-right text-xs text-muted-foreground">{p.xLabel}</span> : null}
        {p.rows.length > 0 ? (
          <Collapsible>
            <CollapsibleTrigger className="self-start rounded-item text-sm text-muted-foreground transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              数据视图
            </CollapsibleTrigger>
            <CollapsibleContent animated className="pt-2">
              <SimpleTable headers={headers} rows={tableRows} />
            </CollapsibleContent>
          </Collapsible>
        ) : null}
      </div>
    </FrameCtx.Provider>
  );
}

const xy = (kind: 'bar' | 'hbar' | 'line' | 'area' | 'radar'): AnyRenderer =>
  function XYChart({ props }: RenderProps<XYProps>) {
    const { labels, series } = normalizeXY(props.labels, props.series);
    const isBar = kind === 'bar' || kind === 'hbar';
    const media = useChartMedia(series.length, isBar ? 'fill' : 'line');
    const empty = !labels.length || !series.length || !series.some((s) => s.values.some((v) => v !== null));
    const stacked = props.variant === 'stacked';
    const isH = kind === 'hbar';
    const height =
      isH && !empty
        ? (props.height ??
          Math.max(
            DEFAULT_H,
            labels.length * Math.max(40, (stacked ? 24 : Math.max(24, series.length * 26)) + 16) + 48,
          ))
        : props.height;
    const config = buildConfig(series, media.icons);
    const rows: ChartRow[] = labels.map((category, i) => ({
      category,
      ...Object.fromEntries(series.map((s) => [s.key, s.values[i] ?? null])),
    }));
    const legend = series.length > 1 ? chartLegend(config, { series }) : null;
    const curve = (props.variant ?? 'linear') as 'linear' | 'natural' | 'step';
    const axes = [
      <R.CartesianGrid key="g" horizontal={!isH} vertical={isH} />,
      <R.XAxis
        key="x"
        {...AXIS}
        {...(isH ? { type: 'number' as const } : { dataKey: 'category', interval: 'preserveStartEnd' as const })}
      />,
      <R.YAxis key="y" {...AXIS} width="auto" {...(isH ? { type: 'category' as const, dataKey: 'category' } : {})} />,
    ];
    const stroke = (i: number) => ({
      stroke: tone(i),
      ...(dash(i) ? { strokeDasharray: dash(i) as string } : {}),
      strokeWidth: 2,
      isAnimationActive: false as const,
    });
    const stackIds = series.map((s) => {
      if (stacked) return 'stack';
      if (kind !== 'bar' || !props.stackGroups || !Object.hasOwn(props.stackGroups, s.category)) return undefined;
      const g = props.stackGroups[s.category];
      return typeof g === 'string' ? `g:${g}` : undefined;
    });
    const barRadius = (i: number): [number, number, number, number] | 0 => {
      const sid = stackIds[i];
      if (sid !== undefined && stackIds.slice(i + 1).includes(sid)) return 0;
      return isH ? [0, 4, 4, 0] : [4, 4, 0, 0];
    };
    return (
      <ChartFrame
        empty={empty}
        config={config}
        height={height}
        xLabel={kind === 'radar' ? undefined : props.xLabel}
        yLabel={kind === 'radar' ? undefined : props.yLabel}
        columns={series.map((s) => ({ key: s.key, label: s.label }))}
        rows={rows}
      >
        {isBar ? (
          <R.BarChart accessibilityLayer data={rows} {...(isH ? { layout: 'vertical' as const } : {})} barGap={2}>
            {media.patterns}
            {axes}
            {tip()}
            {legend}
            {series.map((s, i) => (
              <R.Bar
                key={s.key}
                dataKey={s.key}
                fill={media.fill(i)}
                maxBarSize={24}
                radius={barRadius(i)}
                {...(stackIds[i] !== undefined ? { stackId: stackIds[i] } : {})}
                isAnimationActive={false}
              />
            ))}
          </R.BarChart>
        ) : kind === 'line' ? (
          <R.LineChart accessibilityLayer data={rows}>
            {axes}
            {tip()}
            {legend}
            {series.map((s, i) => (
              <R.Line
                key={s.key}
                type={curve}
                dataKey={s.key}
                dot={false}
                activeDot={ACTIVE_DOT}
                connectNulls={false}
                {...stroke(i)}
              />
            ))}
          </R.LineChart>
        ) : kind === 'area' ? (
          <R.AreaChart accessibilityLayer data={rows}>
            {axes}
            {tip()}
            {legend}
            {series.map((s, i) => (
              <R.Area
                key={s.key}
                type={curve}
                dataKey={s.key}
                fill={tone(i)}
                fillOpacity={0.12}
                activeDot={ACTIVE_DOT}
                connectNulls={false}
                {...stroke(i)}
              />
            ))}
          </R.AreaChart>
        ) : (
          <R.RadarChart accessibilityLayer data={rows}>
            <R.PolarGrid />
            <R.PolarAngleAxis dataKey="category" tick={{ fontSize: 'var(--text-xs)' }} />
            <R.PolarRadiusAxis tick={false} axisLine={false} />
            {tip()}
            {legend}
            {series.map((s, i) => (
              <R.Radar key={s.key} dataKey={s.key} fill={tone(i)} fillOpacity={0.12} {...stroke(i)} />
            ))}
          </R.RadarChart>
        )}
      </ChartFrame>
    );
  };

const sl = (kind: 'pie' | 'radial' | 'bar'): AnyRenderer =>
  function SliceChart({ props }: RenderProps<SliceProps>) {
    const rawVals = asArray(props.values ?? []);
    const rawSlices = asArray(props.labels ?? []).flatMap((cat, i) =>
      typeof cat === 'string' && cat ? [{ cat, val: finiteVal(rawVals[i]), origIdx: i }] : [],
    );
    const slices = dedupeEntries(rawSlices, (s) => s.cat).map(({ item, label }, i) => ({
      key: `s${item.origIdx}`,
      label,
      value: item.val,
      index: i,
    }));
    const media = useChartMedia(slices.length, 'fill');
    const visible = slices.filter((s): s is typeof s & { value: number } => s.value !== null);
    const config = buildConfig(slices, media.icons);
    const variant = kind === 'pie' ? (props.variant ?? 'pie') : undefined;
    const appearance = kind === 'pie' ? (props.appearance ?? 'circular') : undefined;
    const semi = appearance === 'semiCircular';
    const cells = visible.map((s) => <R.Cell key={s.key} fill={media.fill(s.index)} />);
    return (
      <ChartFrame
        empty={!visible.length}
        config={config}
        height={kind === 'bar' ? (slices.length > 4 ? 112 : 96) : undefined}
        dataVariant={variant}
        dataAppearance={appearance}
        columns={[{ key: 'value', label: '数值' }]}
        rows={slices.map((s) => ({ category: s.label, value: s.value }))}
      >
        {kind === 'pie' ? (
          <R.PieChart accessibilityLayer>
            {media.patterns}
            {tip({ hideLabel: true })}
            <R.Pie
              data={visible}
              dataKey="value"
              nameKey="key"
              innerRadius={variant === 'donut' ? '55%' : 0}
              outerRadius="78%"
              startAngle={semi ? 180 : 0}
              endAngle={semi ? 0 : 360}
              cy={semi ? '75%' : '50%'}
              stroke="var(--color-surface)"
              strokeWidth={2}
              isAnimationActive={false}
            >
              {cells}
            </R.Pie>
            {chartLegend(config, { nameKey: 'key' })}
          </R.PieChart>
        ) : kind === 'radial' ? (
          <R.RadialBarChart accessibilityLayer data={visible} innerRadius="24%" outerRadius="82%" barSize={12}>
            {media.patterns}
            <R.RadialBar dataKey="value" background isAnimationActive={false}>
              {cells}
            </R.RadialBar>
            {tip({ hideLabel: true })}
            {chartLegend(config, { nameKey: 'key', sort: false })}
          </R.RadialBarChart>
        ) : (
          <R.BarChart
            accessibilityLayer
            data={[{ category: 'total', ...Object.fromEntries(visible.map((s) => [s.key, s.value])) }]}
            layout="vertical"
            barSize={28}
          >
            {media.patterns}
            <R.XAxis type="number" hide />
            <R.YAxis type="category" dataKey="category" hide />
            {tip()}
            {chartLegend(config, { sort: false })}
            {visible.map((s, pos) => (
              <R.Bar
                key={s.key}
                dataKey={s.key}
                stackId="stack"
                fill={media.fill(s.index)}
                radius={pos === 0 ? [4, 0, 0, 4] : pos === visible.length - 1 ? [0, 4, 4, 0] : 0}
                isAnimationActive={false}
              />
            ))}
          </R.BarChart>
        )}
      </ChartFrame>
    );
  };

function ScatterChart({ props }: RenderProps<{ datasets: unknown[]; xLabel?: string; yLabel?: string }>) {
  const datasets = (props.datasets ?? []).flatMap((n, idx) => {
    const raw = childProps<{ name?: string; points?: unknown[] }>(n);
    if (!raw) return [];
    const data = asArray(raw.points ?? []).flatMap((p) => {
      const pt = childProps<{ x: number; y: number; z?: number }>(p);
      const [x, y] = pt ? [Number(pt.x), Number(pt.y)] : [Number.NaN, Number.NaN];
      return Number.isFinite(x) && Number.isFinite(y) ? [{ x, y, ...(pt?.z != null ? { z: Number(pt.z) } : {}) }] : [];
    });
    return data.length ? [{ key: `s${idx}`, name: raw.name ?? '', data }] : [];
  });
  const media = useChartMedia(datasets.length, 'fill');
  const config = buildConfig(
    datasets.map((d, i) => ({ key: d.key, label: d.name || `series-${i}` })),
    media.icons,
  );
  const rows: ChartRow[] = datasets.flatMap((d, di) =>
    d.data.map((p, pi) => ({ category: `${d.name || `series-${di}`} #${pi + 1}`, x: p.x, y: p.y, z: p.z ?? null })),
  );
  return (
    <ChartFrame
      empty={!datasets.length}
      config={config}
      xLabel={props.xLabel}
      yLabel={props.yLabel}
      columns={[
        { key: 'x', label: 'X' },
        { key: 'y', label: 'Y' },
        { key: 'z', label: 'Z' },
      ]}
      rows={rows}
      rowLabel="数据点"
    >
      <R.ScatterChart accessibilityLayer>
        <R.CartesianGrid />
        <R.XAxis type="number" dataKey="x" {...AXIS} {...(props.xLabel ? { name: props.xLabel } : {})} />
        <R.YAxis type="number" dataKey="y" width="auto" {...AXIS} {...(props.yLabel ? { name: props.yLabel } : {})} />
        {tip({ hideLabel: true, nameFormatter: (name) => name })}
        {datasets.length > 1 ? chartLegend(config, { nameKey: 'value' }) : null}
        {datasets.map((d, i) => (
          <R.Scatter
            key={d.key}
            name={d.key}
            data={d.data}
            fill={tone(i)}
            shape={SCATTER_SHAPES[i % SCATTER_SHAPES.length] ?? 'circle'}
            isAnimationActive={false}
          />
        ))}
      </R.ScatterChart>
    </ChartFrame>
  );
}

export const CHART_RENDERERS: Record<string, AnyRenderer> = {
  BarChart: xy('bar'),
  LineChart: xy('line'),
  AreaChart: xy('area'),
  HorizontalBarChart: xy('hbar'),
  RadarChart: xy('radar'),
  PieChart: sl('pie'),
  RadialChart: sl('radial'),
  SingleStackedBarChart: sl('bar'),
  ScatterChart,
};
