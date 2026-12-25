import { type PointerEvent, useState } from 'react';

import {
  buildLinePath,
  ChartTooltipBox,
  nearestIndex,
  plotBounds,
  scaleLinear,
  useChartWidth,
} from '../../components/svg-chart.js';

export type EvalTrendPoint = { label: string; ratePct: number };

const CHART_HEIGHT = 96;
const MARGIN = { top: 8, right: 8, bottom: 8, left: 36 };
const Y_TICKS = [0, 50, 100] as const;
const SERIES_COLOR = 'var(--color-chart-runs)';

export function EvalTrendChart({ points }: { points: EvalTrendPoint[] }) {
  const { ref, width } = useChartWidth(320);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const bounds = plotBounds(width, CHART_HEIGHT, MARGIN);
  const xAt = (i: number) =>
    points.length <= 1 ? bounds.left + bounds.plotW / 2 : bounds.left + (i / (points.length - 1)) * bounds.plotW;
  const yAt = (v: number) => scaleLinear(v, 0, 100, bounds.bottom, bounds.top);
  const coords = points.map((pt, i) => (Number.isFinite(pt.ratePct) ? { x: xAt(i), y: yAt(pt.ratePct) } : null));
  const lineD = buildLinePath(coords);
  const single = coords.length === 1 ? (coords[0] ?? undefined) : undefined;

  const handleMove = (e: PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setHoverIdx(nearestIndex(e.clientX - rect.left, bounds.left, bounds.plotW, points.length, 'point'));
  };

  const activePoint = hoverIdx !== null ? points[hoverIdx] : undefined;
  const activeCoord = hoverIdx !== null ? (coords[hoverIdx] ?? null) : null;

  return (
    <div ref={ref} className="relative h-24 w-full text-xs">
      <svg
        width={width}
        height={CHART_HEIGHT}
        viewBox={`0 0 ${width} ${CHART_HEIGHT}`}
        className="block w-full overflow-visible"
        focusable="false"
        onPointerMove={handleMove}
        onPointerLeave={() => setHoverIdx(null)}
      >
        {Y_TICKS.map((tick) => {
          const y = yAt(tick);
          return (
            <g key={tick}>
              <line x1={bounds.left} x2={bounds.right} y1={y} y2={y} stroke="var(--color-border)" strokeOpacity={0.6} />
              <text
                x={bounds.left - 6}
                y={y}
                textAnchor="end"
                dominantBaseline="middle"
                fill="var(--color-muted-foreground)"
              >
                {tick}%
              </text>
            </g>
          );
        })}

        {lineD && <path d={lineD} fill="none" stroke={SERIES_COLOR} strokeWidth={1.5} strokeLinejoin="round" />}
        {single && <circle cx={single.x} cy={single.y} r={3} fill={SERIES_COLOR} />}

        {activePoint && activeCoord && (
          <g>
            <line
              x1={activeCoord.x}
              x2={activeCoord.x}
              y1={bounds.top}
              y2={bounds.bottom}
              stroke="var(--color-border)"
              strokeDasharray="3 3"
            />
            <circle
              cx={activeCoord.x}
              cy={activeCoord.y}
              r={3.5}
              fill={SERIES_COLOR}
              stroke="var(--color-surface)"
              strokeWidth={1.5}
            />
          </g>
        )}
      </svg>

      {activePoint && activeCoord && (
        <ChartTooltipBox
          x={activeCoord.x}
          y={activeCoord.y}
          width={width}
          height={CHART_HEIGHT}
          label={activePoint.label}
          indicator="line"
          rows={[
            {
              key: 'ratePct',
              label: '通过率',
              value: `${activePoint.ratePct.toLocaleString()}%`,
              color: SERIES_COLOR,
            },
          ]}
        />
      )}
    </div>
  );
}
