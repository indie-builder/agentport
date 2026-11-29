import type { ComponentProps, ReactElement } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  CartesianGrid,
  Cell,
  Line,
  Pie,
  PolarAngleAxis,
  PolarGrid,
  PolarRadiusAxis,
  Radar,
  RadialBar,
  RadialBarChart,
  BarChart as RechartsBarChart,
  LineChart as RechartsLineChart,
  PieChart as RechartsPieChart,
  RadarChart as RechartsRadarChart,
  ScatterChart as RechartsScatterChart,
  Scatter,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AXIS_PROPS,
  buildChartConfig,
  ChartFrame,
  type ChartRow,
  ChartTooltipPortal,
  chartLegend,
  DEFAULT_CHART_HEIGHT,
  FixedTooltipContent,
  SCATTER_SHAPES,
  SeriesPatterns,
  SliceChartFrame,
  seriesDash,
  seriesTone,
  useLegendIcons,
  useSeriesTexture,
  type VisibleSlice,
  XYChartFrame,
  type XYProps,
} from './charts.js';
import { childItems, type RenderProps } from './shared.js';

function BarChartView({
  props,
  horizontal,
}: {
  props: XYProps & { variant?: 'grouped' | 'stacked' };
  horizontal: boolean;
}) {
  const texture = useSeriesTexture();
  const stacked = props.variant === 'stacked';
  return (
    <XYChartFrame
      props={props}
      iconKind="fill"
      {...(horizontal
        ? {
            resolveHeight: (labels, series) =>
              props.height ??
              Math.max(
                DEFAULT_CHART_HEIGHT,
                labels.length *
                  Math.max(40, (stacked ? 24 : Math.max(24, series.length * 26)) + 16) +
                  48,
              ),
          }
        : {})}
    >
      {({ series, rows, config }) => (
        <RechartsBarChart
          accessibilityLayer
          data={rows}
          barGap={2}
          {...(horizontal ? { layout: 'vertical' as const } : {})}
        >
          <SeriesPatterns uid={texture.uid} count={series.length} />
          <CartesianGrid {...(horizontal ? { horizontal: false } : { vertical: false })} />
          {horizontal ? (
            <>
              <XAxis type="number" {...AXIS_PROPS} />
              <YAxis type="category" dataKey="category" width="auto" {...AXIS_PROPS} />
            </>
          ) : (
            <>
              <XAxis dataKey="category" interval="preserveStartEnd" {...AXIS_PROPS} />
              <YAxis width="auto" {...AXIS_PROPS} />
            </>
          )}
          <ChartTooltipPortal content={<FixedTooltipContent />} />
          {series.length > 1 ? chartLegend(config, series) : null}
          {series.map((item, index) => (
            <Bar
              key={item.key}
              dataKey={item.key}
              fill={texture.fill(index)}
              maxBarSize={24}
              radius={
                stacked && index !== series.length - 1
                  ? 0
                  : horizontal
                    ? [0, 4, 4, 0]
                    : [4, 4, 0, 0]
              }
              {...(stacked ? { stackId: 'stack' } : {})}
              isAnimationActive={false}
            />
          ))}
        </RechartsBarChart>
      )}
    </XYChartFrame>
  );
}

export const BarChartRenderer = ({
  props,
}: RenderProps<XYProps & { variant?: 'grouped' | 'stacked' }>) => (
  <BarChartView props={props} horizontal={false} />
);
export const HorizontalBarChartRenderer = ({
  props,
}: RenderProps<XYProps & { variant?: 'grouped' | 'stacked' }>) => (
  <BarChartView props={props} horizontal />
);

