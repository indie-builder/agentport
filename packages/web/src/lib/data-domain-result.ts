import { isRecord } from '@agentport/core/record';

export interface DataDomainQueryResult {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
}

export type ChartType = 'bar' | 'line' | 'scatter';
export type ChartAggregation = 'none' | 'sum' | 'avg' | 'count' | 'min' | 'max';

const RUN_SQL_TOOL = /^mcp__.+__run_sql$/;
const DATE_LIKE =
  /^(\d{4})[-/](0[1-9]|1[0-2])([-/](0[1-9]|[12]\d|3[01]))?([T ]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?(\.\d+)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)?)?$/;
const TIME_LIKE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;

const numericValue = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function dataDomainResultFromTool(
  name: string,
  result: string | undefined,
): DataDomainQueryResult | null {
  if (result === undefined || !RUN_SQL_TOOL.test(name)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(result);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { columns, rows, rowCount, truncated } = raw;
  if (
    !Array.isArray(columns) ||
    !columns.every((c) => typeof c === 'string') ||
    !Array.isArray(rows) ||
    typeof rowCount !== 'number' ||
    !Number.isInteger(rowCount) ||
    rowCount !== rows.length ||
    typeof truncated !== 'boolean' ||
    !rows.every((row) => Array.isArray(row) && row.length === columns.length)
  ) {
    return null;
  }
  return { columns: columns as string[], rows: rows as unknown[][], rowCount, truncated };
}

export function inferColumnTypes(columns: string[], rows: unknown[][]): Array<'number' | 'text'> {
  return columns.map((name, index) => {
    const normalized = name.trim().toLowerCase();
    if (normalized === 'id' || normalized.endsWith('_id')) return 'text';
    let sawNumber = false;
    for (const row of rows) {
      const value = row[index];
      if (value === null || value === undefined) continue;
      if (numericValue(value) === null) return 'text';
      sawNumber = true;
    }
    return sawNumber ? 'number' : 'text';
  });
}

export function chartPlan(columns: string[], rows: unknown[][]) {
  const types = inferColumnTypes(columns, rows);
  const pick = (target: 'number' | 'text') =>
    columns.flatMap((name, index) => (types[index] === target ? [{ index, name }] : []));
  const dimensions = pick('text');
  const measures = pick('number');
  return {
    dimensions,
    measures,
    canChart: rows.length > 0 && dimensions.length > 0 && measures.length > 0,
  };
}

function dateValue(text: string): number | null {
  const time = TIME_LIKE.exec(text);
  if (time) return Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3] ?? 0);
  const match = DATE_LIKE.exec(text);
  if (!match) return null;
  const day = match[4] === undefined ? null : Number(match[4]);
  if (
    day !== null &&
    day > new Date(Date.UTC(Number(match[1]), Number(match[2]), 0)).getUTCDate()
  ) {
    return null;
  }
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function formatCell(value: unknown): string {
  if (value === null || value === undefined) return '—';
  return typeof value === 'object' ? (JSON.stringify(value) ?? '') : String(value);
}

function isOrderedTimeSeries(values: unknown[]): boolean {
  const dates: number[] = [];
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    if (typeof value !== 'string') return false;
    const parsed = dateValue(value.trim());
    if (parsed === null) return false;
    dates.push(parsed);
  }
  if (dates.length < 2 || new Set(dates).size < 2) return false;
  let asc = true;
  let desc = true;
  for (let i = 1; i < dates.length; i += 1) {
    const prev = dates[i - 1] as number;
    const curr = dates[i] as number;
    if (curr < prev) asc = false;
    if (curr > prev) desc = false;
    if (!asc && !desc) return false;
  }
  return true;
}

export function suggestChartType(
  columns: string[],
  rows: unknown[][],
  dimensionIndex: number,
  measureIndex: number,
): ChartType {
  const types = inferColumnTypes(columns, rows);
  if (
    dimensionIndex !== measureIndex &&
    types[dimensionIndex] === 'number' &&
    types[measureIndex] === 'number'
  ) {
    return 'scatter';
  }
  return isOrderedTimeSeries(rows.map((row) => row[dimensionIndex])) ? 'line' : 'bar';
}

const AGGREGATORS: Record<
  Exclude<ChartAggregation, 'none'>,
  (values: number[]) => number | null
> = {
  count: (values) => values.length,
  sum: (values) => (values.length ? values.reduce((total, v) => total + v, 0) : null),
  avg: (values) =>
    values.length ? values.reduce((total, v) => total + v, 0) / values.length : null,
  min: (values) => (values.length ? Math.min(...values) : null),
  max: (values) => (values.length ? Math.max(...values) : null),
};

export function aggregateChartData(
  rows: unknown[][],
  dimensionIndex: number,
  measureIndex: number,
  aggregation: ChartAggregation,
): Array<{ label: string; value: number | null }> {
  if (aggregation === 'none') {
    return rows.map((row) => ({
      label: formatCell(row[dimensionIndex]),
      value: numericValue(row[measureIndex]),
    }));
  }
  const groups = new Map<string, { label: string; values: number[] }>();
  for (const row of rows) {
    const raw = row[dimensionIndex];
    const key =
      raw === null || raw === undefined
        ? 'null'
        : typeof raw === 'number' || typeof raw === 'string'
          ? `${typeof raw}:${raw}`
          : `json:${JSON.stringify(raw)}`;
    const group = groups.get(key) ?? { label: formatCell(raw), values: [] };
    const value = numericValue(row[measureIndex]);
    if (value !== null) group.values.push(value);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ label, values }) => ({
    label,
    value: AGGREGATORS[aggregation](values),
  }));
}

export function scatterChartData(
  rows: unknown[][],
  xIndex: number,
  yIndex: number,
): Array<{ x: number; y: number }> {
  return rows.flatMap((row) => {
    const x = numericValue(row[xIndex]);
    const y = numericValue(row[yIndex]);
    return x === null || y === null ? [] : [{ x, y }];
  });
}
