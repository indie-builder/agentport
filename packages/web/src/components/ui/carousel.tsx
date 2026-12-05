'use client';

import * as P from '@ui-sdk/react/carousel';
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import type { ComponentProps } from 'react';

import { buttonVariants } from '@/components/ui/button';
import { mergeClassName, styled, vstyled } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

export const Carousel = styled(P.Carousel, 'relative');
export const CarouselViewport = styled(
  P.CarouselViewport,
  'scrollbar-none outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-2',
);
export const CarouselItem = styled(P.CarouselItem, 'min-w-0 shrink-0 grow-0 basis-full');
export const CarouselContent = vstyled(P.CarouselContent, '', {
  padding: { default: '', y: 'py-2' },
  gap: { default: '', variable: 'gap-(--carousel-gap)' },
});

const navCls = (pos: 'overlay' | 'inline', start: boolean) =>
  cn(
    buttonVariants({ variant: 'outline', size: 'icon-sm' }),
    'touch-manipulation rounded-icon',
    pos === 'overlay'
      ? start
        ? 'absolute inset-y-0 -start-12 my-auto'
        : 'absolute inset-y-0 -end-12 my-auto'
      : 'static inset-auto translate-y-0',
  );

export const CarouselPrevious = ({
  className,
  children,
  position = 'overlay',
  ...props
}: ComponentProps<typeof P.CarouselPrevious> & { position?: 'overlay' | 'inline' | undefined }) => (
  <P.CarouselPrevious className={mergeClassName(navCls(position, true), className)} {...props}>
    {children ?? (
      <>
        <ChevronLeftIcon aria-hidden="true" className="rtl:rotate-180" />
        <span className="sr-only">上一张</span>
      </>
    )}
  </P.CarouselPrevious>
);
export const CarouselNext = ({
  className,
  children,
  position = 'overlay',
  ...props
}: ComponentProps<typeof P.CarouselNext> & { position?: 'overlay' | 'inline' | undefined }) => (
  <P.CarouselNext className={mergeClassName(navCls(position, false), className)} {...props}>
    {children ?? (
      <>
        <ChevronRightIcon aria-hidden="true" className="rtl:rotate-180" />
        <span className="sr-only">下一张</span>
      </>
    )}
  </P.CarouselNext>
);
