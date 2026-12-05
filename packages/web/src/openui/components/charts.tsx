import { useIsQueryLoading } from '@openuidev/react-lang';
import * as React from 'react';
import * as R from 'recharts';
import { cn } from '@/lib/cn';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import {
  type ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from '../../components/ui/chart.js';
import { Skeleton } from '../../components/ui/skeleton.js';
import { type AnyRenderer, asArray, childProps, type RenderProps, SimpleTable } from './shared.js';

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
const LEGEND_CLS = 'flex-wrap gap-x-4 gap-y-1';

const tone = (i: number) => TONES[i % TONES.length] ?? TONES[0];
const dash = (i: number) => (i === 0 ? undefined : `${i + 2} 3`);
const finiteVal = (v: unknown) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || !v.trim()) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function HatchPattern({ id, index }: { id: string; index: number }) {
  const size = 6 + (index % 3) * 2;
  return (
    <pattern
      id={id}
      width={size}
      height={size}
      patternUnits="userSpaceOnUse"
      patternTransform={`rotate(${45 + index * 15})`}
    >
      <rect width={size} height={size} fill="var(--color-surface)" />
      <line x1={0} y1={0} x2={0} y2={size} stroke={tone(index)} strokeWidth={2} />
    </pattern>
  );
}

function useChartMedia(count: number, kind: 'line' | 'fill') {
  const uid = `openui-c-${React.useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return React.useMemo(() => {
    const icons: React.ComponentType[] = Array.from({ length: count }, (_, i) => {
      // biome-ignore lint/correctness/noComponentHookFactories: 零参图标组件无状态，由 useMemo 固定引用
      const Icon = () => {
        const d = dash(i);
        const p = kind === 'line' && d ? d.split(' ').reduce((t, x) => t + Number(x), 0) : 12;
        const pid = `${uid}-l-${i}`;
        return (
          <svg width={12} height={12} viewBox={`0 0 ${p} 12`} aria-hidden="true">
            {kind === 'line' ? (
              <line
                x1={0}
                y1={6}
                x2={p}
                y2={6}
                stroke={tone(i)}
                strokeWidth={2}
                strokeDasharray={d}
              />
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
      };
      return Icon;
    });
    const patterns = (
      <defs>
        {Array.from({ length: count }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: pattern 由系列序号唯一命名，列表只按序号增删
          <HatchPattern key={`${uid}-h-${i}`} id={`${uid}-h-${i}`} index={i} />
        ))}
      </defs>
    );
    return { icons, patterns, fill: (i: number) => (i > 0 ? `url(#${uid}-h-${i})` : tone(i)) };
  }, [count, kind, uid]);
}

type SeriesEntry = { key: string; label: string; sortKey: string; values: (number | null)[] };
type ChartRow = { category: string; [key: string]: string | number | null };
type XYProps = {
  labels: string[];
  series: unknown[];
  variant?: string;
  xLabel?: string;
  yLabel?: string;
  height?: number;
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
    return {
      item,
      key: `s${i}`,
      label: n === 1 ? cat : `${cat} (${n})`,
      sortKey: n === 1 ? cat : `${cat}·${n}`,
    };
  });
}

function normalizeXY(
  rawLabels: unknown,
  rawSeries: unknown,
): { labels: string[]; series: SeriesEntry[] } {
  const labels = asArray(rawLabels ?? []).map((l) => String(l ?? ''));
  const rows = asArray(rawSeries ?? []);
  if (rows.length > 0 && Array.isArray(rows[0])) {
    const tab = rows.filter((r): r is unknown[] => Array.isArray(r));
    const width = Math.max(labels.length - 1, ...tab.map((r) => Math.max(0, r.length - 1)));
    const items = Array.from({ length: width }, (_, i) => ({
      category: labels[i + 1] ?? `系列 ${i + 1}`,
      values: tab.map((r) => finiteVal(r[i + 1])),
    }));
    return {
      labels: tab.map((r) => String(r[0] ?? '')),
      series: dedupeEntries(items, (s) => s.category).map(({ item, key, label, sortKey }) => ({
        key,
        label,
        sortKey,
        values: item.values,
      })),
    };
  }
  const items = rows
    .map((n) => childProps<{ category: string; values: unknown }>(n))
    .filter(
      (s): s is { category: string; values: unknown } => !!s && typeof s.category === 'string',
    );
  return {
    labels,
    series: dedupeEntries(items, (s) => s.category).map(({ item, key, label, sortKey }) => ({
      key,
      label,
      sortKey,
      values: asArray(item.values ?? []).map(finiteVal),
    })),
  };
}

