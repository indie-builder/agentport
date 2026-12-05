import * as P from '@ui-sdk/react/accordion';
import { ChevronDownIcon } from 'lucide-react';
import type { ComponentProps } from 'react';
import { mergeClassName, type OptClass, styled } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

const triggerCls =
  'group/accordion-trigger relative flex flex-1 items-start justify-between rounded-lg border border-transparent text-start text-sm font-medium transition-colors duration-150 ease-out-soft outline-none focus-visible:ring-2 focus-visible:ring-ring data-disabled:pointer-events-none data-disabled:opacity-50 **:data-[slot=accordion-trigger-icon]:ms-auto **:data-[slot=accordion-trigger-icon]:size-4 **:data-[slot=accordion-trigger-icon]:text-muted-foreground';

export function Accordion<T extends string = string>({
  className,
  ...props
}: OptClass<ComponentProps<typeof P.Accordion<T>>>) {
  return (
    <P.Accordion<T> className={mergeClassName('flex w-full flex-col', className)} {...props} />
  );
}

export const AccordionItem = styled(P.AccordionItem, 'not-last:border-b');

export const AccordionTrigger = ({
  className,
  children,
  gap = 'default',
  padding = 'default',
  underline = true,
  ...props
}: OptClass<ComponentProps<typeof P.AccordionTrigger>> & {
  gap?: 'default' | 'sm' | undefined;
  padding?: 'default' | 'md' | undefined;
  underline?: boolean | undefined;
}) => {
  const icon = (
    <ChevronDownIcon
      data-slot="accordion-trigger-icon"
      className="pointer-events-none shrink-0 transition-transform duration-150 ease-out-soft group-data-open/accordion-trigger:rotate-180"
    />
  );
  return (
    <P.AccordionHeader className="flex">
      <P.AccordionTrigger
        className={mergeClassName(
          cn(
            triggerCls,
            gap === 'sm' && 'gap-2',
            padding === 'default' ? 'py-2.5' : 'py-3',
            underline ? 'hover:underline' : 'hover:no-underline',
          ),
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
      </P.AccordionTrigger>
    </P.AccordionHeader>
  );
};

export const AccordionContent = ({
  className,
  children,
  ...props
}: OptClass<ComponentProps<typeof P.AccordionPanel>>) => (
  <P.AccordionPanel
    className="h-(--accordion-panel-height) overflow-hidden text-sm transition-[height] duration-150 ease-out-soft data-starting-style:h-0 data-ending-style:h-0"
    {...props}
  >
    {(s) => (
      <div
        className={cn(
          'pt-0 pb-2.5 [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground [&_p:not(:last-child)]:mb-4',
          typeof className === 'function' ? className(s) : className,
        )}
      >
        {typeof children === 'function' ? children(s) : children}
      </div>
    )}
  </P.AccordionPanel>
);
