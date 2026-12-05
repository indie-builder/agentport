import { renderElement } from '@ui-sdk/react/primitive';
import { type ElementPartProps, mergeClassName } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

const VAR = {
  default:
    '*:data-[slot=bubble-content]:bg-primary *:data-[slot=bubble-content]:text-primary-foreground [&>[data-slot=bubble-content]:is(button,a):hover]:bg-primary/80',
  secondary:
    '*:data-[slot=bubble-content]:bg-secondary *:data-[slot=bubble-content]:text-secondary-foreground [&>[data-slot=bubble-content]:is(button,a):hover]:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)]',
  muted:
    '*:data-[slot=bubble-content]:bg-muted [&>[data-slot=bubble-content]:is(button,a):hover]:bg-[color-mix(in_oklch,var(--muted),var(--foreground)_5%)]',
  tinted:
    '*:data-[slot=bubble-content]:bg-[oklch(from_var(--primary)_0.93_calc(c*0.4)_h)] *:data-[slot=bubble-content]:text-foreground [&>[data-slot=bubble-content]:is(button,a):hover]:bg-[oklch(from_var(--primary)_0.88_calc(c*0.5)_h)]',
  outline:
    '*:data-[slot=bubble-content]:border-border *:data-[slot=bubble-content]:bg-background [&>[data-slot=bubble-content]:is(button,a):hover]:bg-muted [&>[data-slot=bubble-content]:is(button,a):hover]:text-foreground',
  ghost:
    'border-none *:data-[slot=bubble-content]:rounded-none *:data-[slot=bubble-content]:bg-transparent *:data-[slot=bubble-content]:p-0 [&>[data-slot=bubble-content]:is(button,a):hover]:bg-muted [&>[data-slot=bubble-content]:is(button,a):hover]:text-foreground',
  destructive:
    '*:data-[slot=bubble-content]:bg-destructive/10 *:data-[slot=bubble-content]:text-destructive [&>[data-slot=bubble-content]:is(button,a):hover]:bg-destructive/20',
} as const;

export const Bubble = ({
  variant = 'default',
  align = 'start',
  className,
  render,
  ...props
}: ElementPartProps<
  'div',
  { slot: 'bubble'; variant: keyof typeof VAR; align: 'start' | 'end' }
> & {
  variant?: keyof typeof VAR | null | undefined;
  align?: 'start' | 'end';
}) => {
  const v = variant ?? 'default';
  return renderElement(
    'div',
    {
      'data-slot': 'bubble',
      'data-variant': v,
      'data-align': align,
      ...props,
      className: mergeClassName(
        cn(
          'group/bubble relative flex w-fit max-w-[80%] min-w-0 flex-col gap-1 group-data-[align=end]/message:self-end data-[align=end]:self-end data-[variant=ghost]:max-w-full',
          VAR[v],
        ),
        className,
      ),
    },
    render,
    { slot: 'bubble', variant: v, align },
  );
};

export const BubbleContent = ({
  className,
  size = 'default',
  render,
  ...props
}: ElementPartProps<'div', { slot: 'bubble-content'; size: 'default' | 'lg' }> & {
  size?: 'default' | 'lg' | null | undefined;
}) => {
  const s = size ?? 'default';
  return renderElement(
    'div',
    {
      'data-slot': 'bubble-content',
      'data-size': s,
      ...props,
      className: mergeClassName(
        cn(
          'w-fit max-w-full min-w-0 overflow-hidden rounded-xl border border-transparent leading-relaxed wrap-break-word group-data-[align=end]/bubble:self-end [button]:text-start [button,a]:transition-colors [button,a]:outline-none [button,a]:focus-visible:border-ring [button,a]:focus-visible:ring-3 [button,a]:focus-visible:ring-ring/50',
          s === 'lg' ? 'px-4 py-3 text-base' : 'px-3 py-2 text-sm',
        ),
        className,
      ),
    },
    render,
    { slot: 'bubble-content', size: s },
  );
};
