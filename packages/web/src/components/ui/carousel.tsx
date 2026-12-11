'use client';

import * as P from '@ui-sdk/react/carousel';
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import type { ComponentProps, ElementType, ReactNode } from 'react';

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

const navPart = <C extends ElementType>(Comp: C, start: boolean, icon: ReactNode, sr: string) => {
  const Tag = Comp as ElementType;
  return ({
    className,
    children,
    position = 'overlay',
    ...props
  }: ComponentProps<C> & { position?: 'overlay' | 'inline' | undefined }) => (
    <Tag
      className={mergeClassName(
        cn(
          buttonVariants({ variant: 'outline', size: 'icon-sm' }),
          'touch-manipulation rounded-icon',
          position === 'overlay'
            ? start
              ? 'absolute inset-y-0 -start-12 my-auto'
              : 'absolute inset-y-0 -end-12 my-auto'
            : 'static inset-auto translate-y-0',
        ),
        className as string | ((s: never) => string | undefined) | undefined,
      )}
      {...props}
    >
      {children ?? (
        <>
          {icon}
          <span className="sr-only">{sr}</span>
        </>
      )}
    </Tag>
  );
};

export const CarouselPrevious = navPart(
  P.CarouselPrevious,
  true,
  <ChevronLeftIcon aria-hidden="true" className="rtl:rotate-180" />,
  '上一张',
);
export const CarouselNext = navPart(
  P.CarouselNext,
  false,
  <ChevronRightIcon aria-hidden="true" className="rtl:rotate-180" />,
  '下一张',
);
