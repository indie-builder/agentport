import * as P from '@ui-sdk/react/menu';
import { CheckIcon } from 'lucide-react';
import type { ComponentProps } from 'react';

import { mergeClassName, styled } from '@/components/ui/part-class';

export const DropdownMenu = P.Menu;
export const DropdownMenuGroup = P.MenuGroup;
export const DropdownMenuRadioGroup = P.MenuRadioGroup;
export const DropdownMenuTrigger = P.MenuTrigger;
export const DropdownMenuSeparator = styled(P.MenuSeparator, '-mx-1 my-1 h-px bg-border');

export function DropdownMenuContent<Payload = unknown>({
  align = 'start',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 4,
  className,
  ...props
}: ComponentProps<typeof P.MenuContent<Payload>>) {
  return (
    <P.MenuContent<Payload>
      {...{ align, alignOffset, side, sideOffset }}
      className={mergeClassName(
        'max-h-(--available-height) min-w-32 max-w-(--available-width) overflow-x-hidden overflow-y-auto overscroll-contain rounded-popover bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-line cds-overlay-enter outline-none',
        className,
      )}
      {...props}
    />
  );
}

export const DropdownMenuItem = ({
  className,
  inset,
  variant = 'default',
  ...props
}: ComponentProps<typeof P.MenuItem> & {
  inset?: boolean;
  variant?: 'default' | 'destructive';
}) => (
  <P.MenuItem
    data-inset={inset}
    destructive={variant === 'destructive'}
    className={mergeClassName(
      "relative flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground not-data-destructive:data-highlighted:**:text-accent-foreground data-inset:ps-7 data-destructive:text-destructive data-destructive:data-highlighted:bg-destructive/10 data-destructive:data-highlighted:text-destructive data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-destructive:*:[svg]:text-destructive",
      className,
    )}
    {...props}
  />
);

export const DropdownMenuRadioItem = ({
  className,
  children,
  inset,
  ...props
}: ComponentProps<typeof P.MenuRadioItem> & { inset?: boolean }) => (
  <P.MenuRadioItem
    data-inset={inset}
    className={mergeClassName(
      "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pe-8 ps-1.5 text-sm outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-highlighted:**:text-accent-foreground data-inset:ps-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
      className,
    )}
    {...props}
  >
    {(s) => (
      <>
        <P.MenuItemIndicator
          keepMounted
          className="pointer-events-none invisible absolute end-2 flex items-center justify-center data-checked:visible"
        >
          <CheckIcon />
        </P.MenuItemIndicator>
        {typeof children === 'function' ? children(s) : children}
      </>
    )}
  </P.MenuRadioItem>
);
