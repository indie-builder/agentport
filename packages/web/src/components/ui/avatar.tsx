import * as P from '@ui-sdk/react/avatar';

import { styled, vstyled } from '@/components/ui/part-class';

export const Avatar = vstyled(
  P.Avatar,
  'group/avatar relative inline-flex size-8 shrink-0 items-center justify-center overflow-hidden text-xs font-medium text-muted-foreground select-none',
  {
    variant: {
      default: 'rounded-full bg-muted',
      badge: 'rounded-badge-avatar bg-badge-accent-soft',
    },
    bordered: 'ring-1 ring-line',
  },
  { data: ['variant'] },
);
export const AvatarImage = styled(P.AvatarImage, 'size-full object-cover');
export const AvatarFallback = styled(
  P.AvatarFallback,
  'flex size-full items-center justify-center rounded-[inherit] bg-muted text-muted-foreground group-data-[variant=badge]/avatar:bg-badge-accent-soft',
);
