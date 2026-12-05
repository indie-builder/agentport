'use client';

import {
  CollapsiblePanel,
  Collapsible as CollapsiblePrimitive,
  CollapsibleTrigger as CollapsibleTriggerPrimitive,
} from '@ui-sdk/react/collapsible';
import type { ComponentProps } from 'react';
import type { OptClass } from '@/components/ui/part-class';

const Collapsible = ({
  className,
  ...props
}: OptClass<ComponentProps<typeof CollapsiblePrimitive>>) => (
  <CollapsiblePrimitive {...(className === undefined ? {} : { className })} {...props} />
);
const CollapsibleTrigger = ({
  className,
  ...props
}: OptClass<ComponentProps<typeof CollapsibleTriggerPrimitive>>) => (
  <CollapsibleTriggerPrimitive {...(className === undefined ? {} : { className })} {...props} />
);
const CollapsibleContent = ({
  className,
  ...props
}: OptClass<ComponentProps<typeof CollapsiblePanel>>) => (
  <CollapsiblePanel {...(className === undefined ? {} : { className })} {...props} />
);

export { Collapsible, CollapsibleContent, CollapsibleTrigger };
