import * as P from '@ui-sdk/react/timeline';
import { styled, vstyled } from '@/components/ui/part-class';

export type { TimelineStatus } from '@ui-sdk/react/timeline';

const SZ = { default: 'text-sm', base: 'text-base', xs: 'text-2xs' } as const;

export const Timeline = vstyled(
  P.Timeline,
  'group/timeline flex w-full min-w-0 flex-col data-[orientation=horizontal]:flex-row data-[orientation=horizontal]:items-start',
  { density: { default: '', compact: 'gap-1' } },
);
export const TimelineItem = vstyled(
  P.TimelineItem,
  'group/timeline-item relative grid grid-cols-[1.5rem_minmax(0,1fr)] items-start rounded-icon outline-none focus-visible:ring-2 focus-visible:ring-ring data-[orientation=vertical]:[&>:not([data-slot=timeline-marker]):not([data-slot=timeline-connector])]:col-start-2 data-[orientation=horizontal]:grid-cols-[auto_1fr] data-[orientation=horizontal]:pb-0 data-[orientation=horizontal]:pe-6 data-[orientation=horizontal]:last:pe-0 data-[orientation=horizontal]:data-last:pe-0 data-[orientation=horizontal]:[&>:not([data-slot=timeline-marker]):not([data-slot=timeline-connector])]:col-start-1 data-[orientation=horizontal]:[&>:not([data-slot=timeline-marker]):not([data-slot=timeline-connector])]:col-span-full data-[orientation=horizontal]:[&>:not([data-slot=timeline-marker]):not([data-slot=timeline-connector])]:row-start-2',
  {
    density: {
      default: 'gap-x-2.5 gap-y-1 pb-4 last:pb-0 data-last:pb-0',
      compact: 'gap-x-2.5 gap-y-1 pb-2.5 last:pb-0 data-last:pb-0',
      flush: 'gap-x-1.5 pb-0',
    },
    size: { default: '', base: 'text-base', xs: 'text-2xs' },
  },
);
export const TimelineMarker = vstyled(
  P.TimelineMarker,
  'relative z-10 col-start-1 row-start-1 flex size-6 shrink-0 items-center justify-center rounded-pill font-mono text-xs tabular-nums text-muted-foreground empty:before:block empty:before:size-2 empty:before:rounded-pill',
  {
    variant: {
      default:
        'not-empty:bg-chip not-empty:data-complete:bg-success-soft not-empty:data-complete:text-success not-empty:data-current:bg-selected not-empty:data-current:font-medium not-empty:data-current:text-fg',
      bare: 'not-empty:bg-transparent not-empty:data-complete:bg-transparent not-empty:data-current:bg-transparent',
    },
    tone: {
      default:
        'empty:before:bg-line-strong data-complete:empty:before:bg-success data-current:empty:before:bg-fg',
      danger: 'empty:before:bg-danger',
    },
  },
);
export const TimelineConnector = styled(
  P.TimelineConnector,
  'pointer-events-none absolute bg-line group-last/timeline-item:hidden group-data-last/timeline-item:hidden data-[orientation=vertical]:top-6 data-[orientation=vertical]:bottom-0 data-[orientation=vertical]:start-[calc(0.75rem-0.5px)] data-[orientation=vertical]:w-px data-[orientation=horizontal]:top-[calc(0.75rem-0.5px)] data-[orientation=horizontal]:start-6 data-[orientation=horizontal]:end-0 data-[orientation=horizontal]:h-px data-complete:bg-success/40',
);
export const TimelineTime = styled(P.TimelineTime, 'text-xs tabular-nums text-muted-foreground');
export const TimelineTitle = vstyled(P.TimelineTitle, 'min-w-0 break-words', {
  size: SZ,
  weight: { default: 'font-medium', normal: 'font-normal' },
  tone: { default: 'text-fg', muted: 'text-muted-foreground' },
});
export const TimelineDescription = vstyled(P.TimelineDescription, 'min-w-0 break-words', {
  size: SZ,
  tone: { default: 'text-muted-foreground', danger: 'text-danger' },
});
