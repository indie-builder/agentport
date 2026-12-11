import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts';

import { type ChartConfig, ChartContainer, ChartTooltip, ChartTooltipContent } from '../../components/ui/chart.js';

const CHART_CFG = {
  ratePct: { label: '通过率', color: 'var(--color-chart-runs)' },
} satisfies ChartConfig;

export type EvalTrendPoint = { label: string; ratePct: number };

export function EvalTrendChart({ points }: { points: EvalTrendPoint[] }) {
  return (
    <ChartContainer config={CHART_CFG} className="aspect-auto h-24 w-full">
      <LineChart accessibilityLayer={false} data={points} margin={{ top: 4, right: 6, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="label" hide />
        <YAxis
          domain={[0, 100]}
          ticks={[0, 50, 100]}
          allowDecimals={false}
          axisLine={false}
          tickLine={false}
          tickMargin={4}
          width={32}
          tickFormatter={(v: number) => `${v}%`}
        />
        <ChartTooltip cursor={false} content={<ChartTooltipContent indicator="line" />} />
        <Line
          dataKey="ratePct"
          type="monotone"
          stroke="var(--color-ratePct)"
          strokeWidth={1.5}
          dot={false}
          isAnimationActive={false}
        />
      </LineChart>
    </ChartContainer>
  );
}
