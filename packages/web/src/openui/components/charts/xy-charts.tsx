import {
  Area,
  AreaChart,
  Bar,
  CartesianGrid,
  Line,
  PolarAngleAxis,
  PolarGrid,
  PolarRadiusAxis,
  Radar,
  BarChart as RechartsBarChart,
  LineChart as RechartsLineChart,
  RadarChart as RechartsRadarChart,
  XAxis,
  YAxis,
} from 'recharts';
import { ChartTooltipPortal, FixedTooltipContent } from '../charts.js';
import type { RenderProps } from '../shared.js';
import {
  AXIS_PROPS,
  DEFAULT_CHART_HEIGHT,
  seriesDash,
  seriesTone,
  type XYProps,
} from './chart-data.js';
import { chartLegend, SeriesPatterns, useSeriesTexture, XYChartFrame } from './chart-frame.js';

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
            resolveHeight: (labels, series) => {
              const barsHeight = stacked ? 24 : Math.max(24, series.length * 26);
              return (
                props.height ??
                Math.max(DEFAULT_CHART_HEIGHT, labels.length * Math.max(40, barsHeight + 16) + 48)
              );
            },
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

export function BarChartRenderer({
  props,
}: RenderProps<XYProps & { variant?: 'grouped' | 'stacked' }>) {
  return <BarChartView props={props} horizontal={false} />;
}

export function HorizontalBarChartRenderer({
  props,
}: RenderProps<XYProps & { variant?: 'grouped' | 'stacked' }>) {
  return <BarChartView props={props} horizontal />;
}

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

export function LineChartRenderer({
  props,
}: RenderProps<XYProps & { variant?: 'linear' | 'natural' | 'step' }>) {
  return <LineOrAreaChart props={props} area={false} />;
}

export function AreaChartRenderer({
  props,
}: RenderProps<XYProps & { variant?: 'linear' | 'natural' | 'step' }>) {
  return <LineOrAreaChart props={props} area />;
}

export function RadarChartRenderer({ props }: RenderProps<XYProps>) {
  return (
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
}
