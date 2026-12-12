import {
  elementScroll,
  observeElementOffset,
  observeElementRect,
  observeWindowOffset,
  observeWindowRect,
  type VirtualItem,
  Virtualizer,
  type VirtualizerOptions,
  windowScroll,
} from '@tanstack/react-virtual';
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
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';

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

export const col = <T,>(
  id: string,
  header: string,
  cell: (row: T) => ReactNode,
  opts?: Omit<DataColumn<T>, 'id' | 'header' | 'cell'>,
): DataColumn<T> => ({ id, header, cell, ...opts });

const dataTableRows = definePrimitive({
  name: 'data-table-rows',
  agent: { shown: () => false },
  state: () => ({ focused: null as string | null }),
  api: (ctx) => {
    const roving = createRovingFocus(ctx, { slot: 'row-trigger', key: 'focused', orientation: () => 'vertical' });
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
      on: { keydown: (e, { el, api }) => el && api.roving.keydown(e, el) },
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
  return { visibility: Object.fromEntries(hidden.filter((id) => !locked.has(id)).map((id) => [id, false])), order };
}

const STRING_COLLATOR = new Intl.Collator(undefined, { numeric: false });

function hasNonAscii(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) if (s.charCodeAt(i) > 0x7f) return true;
  return false;
}

function compareSortValues(
  av: string | number | null | undefined,
  bv: string | number | null | undefined,
  desc: boolean,
  asciiOnly: boolean,
): number {
  if (av == null && bv == null) return 0;
  if (av == null) return 1;
  if (bv == null) return -1;
  let order: number;
  if (typeof av === 'number' && typeof bv === 'number') {
    order = av - bv;
  } else {
    const sa = typeof av === 'string' ? av : String(av);
    const sb = typeof bv === 'string' ? bv : String(bv);
    if (sa === sb) order = 0;
    else if (asciiOnly) order = sa < sb ? -1 : 1;
    else order = STRING_COLLATOR.compare(sa, sb);
  }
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

const VIRTUALIZE_THRESHOLD = 100;
const ROW_ESTIMATE_PX = 56;
const SCROLL_OVERFLOW_RE = /^(?:auto|scroll|overlay)$/;

function findScrollParent(el: Element | null): HTMLElement | null {
  let cur = el?.closest('[data-slot="table-container"]')?.parentElement ?? el?.parentElement ?? null;
  while (cur && cur !== document.documentElement && cur !== document.body) {
    if (SCROLL_OVERFLOW_RE.test(getComputedStyle(cur).overflowY)) return cur;
    cur = cur.parentElement;
  }
  return null;
}

const EMPTY_VIRTUAL_ITEMS: VirtualItem[] = [];

function useRowVirtualizer<TScroll extends Element | Window>(options: {
  count: number;
  getScrollElement: () => TScroll | null;
  estimateSize: () => number;
  getItemKey: (index: number) => string;
  measureElement: (el: Element) => number;
  scrollMargin: number;
  enabled: boolean;
  observeElementRect: VirtualizerOptions<TScroll, Element>['observeElementRect'];
  observeElementOffset: VirtualizerOptions<TScroll, Element>['observeElementOffset'];
  scrollToFn: VirtualizerOptions<TScroll, Element>['scrollToFn'];
  initialOffset?: () => number;
}) {
  const { initialOffset, ...restOptions } = options;
  const [, rerender] = useReducer((x: number) => x + 1, 0);
  const measuringRef = useRef(false);
  const resolved: VirtualizerOptions<TScroll, Element> = {
    ...restOptions,
    ...(initialOffset ? { initialOffset } : {}),
    initialRect: { width: 1000, height: 800 },
    overscan: 8,
    onChange: (_inst, sync) => {
      if (sync && !measuringRef.current) flushSync(rerender);
      else rerender();
    },
  };
  const [instance] = useState(() => {
    const v = new Virtualizer(resolved);
    const origMeasure = v.measureElement;
    v.measureElement = (node) => {
      measuringRef.current = true;
      try {
        origMeasure(node);
      } finally {
        measuringRef.current = false;
      }
    };
    return v;
  });
  instance.setOptions(resolved);
  useLayoutEffect(() => instance._didMount(), [instance]);
  useLayoutEffect(() => instance._willUpdate());
  return {
    virtualItems: options.enabled ? instance.getVirtualItems() : EMPTY_VIRTUAL_ITEMS,
    totalSize: options.enabled ? instance.getTotalSize() : 0,
    scrollMargin: instance.options.scrollMargin,
    measureElement: instance.measureElement,
    measure: useCallback(() => instance.measure(), [instance]),
    scrollToIndex: useCallback(
      (index: number, opts?: { align?: 'start' | 'end' | 'center' | 'auto' }) => instance.scrollToIndex(index, opts),
      [instance],
    ),
  };
}

const fallbackCell = (row: unknown, id: string): string => {
  const v = (row as Record<string, unknown>)[id];
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return typeof v === 'object' && v !== null ? (JSON.stringify(v) ?? '') : '';
};

export function DataTable<T>({
  rows,
  columns,
  rowKey,
  rowLabel,
  label,
  loading = false,
  empty,
  renderExpanded,
  canExpand,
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
  canExpand?: (row: T) => boolean;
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
  const [mountedExpanded, setMountedExpanded] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
  const [useWindowScroll, setUseWindowScroll] = useState(false);
  const [scrollMargin, setScrollMargin] = useState(0);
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
      const c = sourceById.get(id);
      if (c && !seen.has(id)) {
        seen.add(id);
        out.push(c);
      }
    }
    for (const c of columns) if (!seen.has(c.id)) out.push(c);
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
    if (!active.length) return rows;
    if (active.length === 1) {
      const { sv, desc } = active[0] as { sv: (row: T) => string | number | null; desc: boolean };
      let asciiOnly = true;
      const keyed = rows.map((row) => {
        const val = sv(row);
        if (asciiOnly && typeof val === 'string' && hasNonAscii(val)) asciiOnly = false;
        return { row, val };
      });
      keyed.sort((a, b) => compareSortValues(a.val, b.val, desc, asciiOnly));
      return keyed.map((k) => k.row);
    }
    const asciiFlags = active.map(() => true);
    const keyed = rows.map((row) => ({
      row,
      vals: active.map((s, i) => {
        const val = s.sv(row);
        if (asciiFlags[i] && typeof val === 'string' && hasNonAscii(val)) asciiFlags[i] = false;
        return val;
      }),
    }));
    keyed.sort((a, b) => {
      for (let i = 0; i < active.length; i += 1) {
        const diff = compareSortValues(a.vals[i], b.vals[i], active[i]?.desc ?? false, asciiFlags[i] ?? false);
        if (diff !== 0) return diff;
      }
      return 0;
    });
    return keyed.map((k) => k.row);
  }, [rows, sorting, sourceById]);

  const setColumnOrder = (order: string[]) => setPrefs((p) => ({ ...p, order }));
  const toggleVisibility = (id: string) =>
    setPrefs((p) => ({ ...p, visibility: { ...p.visibility, [id]: p.visibility[id] === false } }));

  const hasRowInteraction = Boolean(renderExpanded ?? onRowClick);
  const virtualized = !loading && sortedRows.length > VIRTUALIZE_THRESHOLD;

  useLayoutEffect(() => {
    if (!virtualized || !tbodyRef.current) return;
    const parent = findScrollParent(tbodyRef.current);
    setScrollEl((prev) => (prev === parent ? prev : parent));
    setUseWindowScroll(parent === null);
    const nextMargin = Math.max(
      0,
      Math.round(
        parent
          ? tbodyRef.current.getBoundingClientRect().top - parent.getBoundingClientRect().top + parent.scrollTop
          : tbodyRef.current.getBoundingClientRect().top + window.scrollY,
      ),
    );
    setScrollMargin((prev) => (prev === nextMargin ? prev : nextMargin));
  }, [virtualized, sortedRows.length, visible.length, expanded]);

  const getScrollElement = useCallback(() => scrollEl, [scrollEl]);
  const getWindowElement = useCallback((): Window | null => (typeof window !== 'undefined' ? window : null), []);
  const getWindowInitialOffset = useCallback(() => (typeof window !== 'undefined' ? window.scrollY : 0), []);
  const estimateSize = useCallback(() => ROW_ESTIMATE_PX, []);
  const getItemKey = useCallback((index: number) => rowKey(sortedRows[index] as T), [rowKey, sortedRows]);
  const measureElement = useCallback((el: Element) => {
    const base = el.getBoundingClientRect().height;
    const next = el.nextElementSibling;
    const extra = next?.hasAttribute('data-expanded-row') ? next.getBoundingClientRect().height : 0;
    return base + extra;
  }, []);
  const elVirtualizer = useRowVirtualizer({
    count: virtualized && !useWindowScroll ? sortedRows.length : 0,
    getScrollElement,
    estimateSize,
    getItemKey,
    measureElement,
    scrollMargin,
    enabled: virtualized && !useWindowScroll && scrollEl !== null,
    observeElementRect,
    observeElementOffset,
    scrollToFn: elementScroll,
  });
  const winVirtualizer = useRowVirtualizer({
    count: virtualized && useWindowScroll ? sortedRows.length : 0,
    getScrollElement: getWindowElement,
    estimateSize,
    getItemKey,
    measureElement,
    scrollMargin,
    enabled: virtualized && useWindowScroll,
    observeElementRect: observeWindowRect,
    observeElementOffset: observeWindowOffset,
    scrollToFn: windowScroll,
    initialOffset: getWindowInitialOffset,
  });
  const virtualizer = useWindowScroll ? winVirtualizer : elVirtualizer;

  const { measure: measureVirtualizer } = virtualizer;
  useEffect(() => {
    if (virtualized) measureVirtualizer();
  }, [virtualized, measureVirtualizer, expanded, mountedExpanded, visible.length]);

  const handleVirtualKeyDown = (e: KeyboardEvent<HTMLTableSectionElement>) => {
    if (!virtualized || (e.key !== 'Home' && e.key !== 'End')) return;
    if (!(e.target instanceof HTMLElement) || !e.target.matches('button[data-row]')) return;
    const targetIndex = e.key === 'Home' ? 0 : sortedRows.length - 1;
    if (targetIndex < 0) return;
    e.preventDefault();
    e.stopPropagation();
    virtualizer.scrollToIndex(targetIndex, { align: e.key === 'Home' ? 'start' : 'end' });
    requestAnimationFrame(() => {
      tbodyRef.current?.querySelector<HTMLButtonElement>(`button[data-row][data-row-index="${targetIndex}"]`)?.focus();
    });
  };

  const virtualItems = virtualizer.virtualItems;
  const topPad =
    virtualized && virtualItems.length > 0 ? Math.max(0, (virtualItems[0]?.start ?? 0) - virtualizer.scrollMargin) : 0;
  const bottomPad =
    virtualized && virtualItems.length > 0
      ? Math.max(0, virtualizer.totalSize - ((virtualItems.at(-1)?.end ?? 0) - virtualizer.scrollMargin))
      : 0;

  const renderDataRow = (row: T, rowIndex: number) => {
    const key = rowKey(row);
    const expandable = Boolean(renderExpanded) && (canExpand ? canExpand(row) : true);
    const isOpen = expandable && expanded === key;
    const mountExpanded = expandable && (isOpen || mountedExpanded === key);
    const exp = mountExpanded ? (renderExpanded?.(row) ?? null) : null;
    const interactive = (rowInteractive?.(row) ?? true) && (expandable || Boolean(onRowClick));
    const panelId = `${tableId}-row-panel-${key}`;
    return (
      <Fragment key={key}>
        <TableRow
          role="row"
          variant="grid"
          active={isOpen}
          deferred={!virtualized && sortedRows.length > 30 && !isOpen}
          {...(virtualized
            ? { ref: virtualizer.measureElement, 'data-index': rowIndex, 'aria-rowindex': rowIndex + 2 }
            : {})}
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
          {visible.map((c, idx) => (
            <TableCell
              key={c.id}
              role="cell"
              className={cn(
                'min-w-0 px-0 py-2 whitespace-normal wrap-anywhere [&_.truncate]:overflow-visible [&_.truncate]:whitespace-normal [&_.truncate]:text-clip',
                c.numeric && 'text-right font-mono tabular-nums text-muted-foreground',
                c.align === 'end' && 'text-right',
              )}
            >
              <div className={cn(idx === 0 && interactive && 'flex items-center gap-1')}>
                {idx === 0 && interactive && (
                  <DataTableRowTrigger
                    value={key}
                    index={rowIndex}
                    data-row=""
                    data-row-index={rowIndex}
                    data-variant="ghost"
                    data-size="icon-sm"
                    className={buttonVariants({ variant: 'ghost', size: 'icon-sm' })}
                    aria-label={`${expandable ? (isOpen ? '收起' : '展开') : '打开'} ${rowLabel?.(row) ?? key}`}
                    aria-expanded={expandable ? isOpen : undefined}
                    aria-controls={isOpen ? panelId : undefined}
                    onClick={(e) => {
                      if (expandable) {
                        if (isOpen) {
                          setExpanded(null);
                        } else {
                          setExpanded(key);
                          setMountedExpanded(key);
                        }
                      }
                      onRowClick?.(row, e.currentTarget);
                    }}
                  >
                    {expandable ? (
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
                <div className="min-w-0">{c.cell ? c.cell(row) : fallbackCell(row, c.id)}</div>
              </div>
            </TableCell>
          ))}
          <TableCell role="cell" className="min-w-0 p-0" />
        </TableRow>
        {mountExpanded && (
          <TableRow
            role="row"
            hover="none"
            bordered={isOpen}
            aria-hidden={isOpen ? undefined : true}
            data-expanded-row=""
            className="block"
          >
            <TableCell id={panelId} role="cell" colSpan={visible.length + 1} className="block p-0 whitespace-normal">
              <Collapsible
                open={isOpen}
                onOpenChangeComplete={(open) => {
                  if (!open) setMountedExpanded((cur) => (cur === key ? null : cur));
                }}
              >
                <CollapsibleContent animated>
                  {exp !== null && <div className={hasRowInteraction ? 'py-4 pl-10 pr-3' : 'px-3 py-4'}>{exp}</div>}
                </CollapsibleContent>
              </Collapsible>
            </TableCell>
          </TableRow>
        )}
      </Fragment>
    );
  };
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
        {...(virtualized ? { 'aria-rowcount': sortedRows.length + 1 } : {})}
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
            {visible.map((c, idx) => {
              const sort = sorting.find((s) => s.id === c.id);
              const dir = sort ? (sort.desc ? 'desc' : 'asc') : false;
              return (
                <TableHead
                  key={c.id}
                  role="columnheader"
                  scope="col"
                  aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : undefined}
                  className={cn(
                    'h-auto min-w-0 p-0 text-xs font-normal whitespace-normal text-muted-foreground',
                    (c.numeric || c.align === 'end') && 'text-right',
                    idx === 0 && hasRowInteraction && 'pl-7',
                  )}
                >
                  {c.sortValue ? (
                    <Button
                      type="button"
                      variant="plain"
                      size="none"
                      onClick={() => setSorting([{ id: c.id, desc: dir !== 'desc' }])}
                      aria-label={`${c.header}，按此列排序`}
                      className="w-full justify-start"
                    >
                      <span
                        className={cn(
                          'inline-flex w-full items-center justify-start gap-1 text-xs font-normal whitespace-normal text-muted-foreground transition-colors group-hover/button:bg-hover group-hover/button:text-foreground',
                          c.numeric && 'justify-end',
                        )}
                      >
                        {c.header}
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
                    c.header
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
                  )
                    return details.cancel();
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
                        const c = draggable.find((x) => x.id === id);
                        if (!c) return null;
                        const idx = draggable.indexOf(c);
                        return (
                          <SortableListItem
                            key={c.id}
                            value={c.id}
                            density="compact"
                            moving="dim"
                            className="flex items-center"
                          >
                            <SortableListHandle
                              value={c.id}
                              aria-label={`拖动调整「${c.header}」顺序`}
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
                              <Checkbox checked={!hiddenSet.has(c.id)} onCheckedChange={() => toggleVisibility(c.id)} />
                              {c.header}
                            </label>
                            {[
                              { dir: -1, disabled: idx <= 0, label: `上移「${c.header}」`, Icon: ArrowUp },
                              {
                                dir: 1,
                                disabled: idx >= draggable.length - 1,
                                label: `下移「${c.header}」`,
                                Icon: ArrowDown,
                              },
                            ].map(({ dir, disabled, label: btnLabel, Icon }) => (
                              <Button
                                key={dir}
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                aria-label={btnLabel}
                                data-reorder-control=""
                                disabled={disabled}
                                onClick={() => setColumnOrder(reorderColumns(ordered, idx, idx + dir))}
                              >
                                <Icon aria-hidden="true" />
                              </Button>
                            ))}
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
          <TableBody ref={tbodyRef} role="rowgroup" onKeyDownCapture={handleVirtualKeyDown} className="block">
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
            ) : virtualized ? (
              <>
                {topPad > 0 && (
                  <tr
                    aria-hidden="true"
                    role="presentation"
                    className="block h-(--vt-h)"
                    style={{ '--vt-h': `${topPad}px` } as CSSProperties}
                  />
                )}
                {virtualItems.map((vItem) => renderDataRow(sortedRows[vItem.index] as T, vItem.index))}
                {bottomPad > 0 && (
                  <tr
                    aria-hidden="true"
                    role="presentation"
                    className="block h-(--vt-h)"
                    style={{ '--vt-h': `${bottomPad}px` } as CSSProperties}
                  />
                )}
              </>
            ) : (
              sortedRows.map((row, rowIndex) => renderDataRow(row, rowIndex))
            )}
          </TableBody>
        </DataTableRows>
      </Table>
    </div>
  );
}
