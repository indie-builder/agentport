import * as P from '@ui-sdk/react/tabs';
import type { ComponentProps, ReactElement } from 'react';

import { mergeClassName, type OptClass, styled, vstyled } from '@/components/ui/part-class';

type Details<T extends string> = Parameters<NonNullable<ComponentProps<typeof P.Tabs<T>>['onValueChange']>>[1];
type Base<T extends string = string> = Omit<OptClass<ComponentProps<typeof P.Tabs<T>>>, 'onValueChange'>;
type Nullable<T extends string = string> = Base<T> & {
  allowNull: true;
  onValueChange?: ((v: T | null, d: Details<T>) => void) | undefined;
};
type NonNull<T extends string = string> = Base<T> & {
  allowNull?: false | undefined;
  onValueChange?: ((v: T, d: Details<T>) => void) | undefined;
};

export function Tabs<T extends string = string>(props: Nullable<T>): ReactElement;
export function Tabs<T extends string = string>(props: NonNull<T>): ReactElement;
export function Tabs<T extends string = string>({
  className,
  orientation = 'horizontal',
  allowNull,
  onValueChange,
  ...props
}: Nullable<T> | NonNull<T>) {
  return (
    <P.Tabs<T>
      orientation={orientation}
      className={mergeClassName('group/tabs flex gap-2 data-[orientation=horizontal]:flex-col', className)}
      {...props}
      onValueChange={
        onValueChange === undefined
          ? undefined
          : (v, d) => {
              if (allowNull) (onValueChange as (v: T | null, d: Details<T>) => void)(v, d);
              else if (v !== null) (onValueChange as (v: T, d: Details<T>) => void)(v, d);
            }
      }
    />
  );
}

export const TabsList = vstyled(
  P.TabsList,
  'group/tabs-list inline-flex w-fit items-center justify-center rounded-lg text-muted-foreground group-data-[orientation=horizontal]/tabs:h-8 group-data-[orientation=vertical]/tabs:h-fit group-data-[orientation=vertical]/tabs:flex-col data-[variant=line]:rounded-none',
  {
    variant: { default: 'bg-hover p-[3px]', line: 'gap-4 bg-transparent p-0' },
    bordered: 'border-b',
  },
  { data: ['variant'] },
);
export const TabsTrigger = vstyled(
  P.TabsTab,
  "relative inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 rounded-md border-y border-transparent py-0.5 text-sm font-medium whitespace-nowrap text-muted-foreground transition-[color,background-color,border-color,box-shadow] duration-150 ease-out-soft group-data-[orientation=vertical]/tabs:w-full group-data-[orientation=vertical]/tabs:justify-start not-aria-disabled:not-data-disabled:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-disabled:pointer-events-none data-disabled:opacity-50 has-data-[icon=inline-end]:pe-1 has-data-[icon=inline-start]:ps-1 aria-disabled:pointer-events-none aria-disabled:opacity-50 group-data-[variant=default]/tabs-list:data-selected:border-line [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 group-data-[variant=default]/tabs-list:border-x group-data-[variant=line]/tabs-list:h-full group-data-[variant=line]/tabs-list:border-0 group-data-[variant=line]/tabs-list:bg-transparent group-data-[variant=line]/tabs-list:data-selected:bg-transparent data-selected:bg-selected data-selected:text-selected-foreground after:absolute after:bg-primary after:opacity-0 after:transition-opacity group-data-[orientation=horizontal]/tabs:after:inset-x-0 group-data-[orientation=horizontal]/tabs:after:bottom-0 group-data-[orientation=horizontal]/tabs:after:h-0.5 group-data-[orientation=vertical]/tabs:after:inset-y-0 group-data-[orientation=vertical]/tabs:after:-end-1 group-data-[orientation=vertical]/tabs:after:w-0.5 group-data-[variant=line]/tabs-list:data-selected:after:opacity-100",
  { padding: { default: 'px-0 group-data-[variant=default]/tabs-list:px-1.5', sm: 'px-2' } },
);
export const TabsContent = styled(
  P.TabsPanel,
  'flex-1 p-0 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring',
);
