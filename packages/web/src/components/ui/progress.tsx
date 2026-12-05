import * as P from '@ui-sdk/react/progress';
import type { ComponentProps } from 'react';
import {
  defined,
  mergeClassName,
  type OptClass,
  styled,
  vstyled,
} from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

const GAP = { default: 'gap-1.5', md: 'gap-2', sm: 'gap-1', none: 'gap-0' } as const;
const TONE = {
  default: 'bg-fg',
  primary: 'bg-primary',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  muted: 'bg-subtle',
} as const;

export const Progress = ({
  className,
  value,
  gap = 'default',
  ...props
}: Omit<OptClass<ComponentProps<typeof P.Progress>>, 'value'> & {
  value?: number | null | undefined;
  gap?: keyof typeof GAP | undefined;
}) => (
  <P.Progress
    className={mergeClassName(
      cn('grid w-full min-w-0 grid-cols-[1fr_auto] items-center', GAP[gap]),
      className,
    )}
    {...defined({ value })}
    {...props}
  />
);
export const ProgressValue = styled(P.ProgressValue, 'text-xs tabular-nums text-muted-foreground');
export const ProgressTrack = styled(
  P.ProgressTrack,
  'relative col-span-full h-1.5 w-full overflow-hidden rounded-pill bg-sunken',
);
export const ProgressIndicator = vstyled(
  P.ProgressIndicator,
  'h-full rounded-pill transition-[width] duration-150 motion-reduce:transition-none data-indeterminate:w-full data-indeterminate:animate-pulse data-indeterminate:bg-subtle/40 motion-reduce:data-indeterminate:animate-none',
  { tone: TONE },
  { data: ['tone'] },
);
