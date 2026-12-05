import * as P from '@ui-sdk/react/scroll-area';

import { styled } from '@/components/ui/part-class';

export const ScrollArea = styled(P.ScrollArea, 'relative min-w-0 overflow-hidden');
export const ScrollAreaViewport = styled(
  P.ScrollAreaViewport,
  'size-full min-w-0 rounded-[inherit] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
);
export const ScrollAreaScrollbar = styled(
  P.ScrollAreaScrollbar,
  'flex touch-none p-0.5 opacity-0 transition-opacity duration-150 ease-out-soft select-none data-[orientation=vertical]:w-2.5 data-[orientation=vertical]:flex-col data-[orientation=horizontal]:h-2.5 data-visible:opacity-100 motion-reduce:transition-none',
);
export const ScrollAreaThumb = styled(
  P.ScrollAreaThumb,
  'relative rounded-pill bg-scrollbar-thumb transition-colors duration-150 hover:bg-scrollbar-thumb-hover data-dragging:bg-scrollbar-thumb-hover data-[orientation=vertical]:w-full data-[orientation=horizontal]:h-full motion-reduce:transition-none',
);
