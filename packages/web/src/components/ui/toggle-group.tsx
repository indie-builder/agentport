'use client';

import {
  ToggleGroup as ToggleGroupPrimitive,
  Toggle as TogglePrimitive,
} from '@ui-sdk/react/toggle';
import type { VariantProps } from 'class-variance-authority';
import * as React from 'react';
import { mergeClassName, type OptClass } from '@/components/ui/part-class';
import { toggleVariants } from '@/components/ui/toggle';
import { cn } from '@/lib/cn';

const ToggleGroupContext = React.createContext<
  VariantProps<typeof toggleVariants> & {
    spacing?: number;
    orientation?: 'horizontal' | 'vertical';
  }
>({ size: 'default', variant: 'default', spacing: 2, orientation: 'horizontal' });

const itemBaseCls =
  'shrink-0 group-data-[spacing=0]/toggle-group:rounded-none group-data-[spacing=0]/toggle-group:px-2 focus:z-10 focus-visible:z-10 group-data-[spacing=0]/toggle-group:has-data-[icon=inline-end]:pe-1.5 group-data-[spacing=0]/toggle-group:has-data-[icon=inline-start]:ps-1.5 group-data-[orientation=horizontal]/toggle-group:data-[spacing=0]:first:rounded-s-lg group-data-[orientation=vertical]/toggle-group:data-[spacing=0]:first:rounded-t-lg group-data-[orientation=horizontal]/toggle-group:data-[spacing=0]:last:rounded-e-lg group-data-[orientation=vertical]/toggle-group:data-[spacing=0]:last:rounded-b-lg group-data-[orientation=horizontal]/toggle-group:data-[spacing=0]:data-[variant=outline]:border-s-0 group-data-[orientation=vertical]/toggle-group:data-[spacing=0]:data-[variant=outline]:border-t-0 group-data-[orientation=horizontal]/toggle-group:data-[spacing=0]:data-[variant=outline]:first:border-s group-data-[orientation=vertical]/toggle-group:data-[spacing=0]:data-[variant=outline]:first:border-t';

function ToggleGroup<T extends string = string>({
  className,
  style,
  variant,
  size,
  spacing = 2,
  orientation = 'horizontal',
  children,
  ...props
}: Omit<OptClass<React.ComponentProps<typeof ToggleGroupPrimitive<T>>>, 'style'> &
  VariantProps<typeof toggleVariants> & {
    spacing?: number;
    style?: React.ComponentProps<typeof ToggleGroupPrimitive<T>>['style'] | undefined;
  }) {
  const gapStyle = { '--gap': spacing } as React.CSSProperties;
  const ctx = { variant, size, spacing, orientation };
  return (
    <ToggleGroupPrimitive<T>
      data-variant={variant}
      data-size={size}
      data-spacing={spacing}
      orientation={orientation}
      style={
        typeof style === 'function'
          ? (s) => ({ ...gapStyle, ...style(s) })
          : { ...gapStyle, ...style }
      }
      className={mergeClassName(
        'group/toggle-group flex w-fit flex-row items-center gap-[--spacing(var(--gap))] rounded-lg data-[size=sm]:rounded-[min(var(--radius-md),10px)] data-[orientation=vertical]:flex-col data-[orientation=vertical]:items-stretch',
        className,
      )}
      {...props}
    >
      {typeof children === 'function' ? (
        (s) => <ToggleGroupContext.Provider value={ctx}>{children(s)}</ToggleGroupContext.Provider>
      ) : (
        <ToggleGroupContext.Provider value={ctx}>{children}</ToggleGroupContext.Provider>
      )}
    </ToggleGroupPrimitive>
  );
}

function ToggleGroupItem({
  className,
  children,
  variant = 'default',
  size = 'default',
  ...props
}: OptClass<React.ComponentProps<typeof TogglePrimitive>> & VariantProps<typeof toggleVariants>) {
  const ctx = React.useContext(ToggleGroupContext);
  const v = ctx.variant || variant;
  const s = ctx.size || size;
  return (
    <TogglePrimitive
      data-variant={v}
      data-size={s}
      data-spacing={ctx.spacing}
      className={mergeClassName(
        cn(itemBaseCls, toggleVariants({ variant: v, size: s })),
        className,
      )}
      {...props}
    >
      {children}
    </TogglePrimitive>
  );
}

export { ToggleGroup, ToggleGroupItem };
