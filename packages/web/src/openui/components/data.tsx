import { isSafeOpenUrl } from '@agentport/shared';
import {
  useGetFieldValue,
  useIsQueryLoading,
  useIsStreaming,
  useSetFieldValue,
  useTriggerAction,
} from '@openuidev/react-lang';
import { ExternalLink } from 'lucide-react';
import { type ComponentType, type CSSProperties, useState } from 'react';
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
import { asArray, childItems, finiteNum, keyedBy, type RenderProps } from './shared.js';

type Trend = { direction: 'up' | 'down'; value: number };

const MetricIndicator = ({
  value,
  subtext,
  previousValue,
  trend,
}: {
  value: string;
  subtext?: string | undefined;
  previousValue?: string | undefined;
  trend?: Trend | undefined;
}) => (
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

export const MetricIndicatorInlineRenderer = ({
  props,
}: RenderProps<{ value: string; subtext?: string; trend?: Trend }>) => (
  <MetricIndicator value={props.value} subtext={props.subtext} trend={props.trend} />
);

export const MetricIndicatorWithStrikethroughRenderer = ({
  props,
}: RenderProps<{ value: string; subtext?: string; previousValue?: string; trend?: Trend }>) => (
  <MetricIndicator {...props} />
);

type ColType = 'string' | 'number' | 'action';

export function TableRenderer({ props, renderNode }: RenderProps<{ columns: unknown[] }>) {
  const isQueryLoading = useIsQueryLoading();
  const rawColumns = childItems<{ label: string; data: unknown; type?: ColType }>(props.columns);
  const rows = rawColumns.map((column) => asArray(column.data ?? []));
  const rowCount = Math.max(...rows.map((row) => row.length), 0);

  if (rowCount === 0) {
    if (!isQueryLoading) return null;
    const cols = Math.max(rawColumns.length, 3);
    const colKeys = Array.from({ length: cols }, (_, i) => `c-${i}`);
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label="表格数据加载中"
        className="flex min-w-0 flex-col gap-2"
      >
        {['r-0', 'r-1', 'r-2'].map((rk) => (
          <div
            key={rk}
            className="grid grid-cols-(--table-cols) gap-2"
            style={{ '--table-cols': `repeat(${cols}, minmax(0, 1fr))` } as CSSProperties}
          >
            {colKeys.map((ck) => (
              <Skeleton key={ck} className="h-6 w-full" />
            ))}
          </div>
        ))}
      </div>
    );
  }

  const columns = keyedBy(rawColumns, (col) => col.label || 'col');
  const rowIndices = Array.from({ length: rowCount }, (_, i) => i);

  return (
    <div
      aria-busy={isQueryLoading || undefined}
      className={cn('min-w-0', isQueryLoading && 'opacity-70 transition-opacity')}
    >
      <Table>
        <TableHeader>
          <TableRow>
            {columns.map(({ item: col, key }) => (
              <TableHead
                key={key}
                className={cn(
                  'text-xs text-muted-foreground',
                  col.type === 'number' && 'text-right',
                )}
              >
                {col.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rowIndices.map((rowIndex) => (
            <TableRow key={`row-${rowIndex}`} hover="none">
              {columns.map(({ item: col, key: colKey }, columnIndex) => {
                const cell = rows[columnIndex]?.[rowIndex];
                return (
                  <TableCell
                    key={colKey}
                    className={
                      col.type === 'number'
                        ? 'text-right font-mono tabular-nums whitespace-nowrap'
                        : 'break-words whitespace-normal'
                    }
                  >
                    {typeof cell === 'object' && cell !== null
                      ? renderNode(cell)
                      : String(cell ?? '')}
                  </TableCell>
                );
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

type EditableColumn = {
  type: 'text' | 'number' | 'date-single' | 'select' | 'url';
  key?: string;
  header: string;
  width?: number;
  options?: Array<{ value: string; label: string }>;
};
type EditableRow = { id: string; values: Array<string | number> };
type EditableDraft = { rows: Array<{ id: string; values: string[] }>; baseline: string[][] };

function formatDateParts(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(year, month - 1, day);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseDateValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|T|\s)/.exec(trimmed);
  if (m) return formatDateParts(Number(m[1]), Number(m[2]), Number(m[3]));
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime())
    ? null
    : formatDateParts(parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate());
}

type CellProps = {
  column: EditableColumn;
  label: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
};

const EDITABLE_CELL_RENDERERS: Record<EditableColumn['type'], ComponentType<CellProps>> = {
  select: ({ column, label, value, disabled, onChange }) => {
    const options = column.options ?? [];
    return (
      <Select
        value={value === '' ? null : value}
        items={options}
        disabled={disabled}
        onValueChange={(next) => onChange(typeof next === 'string' ? next : '')}
      >
        <SelectTrigger aria-label={label} variant="bare" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {options.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    );
  },
  'date-single': ({ label, value, disabled, onChange }) => (
    <DatePicker
      value={parseDateValue(value)}
      disabled={disabled}
      onValueChange={(next) => onChange(typeof next === 'string' ? next : '')}
    >
      <DatePickerGroup variant="bare">
        <DatePickerInput aria-label={label} placeholder="选择日期" />
        <DatePickerClear aria-label={`清除${label}`} />
        <DatePickerTrigger aria-label={`选择${label}`} />
      </DatePickerGroup>
      <DatePickerContent />
    </DatePicker>
  ),
  number: ({ label, value, disabled, onChange }) => (
    <NumberInput
      value={finiteNum(value)}
      format={{ useGrouping: false, maximumFractionDigits: 12 }}
      disabled={disabled}
      onValueChange={(next, details) => {
        if (details.reason === 'input-commit') {
          details.cancel();
          return;
        }
        onChange(next === null ? '' : String(next));
      }}
    >
      <NumberInputGroup variant="bare">
        <NumberInputControl aria-label={label} mono className="text-right" />
      </NumberInputGroup>
    </NumberInput>
  ),
  url: ({ label, value, disabled, onChange }) => {
    const trimmed = value.trim();
    const valid = trimmed !== '' && isSafeOpenUrl(trimmed);
    const invalid = trimmed !== '' && !valid;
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
              href={trimmed}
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
  },
  text: ({ label, value, disabled, onChange }) => (
    <Input
      aria-label={label}
      type="text"
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      variant="ghost"
    />
  ),
};

function EditableTableBody({
  props,
}: {
  props: { name: string; columns: EditableColumn[]; data: EditableRow[] };
}) {
  const trigger = useTriggerAction();
  const streaming = useIsStreaming();
  const setFieldValue = useSetFieldValue();
  const getFieldValue = useGetFieldValue();
  const rawColumns = props.columns ?? [];
  const tableName = props.name;
  const source =
    (getFieldValue(tableName, tableName) as EditableRow[] | undefined) ?? props.data ?? [];
  const [draft, setDraft] = useState<EditableDraft | null>(null);
  if (rawColumns.length === 0) return null;

  const columns = keyedBy(rawColumns, (col) => col.key?.trim() || 'col', '__');
  const fromSource = (): EditableDraft => {
    const rows = source.map((row) => ({
      id: row.id,
      values: columns.map((_, index) => String(row.values[index] ?? '')),
    }));
    return { rows, baseline: rows.map((row) => [...row.values]) };
  };

  const currentDraft = draft ?? fromSource();
  const dirtyCount = draft
    ? draft.rows.reduce(
        (total, row, r) =>
          total + row.values.filter((v, c) => v !== (draft.baseline[r]?.[c] ?? '')).length,
        0,
      )
    : 0;

  const update = (rowId: string, colIdx: number, value: string) => {
    setDraft((prev) => {
      const current = prev ?? fromSource();
      const rows = current.rows.map((row) =>
        row.id === rowId
          ? { ...row, values: row.values.map((cell, i) => (i === colIdx ? value : cell)) }
          : row,
      );
      return rows.some((r, ri) =>
        r.values.some((c, ci) => c !== (current.baseline[ri]?.[ci] ?? '')),
      )
        ? { ...current, rows }
        : null;
    });
  };

  const save = () => {
    const rows: EditableRow[] = currentDraft.rows.map((row) => ({
      id: row.id,
      values: rawColumns.map((col, i) =>
        col.type === 'number' ? (finiteNum(row.values[i]) ?? '') : (row.values[i] ?? ''),
      ),
    }));
    setFieldValue(tableName, 'EditableTable', tableName, rows, true);
    void trigger('Save Changes', tableName);
    setDraft(null);
  };

  return (
    <section aria-label={tableName || '可编辑表格'} className="flex min-w-0 flex-col gap-2">
      <Table>
        <TableHeader>
          <TableRow>
            {columns.map(({ item: col, key }) => (
              <TableHead
                key={key}
                className={cn(
                  'px-2 py-2 text-left text-xs font-normal text-muted-foreground',
                  col.width && 'w-(--col-w)',
                )}
                style={col.width ? ({ '--col-w': `${col.width}px` } as CSSProperties) : undefined}
              >
                {col.header}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {currentDraft.rows.map((row, rowIndex) => (
            <TableRow key={row.id} hover="none">
              {columns.map(({ item: col, key }, colIdx) => {
                const Cell = EDITABLE_CELL_RENDERERS[col.type];
                return (
                  <TableCell key={key} className="p-1 align-middle whitespace-normal">
                    <Cell
                      column={col}
                      label={`${col.header} 第 ${rowIndex + 1} 行`}
                      value={row.values[colIdx] ?? ''}
                      disabled={streaming}
                      onChange={(value) => update(row.id, colIdx, value)}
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
          aria-label={tableName ? `Reset ${tableName}` : 'Reset'}
          disabled={streaming || dirtyCount === 0}
          onClick={() => setDraft(null)}
        >
          Reset
        </Button>
        <Button
          size="sm"
          variant="outline"
          aria-label={tableName ? `Save Changes ${tableName}` : 'Save Changes'}
          disabled={streaming || dirtyCount === 0}
          onClick={save}
        >
          Save Changes
        </Button>
      </div>
    </section>
  );
}

export const EditableTableRenderer = ({
  props,
}: RenderProps<{ name: string; columns: EditableColumn[]; data: EditableRow[] }>) => (
  <EditableTableBody key={props.name} props={props} />
);