const buildConfig = (
  entries: ReadonlyArray<{ key: string; label: string }>,
  icons: readonly React.ComponentType[],
): ChartConfig =>
  Object.fromEntries(
    entries.map((e, i) => [
      e.key,
      { label: e.label, color: tone(i), icon: icons[i] ?? (() => null) },
    ]),
  );

function legendSorter(config: ChartConfig, series: SeriesEntry[] = []) {
  const map = new Map(series.map((s) => [s.key, s.sortKey]));
  return (item: R.LegendPayload) => {
    const k = typeof item.dataKey === 'string' ? item.dataKey : `${item.value ?? ''}`;
    const v = `${item.value ?? ''}`;
    return (
      map.get(k) ?? map.get(v) ?? `${config[k]?.label ?? config[v]?.label ?? item.value ?? ''}`
    );
  };
}

const chartLegend = (
  config: ChartConfig,
  opts?: { series?: SeriesEntry[]; nameKey?: string; sort?: boolean },
) => (
  <ChartLegend
    {...(opts?.sort === false ? {} : { itemSorter: legendSorter(config, opts?.series) })}
    content={
      <ChartLegendContent
        {...(opts?.nameKey ? { nameKey: opts.nameKey } : {})}
        className={LEGEND_CLS}
      />
    }
  />
);

const FrameCtx = React.createContext<{
  anchor: React.RefObject<HTMLDivElement | null>;
  portal: HTMLElement | null;
} | null>(null);