function LineOrAreaChart({
  props,
  area,
}: {
  props: XYProps & { variant?: 'linear' | 'natural' | 'step' };
  area: boolean;
}) {
  const type = props.variant ?? 'linear';
  const Chart = area ? AreaChart : RechartsLineChart;
  return (
    <XYChartFrame props={props} iconKind="line">
      {({ series, rows, config }) => (
        <Chart accessibilityLayer data={rows}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="category" interval="preserveStartEnd" {...AXIS_PROPS} />
          <YAxis width="auto" {...AXIS_PROPS} />
          <ChartTooltipPortal content={<FixedTooltipContent />} />
          {series.length > 1 ? chartLegend(config, series) : null}
          {series.map((item, index) => {
            const dash = seriesDash(index);
            const common = {
              type,
              dataKey: item.key,
              stroke: seriesTone(index),
              ...(dash ? { strokeDasharray: dash } : {}),
              strokeWidth: 2,
              activeDot: { r: 4, strokeWidth: 2, stroke: 'var(--color-surface)' },
              connectNulls: false,
              isAnimationActive: false,
            };
            return area ? (
              <Area key={item.key} {...common} fill={seriesTone(index)} fillOpacity={0.12} />
            ) : (
              <Line key={item.key} {...common} dot={false} />
            );
          })}
        </Chart>
      )}
    </XYChartFrame>
  );
}

export const LineChartRenderer = ({
  props,
}: RenderProps<XYProps & { variant?: 'linear' | 'natural' | 'step' }>) => (
  <LineOrAreaChart props={props} area={false} />
);
export const AreaChartRenderer = ({
  props,
}: RenderProps<XYProps & { variant?: 'linear' | 'natural' | 'step' }>) => (
  <LineOrAreaChart props={props} area />
);

export const RadarChartRenderer = ({ props }: RenderProps<XYProps>) => (
  <XYChartFrame props={props} iconKind="line" showAxisLabels={false}>
    {({ series, rows, config }) => (
      <RechartsRadarChart accessibilityLayer data={rows}>
        <PolarGrid />
        <PolarAngleAxis dataKey="category" tick={{ fontSize: 'var(--text-xs)' }} />
        <PolarRadiusAxis tick={false} axisLine={false} />
        <ChartTooltipPortal content={<FixedTooltipContent />} />
        {series.length > 1 ? chartLegend(config, series) : null}
        {series.map((item, index) => {
          const dash = seriesDash(index);
          return (
            <Radar
              key={item.key}
              dataKey={item.key}
              stroke={seriesTone(index)}
              {...(dash ? { strokeDasharray: dash } : {})}
              fill={seriesTone(index)}
              fillOpacity={0.12}
              strokeWidth={2}
              isAnimationActive={false}
            />
          );
        })}
      </RechartsRadarChart>
    )}
  </XYChartFrame>
);

const sliceCells = (visible: VisibleSlice[], fill: (index: number) => string) =>
  visible.map((s) => <Cell key={s.key} fill={fill(s.index)} />);

function PolarSliceChart({
  frameProps,
  render,
}: {
  frameProps: Omit<ComponentProps<typeof SliceChartFrame>, 'children'>;
  render: (visible: VisibleSlice[], fill: (index: number) => string) => ReactElement;
}) {
  return (
    <SliceChartFrame {...frameProps}>
      {({ slices, visible, config, texture }) => {
        const Chart = frameProps.dataVariant ? RechartsPieChart : RadialBarChart;
        return (
          <Chart
            accessibilityLayer
            {...(frameProps.dataVariant
              ? {}
              : { data: visible, innerRadius: '24%', outerRadius: '82%', barSize: 12 })}
          >
            <SeriesPatterns uid={texture.uid} count={slices.length} />
            {render(visible, texture.fill)}
            <ChartTooltipPortal content={<FixedTooltipContent hideLabel />} />
            {chartLegend(config, undefined, 'key')}
          </Chart>
        );
      }}
    </SliceChartFrame>
  );
}

export function PieChartRenderer({
  props,
}: RenderProps<{
  labels: string[];
  values: number[];
  variant?: 'pie' | 'donut';
  appearance?: 'circular' | 'semiCircular';
}>) {
  const variant = props.variant ?? 'pie';
  const appearance = props.appearance ?? 'circular';
  const semi = appearance === 'semiCircular';
  return (
    <PolarSliceChart
      frameProps={{
        labels: props.labels,
        values: props.values,
        dataVariant: variant,
        dataAppearance: appearance,
      }}
      render={(visible, fill) => (
        <Pie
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
          {sliceCells(visible, fill)}
        </Pie>
      )}
    />
  );
}

