import * as P from '@ui-sdk/react/segmented-control';
import { type ComponentProps, createContext, useContext } from 'react';

import { mergeClassName, type OptClass, styled } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

const SizeCtx = createContext<'default' | 'sm'>('default');

export function SegmentedControl<T extends string = string>({
  className,
  size = 'default',
  ...props
}: OptClass<ComponentProps<typeof P.SegmentedControl<T>>> & {
  size?: 'default' | 'sm' | null | undefined;
}) {
  return (
    <SizeCtx.Provider value={size ?? 'default'}>
      <P.SegmentedControl<T>
        className={mergeClassName(
          'relative isolate inline-flex w-fit items-center rounded-pill bg-sunken p-0.5 text-muted-foreground data-[orientation=vertical]:flex-col data-[orientation=vertical]:items-stretch data-disabled:opacity-35',
          className,
        )}
        {...props}
      />
    </SizeCtx.Provider>
  );
}

export function SegmentedControlItem({
  className,
  size,
  ...props
}: OptClass<ComponentProps<typeof P.SegmentedControlItem>> & {
  size?: 'default' | 'sm' | null | undefined;
}) {
  const ctxSize = useContext(SizeCtx);
  const s = size ?? ctxSize;
  return (
    <P.SegmentedControlItem
      className={mergeClassName(
        cn(
          "relative z-10 inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-pill font-medium whitespace-nowrap text-muted-foreground transition-colors duration-150 ease-out-soft outline-none select-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring data-checked:text-fg data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:opacity-35 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
          s === 'sm' ? 'h-6 px-2.5 text-xs' : 'h-7 px-3 text-sm',
        ),
        className,
      )}
      {...props}
    />
  );
}

export const SegmentedControlIndicator = styled(
  P.SegmentedControlIndicator,
  'pointer-events-none absolute top-[var(--segmented-control-indicator-top)] left-[var(--segmented-control-indicator-left)] -z-10 hidden h-[var(--segmented-control-indicator-height)] w-[var(--segmented-control-indicator-width)] rounded-pill bg-surface shadow-sm transition-[top,left,width,height] duration-150 ease-out-soft data-visible:block data-[activation-direction=none]:transition-none motion-reduce:transition-none',
);
