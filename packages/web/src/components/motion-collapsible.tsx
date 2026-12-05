import type { CollapsiblePanelState } from '@ui-sdk/react/collapsible';
import type { ComponentProps } from 'react';
import { cn } from '../lib/cn.js';
import { CollapsibleContent as Base } from './ui/collapsible.js';

const ANIM =
  'h-(--collapsible-panel-height) overflow-hidden transition-[height,opacity] duration-150 ease-out-soft data-starting-style:h-0 data-starting-style:opacity-0 data-ending-style:h-0 data-ending-style:opacity-0';

export const CollapsibleContent = ({
  keepMounted,
  animated = false,
  className,
  ...props
}: ComponentProps<typeof Base> & { animated?: boolean }) => (
  <Base
    {...(keepMounted === undefined ? {} : { keepMounted, hiddenUntilFound: keepMounted })}
    {...(animated
      ? {
          className: (s: CollapsiblePanelState) =>
            cn(ANIM, typeof className === 'function' ? className(s) : className),
        }
      : className === undefined
        ? {}
        : { className })}
    {...props}
  />
);

export { Collapsible, CollapsibleTrigger } from './ui/collapsible.js';
