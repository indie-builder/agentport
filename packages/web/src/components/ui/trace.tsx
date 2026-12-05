import { ChevronRightIcon } from 'lucide-react';
import type * as React from 'react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  defined,
  mergeClassName,
  type OptClass,
  styled,
  vstyled,
} from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

export const Trace = styled(
  'div',
  'flex w-full min-w-0 flex-col gap-2 *:has-[>[data-slot=trace-line]]:flex *:has-[>[data-slot=trace-line]]:w-fit *:has-[>[data-slot=trace-line]]:max-w-full *:has-[>[data-slot=trace-line]]:min-w-0 *:has-[>[data-slot=trace-line]]:rounded-md *:has-[>[data-slot=trace-line]]:text-start *:has-[>[data-slot=trace-line]]:outline-none *:has-[>[data-slot=trace-line]]:focus-visible:ring-3 *:has-[>[data-slot=trace-line]]:focus-visible:ring-ring/50',
  { 'data-slot': 'trace' },
);
export const TraceIcon = styled(
  'span',
  "flex size-4 shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 [[data-slot=trace-title]~&]:-ms-1",
  { 'data-slot': 'trace-icon', 'aria-hidden': 'true' },
);
export const TraceDescription = styled('span', 'shrink-0 text-muted-foreground tabular-nums', {
  'data-slot': 'trace-description',
});
export const TraceTitle = vstyled(
  'span',
  'min-w-0 truncate',
  { variant: { default: '', mono: 'font-mono text-xs text-fg' } },
  { data: ['variant'], props: { 'data-slot': 'trace-title' } },
);
export const TraceLine = ({
  className,
  status,
  ...props
}: React.ComponentProps<'span'> & { status?: 'running' | 'error' | 'pending' | undefined }) => (
  <span
    data-slot="trace-line"
    data-status={status}
    className={cn(
      'flex w-fit max-w-full min-w-0 items-center gap-2 text-sm text-muted-foreground transition-colors in-[a,button]:cursor-pointer in-[a:hover,button:hover]:text-foreground data-[status=error]:text-destructive data-[status=error]:in-[a:hover,button:hover]:text-destructive data-[status=pending]:[&_[data-slot=trace-icon]]:opacity-60 data-[status=running]:*:data-[slot=trace-title]:shimmer',
      className,
    )}
    {...props}
  />
);
export const TraceCollapsible = ({
  className,
  open,
  onOpenChange,
  ...props
}: Omit<OptClass<React.ComponentProps<typeof Collapsible>>, 'open'> &
  (
    | { open?: undefined }
    | {
        open: boolean;
        onOpenChange: NonNullable<React.ComponentProps<typeof Collapsible>['onOpenChange']>;
      }
  )) => (
  <Collapsible
    className={mergeClassName('flex w-full min-w-0 flex-col', className)}
    {...defined({ open, onOpenChange })}
    {...props}
  />
);
export const TraceCollapsibleTrigger = ({
  className,
  children,
  ...props
}: OptClass<React.ComponentProps<typeof CollapsibleTrigger>>) => {
  const icon = (
    <TraceIcon className="transition-transform group-aria-expanded/trace-collapsible-trigger:rotate-90">
      <ChevronRightIcon />
    </TraceIcon>
  );
  return (
    <CollapsibleTrigger
      className={mergeClassName(
        'group/trace-collapsible-trigger flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md text-start text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 has-[[data-status=error]]:text-destructive',
        className,
      )}
      {...props}
    >
      {typeof children === 'function' ? (
        (s) => (
          <>
            {children(s)}
            {icon}
          </>
        )
      ) : (
        <>
          {children}
          {icon}
        </>
      )}
    </CollapsibleTrigger>
  );
};
export const TraceCollapsibleContent = ({
  className,
  children,
  ...props
}: OptClass<React.ComponentProps<typeof CollapsibleContent>>) => (
  <CollapsibleContent
    className="h-(--collapsible-panel-height) min-w-0 overflow-hidden transition-[height] duration-200 data-ending-style:h-0 data-starting-style:h-0"
    {...props}
  >
    {(s) => (
      <div
        data-slot="trace-collapsible-content-inner"
        className={cn(
          'mt-2 mb-1 ms-[calc(--spacing(2)-1px)] min-w-0 border-s pe-1 ps-4 leading-relaxed wrap-break-word text-muted-foreground',
          typeof className === 'function' ? className(s) : className,
        )}
      >
        {typeof children === 'function' ? children(s) : children}
      </div>
    )}
  </CollapsibleContent>
);
