'use client';

import * as P from '@ui-sdk/react/select';
import { Check, ChevronDown } from 'lucide-react';
import type { ComponentProps } from 'react';
import { mergeClassName, styled } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

export const Select = P.Select;
export const SelectGroup = styled(P.SelectGroup, 'scroll-my-1 p-1');
export const SelectValue = styled(P.SelectValue, 'flex flex-1 text-start');
export const SelectGroupLabel = styled(
  P.SelectGroupLabel,
  'px-1.5 py-1 text-xs text-muted-foreground',
);
export const SelectContent = styled(
  P.SelectContent,
  'isolate z-50 max-h-(--available-height) data-[slot=select-content]:w-(--anchor-width) min-w-36 max-w-(--available-width) overflow-x-hidden overflow-y-auto overscroll-contain rounded-popover bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-line cds-overlay-enter',
  { side: 'bottom', sideOffset: 4, align: 'start', alignOffset: 0, alignItemWithTrigger: false },
);

export const SelectTrigger = ({
  className,
  size = 'default',
  variant = 'default',
  children,
  ...props
}: ComponentProps<typeof P.SelectTrigger> & {
  size?: 'sm' | 'default';
  variant?: 'default' | 'bare' | null | undefined;
}) => (
  <P.SelectTrigger
    data-size={size}
    className={mergeClassName(
      cn(
        "flex w-fit items-center justify-between gap-1.5 rounded-lg border py-2 pe-2 ps-2.5 text-sm whitespace-nowrap transition-colors outline-none select-none cds-focus-glow focus-visible:border-subtle disabled:cursor-not-allowed disabled:opacity-35 aria-invalid:border-destructive aria-invalid:focus-visible:border-destructive data-placeholder:text-muted-foreground data-[size=default]:h-8 data-[size=sm]:h-7 data-[size=sm]:rounded-[min(var(--radius-md),10px)] *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-1.5 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        variant === 'bare' ? 'border-transparent bg-transparent' : 'border-input bg-transparent',
      ),
      className,
    )}
    {...props}
  >
    {(s) => (
      <>
        {typeof children === 'function' ? children(s) : children}
        <ChevronDown
          aria-hidden="true"
          className="pointer-events-none size-4 text-muted-foreground"
        />
      </>
    )}
  </P.SelectTrigger>
);

export function SelectItem<T = string>({
  className,
  children,
  ...props
}: ComponentProps<typeof P.SelectItem<T>>) {
  return (
    <P.SelectItem
      className={mergeClassName(
        "relative flex w-full cursor-default items-center gap-1.5 rounded-md py-1 pe-8 ps-1.5 text-sm outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground not-data-[variant=destructive]:data-highlighted:**:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-35 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className,
      )}
      {...props}
    >
      {(s) => (
        <>
          <span className="flex min-w-0 flex-1 gap-2 whitespace-normal break-words">
            {typeof children === 'function' ? children(s) : children}
          </span>
          <P.SelectItemIndicator className="pointer-events-none absolute end-2 flex size-4 items-center justify-center">
            <Check aria-hidden="true" className="pointer-events-none" />
          </P.SelectItemIndicator>
        </>
      )}
    </P.SelectItem>
  );
}
