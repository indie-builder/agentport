import { type CSSProperties, useEffect, useRef, useState } from 'react';

export type ChartMargin = { top: number; right: number; bottom: number; left: number };
export type ChartDomain = { min: number; max: number; ticks: number[] };
export type ChartPoint = { x: number; y: number };
export type ChartLegendItem = { key: string; label: string; color: string };
export type ChartTooltipRow = { key: string; label: string; value: string; color: string };

const NICE_FACTORS = [1, 2, 5, 10] as const;

function niceStep(range: number, targetSteps: number, integer: boolean): number {
  if (!Number.isFinite(range) || range <= 0) return 1;
  const rough = range / Math.max(1, targetSteps);
  const mag = 10 ** Math.floor(Math.log10(rough));
  const frac = rough / mag;
  const mult = NICE_FACTORS.find((f) => frac <= f) ?? 10;
  const step = mult * mag;
  return integer ? Math.max(1, Math.ceil(step)) : step;
}

function cleanFloat(value: number): number {
  if (!Number.isFinite(value)) return value;
  const rounded = Number(value.toPrecision(12));
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function computeNiceDomain(
  values: readonly number[],
  opts: {
    includeZero?: boolean;
    integer?: boolean;
    domain?: readonly [number, number];
    ticks?: readonly number[];
    targetTicks?: number;
  } = {},
): ChartDomain {
  if (opts.domain && opts.ticks) {
    return { min: opts.domain[0], max: opts.domain[1], ticks: [...opts.ticks] };
  }
  const finite = values.filter(Number.isFinite);
  if (finite.length === 0) return { min: 0, max: 1, ticks: [0, 1] };

  const includeZero = opts.includeZero ?? true;
  const integer = opts.integer ?? false;
  let min = Math.min(...finite);
  let max = Math.max(...finite);

  if (includeZero) {
    min = Math.min(0, min);
    max = Math.max(0, max);
  }
  const fallbackTicks = () =>
    Array.from(new Set((min < 0 && max > 0 ? [min, 0, max] : [min, max]).map(cleanFloat).filter(Number.isFinite)));

  if (min === max) {
    if (min === 0) return { min: 0, max: 1, ticks: [0, 1] };
    const pad = integer ? Math.max(1, Math.ceil(Math.abs(min) * 0.1)) : Math.abs(min) * 0.1 || 1;
    if (!Number.isFinite(min - pad) || !Number.isFinite(max + pad)) {
      return { min: cleanFloat(min), max: cleanFloat(max), ticks: fallbackTicks() };
    }
    min -= pad;
    max += pad;
  }

  const span = max - min;
  if (!Number.isFinite(span) || span <= 0) {
    return { min, max, ticks: fallbackTicks() };
  }

  const step = niceStep(span, opts.targetTicks ?? 4, integer);
  const niceMin = cleanFloat(Math.floor(min / step) * step);
  const niceMax = cleanFloat(Math.ceil(max / step) * step);
  const niceSpan = niceMax - niceMin;
  if (
    !Number.isFinite(niceMin) ||
    !Number.isFinite(niceMax) ||
    !Number.isFinite(niceSpan) ||
    step <= 0 ||
    !Number.isFinite(step)
  ) {
    return { min, max, ticks: fallbackTicks() };
  }
  const ticks: number[] = [];
  const count = Math.round(niceSpan / step);
  for (let i = 0; i <= count && i <= 16; i++) {
    const tick = cleanFloat(niceMin + i * step);
    if (Number.isFinite(tick)) ticks.push(tick);
  }
  const uniqueTicks = Array.from(new Set(ticks));
  return { min: niceMin, max: niceMax, ticks: uniqueTicks.length > 0 ? uniqueTicks : fallbackTicks() };
}

function trimDecimal(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '');
}

