import { type VirtualItem, Virtualizer, type VirtualizerOptions } from '@tanstack/react-virtual';
import { useCallback, useLayoutEffect, useReducer, useState } from 'react';
import { flushSync } from 'react-dom';

export const VIRTUALIZE_THRESHOLD = 30;
export const ROW_ESTIMATE_PX = 56;
const SCROLL_OVERFLOW_RE = /^(?:auto|scroll|overlay)$/;
const EMPTY_VIRTUAL_ITEMS: VirtualItem[] = [];

export function findScrollParent(el: Element | null): HTMLElement | null {
  let cur = el?.closest('[data-slot="table-container"]')?.parentElement ?? el?.parentElement ?? null;
  while (cur && cur !== document.documentElement && cur !== document.body) {
    if (SCROLL_OVERFLOW_RE.test(getComputedStyle(cur).overflowY)) return cur;
    cur = cur.parentElement;
  }
  return null;
}

export function useRowVirtualizer<TScroll extends Element | Window>(options: {
  count: number;
  getScrollElement: () => TScroll | null;
  estimateSize: () => number;
  getItemKey: (index: number) => string;
  measureElement: (el: Element) => number;
  scrollMargin: number;
  gap?: number;
  overscan?: number;
  enabled: boolean;
  observeElementRect: VirtualizerOptions<TScroll, Element>['observeElementRect'];
  observeElementOffset: VirtualizerOptions<TScroll, Element>['observeElementOffset'];
  scrollToFn: VirtualizerOptions<TScroll, Element>['scrollToFn'];
  initialOffset?: () => number;
}) {
  const { initialOffset, gap = 0, overscan = 8, ...restOptions } = options;
  const [, rerender] = useReducer((x: number) => x + 1, 0);
  const [virt] = useState(() => {
    let measuring = false;
    const onChange = (_inst: Virtualizer<TScroll, Element>, sync: boolean) => {
      if (sync && !measuring) flushSync(rerender);
      else rerender();
    };
    const instance = new Virtualizer({
      ...restOptions,
      ...(initialOffset ? { initialOffset } : {}),
      initialRect: { width: 1000, height: 800 },
      gap,
      overscan,
      onChange,
    });
    const origMeasure = instance.measureElement;
    instance.measureElement = (node) => {
      measuring = true;
      try {
        origMeasure(node);
      } finally {
        measuring = false;
      }
    };
    return { instance, onChange };
  });

  const resolved: VirtualizerOptions<TScroll, Element> = {
    ...restOptions,
    ...(initialOffset ? { initialOffset } : {}),
    initialRect: { width: 1000, height: 800 },
    gap,
    overscan,
    onChange: virt.onChange,
  };
  virt.instance.setOptions(resolved);
  useLayoutEffect(() => virt.instance._didMount(), [virt]);
  useLayoutEffect(() => virt.instance._willUpdate());

  return {
    virtualItems: options.enabled ? virt.instance.getVirtualItems() : EMPTY_VIRTUAL_ITEMS,
    totalSize: options.enabled ? virt.instance.getTotalSize() : 0,
    scrollMargin: virt.instance.options.scrollMargin,
    measureElement: virt.instance.measureElement,
    measure: useCallback(() => virt.instance.measure(), [virt]),
    scrollToIndex: useCallback(
      (index: number, opts?: { align?: 'start' | 'end' | 'center' | 'auto' }) =>
        virt.instance.scrollToIndex(index, opts),
      [virt],
    ),
  };
}
