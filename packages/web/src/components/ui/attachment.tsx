import { renderElement } from '@ui-sdk/react/primitive';
import type * as React from 'react';
import { Button } from '@/components/ui/button';
import { type ElementPartProps, mergeClassName, renderPart } from '@/components/ui/part-class';
import {
  ScrollArea,
  ScrollAreaScrollbar,
  ScrollAreaThumb,
  ScrollAreaViewport,
} from '@/components/ui/scroll-area';
import { cn } from '@/lib/cn';

const ATT_SIZE = {
  default:
    'gap-2 text-sm has-data-[slot=attachment-content]:px-2.5 has-data-[slot=attachment-content]:py-2 has-data-[slot=attachment-media]:p-2',
  sm: 'gap-2.5 text-xs has-data-[slot=attachment-content]:px-2 has-data-[slot=attachment-content]:py-1.5 has-data-[slot=attachment-media]:p-1.5',
  xs: 'gap-1.5 rounded-lg text-xs has-data-[slot=attachment-content]:px-1.5 has-data-[slot=attachment-content]:py-1 has-data-[slot=attachment-media]:p-1',
} as const;
const ATT_ORI = {
  horizontal: 'min-w-40 items-center',
  vertical: 'w-24 flex-col has-data-[slot=attachment-content]:w-30',
} as const;
type AttStatus = 'idle' | 'uploading' | 'processing' | 'error' | 'done';

export function Attachment({
  className,
  state = 'done',
  size = 'default',
  orientation = 'horizontal',
  render,
  ...props
}: ElementPartProps<
  'div',
  {
    slot: 'attachment';
    state: AttStatus;
    size: keyof typeof ATT_SIZE;
    orientation: keyof typeof ATT_ORI;
  }
> & {
  state?: AttStatus;
  size?: keyof typeof ATT_SIZE | null | undefined;
  orientation?: keyof typeof ATT_ORI | null | undefined;
}) {
  const s = size ?? 'default';
  const o = orientation ?? 'horizontal';
  return renderElement(
    'div',
    {
      'data-slot': 'attachment',
      'data-state': state,
      'data-size': s,
      'data-orientation': o,
      ...props,
      className: mergeClassName(
        cn(
          'group/attachment relative flex w-fit max-w-full min-w-0 shrink-0 flex-wrap rounded-xl border bg-card text-card-foreground transition-colors focus-within:ring-1 focus-within:ring-ring/50 has-[>a,>button]:hover:bg-muted/50 data-[state=error]:border-destructive/30 data-[state=idle]:border-dashed',
          ATT_SIZE[s],
          ATT_ORI[o],
        ),
        className,
      ),
    },
    render,
    { slot: 'attachment', state, size: s, orientation: o },
  );
}

export function AttachmentMedia({
  className,
  variant = 'icon',
  render,
  ...props
}: ElementPartProps<'div', { slot: 'attachment-media'; variant: 'icon' | 'image' }> & {
  variant?: 'icon' | 'image' | null | undefined;
}) {
  const v = variant ?? 'icon';
  return renderElement(
    'div',
    {
      'data-slot': 'attachment-media',
      'data-variant': v,
      ...props,
      className: mergeClassName(
        cn(
          "relative flex aspect-square w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-foreground group-data-[orientation=vertical]/attachment:w-full group-data-[size=sm]/attachment:w-8 group-data-[size=xs]/attachment:w-7 group-data-[size=xs]/attachment:rounded-md group-data-[state=error]/attachment:bg-destructive/10 group-data-[state=error]/attachment:text-destructive group-data-[orientation=vertical]/attachment:*:data-[slot=spinner]:size-6! [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 group-data-[orientation=vertical]/attachment:[&_svg:not([class*='size-'])]:size-6 group-data-[size=xs]/attachment:[&_svg:not([class*='size-'])]:size-3.5",
          v === 'image' &&
            'opacity-60 group-data-[state=done]/attachment:opacity-100 group-data-[state=idle]/attachment:opacity-100 *:[img]:aspect-square *:[img]:w-full *:[img]:object-cover',
        ),
        className,
      ),
    },
    render,
    { slot: 'attachment-media', variant: v },
  );
}

export const AttachmentContent = renderPart(
  'div',
  'attachment-content',
  'max-w-full min-w-0 flex-1 leading-tight group-data-[orientation=vertical]/attachment:px-1',
);
export const AttachmentTitle = renderPart(
  'span',
  'attachment-title',
  'block max-w-full min-w-0 truncate font-medium group-data-[state=processing]/attachment:shimmer group-data-[state=uploading]/attachment:shimmer',
);
export const AttachmentDescription = renderPart(
  'span',
  'attachment-description',
  'mt-0.5 block max-w-full min-w-0 truncate text-xs text-muted-foreground group-data-[state=error]/attachment:text-destructive/80',
);
export const AttachmentActions = renderPart(
  'div',
  'attachment-actions',
  'relative z-20 flex shrink-0 items-center group-data-[orientation=vertical]/attachment:absolute group-data-[orientation=vertical]/attachment:top-3 group-data-[orientation=vertical]/attachment:end-3 group-data-[orientation=vertical]/attachment:gap-1',
);
export const AttachmentAction = ({
  variant,
  size = 'icon-xs',
  ...props
}: React.ComponentProps<typeof Button>) => (
  <Button variant={variant ?? 'ghost'} size={size} {...props} />
);

export const AttachmentTrigger = ({
  className,
  render,
  type,
  ...props
}: ElementPartProps<'button', { slot: 'attachment-trigger' }>) =>
  renderElement(
    'button',
    {
      'data-slot': 'attachment-trigger',
      ...props,
      type: render ? type : (type ?? 'button'),
      className: mergeClassName('absolute inset-0 z-10 outline-none', className),
    },
    render,
    { slot: 'attachment-trigger' },
  );

export const AttachmentGroup = ({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof ScrollAreaViewport>, 'className'> & {
  className?: string | undefined;
}) => (
  <ScrollArea className={cn('w-full min-w-0', className)}>
    <ScrollAreaViewport
      className="flex snap-x snap-mandatory scroll-px-1 gap-3 overscroll-x-contain py-1 *:data-[slot=attachment]:flex-none *:data-[slot=attachment]:snap-start [--fade-start:0px] [--fade-end:0px] not-data-at-x-start:[--fade-start:12px] not-data-at-x-end:[--fade-end:12px] [mask-image:linear-gradient(to_right,transparent,black_var(--fade-start),black_calc(100%-var(--fade-end)),transparent)] rtl:[mask-image:linear-gradient(to_left,transparent,black_var(--fade-start),black_calc(100%-var(--fade-end)),transparent)]"
      {...props}
    >
      {children}
    </ScrollAreaViewport>
    <ScrollAreaScrollbar orientation="horizontal">
      <ScrollAreaThumb />
    </ScrollAreaScrollbar>
  </ScrollArea>
);