export function formatTickValue(value: number): string {
  if (!Number.isFinite(value)) return '';
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${trimDecimal(value / 1e9)}B`;
  if (abs >= 1e6) return `${trimDecimal(value / 1e6)}M`;
  if (abs >= 1e4) return `${trimDecimal(value / 1e3)}k`;
  if (Number.isInteger(value)) return String(Object.is(value, -0) ? 0 : value);
  return String(Number(value.toPrecision(4)));
}

export function formatTooltipValue(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toLocaleString();
}

export function truncateLabel(label: string, maxLen = 14): string {
  return label.length > maxLen ? `${label.slice(0, maxLen - 1)}…` : label;
}

export function estimateLeftMargin(labels: readonly string[], min = 36, max = 64): number {
  const longest = labels.reduce((m, s) => Math.max(m, s.length), 0);
  return Math.max(min, Math.min(max, longest * 7 + 14));
}

export function plotBounds(width: number, height: number, margin: ChartMargin) {
  const plotW = Math.max(0, width - margin.left - margin.right);
  const plotH = Math.max(0, height - margin.top - margin.bottom);
  return {
    left: margin.left,
    top: margin.top,
    right: margin.left + plotW,
    bottom: margin.top + plotH,
    plotW,
    plotH,
  };
}

export function scaleLinear(value: number, dMin: number, dMax: number, rMin: number, rMax: number): number {
  if (dMax === dMin) return (rMin + rMax) / 2;
  return rMin + ((value - dMin) / (dMax - dMin)) * (rMax - rMin);
}

export function pickTickIndices(count: number, plotWidth: number, minGapPx = 48): number[] {
  if (count <= 0) return [];
  if (count === 1 || plotWidth <= 0) return [0];
  const maxTicks = Math.max(2, Math.floor(plotWidth / minGapPx) + 1);
  if (count <= maxTicks) return Array.from({ length: count }, (_, i) => i);

  const step = Math.ceil((count - 1) / (maxTicks - 1));
  const spacingPx = plotWidth / (count - 1);
  const indices: number[] = [];
  for (let i = 0; i < count; i += step) indices.push(i);
  const last = indices[indices.length - 1] ?? 0;
  if (last !== count - 1) {
    if ((count - 1 - last) * spacingPx < minGapPx && indices.length > 1) {
      indices[indices.length - 1] = count - 1;
    } else {
      indices.push(count - 1);
    }
  }
  return indices;
}

const fmtCoord = (n: number) => Number(n.toFixed(2));

function segmentToLinePath(seg: readonly ChartPoint[]): string {
  const first = seg[0];
  if (!first || seg.length < 2) return '';
  if (seg.length === 2) {
    const second = seg[1];
    if (!second) return '';
    return `M ${fmtCoord(first.x)} ${fmtCoord(first.y)} L ${fmtCoord(second.x)} ${fmtCoord(second.y)}`;
  }

  // Fritsch-Carlson monotone cubic Hermite spline prevents overshoot on steep changes.
  const n = seg.length;
  const dx: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const p0 = seg[i];
    const p1 = seg[i + 1];
    if (!p0 || !p1) return '';
    const d = p1.x - p0.x;
    dx.push(d);
    slopes.push(d === 0 ? 0 : (p1.y - p0.y) / d);
  }

  const tangents = new Array<number>(n).fill(0);
  tangents[0] = slopes[0] ?? 0;
  tangents[n - 1] = slopes[n - 2] ?? 0;
  for (let i = 1; i < n - 1; i++) {
    const m0 = slopes[i - 1] ?? 0;
    const m1 = slopes[i] ?? 0;
    if (m0 * m1 <= 0) {
      tangents[i] = 0;
    } else {
      const dxPrev = dx[i - 1] ?? 0;
      const dxCurr = dx[i] ?? 0;
      const w1 = 2 * dxCurr + dxPrev;
      const w2 = dxCurr + 2 * dxPrev;
      tangents[i] = (w1 + w2) / (w1 / m0 + w2 / m1);
    }
  }

  for (let i = 0; i < n - 1; i++) {
    const m = slopes[i] ?? 0;
    if (m === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const alpha = (tangents[i] ?? 0) / m;
    const beta = (tangents[i + 1] ?? 0) / m;
    const sq = alpha * alpha + beta * beta;
    if (sq > 9) {
      const tau = 3 / Math.sqrt(sq);
      tangents[i] = tau * alpha * m;
      tangents[i + 1] = tau * beta * m;
    }
  }

  const parts = [`M ${fmtCoord(first.x)} ${fmtCoord(first.y)}`];
  for (let i = 0; i < n - 1; i++) {
    const p0 = seg[i];
    const p1 = seg[i + 1];
    if (!p0 || !p1) continue;
    const d = (dx[i] ?? 0) / 3;
    const cx1 = p0.x + d;
    const cy1 = p0.y + (tangents[i] ?? 0) * d;
    const cx2 = p1.x - d;
    const cy2 = p1.y - (tangents[i + 1] ?? 0) * d;
    parts.push(
      `C ${fmtCoord(cx1)} ${fmtCoord(cy1)}, ${fmtCoord(cx2)} ${fmtCoord(cy2)}, ${fmtCoord(p1.x)} ${fmtCoord(p1.y)}`,
    );
  }
  return parts.join(' ');
}

function splitSegments(points: readonly (ChartPoint | null)[]): ChartPoint[][] {
  const segments: ChartPoint[][] = [];
  let current: ChartPoint[] = [];
  for (const pt of points) {
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      current.push(pt);
    } else if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

export function buildLinePath(points: readonly (ChartPoint | null)[]): string {
  return splitSegments(points)
    .filter((seg) => seg.length >= 2)
    .map(segmentToLinePath)
    .join(' ');
}

export function buildAreaPath(points: readonly (ChartPoint | null)[], baselineY: number): string {
  const base = fmtCoord(baselineY);
  return splitSegments(points)
    .filter((seg) => seg.length >= 2)
    .map((seg) => {
      const first = seg[0];
      const last = seg[seg.length - 1];
      if (!first || !last) return '';
      return `${segmentToLinePath(seg)} L ${fmtCoord(last.x)} ${base} L ${fmtCoord(first.x)} ${base} Z`;
    })
    .join(' ');
}

export function buildBarPath(
  x: number,
  y: number,
  width: number,
  height: number,
  radius = 4,
  downward = false,
): string {
  if (width <= 0 || height <= 0) return '';
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  const [x0, y0, x1, y1] = [fmtCoord(x), fmtCoord(y), fmtCoord(x + width), fmtCoord(y + height)];
  if (downward) {
    return `M ${x0} ${y0} H ${x1} V ${fmtCoord(y + height - r)} Q ${x1} ${y1} ${fmtCoord(x + width - r)} ${y1} H ${fmtCoord(x + r)} Q ${x0} ${y1} ${x0} ${fmtCoord(y + height - r)} Z`;
  }
  return `M ${x0} ${y1} V ${fmtCoord(y + r)} Q ${x0} ${y0} ${fmtCoord(x + r)} ${y0} H ${fmtCoord(x + width - r)} Q ${x1} ${y0} ${x1} ${fmtCoord(y + r)} V ${y1} Z`;
}

export function nearestIndex(
  pointerX: number,
  plotLeft: number,
  plotWidth: number,
  count: number,
  mode: 'point' | 'band',
): number | null {
  if (count <= 0 || plotWidth <= 0) return null;
  if (pointerX < plotLeft - 8 || pointerX > plotLeft + plotWidth + 8) return null;
  if (count === 1) return 0;
  const rel = (pointerX - plotLeft) / plotWidth;
  const raw = mode === 'band' ? Math.floor(rel * count) : Math.round(rel * (count - 1));
  return Math.max(0, Math.min(count - 1, raw));
}

export function nearestScatterIndex(
  px: number,
  py: number,
  coords: readonly ChartPoint[],
  maxDistPx = 40,
): number | null {
  let best = -1;
  let bestDistSq = maxDistPx * maxDistPx;
  for (let i = 0; i < coords.length; i++) {
    const pt = coords[i];
    if (!pt) continue;
    const dSq = (pt.x - px) ** 2 + (pt.y - py) ** 2;
    if (dSq <= bestDistSq) {
      bestDistSq = dSq;
      best = i;
    }
  }
  return best >= 0 ? best : null;
}

export function useChartWidth(fallbackWidth = 480) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(fallbackWidth);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sync = (next: number) => {
      const rounded = Math.round(next);
      if (rounded > 0) setWidth((prev) => (prev === rounded ? prev : rounded));
    };
    sync(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w !== undefined) sync(w);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return { ref, width };
}

const TOOLTIP_EST_WIDTH = 148;
const TOOLTIP_MARGIN = 4;
const TOOLTIP_GAP = 10;
const TOOLTIP_HALF_HEIGHT = 28;

export function ChartTooltipBox({
  x,
  y,
  width,
  height,
  label,
  rows,
  indicator = 'dot',
}: {
  x: number;
  y: number;
  width: number;
  height: number;
  label?: string;
  rows: readonly ChartTooltipRow[];
  indicator?: 'line' | 'dot';
}) {
  const preferredLeft = x > width / 2 ? x - TOOLTIP_EST_WIDTH - TOOLTIP_GAP : x + TOOLTIP_GAP;
  const maxLeft = Math.max(TOOLTIP_MARGIN, width - TOOLTIP_EST_WIDTH - TOOLTIP_MARGIN);
  const clampedLeft = Math.max(
    TOOLTIP_MARGIN,
    Math.min(maxLeft, Number.isFinite(preferredLeft) ? preferredLeft : TOOLTIP_MARGIN),
  );
  const clampedY =
    height <= 120 || !Number.isFinite(y)
      ? height / 2
      : Math.max(TOOLTIP_HALF_HEIGHT, Math.min(Math.max(TOOLTIP_HALF_HEIGHT, height - TOOLTIP_HALF_HEIGHT), y));
  const posStyle = {
    '--tip-x': `${clampedLeft}px`,
    '--tip-y': `${clampedY}px`,
  } as CSSProperties;

  return (
    <div
      style={posStyle}
      className="pointer-events-none absolute top-(--tip-y) left-(--tip-x) z-10 grid min-w-32 -translate-y-1/2 gap-1.5 rounded-lg bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md"
    >
      {label && <div className="font-medium text-popover-foreground">{label}</div>}
      <div className="grid gap-1">
        {rows.map((row) => (
          <div
            key={row.key}
            className={`flex items-stretch justify-between gap-3 ${indicator === 'dot' ? 'items-center' : ''}`}
          >
            <div className={`flex gap-1.5 ${indicator === 'dot' ? 'items-center' : 'items-stretch'}`}>
              <span
                style={{ '--dot-c': row.color } as CSSProperties}
                className={`shrink-0 rounded-xs bg-(--dot-c) ${indicator === 'line' ? 'w-1' : 'size-2.5'}`}
              />
              <span className="text-muted-foreground">{row.label}</span>
            </div>
            <span className="font-mono font-medium text-popover-foreground tabular-nums">{row.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ChartLegend({ items }: { items: readonly ChartLegendItem[] }) {
  return (
    <div className="flex items-center justify-center gap-4 pt-3 text-xs text-muted-foreground">
      {items.map((item) => (
        <div key={item.key} className="flex items-center gap-1.5">
          <span
            style={{ '--dot-c': item.color } as CSSProperties}
            className="size-2 shrink-0 rounded-xs bg-(--dot-c)"
          />
          <span>{item.label}</span>
        </div>
      ))}
    </div>
  );
}
