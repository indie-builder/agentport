import {
  Bar,
  CartesianGrid,
  Cell,
  Pie,
  RadialBar,
  RadialBarChart,
  BarChart as RechartsBarChart,
  PieChart as RechartsPieChart,
  ScatterChart as RechartsScatterChart,
  Scatter,
  XAxis,
  YAxis,
} from 'recharts';
import { ChartTooltipPortal, FixedTooltipContent } from '../charts.js';
import { childItems, type RenderProps } from '../shared.js';
import {
  AXIS_PROPS,
  buildChartConfig,
  type ChartRow,
  DEFAULT_CHART_HEIGHT,
  SCATTER_SHAPES,
  seriesTone,
} from './chart-data.js';
import {
  ChartFrame,
  chartLegend,
  SeriesPatterns,
  SliceChartFrame,
  useLegendIcons,
} from './chart-frame.js';

function segmentRadius(position: number, count: number): [number, number, number, number] | 0 {
  if (position === 0) return [4, 0, 0, 4];
  if (position === count - 1) return [0, 4, 4, 0];
  return 0;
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
  const semiCircular = appearance === 'semiCircular';
  return (
    <SliceChartFrame
      labels={props.labels}
      values={props.values}
      dataVariant={variant}
      dataAppearance={appearance}
    >
      {({ slices, visible, config, texture }) => (
        <RechartsPieChart accessibilityLayer>
          <SeriesPatterns uid={texture.uid} count={slices.length} />
          <ChartTooltipPortal content={<FixedTooltipContent hideLabel />} />
          <Pie
            data={visible}
            dataKey="value"
            nameKey="key"
            innerRadius={variant === 'donut' ? '55%' : 0}
            outerRadius="78%"
            startAngle={semiCircular ? 180 : 0}
            endAngle={semiCircular ? 0 : 360}
            cy={semiCircular ? '75%' : '50%'}
            stroke="var(--color-surface)"
            strokeWidth={2}
            isAnimationActive={false}
          >
            {visible.map((slice) => (
              <Cell key={slice.key} fill={texture.fill(slice.index)} />
            ))}
          </Pie>
          {chartLegend(config, undefined, 'key')}
        </RechartsPieChart>
      )}
    </SliceChartFrame>
  );
}

export function RadialChartRenderer({
  props,
}: RenderProps<{ labels: string[]; values: number[] }>) {
  return (
    <SliceChartFrame labels={props.labels} values={props.values}>
      {({ slices, visible, config, texture }) => (
        <RadialBarChart
          accessibilityLayer
          data={visible}
          innerRadius="24%"
          outerRadius="82%"
          barSize={12}
        >
          <SeriesPatterns uid={texture.uid} count={slices.length} />
          <RadialBar dataKey="value" background isAnimationActive={false}>
            {visible.map((slice) => (
              <Cell key={slice.key} fill={texture.fill(slice.index)} />
            ))}
          </RadialBar>
          <ChartTooltipPortal content={<FixedTooltipContent hideLabel />} />
          {chartLegend(config, undefined, 'key')}
        </RadialBarChart>
      )}
    </SliceChartFrame>
  );
}

export function SingleStackedBarChartRenderer({
  props,
}: RenderProps<{ labels: string[]; values: number[] }>) {
  return (
    <SliceChartFrame labels={props.labels} values={props.values} height={DEFAULT_CHART_HEIGHT}>
      {({ slices, visible, texture }) => {
        const row = Object.fromEntries(visible.map((slice) => [slice.key, slice.value]));
        return (
          <RechartsBarChart
            accessibilityLayer
            data={[{ category: 'total', ...row }]}
            layout="vertical"
            barSize={28}
          >
            <SeriesPatterns uid={texture.uid} count={slices.length} />
            <XAxis type="number" hide />
            <YAxis type="category" dataKey="category" hide />
            <ChartTooltipPortal content={<FixedTooltipContent />} />
            {visible.map((slice, position) => (
              <Bar
                key={slice.key}
                dataKey={slice.key}
                stackId="stack"
                fill={texture.fill(slice.index)}
                radius={segmentRadius(position, visible.length)}
                isAnimationActive={false}
              />
            ))}
          </RechartsBarChart>
        );
      }}
    </SliceChartFrame>
  );
}

export function ScatterChartRenderer({
  props,
}: RenderProps<{ datasets: unknown[]; xLabel?: string; yLabel?: string }>) {
  const datasets = childItems<{ name?: string; points?: unknown[] }>(props.datasets)
    .map((dataset, index) => ({
      key: `s${index}`,
      label: dataset.name || `series-${index}`,
      data: childItems<{ x: number; y: number; z?: number }>(dataset.points)
        .map((point) => ({
          x: Number(point.x),
          y: Number(point.y),
          ...(point.z != null ? { z: Number(point.z) } : {}),
        }))
        .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y)),
    }))
    .filter((dataset) => dataset.data.length > 0);
  const icons = useLegendIcons(datasets.length, 'fill');
  const config = buildChartConfig(datasets, icons);
  const rows: ChartRow[] = datasets.flatMap((dataset) =>
    dataset.data.map((point, pointIndex) => ({
      category: `${dataset.label} #${pointIndex + 1}`,
      x: point.x,
      y: point.y,
      z: point.z ?? null,
    })),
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
