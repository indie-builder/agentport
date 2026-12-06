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

const numVal = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isIdCol = (n: string) => {
  const s = n.trim().toLowerCase();
  return s === 'id' || s.endsWith('_id');
};

export function dataDomainResultFromTool(name: string, result: string | undefined): DataDomainQueryResult | null {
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
    rowCount < 0 ||
    typeof truncated !== 'boolean' ||
    rowCount !== rows.length ||
    !rows.every((r) => Array.isArray(r) && r.length === columns.length)
  )
    return null;
  return { columns: columns as string[], rows: rows as unknown[][], rowCount, truncated };
}

export const inferColumnTypes = (columns: string[], rows: unknown[][]): ('number' | 'text')[] =>
  columns.map((name, i) => {
    if (isIdCol(name)) return 'text';
    let saw = false;
    for (const r of rows) {
      if (r[i] == null) continue;
      if (numVal(r[i]) === null) return 'text';
      saw = true;
    }
    return saw ? 'number' : 'text';
  });

export function chartPlan(columns: string[], rows: unknown[][]) {
  const types = inferColumnTypes(columns, rows);
  const dimensions = columns.flatMap((name, index) => (types[index] === 'text' ? [{ index, name }] : []));
  const measures = columns.flatMap((name, index) => (types[index] === 'number' ? [{ index, name }] : []));
  return {
    dimensions,
    measures,
    canChart: rows.length > 0 && dimensions.length > 0 && measures.length > 0,
  };
}

function dateValue(text: string): number | null {
  const t = TIME_LIKE.exec(text);
  if (t) return Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3] ?? 0);
  const m = DATE_LIKE.exec(text);
  if (!m) return null;
  if (m[4] && Number(m[4]) > new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate()) return null;
  const ts = Date.parse(text);
  return Number.isFinite(ts) ? ts : null;
}

export const formatCell = (v: unknown): string => {
  if (v == null) return '—';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  if (typeof v === 'object') return JSON.stringify(v) ?? '';
  return '';
};

export function suggestChartType(columns: string[], rows: unknown[][], dimIdx: number, measIdx: number): ChartType {
  const types = inferColumnTypes(columns, rows);
  if (dimIdx !== measIdx && types[dimIdx] === 'number' && types[measIdx] === 'number') return 'scatter';
  const dates: number[] = [];
  for (const r of rows) {
    const v = r[dimIdx];
    if (v == null || v === '') continue;
    if (typeof v !== 'string') return 'bar';
    const ts = dateValue(v.trim());
    if (ts === null) return 'bar';
    dates.push(ts);
  }
  if (dates.length < 2 || new Set(dates).size < 2) return 'bar';
  let asc = true;
  let desc = true;
  for (let i = 1; i < dates.length; i++) {
    if ((dates[i] as number) < (dates[i - 1] as number)) asc = false;
    if ((dates[i] as number) > (dates[i - 1] as number)) desc = false;
  }
  return asc || desc ? 'line' : 'bar';
}

const aggVal = (vals: number[], agg: Exclude<ChartAggregation, 'none'>): number | null => {
  if (agg === 'count') return vals.length;
  if (!vals.length) return null;
  if (agg === 'sum') return vals.reduce((a, b) => a + b, 0);
  if (agg === 'avg') return vals.reduce((a, b) => a + b, 0) / vals.length;
  return agg === 'min' ? Math.min(...vals) : Math.max(...vals);
};

export function aggregateChartData(
  rows: unknown[][],
  dimIdx: number,
  measIdx: number,
  agg: ChartAggregation,
): { label: string; value: number | null }[] {
  if (agg === 'none') return rows.map((r) => ({ label: formatCell(r[dimIdx]), value: numVal(r[measIdx]) }));
  const groups = new Map<string, { label: string; values: number[] }>();
  for (const r of rows) {
    const d = r[dimIdx];
    const k =
      d == null
        ? 'null'
        : typeof d === 'string' || typeof d === 'number' || typeof d === 'boolean' || typeof d === 'bigint'
          ? `${typeof d}:${String(d)}`
          : typeof d === 'object'
            ? `json:${JSON.stringify(d)}`
            : `${typeof d}:`;
    const g = groups.get(k) ?? { label: formatCell(d), values: [] };
    const v = numVal(r[measIdx]);
    if (v !== null) g.values.push(v);
    groups.set(k, g);
  }
  return [...groups.values()].map(({ label, values }) => ({ label, value: aggVal(values, agg) }));
}

export const scatterChartData = (rows: unknown[][], xi: number, yi: number): { x: number; y: number }[] =>
  rows.flatMap((r) => {
    const x = numVal(r[xi]);
    const y = numVal(r[yi]);
    return x === null || y === null ? [] : [{ x, y }];
  });
