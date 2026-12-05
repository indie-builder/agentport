import * as P from '@ui-sdk/react/listbox';
import { Check } from 'lucide-react';
import type { ComponentProps } from 'react';

import { mergeClassName, type OptClass } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

const VAR = {
  default: 'rounded-item border border-line bg-surface p-1',
  bare: 'rounded-none border-0 bg-transparent p-0',
} as const;
const SIZE = {
  default: 'gap-2 px-2 py-1.5',
  md: 'gap-2 px-2 py-2',
  lg: 'gap-2.5 px-2.5 py-2',
} as const;

export function Listbox<T = string, Multiple extends boolean | undefined = false>({
  className,
  variant = 'default',
  ...props
}: Omit<P.ListboxProps, keyof P.ListboxOptions | 'className'> & {
  className?: P.ListboxProps['className'] | undefined;
  variant?: keyof typeof VAR | undefined;
} & P.ListboxOptions<T, Multiple>) {
  return (
    <P.Listbox<T, Multiple>
      {...(props as P.ListboxProps<T, Multiple>)}
      data-variant={variant}
      className={mergeClassName(
        cn(
          'flex w-full min-w-0 flex-col gap-0.5 text-sm text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring data-[orientation=horizontal]:flex-row data-[orientation=horizontal]:flex-wrap data-disabled:pointer-events-none data-disabled:opacity-35',
          VAR[variant],
        ),
        className,
      )}
    />
  );
}

export function ListboxItem<T = string>({
  className,
  size = 'default',
  ...props
}: OptClass<ComponentProps<typeof P.ListboxItem<T>>> & { size?: keyof typeof SIZE | undefined }) {
  return (
    <P.ListboxItem<T>
      {...(props as ComponentProps<typeof P.ListboxItem<T>>)}
      data-size={size}
      className={mergeClassName(
        cn(
          "relative flex w-full cursor-pointer items-center rounded-icon text-start text-sm text-fg transition-colors duration-150 ease-out-soft outline-none focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-ring select-none not-data-selected:not-data-disabled:hover:bg-hover not-data-selected:not-data-disabled:data-highlighted:bg-hover data-selected:bg-selected data-selected:font-medium data-selected:text-selected-foreground data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:opacity-35 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
          SIZE[size],
        ),
        className,
      )}
    />
  );
}

export const ListboxItemIndicator = ({
  className,
  children,
  ...props
}: OptClass<ComponentProps<typeof P.ListboxItemIndicator>>) => (
  <P.ListboxItemIndicator
    className={mergeClassName(
      "ms-auto inline-flex shrink-0 items-center justify-center text-fg [&_svg:not([class*='size-'])]:size-4",
      className,
    )}
    {...props}
  >
    {children ?? <Check aria-hidden="true" />}
  </P.ListboxItemIndicator>
);
