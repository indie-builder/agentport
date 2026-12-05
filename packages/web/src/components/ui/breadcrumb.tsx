import { ChevronRightIcon } from 'lucide-react';
import type * as React from 'react';
import { styled, vstyled } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

export const Breadcrumb = styled('nav', '', {
  'aria-label': 'breadcrumb',
  'data-slot': 'breadcrumb',
});
export const BreadcrumbItem = styled('li', 'inline-flex items-center gap-1', {
  'data-slot': 'breadcrumb-item',
});
export const BreadcrumbList = vstyled(
  'ol',
  'flex flex-wrap items-center wrap-break-word text-muted-foreground',
  { size: { default: 'gap-1.5 text-sm', sm: 'gap-1 text-xs' } },
  { data: ['size'], props: { 'data-slot': 'breadcrumb-list' } },
);

export function BreadcrumbPage({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    // biome-ignore lint/a11y/useFocusableInteractive: Registry keeps the current page as a disabled link; it is not an action.
    // biome-ignore lint/a11y/useSemanticElements: Registry uses a span because the current page must not be clickable.
    <span
      data-slot="breadcrumb-page"
      role="link"
      aria-disabled="true"
      aria-current="page"
      className={cn('font-normal text-foreground', className)}
      {...props}
    />
  );
}

export const BreadcrumbSeparator = ({
  children,
  className,
  ...props
}: React.ComponentProps<'li'>) => (
  <li
    data-slot="breadcrumb-separator"
    role="presentation"
    aria-hidden="true"
    className={cn(className)}
    {...props}
  >
    {children ?? <ChevronRightIcon />}
  </li>
);
