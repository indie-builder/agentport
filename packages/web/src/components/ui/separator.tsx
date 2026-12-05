'use client';

import { Separator as SeparatorPrimitive } from '@ui-sdk/react/separator';

import { styled } from '@/components/ui/part-class';

const Separator = styled(
  SeparatorPrimitive,
  'shrink-0 bg-border data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:w-px data-[orientation=vertical]:self-stretch',
  { orientation: 'horizontal' },
);

export { Separator };
