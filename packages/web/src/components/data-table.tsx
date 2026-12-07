import { createFocusRecovery, createRovingFocus, definePrimitive, selects } from '@ui-sdk/core';
import { createParts } from '@ui-sdk/react/primitive';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  Columns3,
  GripVertical,
} from 'lucide-react';
import { type CSSProperties, Fragment, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';

import { cn } from '../lib/cn.js';
import { readJsonStorage, writeStorage } from '../lib/storage.js';
import { EmptyState } from './empty-state.js';
import { Collapsible, CollapsibleContent } from './motion-collapsible.js';
import { Button, buttonVariants } from './ui/button.js';
import { Checkbox } from './ui/checkbox.js';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.js';
import { Skeleton } from './ui/skeleton.js';
import { SortableList, SortableListHandle, SortableListItem } from './ui/sortable-list.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table.js';

export type SortingState = { id: string; desc: boolean }[];

export interface DataColumn<T> {
  id: string;
  header: string;
  cell?: (row: T) => ReactNode;
  numeric?: boolean;
  align?: 'end';
  sortValue?: (row: T) => string | number | null;
  width?: string;
  hiddenByDefault?: boolean;
  locked?: boolean;
}

const dataTableRows = definePrimitive({
  name: 'data-table-rows',
  agent: { shown: () => false },
  state: () => ({ focused: null as string | null }),
  api: (ctx) => {
    const roving = createRovingFocus(ctx, {
      slot: 'row-trigger',
      key: 'focused',
      orientation: () => 'vertical',
    });
    const recovery = createFocusRecovery<{ value: string; index: number }>({
      fallback: (lost) => (roving.items()[lost.props.index] ?? roving.items().at(-1))?.el,
    });
    return { roving, recovery };
  },
  slots: (slot) => ({
    root: slot({}),
    'row-trigger': slot<{ value: string; index: number }>({
      props: { value: 'string', index: 'number' },
      selects: selects({ focused: ({ key }) => [key, null] }),
      attrs: (s, part) => ({ type: 'button', tabindex: part.api.roving.tabIndex(s, part) }),
      on: {
        keydown: (e, { el, api }) => {
          if (el) api.roving.keydown(e, el);
        },
      },
      bind: (el, part) => {
        const u1 = part.api.roving.bind(el, part);
        const u2 = part.api.recovery.bind(el, part);
        return () => {
          u1();
          u2();
        };
      },
    }),
  }),
});

const { Root: DataTableRows, RowTrigger: DataTableRowTrigger } = createParts(dataTableRows, {
  'row-trigger': 'button',
});
const asIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function readPrefs(
  storageKey: string | undefined,
  columns: { id: string; locked?: boolean; hiddenByDefault?: boolean }[],
): { visibility: Record<string, boolean>; order: string[] } {
  const locked = new Set(columns.filter((c) => c.locked).map((c) => c.id));
  let hidden = columns.filter((c) => c.hiddenByDefault && !c.locked).map((c) => c.id);
  let order = columns.map((c) => c.id);
  if (storageKey) {
    const p = readJsonStorage<unknown>(storageKey, null);
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      const prefs = p as { hidden?: unknown; order?: unknown };
      if (Array.isArray(prefs.hidden)) hidden = asIds(prefs.hidden);
      if (Array.isArray(prefs.order)) order = asIds(prefs.order);
    }
  }
  return {
    visibility: Object.fromEntries(hidden.filter((id) => !locked.has(id)).map((id) => [id, false])),
    order,
  };
}

const cmp = (a: string | number, b: string | number) =>
  typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));

function compareRows<T>(a: T, b: T, sortValue: (row: T) => string | number | null | undefined, desc: boolean): number {
  const av = sortValue(a);
  const bv = sortValue(b);
  if (av == null && bv == null) return 0;
  if (av == null) return 1;
  if (bv == null) return -1;
  const order = cmp(av, bv);
  return desc ? -order : order;
}

function reorderColumns(columns: { id: string; locked?: boolean }[], from: number, to: number): string[] {
  const ids = columns.filter((c) => !c.locked).map((c) => c.id);
  if (from < 0 || to < 0 || from >= ids.length || to >= ids.length) return columns.map((c) => c.id);
  const next = [...ids];
  next.splice(to, 0, ...next.splice(from, 1));
  let i = 0;
  return columns.map((c) => (c.locked ? c.id : (next[i++] ?? c.id)));
}

