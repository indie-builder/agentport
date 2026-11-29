import type { ComponentType } from 'react';
import type { LegendPayload } from 'recharts';
import type { ChartConfig } from '../../../components/ui/chart.js';
import { asArray, childItems } from '../shared.js';

export const DEFAULT_CHART_HEIGHT = 256;

const SERIES_TONES = [
  'var(--color-chart-runs)',
  'color-mix(in srgb, var(--color-fg) 80%, var(--color-surface))',
  'var(--color-muted-foreground)',
  'color-mix(in srgb, var(--color-fg) 62%, var(--color-surface))',
  'color-mix(in srgb, var(--color-fg) 50%, var(--color-surface))',
] as const;

export const SCATTER_SHAPES = [
  'circle',
  'square',
  'triangle',
  'diamond',
  'cross',
  'star',
  'wye',
] as const;

export const AXIS_PROPS = {
  tickLine: false,
  axisLine: false,
  tick: { fontSize: 'var(--text-xs)' },
  tickMargin: 6,
  minTickGap: 8,
} as const;

export const seriesTone = (i: number) => SERIES_TONES[i % SERIES_TONES.length] ?? SERIES_TONES[0];
export const seriesDash = (i: number) => (i === 0 ? undefined : `${i + 2} 3`);
export const patternStep = (i: number) => ({ size: 6 + (i % 3) * 2, angle: 45 + i * 15 });

export type SeriesEntry = {
  category: string;
  values: (number | null)[];
  key: string;
  label: string;
  sortKey: string;
};
export type SliceEntry = { category: string; label: string; key: string; value: number | null };
export type ChartRow = { category: string; [key: string]: string | number | null };
export type VisibleSlice = SliceEntry & { index: number; value: number };
export type XYProps = {
  labels: string[];
  series: unknown[];
  xLabel?: string | undefined;
  yLabel?: string | undefined;
  height?: number | undefined;
};

export function finiteValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function dedupeCategory(occurrences: Map<string, number>, category: string) {
  const count = (occurrences.get(category) ?? 0) + 1;
  occurrences.set(category, count);
  return {
    label: count === 1 ? category : `${category} (${count})`,
    sortKey: count === 1 ? category : `${category}·${count}`,
  };
}

export function normalizeXY(rawLabels: unknown, rawSeries: unknown) {
  const rawLabelsArray = asArray(rawLabels ?? []).map((label) => String(label ?? ''));
  const rows = asArray(rawSeries ?? []);
  const occurrences = new Map<string, number>();
  if (rows.length > 0 && Array.isArray(rows[0])) {
    const tabular = rows.filter((row): row is unknown[] => Array.isArray(row));
    const width = Math.max(
      rawLabelsArray.length - 1,
      ...tabular.map((row) => Math.max(0, row.length - 1)),
    );
    return {
      labels: tabular.map((row) => String(row[0] ?? '')),
      series: Array.from({ length: width }, (_, index) => {
        const category = rawLabelsArray[index + 1] ?? `系列 ${index + 1}`;
        return {
          category,
          ...dedupeCategory(occurrences, category),
          key: `s${index}`,
          values: tabular.map((row) => finiteValue(row[index + 1])),
        };
      }),
    };
  }
  const items = childItems<{ category: string; values: (number | null)[] }>(
    rows,
    (s) => typeof s.category === 'string',
  );
  return {
    labels: rawLabelsArray,
    series: items.map((item, index) => ({
      category: item.category,
      ...dedupeCategory(occurrences, item.category),
      key: `s${index}`,
      values: asArray(item.values ?? []).map(finiteValue),
    })),
  };
}

export function buildChartConfig(
  items: ReadonlyArray<{ key: string; label: string }>,
  icons: readonly ComponentType[],
): ChartConfig {
  return Object.fromEntries(
    items.map((item, index) => [
      item.key,
      { label: item.label, color: seriesTone(index), icon: icons[index] ?? (() => null) },
    ]),
  );
}

export function legendItemSorter(config: ChartConfig, series: SeriesEntry[] = []) {
  const sortKeys = new Map(series.map((item) => [item.key, item.sortKey]));
  return (item: LegendPayload) => {
    const key =
      (typeof item.dataKey === 'string' ? item.dataKey : undefined) ?? `${item.value ?? ''}`;
    const value = `${item.value ?? ''}`;
    return (
      sortKeys.get(key) ??
      sortKeys.get(value) ??
      `${config[key]?.label ?? config[value]?.label ?? item.value ?? ''}`
    );
  };
}
