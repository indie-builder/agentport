import { useIsQueryLoading } from '@openuidev/react-lang';
import type { CSSProperties } from 'react';
import { Skeleton } from '../../../components/ui/skeleton.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../components/ui/table.js';
import { cn } from '../../../lib/cn.js';
import { asArray, childItems, keyedBy, type RenderProps } from '../shared.js';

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
  const rowIndices = Array.from({ length: rowCount }, (_, i) => ({
    rowIndex: i,
    key: `row-${i}`,
  }));

  return (
    <div
      aria-busy={isQueryLoading || undefined}
      className={cn('min-w-0', isQueryLoading && 'opacity-70 transition-opacity')}
    >
      <Table>
        <TableHeader>
          <TableRow>
            {columns.map(({ item: column, key }) => (
              <TableHead
                key={key}
                className={cn(
                  'text-xs text-muted-foreground',
                  column.type === 'number' && 'text-right',
                )}
              >
                {column.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rowIndices.map(({ rowIndex, key }) => (
            <TableRow key={key} hover="none">
              {columns.map(({ item: column, key: colKey }, columnIndex) => {
                const cell = rows[columnIndex]?.[rowIndex];
                return (
                  <TableCell
                    key={colKey}
                    className={cn(
                      column.type === 'number'
                        ? 'text-right font-mono tabular-nums whitespace-nowrap'
                        : 'break-words whitespace-normal',
                    )}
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
