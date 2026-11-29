import type { RenderProps } from '../shared.js';

type Trend = { direction: 'up' | 'down'; value: number };

function MetricIndicator({
  value,
  subtext,
  previousValue,
  trend,
}: {
  value: string;
  subtext?: string | undefined;
  previousValue?: string | undefined;
  trend?: Trend | undefined;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="font-mono text-lg font-semibold tabular-nums text-fg">{value}</span>
      {previousValue ? (
        <span className="font-mono text-sm tabular-nums text-muted-foreground line-through">
          {previousValue}
        </span>
      ) : null}
      {trend ? (
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {trend.direction === 'up' ? '↑' : '↓'} {Math.abs(trend.value)}%
        </span>
      ) : null}
      {subtext ? <span className="min-w-0 text-sm text-muted-foreground">{subtext}</span> : null}
    </div>
  );
}

export function MetricIndicatorInlineRenderer({
  props,
}: RenderProps<{ value: string; subtext?: string; trend?: Trend }>) {
  return <MetricIndicator value={props.value} subtext={props.subtext} trend={props.trend} />;
}

export function MetricIndicatorWithStrikethroughRenderer({
  props,
}: RenderProps<{
  value: string;
  subtext?: string;
  previousValue?: string;
  trend?: Trend;
}>) {
  return (
    <MetricIndicator
      value={props.value}
      subtext={props.subtext}
      previousValue={props.previousValue}
      trend={props.trend}
    />
  );
}
