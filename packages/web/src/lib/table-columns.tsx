import type { ReactNode } from 'react';
import type { DataColumn } from '../components/data-table.js';
import { MappedStatusBadge, type StatusMapEntry } from '../components/list-scaffold.js';
import { cn } from '../lib/cn.js';
import { formatDate, formatDateTime, formatRelative } from '../lib/format.js';

type BaseColumnOpts<T> = Omit<DataColumn<T>, 'id' | 'header' | 'cell'> & {
  sortable?: boolean | undefined;
};

function buildColumn<T>(
  id: string,
  header: string,
  cell: (row: T) => ReactNode,
  defaultSortValue: ((row: T) => string | number | null) | undefined,
  opts?: BaseColumnOpts<T>,
): DataColumn<T> {
  const sortValue = opts?.sortable === false ? undefined : (opts?.sortValue ?? defaultSortValue);
  return {
    id,
    header,
    cell,
    ...(sortValue === undefined ? {} : { sortValue }),
    ...(opts?.numeric === undefined ? {} : { numeric: opts.numeric }),
    ...(opts?.align === undefined ? {} : { align: opts.align }),
    ...(opts?.width === undefined ? {} : { width: opts.width }),
    ...(opts?.hiddenByDefault === undefined ? {} : { hiddenByDefault: opts.hiddenByDefault }),
    ...(opts?.locked === undefined ? {} : { locked: opts.locked }),
  };
}

function renderSpan(text: string, title: string | undefined, className: string) {
  return (
    <span className={cn('block truncate', className)} {...(title ? { title } : {})}>
      {text}
    </span>
  );
}

export interface StatusColumnEntry extends StatusMapEntry {
  rank?: number | undefined;
}

export const col = {
  text<T>(
    id: string,
    header: string,
    get: (row: T) => string | null | undefined,
    opts?: BaseColumnOpts<T> & {
      fallback?: string | undefined;
      strong?: boolean | undefined;
      muted?: boolean | undefined;
    },
  ): DataColumn<T> {
    const fallback = opts?.fallback ?? '—';
    return buildColumn(
      id,
      header,
      (row) => {
        const value = get(row);
        return renderSpan(
          value || fallback,
          value || undefined,
          cn(
            opts?.strong && 'font-medium text-fg',
            (!value || opts?.muted) && 'text-muted-foreground',
          ),
        );
      },
      (row) => get(row) ?? null,
      opts,
    );
  },

  mono<T>(
    id: string,
    header: string,
    get: (row: T) => string | null | undefined,
    opts?: BaseColumnOpts<T> & {
      fallback?: string | undefined;
      format?: ((value: string) => string) | undefined;
    },
  ): DataColumn<T> {
    const fallback = opts?.fallback ?? '—';
    return buildColumn(
      id,
      header,
      (row) => {
        const raw = get(row);
        return renderSpan(
          raw ? (opts?.format ? opts.format(raw) : raw) : fallback,
          raw || undefined,
          'font-mono text-xs text-muted-foreground',
        );
      },
      (row) => get(row) ?? null,
      opts,
    );
  },

  date<T>(
    id: string,
    header: string,
    get: (row: T) => string | null | undefined,
    opts?: BaseColumnOpts<T> & { mode?: 'datetime' | 'relative' | 'date' | undefined },
  ): DataColumn<T> {
    const formatFn =
      opts?.mode === 'relative'
        ? formatRelative
        : opts?.mode === 'date'
          ? formatDate
          : formatDateTime;
    return buildColumn(
      id,
      header,
      (row) => {
        const raw = get(row);
        return renderSpan(
          formatFn(raw),
          raw ? formatDateTime(raw) : undefined,
          'text-xs tabular-nums text-muted-foreground',
        );
      },
      (row) => {
        const raw = get(row);
        if (!raw) return null;
        const parsed = Date.parse(raw);
        return Number.isNaN(parsed) ? raw : parsed;
      },
      opts,
    );
  },

  status<T, S extends string>(
    id: string,
    header: string,
    get: (row: T) => S,
    map: Readonly<Partial<Record<S, StatusColumnEntry>>>,
    opts?: BaseColumnOpts<T> & { fallback?: StatusMapEntry | undefined },
  ): DataColumn<T> {
    return buildColumn(
      id,
      header,
      (row) => (
        <MappedStatusBadge
          value={get(row)}
          map={map}
          {...(opts?.fallback === undefined ? {} : { fallback: opts.fallback })}
        />
      ),
      (row) => {
        const key = get(row);
        const entry = map[key];
        return entry?.rank ?? entry?.label ?? key;
      },
      opts,
    );
  },

  actions<T>(
    render: (row: T) => ReactNode,
    opts?: Omit<DataColumn<T>, 'id' | 'header' | 'cell'> & {
      id?: string | undefined;
      header?: string | undefined;
    },
  ): DataColumn<T> {
    return buildColumn(
      opts?.id ?? 'actions',
      opts?.header ?? '操作',
      (row) => {
        const content = render(row);
        return content === null ? null : (
          <div className="flex items-center justify-end gap-1">{content}</div>
        );
      },
      undefined,
      {
        locked: opts?.locked ?? true,
        align: opts?.align ?? 'end',
        width: opts?.width ?? '96px',
        sortable: false,
        ...opts,
      },
    );
  },
};
