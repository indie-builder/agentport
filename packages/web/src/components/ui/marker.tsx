import { renderElement } from '@ui-sdk/react/primitive';
import { type ElementPartProps, mergeClassName, renderPart } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

const VAR = {
  default: '',
  separator:
    'before:me-1 before:h-px before:min-w-0 before:flex-1 before:bg-border after:ms-1 after:h-px after:min-w-0 after:flex-1 after:bg-border',
  border: 'border-b border-border pb-2',
} as const;
const TONE = {
  default: 'text-muted-foreground',
  primary: 'text-fg',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-danger',
  muted: 'text-muted-foreground',
} as const;

export const Marker = ({
  className,
  variant = 'default',
  tone = 'default',
  render,
  ...props
}: ElementPartProps<
  'div',
  { slot: 'marker'; variant: keyof typeof VAR; tone: keyof typeof TONE }
> & {
  variant?: keyof typeof VAR | null | undefined;
  tone?: keyof typeof TONE | null | undefined;
}) => {
  const v = variant ?? 'default';
  const t = tone ?? 'default';
  return renderElement(
    'div',
    {
      'data-slot': 'marker',
      'data-variant': v,
      'data-tone': t,
      ...props,
      className: mergeClassName(
        cn(
          "group/marker relative flex min-h-4 w-full items-center gap-2 text-start text-sm [&_svg:not([class*='size-'])]:size-4 [a]:underline [a]:underline-offset-3 [a]:hover:text-foreground",
          VAR[v],
          TONE[t],
        ),
        className,
      ),
    },
    render,
    { slot: 'marker', variant: v, tone: t },
  );
};

export const MarkerIcon = ({
  className,
  render,
  ...props
}: ElementPartProps<'span', { slot: 'marker-icon' }>) =>
  renderElement(
    'span',
    {
      'data-slot': 'marker-icon',
      'aria-hidden': true,
      ...props,
      className: mergeClassName("size-4 shrink-0 [&_svg:not([class*='size-'])]:size-4", className),
    },
    render,
    { slot: 'marker-icon' },
  );

export const MarkerContent = renderPart(
  'span',
  'marker-content',
  'min-w-0 wrap-break-word group-data-[variant=separator]/marker:flex-none group-data-[variant=separator]/marker:text-center *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground',
);
