import { ArrowDown, ArrowUp, Columns3, GripVertical } from 'lucide-react';
import { type ReactNode, useRef } from 'react';

import { readJsonStorage } from '../lib/storage.js';
import { Button, buttonVariants } from './ui/button.js';
import { Checkbox } from './ui/checkbox.js';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.js';
import { SortableList, SortableListHandle, SortableListItem } from './ui/sortable-list.js';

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

const asIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function readPrefs(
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

export function hasNonAscii(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) if (s.charCodeAt(i) > 0x7f) return true;
  return false;
}

export function compareSortValues(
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

export function ColumnSettingsPopover<T>({
  open,
  onOpenChange,
  ordered,
  draggable,
  hiddenSet,
  onSetColumnOrder,
  onToggleVisibility,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ordered: DataColumn<T>[];
  draggable: DataColumn<T>[];
  hiddenSet: ReadonlySet<string>;
  onSetColumnOrder: (order: string[]) => void;
  onToggleVisibility: (id: string) => void;
}) {
  const pickerRef = useRef<HTMLDivElement>(null);

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (
          !next &&
          details.reason === 'escape-key' &&
          pickerRef.current?.querySelector('[data-slot="sortable-list"][data-moving]')
        )
          return details.cancel();
        onOpenChange(next);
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
            onSetColumnOrder(ordered.map((c) => (c.locked ? c.id : (order[i++] ?? c.id))));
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
                <SortableListItem key={c.id} value={c.id} density="compact" moving="dim" className="flex items-center">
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
                    <Checkbox checked={!hiddenSet.has(c.id)} onCheckedChange={() => onToggleVisibility(c.id)} />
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
                      onClick={() => onSetColumnOrder(reorderColumns(ordered, idx, idx + dir))}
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
  );
}
