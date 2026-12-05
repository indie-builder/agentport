import type { OverviewTimeseriesPoint } from '@agentport/shared';
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from 'recharts';

import * as C from '../components/ui/chart.js';

const cfg = {
  runs: { label: '运行', color: 'var(--color-chart-runs)' },
  failed: { label: '失败', color: 'var(--color-chart-failed)' },
} satisfies C.ChartConfig;
const AX = { tickLine: false, axisLine: false, tickMargin: 8 } as const;
const MARGIN = { top: 8, right: 8, bottom: 0, left: 8 };
const AREA = { type: 'monotone', strokeWidth: 1.5, isAnimationActive: false } as const;
const SERIES = [
  ['runs', 0.08],
  ['failed', 0.16],
] as const;

export function RunTrendChart({ points }: { points: OverviewTimeseriesPoint[] }) {
  return (
    <C.ChartContainer config={cfg} className="aspect-auto h-56 w-full">
      <AreaChart accessibilityLayer={false} data={points} margin={MARGIN}>
        <CartesianGrid vertical={false} />
        <XAxis {...AX} dataKey="date" minTickGap={24} tickFormatter={(v: string) => v.slice(5)} />
        <YAxis {...AX} allowDecimals={false} width={48} />
        <C.ChartTooltip cursor={false} content={<C.ChartTooltipContent indicator="line" />} />
        <C.ChartLegend content={<C.ChartLegendContent />} />
        {SERIES.map(([k, op]) => {
          const c = `var(--color-${k})`;
          return <Area key={k} {...AREA} dataKey={k} fill={c} fillOpacity={op} stroke={c} />;
        })}
      </AreaChart>
    </C.ChartContainer>
  );
}
