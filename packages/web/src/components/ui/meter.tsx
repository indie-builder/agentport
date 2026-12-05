import * as P from '@ui-sdk/react/meter';
import { styled, vstyled } from '@/components/ui/part-class';

const TONE = {
  default: 'bg-fg',
  primary: 'bg-primary',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  muted: 'bg-subtle',
} as const;

export const Meter = styled(
  P.Meter,
  'grid w-full min-w-0 grid-cols-[1fr_auto] items-center gap-1.5',
);
export const MeterTrack = styled(
  P.MeterTrack,
  'relative col-span-full h-1.5 w-full overflow-hidden rounded-pill bg-sunken',
);
export const MeterIndicator = vstyled(
  P.MeterIndicator,
  'h-full rounded-pill transition-[width] duration-150',
  { tone: TONE },
  { data: ['tone'] },
);