export const RadialChartRenderer = ({
  props,
}: RenderProps<{ labels: string[]; values: number[] }>) => (
  <PolarSliceChart
    frameProps={{ labels: props.labels, values: props.values }}
    render={(visible, fill) => (
      <RadialBar dataKey="value" background isAnimationActive={false}>
        {sliceCells(visible, fill)}
      </RadialBar>
    )}
  />
);

export const SingleStackedBarChartRenderer = ({
  props,
}: RenderProps<{ labels: string[]; values: number[] }>) => (
  <SliceChartFrame labels={props.labels} values={props.values} height={DEFAULT_CHART_HEIGHT}>
    {({ slices, visible, texture }) => (
      <RechartsBarChart
        accessibilityLayer
        data={[{ category: 'total', ...Object.fromEntries(visible.map((s) => [s.key, s.value])) }]}
        layout="vertical"
        barSize={28}
      >
        <SeriesPatterns uid={texture.uid} count={slices.length} />
        <XAxis type="number" hide />
        <YAxis type="category" dataKey="category" hide />
        <ChartTooltipPortal content={<FixedTooltipContent />} />
        {visible.map((slice, pos) => (
          <Bar
            key={slice.key}
            dataKey={slice.key}
            stackId="stack"
            fill={texture.fill(slice.index)}
            radius={pos === 0 ? [4, 0, 0, 4] : pos === visible.length - 1 ? [0, 4, 4, 0] : 0}
            isAnimationActive={false}
          />
        ))}
      </RechartsBarChart>
    )}
  </SliceChartFrame>
);

export function ScatterChartRenderer({
  props,
}: RenderProps<{ datasets: unknown[]; xLabel?: string; yLabel?: string }>) {
  const datasets = childItems<{ name?: string; points?: unknown[] }>(props.datasets)
    .map((dataset, index) => ({
      key: `s${index}`,
      label: dataset.name || `series-${index}`,
      data: childItems<{ x: number; y: number; z?: number }>(dataset.points)
        .map((p) => ({
          x: Number(p.x),
          y: Number(p.y),
          ...(p.z != null ? { z: Number(p.z) } : {}),
        }))
        .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y)),
    }))
    .filter((d) => d.data.length > 0);
  const icons = useLegendIcons(datasets.length, 'fill');
  const config = buildChartConfig(datasets, icons);
  const rows: ChartRow[] = datasets.flatMap((d) =>
    d.data.map((p, i) => ({ category: `${d.label} #${i + 1}`, x: p.x, y: p.y, z: p.z ?? null })),
  );

  return (
    <ChartFrame
      xLabel={props.xLabel}
      yLabel={props.yLabel}
      empty={datasets.length === 0}
      config={config}
      columns={[
        { key: 'x', label: 'X' },
        { key: 'y', label: 'Y' },
        { key: 'z', label: 'Z' },
      ]}
      rows={rows}
      dataLabel="数据点"
    >
      {() => (
        <RechartsScatterChart accessibilityLayer>
          <CartesianGrid />
          <XAxis
            type="number"
            dataKey="x"
            {...AXIS_PROPS}
            {...(props.xLabel ? { name: props.xLabel } : {})}
          />
          <YAxis
            type="number"
            dataKey="y"
            width="auto"
            {...AXIS_PROPS}
            {...(props.yLabel ? { name: props.yLabel } : {})}
          />
          <ChartTooltipPortal
            content={<FixedTooltipContent hideLabel nameFormatter={(name) => name} />}
          />
          {datasets.length > 1 ? chartLegend(config, undefined, 'value') : null}
          {datasets.map((dataset, index) => (
            <Scatter
              key={dataset.key}
              name={dataset.key}
              data={dataset.data}
              fill={seriesTone(index)}
              shape={SCATTER_SHAPES[index % SCATTER_SHAPES.length] ?? 'circle'}
              isAnimationActive={false}
            />
          ))}
        </RechartsScatterChart>
      )}
    </ChartFrame>
  );
}
