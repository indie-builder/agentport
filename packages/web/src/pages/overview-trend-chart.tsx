import type { OverviewTimeseriesPoint } from '@agentport/shared';
import { type PointerEvent, useState } from 'react';

import {
  buildAreaPath,
  buildLinePath,
  ChartLegend,
  ChartTooltipBox,
  computeNiceDomain,
  estimateLeftMargin,
  formatTickValue,
  formatTooltipValue,
  nearestIndex,
  pickTickIndices,
  plotBounds,
  scaleLinear,
  useChartWidth,
} from '../components/svg-chart.js';

const CHART_HEIGHT = 196;
const SERIES = [
  { key: 'runs', label: '运行', color: 'var(--color-chart-runs)', fillOpacity: 0.08 },
  { key: 'failed', label: '失败', color: 'var(--color-chart-failed)', fillOpacity: 0.16 },
] as const;

export function RunTrendChart({ points }: { points: OverviewTimeseriesPoint[] }) {
  const { ref, width } = useChartWidth(560);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const domain = computeNiceDomain(
    points.flatMap((pt) => [pt.runs, pt.failed]),
    { includeZero: true, integer: true },
  );
  const left = estimateLeftMargin(domain.ticks.map(formatTickValue), 38, 60);
  const bounds = plotBounds(width, CHART_HEIGHT, { top: 8, right: 12, bottom: 24, left });
  const xAt = (i: number) =>
    points.length <= 1 ? bounds.left + bounds.plotW / 2 : bounds.left + (i / (points.length - 1)) * bounds.plotW;
  const yAt = (v: number) => scaleLinear(v, domain.min, domain.max, bounds.bottom, bounds.top);
  const baselineY = yAt(0);
  const xTicks = pickTickIndices(points.length, bounds.plotW, 48);

  const handleMove = (e: PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setHoverIdx(nearestIndex(e.clientX - rect.left, bounds.left, bounds.plotW, points.length, 'point'));
  };

  const activePoint = hoverIdx !== null ? points[hoverIdx] : undefined;
  const activeX = hoverIdx !== null ? xAt(hoverIdx) : 0;
  const activeY = activePoint ? yAt(Math.max(activePoint.runs, activePoint.failed)) : 0;

  return (
    <div className="flex h-56 w-full flex-col" aria-hidden="true">
      <div ref={ref} className="relative min-h-0 flex-1 text-xs">
        <svg
          width={width}
          height={CHART_HEIGHT}
          viewBox={`0 0 ${width} ${CHART_HEIGHT}`}
          className="block w-full overflow-visible"
          focusable="false"
          onPointerMove={handleMove}
          onPointerLeave={() => setHoverIdx(null)}
        >
          {domain.ticks.map((tick) => {
            const y = yAt(tick);
            return (
              <g key={tick}>
                <line
                  x1={bounds.left}
                  x2={bounds.right}
                  y1={y}
                  y2={y}
                  stroke="var(--color-border)"
                  strokeOpacity={0.6}
                />
                <text
                  x={bounds.left - 8}
                  y={y}
                  textAnchor="end"
                  dominantBaseline="middle"
                  fill="var(--color-muted-foreground)"
                >
                  {formatTickValue(tick)}
                </text>
              </g>
            );
          })}

          {SERIES.map((s) => {
            const coords = points.map((pt, i) => ({ x: xAt(i), y: yAt(pt[s.key]) }));
            const areaD = buildAreaPath(coords, baselineY);
            const lineD = buildLinePath(coords);
            const single = coords.length === 1 ? coords[0] : undefined;
            return (
              <g key={s.key}>
                {areaD && <path d={areaD} fill={s.color} fillOpacity={s.fillOpacity} stroke="none" />}
                {lineD && <path d={lineD} fill="none" stroke={s.color} strokeWidth={1.5} strokeLinejoin="round" />}
                {single && <circle cx={single.x} cy={single.y} r={3} fill={s.color} />}
              </g>
            );
          })}

          {xTicks.map((i) => {
            const pt = points[i];
            if (!pt) return null;
            const anchor =
              points.length === 1 ? 'middle' : i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle';
            return (
              <text
                key={pt.date}
                x={xAt(i)}
                y={bounds.bottom + 16}
                textAnchor={anchor}
                fill="var(--color-muted-foreground)"
              >
                {pt.date.slice(5)}
              </text>
            );
          })}

          {activePoint && hoverIdx !== null && (
            <g>
              <line
                x1={activeX}
                x2={activeX}
                y1={bounds.top}
                y2={bounds.bottom}
                stroke="var(--color-border)"
                strokeDasharray="3 3"
              />
              {SERIES.map((s) => (
                <circle
                  key={s.key}
                  cx={activeX}
                  cy={yAt(activePoint[s.key])}
                  r={3.5}
                  fill={s.color}
                  stroke="var(--color-surface)"
                  strokeWidth={1.5}
                />
              ))}
            </g>
          )}
        </svg>

        {activePoint && (
          <ChartTooltipBox
            x={activeX}
            y={activeY}
            width={width}
            height={CHART_HEIGHT}
            label={activePoint.date}
            indicator="line"
            rows={SERIES.map((s) => ({
              key: s.key,
              label: s.label,
              value: formatTooltipValue(activePoint[s.key]),
              color: s.color,
            }))}
          />
        )}
      </div>
      <ChartLegend items={SERIES} />
    </div>
  );
}
