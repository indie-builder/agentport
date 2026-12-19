import { type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from 'react';

type MarqueeRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

const INTERACTIVE_SELECTOR =
  'button, a, input, textarea, select, [role="checkbox"], [role="menuitem"], [data-no-marquee], [draggable="true"]';
const DRAG_THRESHOLD_PX = 6;

export function useMarqueeSelect({
  itemIds,
  selectedIds,
  onSelectIds,
  onToggle,
  enabled,
}: {
  itemIds: readonly string[];
  selectedIds: ReadonlySet<string>;
  onSelectIds: (ids: Iterable<string>) => void;
  onToggle: (id: string) => void;
  enabled: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const anchorIdRef = useRef<string | null>(null);
  const [rect, setRect] = useState<MarqueeRect | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const handleItemToggle = (id: string, shiftKey: boolean) => {
    if (shiftKey && anchorIdRef.current !== null) {
      const a = itemIds.indexOf(anchorIdRef.current);
      const b = itemIds.indexOf(id);
      if (a >= 0 && b >= 0) {
        const [start, end] = a <= b ? [a, b] : [b, a];
        const next = new Set(selectedIds);
        for (let i = start; i <= end; i += 1) {
          const targetId = itemIds[i];
          if (targetId !== undefined) next.add(targetId);
        }
        onSelectIds(next);
        return;
      }
    }
    anchorIdRef.current = id;
    onToggle(id);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!enabled || e.button !== 0) return;
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest(INTERACTIVE_SELECTOR)) return;
    const container = containerRef.current;
    if (!container) return;

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    const baseSelection = additive ? new Set(selectedIds) : new Set<string>();
    let active = false;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startClientX;
      const dy = ev.clientY - startClientY;
      if (!active && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      active = true;

      const x1 = Math.min(startClientX, ev.clientX);
      const y1 = Math.min(startClientY, ev.clientY);
      const x2 = Math.max(startClientX, ev.clientX);
      const y2 = Math.max(startClientY, ev.clientY);
      const box = container.getBoundingClientRect();

      setRect({
        left: x1 - box.left + container.scrollLeft,
        top: y1 - box.top + container.scrollTop,
        width: x2 - x1,
        height: y2 - y1,
      });

      const next = new Set(baseSelection);
      const nodes = container.querySelectorAll<HTMLElement>('[data-select-id]');
      for (const node of nodes) {
        const id = node.dataset.selectId;
        if (!id) continue;
        const r = node.getBoundingClientRect();
        const intersects = r.left < x2 && r.right > x1 && r.top < y2 && r.bottom > y1;
        if (intersects) next.add(id);
      }
      onSelectIds(next);
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      cleanupRef.current = null;
    };

    const finish = () => {
      cleanup();
      if (active) setRect(null);
    };

    cleanupRef.current?.();
    cleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  return {
    containerRef,
    rect,
    isDragging: rect !== null,
    onPointerDown,
    handleItemToggle,
  };
}
