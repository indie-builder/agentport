import {
  MessageScroller as P,
  useMessageScroller as useMessageScrollerPrimitive,
  useMessageScrollerVisibility,
} from '@shadcn/react/message-scroller';
import { ArrowDownIcon } from 'lucide-react';
import type * as React from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';

import { Button } from '@/components/ui/button';
import { styled } from '@/components/ui/part-class';

import { cn } from '../../lib/cn.js';

const MessageScrollerProvider = P.Provider;
const MessageScroller = styled(
  P.Root,
  'group/message-scroller relative flex size-full min-h-0 flex-col overflow-hidden',
  {
    'data-slot': 'message-scroller',
  },
);
const MessageScrollerItem = styled(P.Item, 'min-w-0 shrink-0', {
  'data-slot': 'message-scroller-item',
  scrollAnchor: false,
});

function useMessageScroller() {
  const scroller = useMessageScrollerPrimitive();
  const frameRef = useRef<number | null>(null);
  const pendingRef = useRef<Parameters<typeof scroller.scrollToEnd>[0] | undefined>(undefined);
  const cancel = useCallback(() => {
    if (frameRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    pendingRef.current = undefined;
  }, []);
  useEffect(() => cancel, [cancel]);
  const scrollToEnd = useCallback(
    (options?: Parameters<typeof scroller.scrollToEnd>[0]) => {
      if (typeof requestAnimationFrame !== 'function') return scroller.scrollToEnd(options);
      pendingRef.current = options;
      if (frameRef.current !== null) return true;
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        const next = pendingRef.current;
        pendingRef.current = undefined;
        scroller.scrollToEnd(next);
      });
      return true;
    },
    [scroller],
  );
  return useMemo(() => ({ ...scroller, scrollToEnd }), [scroller, scrollToEnd]);
}

function MessageScrollerViewport({ className, onScroll, ref, ...props }: React.ComponentProps<typeof P.Viewport>) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<number | null>(null);
  const fadeRef = useRef({ top: '', bottom: '' });
  const onScrollRef = useRef(onScroll);
  useLayoutEffect(() => {
    onScrollRef.current = onScroll;
  }, [onScroll]);

  const setViewportRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (viewportRef.current !== node) {
        viewportRef.current = node;
        fadeRef.current = { top: '', bottom: '' };
      }
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );
  const syncFade = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const top = el.scrollTop <= 2 ? '0px' : '28px';
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 2 ? '0px' : '28px';
    if (fadeRef.current.top !== top) el.style.setProperty('--fade-top', (fadeRef.current.top = top));
    if (fadeRef.current.bottom !== bottom) el.style.setProperty('--fade-bottom', (fadeRef.current.bottom = bottom));
  }, []);
  const scheduleFadeSync = useCallback(() => {
    if (typeof requestAnimationFrame !== 'function') return syncFade();
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      syncFade();
    });
  }, [syncFade]);
  const handleScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      onScrollRef.current?.(event);
      scheduleFadeSync();
    },
    [scheduleFadeSync],
  );
  useLayoutEffect(() => {
    syncFade();
    const el = viewportRef.current;
    const ro = el && typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleFadeSync) : null;
    if (el && ro) ro.observe(el);
    return () => {
      ro?.disconnect();
      if (frameRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, [syncFade, scheduleFadeSync]);
  return (
    <P.Viewport
      data-slot="message-scroller-viewport"
      ref={setViewportRef}
      onScroll={handleScroll}
      className={cn(
        'size-full min-h-0 min-w-0 cds-scroll-fade-y scrollbar-thin scrollbar-gutter-stable overflow-y-auto overscroll-contain contain-content data-autoscrolling:scrollbar-thumb-transparent data-autoscrolling:scrollbar-track-transparent data-pending-scroll:invisible',
        className,
      )}
      {...props}
    />
  );
}

const GAP = { default: 'gap-6', sm: 'gap-4' } as const;
const PAD = { none: '', x: 'px-6', xy: 'px-6 py-4' } as const;

const MessageScrollerContent = ({
  className,
  gap = 'default',
  padding = 'none',
  ...props
}: React.ComponentProps<typeof P.Content> & {
  gap?: keyof typeof GAP | undefined;
  padding?: keyof typeof PAD | undefined;
}) => (
  <P.Content
    data-slot="message-scroller-content"
    className={cn('flex h-max min-h-full flex-col', GAP[gap], PAD[padding], className)}
    {...props}
  />
);

const MessageScrollerButton = ({
  direction = 'end',
  className,
  children,
  render,
  variant = 'secondary',
  size = 'icon-sm',
  ...props
}: React.ComponentProps<typeof P.Button> & Pick<React.ComponentProps<typeof Button>, 'variant' | 'size'>) => (
  <P.Button
    data-slot="message-scroller-button"
    data-direction={direction}
    data-variant={variant}
    data-size={size}
    direction={direction}
    className={cn(
      'absolute inset-s-1/2 -translate-x-1/2 border-border bg-background text-foreground hover:bg-hover hover:text-foreground motion-reduce:transition-none data-[active=false]:pointer-events-none data-[active=false]:opacity-0 data-[direction=end]:bottom-4 data-[direction=start]:top-4 rtl:translate-x-1/2 data-[direction=start]:[&_svg]:rotate-180',
      className,
    )}
    render={render ?? <Button variant={variant} size={size} />}
    {...props}
  >
    {children ?? (
      <>
        <ArrowDownIcon />
        <span className="sr-only">{direction === 'end' ? '滚动到底部' : '滚动到顶部'}</span>
      </>
    )}
  </P.Button>
);

export {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
  useMessageScrollerVisibility,
};