export function DataTable<T>({
  rows,
  columns,
  rowKey,
  rowLabel,
  label,
  loading = false,
  empty,
  renderExpanded,
  storageKey,
  initialSorting = [],
  onRowClick,
  rowInteractive,
  hideRowCount = false,
  className,
}: {
  rows: T[];
  columns: DataColumn<T>[];
  rowKey: (row: T) => string;
  rowLabel?: (row: T) => string;
  label: string;
  loading?: boolean;
  empty?: ReactNode;
  renderExpanded?: (row: T) => ReactNode | null;
  storageKey?: string;
  initialSorting?: SortingState;
  onRowClick?: (row: T, trigger: HTMLElement) => void;
  rowInteractive?: (row: T) => boolean;
  hideRowCount?: boolean;
  className?: string;
}) {
  const tableId = useId();
  const [prefs, setPrefs] = useState(() => readPrefs(storageKey, columns));
  const [sorting, setSorting] = useState<SortingState>(initialSorting);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const sourceById = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);

  useEffect(() => {
    if (!storageKey) return;
    const hidden = Object.entries(prefs.visibility)
      .filter(([, v]) => !v)
      .map(([id]) => id);
    writeStorage(storageKey, JSON.stringify({ hidden, order: prefs.order }));
  }, [storageKey, prefs]);

  const ordered = useMemo(() => {
    const seen = new Set<string>();
    const out: DataColumn<T>[] = [];
    for (const id of prefs.order) {
      const col = sourceById.get(id);
      if (col && !seen.has(id)) {
        seen.add(id);
        out.push(col);
      }
    }
    for (const col of columns) {
      if (!seen.has(col.id)) out.push(col);
    }
    return out;
  }, [columns, prefs.order, sourceById]);

  const draggable = ordered.filter((c) => !c.locked);
  const visible = useMemo(
    () => ordered.filter((c) => c.locked || prefs.visibility[c.id] !== false),
    [ordered, prefs.visibility],
  );
  const sortedRows = useMemo(() => {
    const active = sorting.flatMap((s) => {
      const sv = sourceById.get(s.id)?.sortValue;
      return sv ? [{ sv, desc: s.desc }] : [];
    });
    if (active.length === 0) return rows;
    return [...rows].sort((a, b) => {
      for (const s of active) {
        const diff = compareRows(a, b, s.sv, s.desc);
        if (diff !== 0) return diff;
      }
      return 0;
    });
  }, [rows, sorting, sourceById]);

  const setColumnOrder = (order: string[]) => setPrefs((p) => ({ ...p, order }));
  const toggleVisibility = (id: string) =>
    setPrefs((p) => ({ ...p, visibility: { ...p.visibility, [id]: p.visibility[id] === false } }));

  const hasRowInteraction = Boolean(renderExpanded ?? onRowClick);
  const hiddenSet = new Set(
    Object.entries(prefs.visibility)
      .filter(([, v]) => !v)
      .map(([id]) => id),
  );
  const template = [...visible.map((c) => c.width ?? 'minmax(120px,1fr)'), '32px'].join(' ');
  const minWidth =
    visible.reduce((s, c) => s + Number(c.width?.match(/^(?:minmax\()?(\d+)px/)?.[1] ?? 140), 0) +
    visible.length * 12 +
    76;
  const colStyle = { '--table-cols': template } as CSSProperties;

  return (
    <div className={cn('flex min-w-0 max-w-full flex-col', className)}>
      {!hideRowCount && (
        <div className="pb-2 text-xs text-muted-foreground">
          {loading ? '加载中…' : rows.length > 0 ? `${rows.length} 行` : null}
        </div>
      )}
      <Table
        role="table"
        aria-label={label}
        aria-busy={loading}
        className="block min-w-(--table-min-w)"
        style={{ '--table-min-w': `${minWidth}px` } as CSSProperties}
      >
        <TableHeader role="rowgroup" className="block">
          <TableRow
            role="row"
            variant="gridHeader"
            className="grid grid-cols-(--table-cols) items-center"
            style={colStyle}
          >
            {visible.map((col, idx) => {
              const sort = sorting.find((s) => s.id === col.id);
              const dir = sort ? (sort.desc ? 'desc' : 'asc') : false;
              return (
                <TableHead
                  key={col.id}
                  role="columnheader"
                  scope="col"
                  aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : undefined}
                  className={cn(
                    'h-auto min-w-0 p-0 text-xs font-normal whitespace-normal text-muted-foreground',
                    (col.numeric || col.align === 'end') && 'text-right',
                    idx === 0 && hasRowInteraction && 'pl-7',
                  )}
                >
                  {col.sortValue ? (
                    <Button
                      type="button"
                      variant="plain"
                      size="none"
                      onClick={() => setSorting([{ id: col.id, desc: dir !== 'desc' }])}
                      aria-label={`${col.header}，按此列排序`}
                      className="w-full justify-start"
                    >
                      <span
                        className={cn(
                          'inline-flex w-full items-center justify-start gap-1 text-xs font-normal whitespace-normal text-muted-foreground transition-colors group-hover/button:bg-hover group-hover/button:text-foreground',
                          col.numeric && 'justify-end',
                        )}
                      >
                        {col.header}
                        {dir === 'asc' ? (
                          <ArrowUp className="size-3" aria-hidden="true" />
                        ) : dir === 'desc' ? (
                          <ArrowDown className="size-3" aria-hidden="true" />
                        ) : (
                          <ChevronsUpDown className="size-3 opacity-40" aria-hidden="true" />
                        )}
                      </span>
                    </Button>
                  ) : (
                    col.header
                  )}
                </TableHead>
              );
            })}
            <TableHead role="columnheader" scope="col" className="h-auto min-w-0 justify-self-end self-center p-0">
              <Popover
                open={pickerOpen}
                onOpenChange={(open, details) => {
                  if (
                    !open &&
                    details.reason === 'escape-key' &&
                    pickerRef.current?.querySelector('[data-slot="sortable-list"][data-moving]')
                  ) {
                    details.cancel();
                    return;
                  }
                  setPickerOpen(open);
                }}
              >
                <PopoverTrigger
                  render={
                    <Button variant="ghost" size="icon-sm" aria-label="列设置" title="列设置">
                      <Columns3 aria-hidden="true" />
                    </Button>
                  }
                />
                <PopoverContent ref={pickerRef} align="end" aria-label="列设置" padding="sm" className="w-64">
                  <SortableList
                    value={draggable.map((c) => c.id)}
                    labels={Object.fromEntries(draggable.map((c) => [c.id, c.header]))}
                    onValueChange={(order) => {
                      let i = 0;
                      setColumnOrder(ordered.map((c) => (c.locked ? c.id : (order[i++] ?? c.id))));
                    }}
                    aria-label="列顺序"
                    variant="bare"
                    className="m-0 min-w-0"
                  >
                    {({ order }) =>
                      order.map((id) => {
                        const col = draggable.find((c) => c.id === id);
                        if (!col) return null;
                        const idx = draggable.indexOf(col);
                        return (
                          <SortableListItem
                            key={col.id}
                            value={col.id}
                            density="compact"
                            moving="dim"
                            className="flex items-center"
                          >
                            <SortableListHandle
                              value={col.id}
                              aria-label={`拖动调整「${col.header}」顺序`}
                              className={buttonVariants({
                                variant: 'ghost',
                                size: 'icon-sm',
                                className:
                                  'cursor-grab touch-none rounded-icon border-0 p-1 text-muted-foreground transition-none hover:bg-hover active:cursor-grabbing active:not-aria-[haspopup]:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                              })}
                            >
                              <GripVertical aria-hidden="true" />
                            </SortableListHandle>
                            <label className="flex flex-1 cursor-pointer items-center gap-2 rounded-icon px-2 py-1.5 text-xs transition-colors duration-150 ease-out-soft hover:bg-hover">
                              <Checkbox
                                checked={!hiddenSet.has(col.id)}
                                onCheckedChange={() => toggleVisibility(col.id)}
                              />
                              {col.header}
                            </label>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`上移「${col.header}」`}
                              data-reorder-control=""
                              disabled={idx <= 0}
                              onClick={() => setColumnOrder(reorderColumns(ordered, idx, idx - 1))}
                            >
                              <ArrowUp aria-hidden="true" />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`下移「${col.header}」`}
                              data-reorder-control=""
                              disabled={idx >= draggable.length - 1}
                              onClick={() => setColumnOrder(reorderColumns(ordered, idx, idx + 1))}
                            >
                              <ArrowDown aria-hidden="true" />
                            </Button>
                          </SortableListItem>
                        );
                      })
                    }
                  </SortableList>
                </PopoverContent>
              </Popover>
            </TableHead>
          </TableRow>
        </TableHeader>
        <DataTableRows>
          <TableBody role="rowgroup" className="block">
            {loading && rows.length === 0 ? (
              Array.from({ length: 5 }, (_, i) => `sk-${i}`).map((k) => (
                <TableRow key={k} role="row" hover="none" className="block">
                  <TableCell role="cell" colSpan={visible.length + 1} className="block p-0">
                    <Skeleton className="h-14" />
                  </TableCell>
                </TableRow>
              ))
            ) : rows.length === 0 ? (
              <TableRow role="row" hover="none" className="block">
                <TableCell role="cell" colSpan={visible.length + 1} className="block p-0 whitespace-normal">
                  {empty === undefined || typeof empty === 'string' ? (
                    <EmptyState variant="idle" scale="inline" title={empty ?? '暂无数据'} />
                  ) : (
                    empty
                  )}
                </TableCell>
              </TableRow>
            ) : (
              sortedRows.map((row, rowIndex) => {
                const key = rowKey(row);
                const exp = renderExpanded?.(row) ?? null;
                const isOpen = expanded === key && exp !== null;
                const interactive = (rowInteractive?.(row) ?? true) && (exp !== null || Boolean(onRowClick));
                const panelId = `${tableId}-row-panel-${key}`;
                return (
                  <Fragment key={key}>
                    <TableRow
                      role="row"
                      variant="grid"
                      active={isOpen}
                      onClick={
                        interactive
                          ? (e) => {
                              const t = e.target as Element;
                              if (!e.currentTarget.contains(t)) return;
                              const ctrl = t.closest(
                                'a, button, input, select, textarea, label, [role="button"], [role="checkbox"], [contenteditable], [tabindex]',
                              );
                              if (ctrl && e.currentTarget.contains(ctrl)) return;
                              e.currentTarget.querySelector<HTMLButtonElement>('button[data-row]')?.click();
                            }
                          : undefined
                      }
                      className={cn(
                        'grid min-h-14 w-full grid-cols-(--table-cols) items-start text-left',
                        interactive ? 'cursor-pointer' : 'cursor-default',
                      )}
                      style={colStyle}
                    >
                      {visible.map((col, idx) => (
                        <TableCell
                          key={col.id}
                          role="cell"
                          className={cn(
                            'min-w-0 px-0 py-2 whitespace-normal wrap-anywhere [&_.truncate]:overflow-visible [&_.truncate]:whitespace-normal [&_.truncate]:text-clip',
                            col.numeric && 'text-right font-mono tabular-nums text-muted-foreground',
                            col.align === 'end' && 'text-right',
                          )}
                        >
                          <div className={cn(idx === 0 && interactive && 'flex items-center gap-1')}>
                            {idx === 0 && interactive && (
                              <DataTableRowTrigger
                                value={key}
                                index={rowIndex}
                                data-row=""
                                data-variant="ghost"
                                data-size="icon-sm"
                                className={buttonVariants({ variant: 'ghost', size: 'icon-sm' })}
                                aria-label={`${exp !== null ? (isOpen ? '收起' : '展开') : '打开'} ${rowLabel?.(row) ?? key}`}
                                aria-expanded={exp !== null ? isOpen : undefined}
                                aria-controls={exp !== null ? panelId : undefined}
                                onClick={(e) => {
                                  if (exp !== null) setExpanded(isOpen ? null : key);
                                  onRowClick?.(row, e.currentTarget);
                                }}
                              >
                                {exp !== null ? (
                                  isOpen ? (
                                    <ChevronDown aria-hidden="true" />
                                  ) : (
                                    <ChevronRight aria-hidden="true" />
                                  )
                                ) : (
                                  <ArrowUpRight aria-hidden="true" />
                                )}
                              </DataTableRowTrigger>
                            )}
                            <div className="min-w-0">
                              {col.cell
                                ? col.cell(row)
                                : (() => {
                                    const v = (row as Record<string, unknown>)[col.id];
                                    if (typeof v === 'string') return v;
                                    if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint')
                                      return String(v);
                                    if (typeof v === 'object' && v !== null) return JSON.stringify(v) ?? '';
                                    return '';
                                  })()}
                            </div>
                          </div>
                        </TableCell>
                      ))}
                      <TableCell role="cell" className="min-w-0 p-0" />
                    </TableRow>
                    {exp !== null && (
                      <TableRow
                        role="row"
                        hover="none"
                        bordered={isOpen}
                        aria-hidden={isOpen ? undefined : true}
                        className="block"
                      >
                        <TableCell
                          id={panelId}
                          role="cell"
                          colSpan={visible.length + 1}
                          className="block p-0 whitespace-normal"
                        >
                          <Collapsible open={isOpen}>
                            <CollapsibleContent animated>
                              <div className={hasRowInteraction ? 'py-4 pl-10 pr-3' : 'px-3 py-4'}>{exp}</div>
                            </CollapsibleContent>
                          </Collapsible>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })
            )}
          </TableBody>
        </DataTableRows>
      </Table>
    </div>
  );
}
