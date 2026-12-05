'use client';

import * as P from '@ui-sdk/react/alert-dialog';
import type { ComponentProps } from 'react';
import { mergeClassName, styled, vstyled } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

const PAD = { default: 'p-4', sm: 'p-3', none: 'p-0' } as const;
const GAP = { default: 'gap-4', sm: 'gap-2', none: 'gap-0' } as const;

export const AlertDialog = P.AlertDialog;
export const AlertDialogClose = P.AlertDialogClose;
export const AlertDialogBackdrop = styled(
  P.AlertDialogBackdrop,
  'fixed inset-0 isolate z-50 bg-scrim transition-opacity duration-150 ease-out-soft data-ending-style:opacity-0 data-ending-style:duration-200 data-starting-style:opacity-0',
);
export const AlertDialogFooter = styled('div', 'flex justify-end gap-2', {
  'data-slot': 'alert-dialog-footer',
});
export const AlertDialogTitle = styled(
  P.AlertDialogTitle,
  'break-words text-base leading-normal font-medium',
);
export const AlertDialogHeader = vstyled(
  'div',
  'flex flex-col gap-2',
  { bordered: 'border-b', padding: { default: '', md: 'px-5 py-3.5', none: 'p-0' } },
  { props: { 'data-slot': 'alert-dialog-header' } },
);
export const AlertDialogDescription = vstyled(
  P.AlertDialogDescription,
  'text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground',
  { leading: { default: '', relaxed: 'leading-relaxed' } },
);

export function AlertDialogContent<Payload = unknown>({
  className,
  padding = 'default',
  gap = 'default',
  ...props
}: ComponentProps<typeof P.AlertDialogContent<Payload>> & {
  padding?: keyof typeof PAD | undefined;
  gap?: keyof typeof GAP | undefined;
}) {
  return (
    <P.AlertDialogContent
      className={mergeClassName(
        cn(
          'fixed inset-auto top-1/2 left-1/2 z-50 m-0 grid max-h-(--visual-viewport-height) w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 overflow-visible rounded-dialog border-0 bg-surface text-sm text-fg shadow-overlay ring-1 ring-line cds-overlay-enter outline-none sm:max-w-sm',
          GAP[gap],
          PAD[padding],
        ),
        className,
      )}
      {...props}
    />
  );
}
