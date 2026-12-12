'use client';

import type * as React from 'react';

import { styled, vstyled } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

export const Table = ({
  className,
  size = 'default',
  ...props
}: React.ComponentProps<'table'> & { size?: 'default' | 'sm' | 'xs' }) => (
  <div data-slot="table-container" className="relative w-full overflow-x-auto">
    <table
      data-slot="table"
      data-size={size}
      className={cn('w-full caption-bottom', size === 'xs' ? 'text-2xs' : 'text-sm', className)}
      {...props}
    />
  </div>
);
export const TableHeader = styled('thead', '[&_tr]:border-b-[length:var(--hairline)] [&_tr]:hover:bg-transparent', {
  'data-slot': 'table-header',
});
export const TableBody = styled('tbody', '[&_tr:last-child]:border-0', {
  'data-slot': 'table-body',
});
export const TableCell = styled('td', 'p-2 align-middle whitespace-nowrap [&:has([role=checkbox])]:pe-0', {
  'data-slot': 'table-cell',
});
export const TableHead = vstyled(
  'th',
  'h-10 px-2 text-start align-middle font-medium whitespace-nowrap text-xs text-muted-foreground [&:has([role=checkbox])]:pe-0',
  { bordered: 'border-r border-line' },
  { props: { 'data-slot': 'table-head' } },
);
export const TableRow = vstyled(
  'tr',
  'transition-colors duration-150 ease-out-soft',
  {
    hover: { row: 'hover:bg-hover', none: '' },
    variant: {
      default: 'has-aria-expanded:bg-hover data-[state=selected]:bg-selected',
      grid: 'gap-3 rounded-item px-3 data-[state=selected]:bg-selected',
      gridHeader: 'gap-3 px-3 pb-2',
    },
    bordered: ['border-b-[length:var(--hairline)]', 'border-0'] as const,
    active: 'bg-hover',
    muted: 'opacity-60',
    deferred: 'cv-row',
  },
  {
    defaults: { hover: 'row', variant: 'default', bordered: true },
    data: ['hover', 'variant'],
    props: { 'data-slot': 'table-row' },
  },
);
