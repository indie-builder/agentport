import type { ReactNode } from 'react';

import type { DataColumn } from '../components/data-table.js';

export type ColSpec<T> = [
  id: string,
  header: string,
  cell: ((row: T) => ReactNode) | null,
  width: string,
  flags?: string,
  sort?: keyof T | ((row: T) => string | number | null),
];

const colWidth = (w: string) => (w.includes('/') ? `minmax(${w.split('/')[0]}px,${w.split('/')[1]}fr)` : `${w}px`);

/** Build `DataColumn` definitions from compact `[id, header, cell, width, flags?, sort?]` tuples. */
export const mkCols = <T>(specs: readonly (ColSpec<T> | false | null | undefined)[]): DataColumn<T>[] =>
  specs
    .filter((s): s is ColSpec<T> => Boolean(s))
    .map(([id, header, cell, w, f = '', sort]) => ({
      id,
      header,
      cell: cell ?? ((row) => (row as Record<string, ReactNode>)[id]),
      width: colWidth(w),
      ...(f.includes('L') && { locked: true }),
      ...(f.includes('H') && { hiddenByDefault: true }),
      ...(f.includes('N') && { numeric: true }),
      ...(f.includes('E') && { align: 'end' as const }),
      ...(sort && {
        sortValue: typeof sort === 'function' ? sort : (row: T) => row[sort] as string | number | null,
      }),
    }));
