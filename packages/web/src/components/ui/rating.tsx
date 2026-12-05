import {
  RatingItem as RatingItemPrimitive,
  type RatingItemState,
  Rating as RatingPrimitive,
} from '@ui-sdk/react/rating';
import { Star } from 'lucide-react';
import type { ComponentProps } from 'react';
import { mergeClassName, type OptClass } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

function Rating({
  className,
  value,
  gap = 'default',
  children,
  ...props
}: Omit<OptClass<ComponentProps<typeof RatingPrimitive>>, 'value'> & {
  value?: number | null | undefined;
  gap?: 'default' | 'xs' | undefined;
}) {
  return (
    <RatingPrimitive
      {...(value === undefined ? {} : { value })}
      className={mergeClassName(
        cn(
          'inline-flex items-center data-disabled:pointer-events-none data-disabled:opacity-35',
          gap === 'xs' ? 'gap-0.5' : 'gap-1',
        ),
        className,
      )}
      {...props}
    >
      {children ?? <RatingItem />}
    </RatingPrimitive>
  );
}

function RatingItem({
  className,
  children,
  ...props
}: OptClass<ComponentProps<typeof RatingItemPrimitive>>) {
  return (
    <RatingItemPrimitive
      className={mergeClassName(
        "relative inline-flex size-7 shrink-0 items-center justify-center rounded-icon text-subtle transition-colors not-data-readonly:not-data-disabled:hover:bg-hover data-filled:text-fg data-highlighted:text-fg [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 [&_[data-slot=rating-radio]]:absolute [&_[data-slot=rating-radio]]:inset-0 [&_[data-slot=rating-radio]]:cursor-pointer [&_[data-slot=rating-radio]]:rounded-icon [&_[data-slot=rating-radio]]:outline-none [&_[data-slot=rating-radio]]:focus-visible:ring-2 [&_[data-slot=rating-radio]]:focus-visible:ring-ring [&_[data-slot=rating-radio]]:in-data-disabled:cursor-default [&_[data-slot=rating-radio]]:in-data-readonly:cursor-default",
        className,
      )}
      {...props}
    >
      {children ??
        ((s: RatingItemState) => (
          <Star
            aria-hidden="true"
            className={cn(s.fill >= 1 ? 'fill-current text-fg' : 'text-subtle')}
          />
        ))}
    </RatingItemPrimitive>
  );
}

export { Rating, RatingItem };
