import * as RL from '@openuidev/react-lang';
import { ExternalLink } from 'lucide-react';
import * as React from 'react';
import { Button } from '../../components/ui/button.js';
import {
  DatePicker,
  DatePickerClear,
  DatePickerContent,
  DatePickerGroup,
  DatePickerInput,
  DatePickerTrigger,
} from '../../components/ui/date-picker.js';
import { Input } from '../../components/ui/input.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputGroup,
} from '../../components/ui/number-input.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.js';
import { Skeleton } from '../../components/ui/skeleton.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table.js';
import { cn } from '../../lib/cn.js';
import {
  type AnyRenderer,
  asArray,
  childProps,
  type RenderProps,
  SimpleTable,
  safeUrl,
  uniqueKeys,
} from './shared.js';

type ColType = 'string' | 'number' | 'action';
type EditableColumn = {
  type: 'text' | 'number' | 'date-single' | 'select' | 'url';
  key?: string;
  header: string;
  width?: number;
  options?: Array<{ value: string; label: string }>;
};
type EditableRow = { id: string; values: Array<string | number> };
type EditableDraft = {
  keys: string[];
  rows: Array<{ id: string; values: string[] }>;
  baseline: string[][];
};
type EditableTableProps = { name: string; columns: EditableColumn[]; data: EditableRow[] };
type Trend = { direction: 'up' | 'down'; value: number };

function TableRenderer({ props, renderNode }: RenderProps<{ columns: unknown[] }>) {
  const loading = RL.useIsQueryLoading();
  const cols = (props.columns ?? [])
    .map((c) => childProps<{ label: string; data: unknown; type?: ColType }>(c))
    .filter((c): c is { label: string; data: unknown; type?: ColType } => !!c);
  const rows = cols.map((c) => asArray(c.data ?? []));
  const rowCount = Math.max(...rows.map((r) => r.length), 0);
  if (rowCount === 0) {
    if (!loading) return null;
    const n = Math.max(cols.length, 3);
    const cks = Array.from({ length: n }, (_, i) => `col-${i}`);
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label="表格数据加载中"
        className="flex min-w-0 flex-col gap-2"
      >
        {['r0', 'r1', 'r2'].map((rk) => (
          <div
            key={rk}
            className="grid grid-cols-(--table-cols) gap-2"
            style={{ '--table-cols': `repeat(${n}, minmax(0, 1fr))` } as React.CSSProperties}
          >
            {cks.map((ck) => (
              <Skeleton key={ck} className="h-6 w-full" />
            ))}
          </div>
        ))}
      </div>
    );
  }
  const colKeys = uniqueKeys(cols, (c) => c.label || 'col');
  const headers = cols.map((c, ci) => ({
    key: colKeys[ci] ?? `col-${ci}`,
    label: c.label,
    numeric: c.type === 'number',
  }));
  const tableRows = Array.from({ length: rowCount }, (_, ri) => ({
    key: `r-${ri}`,
    cells: cols.map((_, ci) => {
      const cell = rows[ci]?.[ri];
      return typeof cell === 'object' && cell !== null ? renderNode(cell) : String(cell ?? '');
    }),
  }));
  return (
    <div
      aria-busy={loading || undefined}
      className={cn('min-w-0', loading && 'opacity-70 transition-opacity')}
    >
      <SimpleTable headers={headers} rows={tableRows} headCls="text-xs" />
    </div>
  );
}

