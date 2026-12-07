import { renderElement } from '@ui-sdk/react/primitive';

import { type ElementPartProps, mergeClassName } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

const BASE =
  'group/badge inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden border border-transparent py-0.5 text-xs font-medium whitespace-nowrap transition-colors duration-150 ease-out-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring has-data-[icon=inline-end]:pe-1.5 has-data-[icon=inline-start]:ps-1.5 aria-invalid:border-destructive [&>svg]:pointer-events-none [&>svg]:size-3!';

const VARIANTS = {
  default: 'bg-muted text-fg focus-visible:ring-offset-2 focus-visible:ring-offset-background [a]:hover:bg-hover',
  secondary: 'bg-secondary text-secondary-foreground [a]:hover:bg-secondary/80',
  destructive: 'bg-destructive/10 text-destructive [a]:hover:bg-destructive/20',
  outline: 'border-border text-foreground [a]:hover:bg-hover [a]:hover:text-muted-foreground',
  ghost: 'hover:bg-hover hover:text-muted-foreground',
  link: 'text-link underline-offset-4 hover:underline',
  neutral: 'border-line bg-sunken text-fg',
  success: 'border-line bg-success-soft text-success',
  warn: 'border-line bg-warning-soft text-warning',
  brand: 'border-line bg-selected text-fg',
  danger: 'border-line bg-danger-soft text-danger',
  subtle: 'border-line-strong bg-transparent text-muted-foreground',
  mono: 'border-code-line bg-code font-mono text-muted-foreground',
} as const;

const SIZES = {
  default: 'rounded-4xl px-2',
  tag: 'rounded-tag px-1.5',
} as const;

type BadgeVariant = keyof typeof VARIANTS;
type BadgeSize = keyof typeof SIZES;

const badgeVariants = (props?: { variant?: BadgeVariant | undefined; size?: BadgeSize | undefined }) =>
  cn(BASE, VARIANTS[props?.variant ?? 'default'], SIZES[props?.size ?? 'default']);

function Badge({
  className,
  variant = 'default',
  size = 'default',
  render,
  ...props
}: ElementPartProps<
  'span',
  {
    slot: 'badge';
    variant: BadgeVariant;
    size: BadgeSize;
  }
> & {
  variant?: BadgeVariant | undefined;
  size?: BadgeSize | undefined;
}) {
  return renderElement(
    'span',
    {
      'data-slot': 'badge',
      'data-variant': variant,
      'data-size': size,
      ...props,
      className: mergeClassName(badgeVariants({ variant, size }), className),
    },
    render,
    { slot: 'badge', variant, size },
  );
}

export { Badge };
