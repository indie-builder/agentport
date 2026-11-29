import { useIsQueryLoading } from '@openuidev/react-lang';
import {
  type ComponentType,
  type CSSProperties,
  createContext,
  type ReactElement,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../../components/motion-collapsible.js';
import {
  type ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
} from '../../../components/ui/chart.js';
import { Skeleton } from '../../../components/ui/skeleton.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../components/ui/table.js';
import { cn } from '../../../lib/cn.js';
import { asArray, keyedBy } from '../shared.js';
import {
  buildChartConfig,
  type ChartRow,
  DEFAULT_CHART_HEIGHT,
  dedupeCategory,
  finiteValue,
  legendItemSorter,
  normalizeXY,
  patternStep,
  type SeriesEntry,
  type SliceEntry,
  seriesDash,
  seriesTone,
  type VisibleSlice,
  type XYProps,
} from './chart-data.js';

export function chartLegend(config: ChartConfig, series?: SeriesEntry[], nameKey?: string) {
  return (
    <ChartLegend
      itemSorter={legendItemSorter(config, series)}
      content={
        <ChartLegendContent
          {...(nameKey ? { nameKey } : {})}
          className="flex-wrap gap-x-4 gap-y-1"
        />
      }
    />
  );
}

function HatchPattern({ id, index }: { id: string; index: number }) {
  const { size, angle } = patternStep(index);
  return (
    <pattern
      id={id}
      width={size}
      height={size}
      patternUnits="userSpaceOnUse"
      patternTransform={`rotate(${angle})`}
    >
      <rect width={size} height={size} fill="var(--color-surface)" />
      <line x1={0} y1={0} x2={0} y2={size} stroke={seriesTone(index)} strokeWidth={2} />
    </pattern>
  );
}

function makeLegendIcon(index: number, kind: 'line' | 'fill', uid: string): ComponentType {
  return () => {
    const stroke = seriesTone(index);
    if (kind === 'line') {
      const dash = seriesDash(index);
      const period = dash ? dash.split(' ').reduce((sum, p) => sum + Number(p), 0) : 12;
      return (
        <svg width={12} height={12} viewBox={`0 0 ${period} 12`} aria-hidden="true">
          <line
            x1={0}
            y1={6}
            x2={period}
            y2={6}
            stroke={stroke}
            strokeWidth={2}
            strokeDasharray={dash}
          />
        </svg>
      );
    }
    const id = `${uid}-legend-${index}`;
    return (
      <svg width={12} height={12} viewBox="0 0 12 12" aria-hidden="true">
        {index > 0 ? (
          <defs>
            <HatchPattern id={id} index={index} />
          </defs>
        ) : null}
        <rect width={12} height={12} rx={2} fill={index > 0 ? `url(#${id})` : stroke} />
      </svg>
    );
  };
}

export function useLegendIcons(count: number, kind: 'line' | 'fill'): ComponentType[] {
  const rawId = useId();
  const uid = `openui-legend-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return useMemo(
    () => Array.from({ length: count }, (_, index) => makeLegendIcon(index, kind, uid)),
    [count, kind, uid],
  );
}

export function useSeriesTexture() {
  const rawId = useId();
  const uid = `openui-chart-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return useMemo(
    () => ({
      uid,
      fill: (index: number) => (index > 0 ? `url(#${uid}-hatch-${index})` : seriesTone(index)),
    }),
    [uid],
  );
}

export function SeriesPatterns({ uid, count }: { uid: string; count: number }) {
  return (
    <defs>
      {Array.from({ length: count }, (_, index) => `${uid}-hatch-${index}`).map((id, index) => (
        <HatchPattern key={id} id={id} index={index} />
      ))}
    </defs>
  );
}

export const ChartFrameContext = createContext<{
  anchor: RefObject<HTMLDivElement | null>;
  portal: HTMLElement | null;
} | null>(null);

export function ChartFrame({
  height,
  xLabel,
  yLabel,
  empty,
  config,
  columns,
  rows,
  dataLabel = '类别',
  dataAppearance,
  dataVariant,
  children,
}: {
  height?: number | undefined;
  xLabel?: string | undefined;
  yLabel?: string | undefined;
  empty: boolean;
  config: ChartConfig;
  columns: Array<{ key: string; label: string }>;
  rows: ChartRow[];
  dataLabel?: string;
  dataAppearance?: string | undefined;
  dataVariant?: string | undefined;
  children: () => ReactElement;
}) {
  const loading = useIsQueryLoading();
  const anchor = useRef<HTMLDivElement | null>(null);
  const [portal, setPortal] = useState<HTMLElement | null>(null);
  useEffect(() => setPortal(document.body), []);
  const frame = useMemo(() => ({ anchor, portal }), [portal]);
  const resolvedHeight = height ?? DEFAULT_CHART_HEIGHT;

  if (empty) {
    return loading ? (
      <Skeleton
        role="status"
        aria-busy="true"
        aria-label="图表数据加载中"
        className="h-(--chart-h) w-full rounded-card"
        style={{ '--chart-h': `${resolvedHeight}px` } as CSSProperties}
      />
    ) : null;
  }

  const keyedRows = keyedBy(rows, (row) => row.category || 'row');
  return (
    <ChartFrameContext.Provider value={frame}>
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
          style={{ '--chart-h': `${resolvedHeight}px` } as CSSProperties}
        >
          <ChartContainer
            config={config}
            initialDimension={{ width: 320, height: resolvedHeight }}
            className="aspect-auto h-full w-full"
          >
            {children()}
          </ChartContainer>
        </div>
        {xLabel ? <span className="text-right text-xs text-muted-foreground">{xLabel}</span> : null}
        {keyedRows.length > 0 ? (
          <Collapsible>
            <CollapsibleTrigger className="self-start rounded-item text-sm text-muted-foreground transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              数据视图
            </CollapsibleTrigger>
            <CollapsibleContent animated className="pt-2">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-muted-foreground">{dataLabel}</TableHead>
                    {columns.map((column) => (
                      <TableHead key={column.key} className="text-right text-muted-foreground">
                        {column.label}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {keyedRows.map(({ item: row, key }) => (
                    <TableRow key={key} hover="none">
                      <TableCell>{row.category}</TableCell>
                      {columns.map((column) => {
                        const val = row[column.key];
                        return (
                          <TableCell key={column.key} className="text-right font-mono tabular-nums">
                            {val == null
                              ? '—'
                              : typeof val === 'number'
                                ? val.toLocaleString()
                                : val}
                          </TableCell>
                        );
                      })}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CollapsibleContent>
          </Collapsible>
        ) : null}
      </div>
    </ChartFrameContext.Provider>
  );
}

export function XYChartFrame({
  props,
  iconKind,
  showAxisLabels = true,
  resolveHeight,
  children,
}: {
  props: XYProps;
  iconKind: 'line' | 'fill';
  showAxisLabels?: boolean;
  resolveHeight?: (labels: string[], series: SeriesEntry[]) => number | undefined;
  children: (ctx: { series: SeriesEntry[]; rows: ChartRow[]; config: ChartConfig }) => ReactElement;
}) {
  const { labels, series } = normalizeXY(props.labels, props.series);
  const icons = useLegendIcons(series.length, iconKind);
  const height = resolveHeight ? resolveHeight(labels, series) : props.height;
  const empty =
    labels.length === 0 ||
    series.length === 0 ||
    !series.some((item) => item.values.some((value) => value !== null));
  const config = buildChartConfig(series, icons);
  const rows: ChartRow[] = labels.map((label, index) => {
    const row: ChartRow = { category: label };
    for (const item of series) row[item.key] = item.values[index] ?? null;
    return row;
  });

  return (
    <ChartFrame
      height={height}
      xLabel={showAxisLabels ? props.xLabel : undefined}
      yLabel={showAxisLabels ? props.yLabel : undefined}
      empty={empty}
      config={config}
      columns={series}
      rows={rows}
    >
      {() => children({ series, rows, config })}
    </ChartFrame>
  );
}

export function SliceChartFrame({
  labels,
  values,
  height,
  dataVariant,
  dataAppearance,
  children,
}: {
  labels: string[];
  values: number[];
  height?: number | undefined;
  dataVariant?: string | undefined;
  dataAppearance?: string | undefined;
  children: (ctx: {
    slices: SliceEntry[];
    visible: VisibleSlice[];
    config: ChartConfig;
    texture: ReturnType<typeof useSeriesTexture>;
  }) => ReactElement;
}) {
  const occurrences = new Map<string, number>();
  const rawValues = asArray(values ?? []);
  const slices = asArray(labels ?? [])
    .map((category, index) => ({
      category,
      label: dedupeCategory(occurrences, category).label,
      key: `s${index}`,
      value: finiteValue(rawValues[index]),
    }))
    .filter((slice) => slice.category !== '');
  const texture = useSeriesTexture();
  const icons = useLegendIcons(slices.length, 'fill');
  const config = buildChartConfig(slices, icons);
  const visible = slices
    .map((slice, index) => ({ ...slice, index }))
    .filter((slice): slice is VisibleSlice => slice.value !== null);

  return (
    <ChartFrame
      height={height}
      empty={visible.length === 0}
      config={config}
      columns={[{ key: 'value', label: '数值' }]}
      rows={slices.map((slice) => ({ category: slice.label, value: slice.value }))}
      dataVariant={dataVariant}
      dataAppearance={dataAppearance}
    >
      {() => children({ slices, visible, config, texture })}
    </ChartFrame>
  );
}
