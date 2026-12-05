'use client';

import * as P from '@ui-sdk/react/autocomplete';

import { styled, vstyled } from '@/components/ui/part-class';

export const Autocomplete = P.Autocomplete;
export const AutocompleteContent = styled(
  P.AutocompleteContent,
  'z-50 max-h-(--available-height) w-(--anchor-width) max-w-(--available-width) min-w-(--anchor-width) overflow-hidden rounded-popover bg-popover text-popover-foreground shadow-md ring-1 ring-line outline-hidden cds-overlay-enter [--autocomplete-list-height:var(--available-height)]',
  { side: 'bottom', sideOffset: 6, align: 'start', alignOffset: 0 },
);
export const AutocompleteList = styled(
  P.AutocompleteList,
  'scrollbar-none max-h-[min(calc(var(--spacing)*72-var(--spacing)*9),calc(var(--autocomplete-list-height)-var(--spacing)*9))] scroll-py-1 overflow-y-auto overscroll-contain p-1',
);
export const AutocompleteItem = styled(
  P.AutocompleteItem,
  "relative flex w-full cursor-default items-center gap-2 rounded-md py-1 ps-2 pe-2 text-start text-sm outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-highlighted:**:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
);
export const AutocompleteEmpty = styled(
  P.AutocompleteEmpty,
  'hidden w-full justify-center px-2 py-2 text-center text-sm text-muted-foreground data-empty:flex',
);
export const AutocompleteInput = vstyled(
  P.AutocompleteInput,
  'h-8 w-full min-w-0 rounded-item border border-input bg-transparent px-2.5 py-1 text-sm text-fg transition-colors outline-none cds-focus-glow focus-visible:border-subtle placeholder:text-muted-foreground data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:bg-sunken data-disabled:opacity-35 aria-invalid:border-destructive aria-invalid:focus-visible:border-destructive data-invalid:border-destructive data-invalid:focus-visible:border-destructive',
  { mono: 'font-mono' },
);
export const AutocompleteItemText = vstyled(
  P.AutocompleteItemText,
  'min-w-0 [&_mark]:bg-transparent [&_mark]:font-medium [&_mark]:text-current',
  { mono: 'font-mono' },
);
