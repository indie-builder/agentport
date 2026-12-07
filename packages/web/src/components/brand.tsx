import type { MouseEvent } from 'react';

import { cn } from '../lib/cn.js';

export const BrandMark = ({ className }: { className?: string }) => (
  <img
    src="/brand/pace-mark.svg"
    alt=""
    aria-hidden="true"
    width={32}
    height={32}
    className={cn('size-8 shrink-0 object-contain', className)}
  />
);

export const Brand = ({ className }: { className?: string }) => (
  <span className={cn('relative block aspect-square h-12 max-w-full shrink-0 self-start', className)}>
    <img
      src="/brand/pace-wordmark.webp"
      alt="PACE"
      width={512}
      height={512}
      className="absolute inset-0 size-full object-contain"
    />
    <img
      src="/brand/pace-wordmark.webp"
      alt=""
      aria-hidden="true"
      data-brand-incoming="true"
      className="absolute inset-0 size-full object-contain opacity-0"
    />
  </span>
);

const LOGOS = ['welcome', 'working', 'success', 'search', 'empty', 'error'].map(
  (n) => `/brand/scenarios/pace-${n}.webp`,
);
const busy = new WeakSet<HTMLImageElement>();

export async function animateBrand(event: MouseEvent<HTMLElement>) {
  event.preventDefault();
  const img = event.currentTarget.querySelector('img');
  const inc = event.currentTarget.querySelector<HTMLImageElement>('[data-brand-incoming]');
  if (!img || !inc || busy.has(img)) return;
  const nextSrc = LOGOS[(LOGOS.indexOf(img.getAttribute('src') ?? '') + 1) % LOGOS.length];
  if (!nextSrc) return;
  busy.add(img);
  const loader = new Image();
  try {
    loader.src = nextSrc;
    await loader.decode();
    if (!img.isConnected) return;
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      inc.setAttribute('src', nextSrc);
      const d = (img.clientWidth / 96) * 8;
      const opts: KeyframeAnimationOptions = {
        duration: 300,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'forwards',
      };
      const a1 = img.animate(
        [
          { transform: 'translateX(0px)', opacity: 1 },
          { transform: `translateX(${-d}px)`, opacity: 0 },
        ],
        opts,
      );
      const a2 = inc.animate(
        [
          { transform: `translateX(${d}px)`, opacity: 0 },
          { transform: 'translateX(0px)', opacity: 1 },
        ],
        opts,
      );
      try {
        await Promise.all([a1.finished, a2.finished]);
      } finally {
        a1.cancel();
        a2.cancel();
      }
    }
    img.setAttribute('src', nextSrc);
  } catch {
  } finally {
    inc.style.opacity = inc.style.transform = img.style.opacity = img.style.transform = '';
    busy.delete(img);
  }
}
