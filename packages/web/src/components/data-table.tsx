import {
  type ColumnDef,
  type ColumnOrderState,
  type ColumnVisibilityState,
  columnOrderingFeature,
  columnVisibilityFeature,
  createSortedRowModel,
  functionalUpdate,
  type RowData,
  rowSortingFeature,
  type SortingState,
  tableFeatures,
  useTable,
} from '@tanstack/react-table';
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
import {
  type CSSProperties,
  Fragment,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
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

const features = tableFeatures({
  columnOrderingFeature,
  columnVisibilityFeature,
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
});
type Features = typeof features;

const dataTableRows = definePrimitive({
  name: 'data-table-rows',
  agent: { shown: () => false },
  state: () => ({ focused: null as string | null }),
  api: (context) => {
    const roving = createRovingFocus(context, {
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
      attrs: (state, part) => ({ type: 'button', tabindex: part.api.roving.tabIndex(state, part) }),
      on: { keydown: (event, { el, api }) => el && api.roving.keydown(event, el) },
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

const asIds = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

function readPrefs(
  storageKey: string | undefined,
  columns: { id: string; locked?: boolean; hiddenByDefault?: boolean }[],
): { visibility: ColumnVisibilityState; order: ColumnOrderState } {
  const locked = new Set(columns.filter((c) => c.locked).map((c) => c.id));
  let hidden = columns.filter((c) => c.hiddenByDefault && !c.locked).map((c) => c.id);
  let order = columns.map((c) => c.id);
  const parsed = storageKey ? readJsonStorage<unknown>(storageKey, null) : null;
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const p = parsed as { hidden?: unknown; order?: unknown };
    if (Array.isArray(p.hidden)) hidden = asIds(p.hidden);
    if (Array.isArray(p.order)) order = asIds(p.order);
  }
  return {
    visibility: Object.fromEntries(hidden.filter((id) => !locked.has(id)).map((id) => [id, false])),
    order,
  };
}

function compareValues(av: string | number | null, bv: string | number | null): number {
  if (av === null || bv === null) return av === bv ? 0 : av === null ? 1 : -1;
  return typeof av === 'number' && typeof bv === 'number'
    ? av - bv
    : String(av).localeCompare(String(bv));
}

const SORT_ICON = {
  asc: <ArrowUp className="size-3" aria-hidden="true" />,
  desc: <ArrowDown className="size-3" aria-hidden="true" />,
} as const;
const IGNORE_CLICK =
  'a, button, input, select, textarea, label, [role="button"], [role="checkbox"], [contenteditable], [tabindex]';
const HANDLE_CLS =
  'cursor-grab touch-none rounded-icon border-0 p-1 text-muted-foreground transition-none hover:bg-hover active:cursor-grabbing active:not-aria-[haspopup]:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const PICKER_LABEL_CLS =
  'flex flex-1 cursor-pointer items-center gap-2 rounded-icon px-2 py-1.5 text-xs transition-colors duration-150 ease-out-soft hover:bg-hover';
const SORT_LABEL_CLS =
  'inline-flex w-full items-center justify-start gap-1 text-xs font-normal whitespace-normal text-muted-foreground transition-colors group-hover/button:bg-hover group-hover/button:text-foreground';
const CELL_CLS =
  'min-w-0 px-0 py-2 whitespace-normal wrap-anywhere [&_.truncate]:overflow-visible [&_.truncate]:whitespace-normal [&_.truncate]:text-clip';

function onRowSurfaceClick(e: MouseEvent<HTMLTableRowElement>) {
  const target = e.target as Element;
  if (!e.currentTarget.contains(target)) return;
  const control = target.closest(IGNORE_CLICK);
  if (control && e.currentTarget.contains(control)) return;
  e.currentTarget.querySelector<HTMLButtonElement>('button[data-row]')?.click();
}

function ColumnPicker({
  orderedColumns,
  hidden,
  onToggle,
  onOrder,
}: {
  orderedColumns: { id: string; header: string; locked?: boolean }[];
  hidden: Set<string>;
  onToggle: (id: string) => void;
  onOrder: (order: string[]) => void;
}) {
  const unlocked = orderedColumns.filter((c) => !c.locked);
  const byId = new Map(unlocked.map((c) => [c.id, c]));
  const applyOrder = (next: string[]) => {
    let i = 0;
    onOrder(orderedColumns.map((c) => (c.locked ? c.id : (next[i++] ?? c.id))));
  };
  const move = (from: number, to: number) => {
    const ids = unlocked.map((c) => c.id);
    if (from < 0 || to < 0 || from >= ids.length || to >= ids.length) return;
    ids.splice(to, 0, ...ids.splice(from, 1));
    applyOrder(ids);
  };
  return (
    <SortableList
      value={unlocked.map((c) => c.id)}
      labels={Object.fromEntries(unlocked.map((c) => [c.id, c.header]))}
      onValueChange={applyOrder}
      aria-label="列顺序"
      variant="bare"
      className="m-0 min-w-0"
    >
      {({ order }) =>
        order.map((id) => {
          const col = byId.get(id);
          if (!col) return null;
          const idx = unlocked.indexOf(col);
          return (
            <SortableListItem
              key={id}
              value={id}
              density="compact"
              moving="dim"
              className="flex items-center"
            >
              <SortableListHandle
                value={id}
                aria-label={`拖动调整「${col.header}」顺序`}
                className={buttonVariants({
                  variant: 'ghost',
                  size: 'icon-sm',
                  className: HANDLE_CLS,
                })}
              >
                <GripVertical aria-hidden="true" />
              </SortableListHandle>
              <label className={PICKER_LABEL_CLS}>
                <Checkbox checked={!hidden.has(id)} onCheckedChange={() => onToggle(id)} />
                {col.header}
              </label>
              {[
                { label: `上移「${col.header}」`, Icon: ArrowUp, to: idx - 1, ok: idx > 0 },
                {
                  label: `下移「${col.header}」`,
                  Icon: ArrowDown,
                  to: idx + 1,
                  ok: idx < unlocked.length - 1,
                },
              ].map(({ label, Icon, to, ok }) => (
                <Button
                  key={label}
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={label}
                  data-reorder-control=""
                  disabled={!ok}
                  {...(ok ? { onClick: () => move(idx, to) } : {})}
                >
                  <Icon aria-hidden="true" />
                </Button>
              ))}
            </SortableListItem>
          );
        })
      }
    </SortableList>
  );
}

export function DataTable<T extends RowData>({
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
  const [expanded, setExpanded] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const sourceById = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);

  const tableColumns = useMemo(
    () =>
      columns.map(
        (col): ColumnDef<Features, T> => ({
          id: col.id,
          header: col.header,
          enableHiding: !col.locked,
          ...(col.sortValue
            ? {
                // null 用 undefined 表达，交给 TanStack 的 sortUndefined，升降序都排在最后。
                accessorFn: (row: T) => col.sortValue?.(row) ?? undefined,
                enableSorting: true,
                sortUndefined: 'last' as const,
                sortFn: (a, b) =>
                  compareValues(
                    col.sortValue?.(a.original) ?? null,
                    col.sortValue?.(b.original) ?? null,
                  ),
              }
            : { enableSorting: false }),
        }),
      ),
    [columns],
  );

  const table = useTable<Features, T>({
    features,
    columns: tableColumns,
    data: rows,
    getRowId: rowKey,
    initialState: {
      columnVisibility: prefs.visibility,
      columnOrder: prefs.order,
      sorting: initialSorting,
    },
    state: { columnVisibility: prefs.visibility, columnOrder: prefs.order },
    onColumnVisibilityChange: (u) =>
      setPrefs((p) => ({ ...p, visibility: functionalUpdate(u, p.visibility) })),
    onColumnOrderChange: (u) => setPrefs((p) => ({ ...p, order: functionalUpdate(u, p.order) })),
  });

  useEffect(() => {
    if (!storageKey) return;
    const hidden = Object.entries(prefs.visibility)
      .filter(([, visible]) => !visible)
      .map(([id]) => id);
    writeStorage(storageKey, JSON.stringify({ hidden, order: prefs.order }));
  }, [storageKey, prefs]);

  const orderedColumns = table.getAllLeafColumns().flatMap((c) => sourceById.get(c.id) ?? []);
  const visible = table.getVisibleLeafColumns();
  const hasRowInteraction = Boolean(renderExpanded ?? onRowClick);
  const hiddenSet = new Set(
    Object.entries(prefs.visibility)
      .filter(([, v]) => !v)
      .map(([id]) => id),
  );
  const gridCols = [
    ...visible.map((c) => sourceById.get(c.id)?.width ?? 'minmax(120px,1fr)'),
    '32px',
  ].join(' ');
  const minWidth =
    visible.reduce(
      (sum, c) =>
        sum + Number(sourceById.get(c.id)?.width?.match(/^(minmax\()?(\d+)px/)?.[2] ?? 140),
      0,
    ) +
    visible.length * 12 +
    76;

  return (
    <div className={cn('flex min-w-0 max-w-full flex-col', className)}>
      {hideRowCount ? null : (
        <div className="pb-2 text-xs text-muted-foreground">
          {loading ? '加载中…' : rows.length > 0 ? `${rows.length} 行` : null}
        </div>
      )}
      {/* Explicit roles preserve table semantics when CSS grid supplies the existing column widths. */}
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
            style={{ '--table-cols': gridCols } as CSSProperties}
          >
            {visible.map((column, index) => {
              const source = sourceById.get(column.id);
              const dir = column.getIsSorted();
              return (
                <TableHead
                  key={column.id}
                  role="columnheader"
                  scope="col"
                  aria-sort={
                    dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : undefined
                  }
                  className={cn(
                    'h-auto min-w-0 p-0 text-xs font-normal whitespace-normal text-muted-foreground',
                    (source?.numeric || source?.align === 'end') && 'text-right',
                    index === 0 && hasRowInteraction && 'pl-7',
                  )}
                >
                  {column.getCanSort() ? (
                    <Button
                      type="button"
                      variant="plain"
                      size="none"
                      onClick={() => column.toggleSorting(dir !== 'desc')}
                      aria-label={`${source?.header ?? column.id}，按此列排序`}
                      className="w-full justify-start"
                    >
                      <span className={cn(SORT_LABEL_CLS, source?.numeric && 'justify-end')}>
                        {source?.header ?? column.id}
                        {dir ? (
                          SORT_ICON[dir]
                        ) : (
                          <ChevronsUpDown className="size-3 opacity-40" aria-hidden="true" />
                        )}
                      </span>
                    </Button>
                  ) : (
                    (source?.header ?? column.id)
                  )}
                </TableHead>
              );
            })}
            <TableHead
              role="columnheader"
              scope="col"
              className="h-auto min-w-0 justify-self-end self-center p-0"
            >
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
                <PopoverContent
                  ref={pickerRef}
                  align="end"
                  aria-label="列设置"
                  padding="sm"
                  className="w-64"
                >
                  <ColumnPicker
                    orderedColumns={orderedColumns}
                    hidden={hiddenSet}
                    onToggle={(id) => table.getColumn(id)?.toggleVisibility()}
                    onOrder={(order) => table.setColumnOrder(order)}
                  />
                </PopoverContent>
              </Popover>
            </TableHead>
          </TableRow>
        </TableHeader>
        <DataTableRows>
          <TableBody role="rowgroup" className="block">
            {loading && rows.length === 0 ? (
              Array.from({ length: 5 }, (_, i) => `skeleton-${i}`).map((key) => (
                <TableRow key={key} role="row" hover="none" className="block">
                  <TableCell role="cell" colSpan={visible.length + 1} className="block p-0">
                    <Skeleton className="h-14" />
                  </TableCell>
                </TableRow>
              ))
            ) : rows.length === 0 ? (
              <TableRow role="row" hover="none" className="block">
                <TableCell
                  role="cell"
                  colSpan={visible.length + 1}
                  className="block p-0 whitespace-normal"
                >
                  {empty === undefined || typeof empty === 'string' ? (
                    <EmptyState variant="idle" scale="inline" title={empty ?? '暂无数据'} />
                  ) : (
                    empty
                  )}
                </TableCell>
              </TableRow>
            ) : (
              table.getRowModel().rows.map((row, rowIndex) => {
                const key = row.id;
                const expandedContent = renderExpanded?.(row.original) ?? null;
                const isOpen = expanded === key && expandedContent !== null;
                const interactive =
                  (rowInteractive?.(row.original) ?? true) &&
                  (expandedContent !== null || Boolean(onRowClick));
                const panelId = `${tableId}-row-panel-${key}`;
                return (
                  <Fragment key={key}>
                    <TableRow
                      role="row"
                      variant="grid"
                      active={isOpen}
                      onClick={interactive ? onRowSurfaceClick : undefined}
                      className={cn(
                        'grid min-h-14 w-full grid-cols-(--table-cols) items-start text-left',
                        interactive ? 'cursor-pointer' : 'cursor-default',
                      )}
                      style={{ '--table-cols': gridCols } as CSSProperties}
                    >
                      {row.getVisibleCells().map((cell, index) => {
                        const source = sourceById.get(cell.column.id);
                        return (
                          <TableCell
                            key={cell.id}
                            role="cell"
                            className={cn(
                              CELL_CLS,
                              source?.numeric &&
                                'text-right font-mono tabular-nums text-muted-foreground',
                              source?.align === 'end' && 'text-right',
                            )}
                          >
                            <div
                              className={cn(
                                index === 0 && interactive && 'flex items-center gap-1',
                              )}
                            >
                              {index === 0 && interactive && (
                                <DataTableRowTrigger
                                  value={key}
                                  index={rowIndex}
                                  data-row=""
                                  data-variant="ghost"
                                  data-size="icon-sm"
                                  className={buttonVariants({ variant: 'ghost', size: 'icon-sm' })}
                                  aria-label={`${expandedContent !== null ? (isOpen ? '收起' : '展开') : '打开'} ${rowLabel?.(row.original) ?? key}`}
                                  aria-expanded={expandedContent !== null ? isOpen : undefined}
                                  aria-controls={expandedContent !== null ? panelId : undefined}
                                  onClick={(event) => {
                                    if (expandedContent !== null) setExpanded(isOpen ? null : key);
                                    onRowClick?.(row.original, event.currentTarget);
                                  }}
                                >
                                  {expandedContent !== null ? (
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
                                {source?.cell
                                  ? source.cell(row.original)
                                  : String(
                                      (row.original as Record<string, unknown>)[cell.column.id] ??
                                        '',
                                    )}
                              </div>
                            </div>
                          </TableCell>
                        );
                      })}
                      <TableCell role="cell" className="min-w-0 p-0" />
                    </TableRow>
                    {expandedContent !== null && (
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
                              <div className={hasRowInteraction ? 'py-4 pl-10 pr-3' : 'px-3 py-4'}>
                                {expandedContent}
                              </div>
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
