import { styled, vstyled } from '@/components/ui/part-class';

export const Card = vstyled(
  'div',
  'group/card flex flex-col overflow-hidden rounded-xl bg-card py-(--card-spacing) text-sm text-card-foreground [--card-spacing:--spacing(4)] has-data-[slot=card-footer]:pb-0 has-[>img:first-child]:pt-0 data-[size=sm]:[--card-spacing:--spacing(3)] data-[size=sm]:has-data-[slot=card-footer]:pb-0 *:[img:first-child]:rounded-t-xl *:[img:last-child]:rounded-b-xl cds-card-surface',
  {
    size: { default: '', sm: '' },
    hover: { static: '', shadow: '', lift: '' },
    gap: { default: 'gap-(--card-spacing)', sm: 'gap-3' },
    muted: 'opacity-70',
  },
  {
    defaults: { size: 'default', hover: 'shadow', gap: 'default' },
    data: ['size', 'hover'],
    props: { 'data-slot': 'card' },
  },
);
export const CardHeader = vstyled(
  'div',
  'group/card-header @container/card-header grid auto-rows-min items-center gap-1 rounded-t-xl px-(--card-spacing) has-data-[slot=card-action]:grid-cols-[1fr_auto] has-data-[slot=card-description]:grid-rows-[auto_auto] has-data-[slot=card-description]:items-start [.border-b]:pb-(--card-spacing)',
  { bordered: 'border-b pb-(--card-spacing)' },
  { props: { 'data-slot': 'card-header' } },
);
export const CardTitle = styled('div', 'text-base font-medium group-data-[size=sm]/card:text-sm', {
  'data-slot': 'card-title',
});
export const CardDescription = styled('div', 'text-sm text-muted-foreground', {
  'data-slot': 'card-description',
});
export const CardAction = styled(
  'div',
  'col-start-2 row-start-1 self-center justify-self-end group-has-data-[slot=card-description]/card-header:row-span-2 group-has-data-[slot=card-description]/card-header:self-start [&>:last-child[data-variant=ghost][data-size=default]]:-me-2.5 [&>:last-child[data-variant=ghost][data-size=sm]]:-me-2.5 [&>:last-child[data-variant=ghost][data-size=icon]]:-me-2 [&>:last-child[data-variant=ghost][data-size=icon-sm]]:-me-1.5 [&>:last-child[data-variant=ghost][data-size=icon-xs]]:-me-1.5',
  { 'data-slot': 'card-action' },
);
export const CardContent = styled('div', 'px-(--card-spacing)', { 'data-slot': 'card-content' });
export const CardFooter = styled(
  'div',
  'flex items-center rounded-b-xl border-t-[length:var(--hairline)] border-line p-(--card-spacing) [&>:last-child[data-variant=ghost][data-size=default]]:-me-2.5 [&>:last-child[data-variant=ghost][data-size=sm]]:-me-2.5 [&>:last-child[data-variant=link][data-size=default]]:-me-2.5 [&>:last-child[data-variant=link][data-size=sm]]:-me-2.5 [&>:last-child[data-variant=ghost][data-size=icon]]:-me-2 [&>:last-child[data-variant=ghost][data-size=icon-sm]]:-me-1.5 [&>:last-child[data-variant=ghost][data-size=icon-xs]]:-me-1.5',
  { 'data-slot': 'card-footer' },
);