function parseDateValue(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const fmt = (y: number, m: number, d: number) => {
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d
      ? `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
      : null;
  };
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|T|\s)/.exec(s);
  if (m) return fmt(Number(m[1]), Number(m[2]), Number(m[3]));
  const dt = new Date(s);
  return Number.isNaN(dt.getTime()) ? null : fmt(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
}

function EditableCell({
  column,
  rowIndex,
  value,
  disabled,
  onChange,
}: {
  column: EditableColumn;
  rowIndex: number;
  value: string;
  disabled: boolean;
  onChange: (v: string) => void;
}) {
  const label = `${(typeof column.header === 'string' && column.header) || (typeof column.key === 'string' && column.key) || '列'} 第 ${rowIndex + 1} 行`;
  if (column.type === 'select') {
    const opts = column.options ?? [];
    return (
      <Select
        value={value || null}
        items={opts}
        disabled={disabled}
        onValueChange={(v) => onChange(typeof v === 'string' ? v : '')}
      >
        <SelectTrigger aria-label={label} variant="bare" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {opts.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    );
  }
  if (column.type === 'date-single') {
    return (
      <DatePicker
        value={parseDateValue(value)}
        disabled={disabled}
        onValueChange={(v) => onChange(typeof v === 'string' ? v : '')}
      >
        <DatePickerGroup variant="bare">
          <DatePickerInput aria-label={label} placeholder="选择日期" />
          <DatePickerClear aria-label={`清除${label}`} />
          <DatePickerTrigger aria-label={`选择${label}`} />
        </DatePickerGroup>
        <DatePickerContent />
      </DatePicker>
    );
  }
  if (column.type === 'number') {
    const n = value.trim() ? Number(value.trim()) : Number.NaN;
    return (
      <NumberInput
        value={Number.isFinite(n) ? n : null}
        format={{ useGrouping: false, maximumFractionDigits: 12 }}
        disabled={disabled}
        onValueChange={(next, d) => {
          if (d.reason === 'input-commit') {
            d.cancel();
            return;
          }
          onChange(next === null ? '' : String(next));
        }}
      >
        <NumberInputGroup variant="bare">
          <NumberInputControl aria-label={label} mono className="text-right" />
        </NumberInputGroup>
      </NumberInput>
    );
  }
  if (column.type === 'url') {
    const t = value.trim();
    const valid = Boolean(t && safeUrl(t));
    const invalid = Boolean(t && !valid);
    return (
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-1">
          <Input
            aria-label={label}
            aria-invalid={invalid || undefined}
            type="url"
            value={value}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
            variant="ghost"
          />
          {valid ? (
            <a
              href={t}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`打开${label}`}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-icon text-muted-foreground transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ExternalLink aria-hidden="true" className="size-3.5" />
            </a>
          ) : null}
        </div>
        {invalid ? (
          <span role="alert" className="px-2 text-xs text-danger">
            请输入有效的 http(s) 链接
          </span>
        ) : null}
      </div>
    );
  }
  return (
    <Input
      aria-label={label}
      type="text"
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      variant="ghost"
    />
  );
}

function EditableTableBody({ props }: { props: EditableTableProps }) {
  const trigger = RL.useTriggerAction();
  const streaming = RL.useIsStreaming();
  const setFieldValue = RL.useSetFieldValue();
  const getFieldValue = RL.useGetFieldValue();
  const fallbackId = React.useId();
  const cols = (Array.isArray(props.columns) ? props.columns : []).filter(
    (c): c is EditableColumn => c != null && typeof c === 'object',
  );
  const rawName = typeof props.name === 'string' ? props.name.trim() : '';
  const tableName = rawName || `editable-table-${fallbackId}`;
  const colKeys = uniqueKeys(
    cols,
    (c, i) => (typeof c.key === 'string' && c.key.trim()) || `col-${i}`,
    '__',
  );
  const stored = getFieldValue(tableName, tableName) as EditableRow[] | undefined;
  const source = (
    Array.isArray(stored) ? stored : Array.isArray(props.data) ? props.data : []
  ).filter((r): r is EditableRow => r != null && typeof r === 'object');
  const [draft, setDraft] = React.useState<EditableDraft | null>(null);
  if (cols.length === 0) return null;

  const fromSource = (): EditableDraft => {
    const rows = source.map((r, ri) => ({
      id: typeof r.id === 'string' && r.id ? r.id : `row-${ri}`,
      values: colKeys.map((_, i) => String((Array.isArray(r.values) ? r.values : [])[i] ?? '')),
    }));
    return { keys: colKeys, rows, baseline: rows.map((r) => [...r.values]) };
  };
  const active = draft ?? fromSource();
  const resolve = (ri: number, key: string, ci: number) =>
    active.rows[ri]?.values[active.keys.includes(key) ? active.keys.indexOf(key) : ci] ?? '';
  const dirtyCount = draft
    ? draft.rows.reduce(
        (t, r, ri) => t + r.values.filter((v, i) => v !== (draft.baseline[ri]?.[i] ?? '')).length,
        0,
      )
    : 0;
  const update = (rowId: string, key: string, value: string) =>
    setDraft((prev) => {
      const cur = prev ?? fromSource();
      const rows = cur.rows.map((r) =>
        r.id === rowId
          ? { ...r, values: r.values.map((c, i) => (cur.keys[i] === key ? value : c)) }
          : r,
      );
      return rows.some((r, ri) => r.values.some((c, i) => c !== (cur.baseline[ri]?.[i] ?? '')))
        ? { ...cur, rows }
        : null;
    });
  const save = () => {
    const rows: EditableRow[] = active.rows.map((r, ri) => ({
      id: r.id,
      values: cols.map((c, ci) => {
        const cell = resolve(ri, colKeys[ci] ?? '', ci);
        if (c.type !== 'number') return cell;
        const n = cell.trim() ? Number(cell.trim()) : Number.NaN;
        return Number.isFinite(n) ? n : '';
      }),
    }));
    setFieldValue(tableName, 'EditableTable', tableName, rows, true);
    void trigger('Save Changes', tableName);
    setDraft(null);
  };

  return (
    <section aria-label={rawName || '可编辑表格'} className="flex min-w-0 flex-col gap-2">
      <Table>
        <TableHeader>
          <TableRow>
            {cols.map((c, ci) => (
              <TableHead
                key={colKeys[ci]}
                className={cn(
                  'px-2 py-2 text-left text-xs font-normal text-muted-foreground',
                  c.width && 'w-(--col-w)',
                )}
                style={c.width ? ({ '--col-w': `${c.width}px` } as React.CSSProperties) : undefined}
              >
                {c.header}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {active.rows.map((r, ri) => (
            <TableRow key={r.id} hover="none">
              {cols.map((c, ci) => {
                const key = colKeys[ci] ?? `col-${ci}`;
                return (
                  <TableCell key={key} className="p-1 align-middle whitespace-normal">
                    <EditableCell
                      column={c}
                      rowIndex={ri}
                      value={resolve(ri, key, ci)}
                      disabled={streaming}
                      onChange={(v) => update(r.id, key, v)}
                    />
                  </TableCell>
                );
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <div className="flex items-center justify-end gap-2">
        {dirtyCount > 0 ? (
          <span className="text-xs text-muted-foreground" role="status">
            {dirtyCount} 处修改
          </span>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          aria-label={rawName ? `Reset ${rawName}` : 'Reset'}
          disabled={streaming || dirtyCount === 0}
          onClick={() => setDraft(null)}
        >
          Reset
        </Button>
        <Button
          size="sm"
          variant="outline"
          aria-label={rawName ? `Save Changes ${rawName}` : 'Save Changes'}
          disabled={streaming || dirtyCount === 0}
          onClick={save}
        >
          Save Changes
        </Button>
      </div>
    </section>
  );
}

function MetricIndicator({
  props,
}: RenderProps<{ value: string; subtext?: string; previousValue?: string; trend?: Trend }>) {
  const t = props.trend;
  const show =
    t &&
    typeof t.value === 'number' &&
    Number.isFinite(t.value) &&
    (t.direction === 'up' || t.direction === 'down');
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="font-mono text-lg font-semibold tabular-nums text-fg">{props.value}</span>
      {props.previousValue ? (
        <span className="font-mono text-sm tabular-nums text-muted-foreground line-through">
          {props.previousValue}
        </span>
      ) : null}
      {show ? (
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {t.direction === 'up' ? '↑' : '↓'} {Math.abs(t.value)}%
        </span>
      ) : null}
      {props.subtext ? (
        <span className="min-w-0 text-sm text-muted-foreground">{props.subtext}</span>
      ) : null}
    </div>
  );
}

export const DATA_RENDERERS: Record<string, AnyRenderer> = {
  Table: TableRenderer,
  EditableTable: ({ props }: RenderProps<EditableTableProps>) => (
    <EditableTableBody key={props.name} props={props} />
  ),
  MetricIndicatorInline: MetricIndicator,
  MetricIndicatorWithStrikethrough: MetricIndicator,
};