function fixedTooltipStyle(
  anchor: HTMLElement | null,
  coord?: { x?: number; y?: number },
): React.CSSProperties {
  const base: React.CSSProperties = {
    position: 'fixed',
    zIndex: 50,
    pointerEvents: 'none',
    overflowWrap: 'anywhere',
    maxWidth: 'min(18rem, calc(100vw - 2rem))',
  };
  if (
    !anchor ||
    typeof coord?.x !== 'number' ||
    typeof coord?.y !== 'number' ||
    typeof window === 'undefined'
  )
    return { ...base, top: 8, left: 8 };
  const r = anchor.getBoundingClientRect();
  const x = r.left + coord.x;
  const y = r.top + coord.y;
  const iw = window.innerWidth;
  const ih = window.innerHeight;
  const xOff = Math.max(8, Math.round(x > iw / 2 ? iw - x + 12 : x + 12));
  const yOff = Math.max(8, Math.round(y > ih / 2 ? ih - y + 12 : y - 12));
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
  const frame = React.useContext(FrameCtx);
  const tooltipStyle = fixedTooltipStyle(frame?.anchor.current ?? null, coordinate);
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

function ChartFrame({
  empty,
  config,
  height,
  xLabel,
  yLabel,
  dataAppearance,
  dataVariant,
  columns,
  rows,
  rowLabel = '类别',
  children,
}: {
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
  const [portal, setPortal] = React.useState<HTMLElement | null>(null);
  React.useEffect(() => setPortal(document.body), []);
  const frame = React.useMemo(() => ({ anchor, portal }), [portal]);
  const h = height ?? DEFAULT_H;
  if (empty) {
    return loading ? (
      <Skeleton
        role="status"
        aria-busy="true"
        aria-label="图表数据加载中"
        className="h-(--chart-h) w-full rounded-card"
        style={{ '--chart-h': `${h}px` } as React.CSSProperties}
      />
    ) : null;
  }
  const headers = [
    { key: '_cat', label: rowLabel },
    ...columns.map((c) => ({ ...c, numeric: true })),
  ];
  const tableRows = rows.map((r, i) => ({
    key: `${r.category}-${i}`,
    cells: [
      r.category,
      ...columns.map((c) => {
        const v = r[c.key];
        return v == null ? '—' : typeof v === 'number' ? v.toLocaleString() : v;
      }),
    ],
  }));
  return (
    <FrameCtx.Provider value={frame}>
      <div
        aria-busy={loading || undefined}
        className={cn('flex min-w-0 flex-col gap-1', loading && 'opacity-70 transition-opacity')}
      >
        {yLabel ? <span className="text-xs text-muted-foreground">{yLabel}</span> : null}
        <div
          ref={anchor}
          data-openui-chart-frame=""
          {...(dataAppearance ? { 'data-appearance': dataAppearance } : {})}
          {...(dataVariant ? { 'data-variant': dataVariant } : {})}
          className="h-(--chart-h) w-full min-w-0"
          style={{ '--chart-h': `${h}px` } as React.CSSProperties}
        >
          <ChartContainer
            config={config}
            initialDimension={{ width: 320, height: h }}
            className="aspect-auto h-full w-full"
          >
            {children}
          </ChartContainer>
        </div>
        {xLabel ? <span className="text-right text-xs text-muted-foreground">{xLabel}</span> : null}
        {rows.length > 0 ? (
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

type XYKind = 'bar' | 'hbar' | 'line' | 'area' | 'radar';

function XYChartShell({ kind, props }: { kind: XYKind; props: XYProps }) {
  const { labels, series } = normalizeXY(props.labels, props.series);
  const isBar = kind === 'bar' || kind === 'hbar';
  const media = useChartMedia(series.length, isBar ? 'fill' : 'line');
  const empty =
    labels.length === 0 ||
    series.length === 0 ||
    !series.some((s) => s.values.some((v) => v !== null));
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
  const axes = isH
    ? [
        <R.CartesianGrid key="g" horizontal={false} />,
        <R.XAxis key="x" type="number" {...AXIS} />,
        <R.YAxis key="y" type="category" dataKey="category" width="auto" {...AXIS} />,
      ]
    : [
        <R.CartesianGrid key="g" vertical={false} />,
        <R.XAxis key="x" dataKey="category" interval="preserveStartEnd" {...AXIS} />,
        <R.YAxis key="y" width="auto" {...AXIS} />,
      ];
  const stroke = (i: number) => ({
    stroke: tone(i),
    ...(dash(i) ? { strokeDasharray: dash(i) as string } : {}),
    strokeWidth: 2,
    isAnimationActive: false as const,
  });
  const barRadius = (i: number): [number, number, number, number] | 0 =>
    stacked && i !== series.length - 1 ? 0 : isH ? [0, 4, 4, 0] : [4, 4, 0, 0];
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
        <R.BarChart
          accessibilityLayer
          data={rows}
          {...(isH ? { layout: 'vertical' as const } : {})}
          barGap={2}
        >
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
              {...(stacked ? { stackId: 'stack' } : {})}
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
}

type SliceKind = 'pie' | 'radial' | 'bar';

function SliceChartShell({ kind, props }: { kind: SliceKind; props: SliceProps }) {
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
      empty={visible.length === 0}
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
        <R.RadialBarChart
          accessibilityLayer
          data={visible}
          innerRadius="24%"
          outerRadius="82%"
          barSize={12}
        >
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
          data={[
            { category: 'total', ...Object.fromEntries(visible.map((s) => [s.key, s.value])) },
          ]}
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
}

function ScatterChart({
  props,
}: RenderProps<{ datasets: unknown[]; xLabel?: string; yLabel?: string }>) {
  const datasets = (props.datasets ?? []).flatMap((n, idx) => {
    const raw = childProps<{ name?: string; points?: unknown[] }>(n);
    if (!raw) return [];
    const data = asArray(raw.points ?? []).flatMap((p) => {
      const pt = childProps<{ x: number; y: number; z?: number }>(p);
      if (!pt) return [];
      const x = Number(pt.x);
      const y = Number(pt.y);
      return Number.isFinite(x) && Number.isFinite(y)
        ? [{ x, y, ...(pt.z != null ? { z: Number(pt.z) } : {}) }]
        : [];
    });
    return data.length > 0 ? [{ key: `s${idx}`, name: raw.name ?? '', data }] : [];
  });
  const media = useChartMedia(datasets.length, 'fill');
  const config = buildConfig(
    datasets.map((d, i) => ({ key: d.key, label: d.name || `series-${i}` })),
    media.icons,
  );
  const rows: ChartRow[] = datasets.flatMap((d, di) =>
    d.data.map((p, pi) => ({
      category: `${d.name || `series-${di}`} #${pi + 1}`,
      x: p.x,
      y: p.y,
      z: p.z ?? null,
    })),
  );
  return (
    <ChartFrame
      empty={datasets.length === 0}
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
        <R.XAxis
          type="number"
          dataKey="x"
          {...AXIS}
          {...(props.xLabel ? { name: props.xLabel } : {})}
        />
        <R.YAxis
          type="number"
          dataKey="y"
          width="auto"
          {...AXIS}
          {...(props.yLabel ? { name: props.yLabel } : {})}
        />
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

const xy =
  (kind: XYKind) =>
  ({ props }: RenderProps<XYProps>) => <XYChartShell kind={kind} props={props} />;
const sl =
  (kind: SliceKind) =>
  ({ props }: RenderProps<SliceProps>) => <SliceChartShell kind={kind} props={props} />;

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
