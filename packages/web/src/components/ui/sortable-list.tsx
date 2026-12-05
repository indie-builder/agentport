'use client';

import {
  type ChangeDetails,
  createChange,
  createReorder,
  definePrimitive,
  prepareAnnouncements,
  type ReorderDraft,
  type ReorderReason,
} from '@ui-sdk/core';
import { createParts } from '@ui-sdk/react/primitive';
import type { ComponentProps } from 'react';
import { mergeClassName } from '@/components/ui/part-class';
import { cn } from '@/lib/cn';

type SortableListOptions = {
  value: string[];
  labels: Record<string, string>;
  onValueChange: (value: string[], details: ChangeDetails<ReorderReason>) => void;
};

const sortableList = definePrimitive({
  name: 'sortable-list',
  options: { value: 'list', labels: 'value', onValueChange: 'callback' },
  controlled: ['value'],
  state: (o: SortableListOptions) => ({ value: o.value, moving: null as ReorderDraft | null }),
  sync: (o) => ({ value: o.value }),
  api: (ctx) => {
    const change = createChange(ctx);
    const reorder = createReorder(ctx, {
      slot: 'item',
      key: 'value',
      draft: 'moving',
      set: (value, details) => change('value', value, details),
      preview: true,
      label: (key) => ctx.options().labels[key],
      message: ({ type, label, position, total }) =>
        type === 'grab'
          ? `已拾取「${label}」，第 ${position} 项，共 ${total} 项。使用方向键调整顺序，空格或回车放下，Escape 取消。`
          : type === 'move'
            ? `「${label}」已移到第 ${position} 项，共 ${total} 项。`
            : type === 'drop'
              ? `已放下「${label}」，第 ${position} 项，共 ${total} 项。`
              : `已取消调整「${label}」顺序。`,
    });
    const focusHandle = (key: string) =>
      queueMicrotask(() => ctx.element('handle', key)?.focus({ preventScroll: true }));
    const move = (value: string, toIndex: number) => {
      const order = reorder.order(ctx.store.get());
      if (typeof value !== 'string' || !order.includes(value)) {
        throw new Error(`Unknown item "${String(value)}". Items: ${order.join(', ')}.`);
      }
      if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= order.length) {
        throw new Error(`Index ${String(toIndex)} out of range (0-${order.length - 1}).`);
      }
      return reorder.move(value, toIndex);
    };
    const items = () =>
      reorder
        .order(ctx.store.get())
        .map((v) => ({ value: v, label: ctx.options().labels[v] ?? v }));
    return { reorder, move, items, focusHandle };
  },
  slots: (slot) => ({
    root: slot<Record<never, never>, { order: string[] }>({
      state: (s, { api }) => ({ order: api.reorder.order(s) }),
      attrs: (s) => ({ 'data-moving': s.moving ? '' : undefined }),
      on: {
        keydown: (e, { api, store }) => {
          const m = store.get().moving;
          if (e.defaultPrevented || (e.key !== 'Escape' && e.key !== 'Tab') || !m || m.pointer)
            return;
          if (api.reorder.keydown(e, '') && e.key === 'Escape') api.focusHandle(m.key);
        },
      },
      bind: (el, part) => {
        prepareAnnouncements(el.ownerDocument);
        const onClick = (e: MouseEvent) => {
          const m = part.store.get().moving;
          if (
            m &&
            !m.pointer &&
            e.target instanceof Element &&
            e.target.closest('[data-reorder-control]')
          ) {
            part.api.reorder.cancel();
          }
        };
        const onKeydown = (e: KeyboardEvent) => {
          const m = part.store.get().moving;
          if (!m || m.pointer || e.key !== 'Escape') return;
          if (e.target instanceof Node && el.contains(e.target)) return;
          if (part.api.reorder.keydown(e, '')) e.stopPropagation();
        };
        el.addEventListener('click', onClick, true);
        el.ownerDocument.addEventListener('keydown', onKeydown, true);
        return () => {
          el.removeEventListener('click', onClick, true);
          el.ownerDocument.removeEventListener('keydown', onKeydown, true);
        };
      },
    }),
    item: slot<{ value: string }>({
      props: { value: 'string' },
      attrs: (s, { api, key }) => ({ 'data-moving': api.reorder.moving(s, key) ? '' : undefined }),
      bind: (el, part) => part.api.reorder.bind(el, part),
    }),
    handle: slot<{ value: string }>({
      props: { value: 'string' },
      attrs: () => ({
        type: 'button',
        'aria-description':
          '按空格或回车拾取，方向键调整顺序，Home 或 End 移到两端，空格或回车放下，Escape 取消，Tab 取消并离开。',
      }),
      on: {
        keydown: (e, { api, key }) => {
          if (api.reorder.keydown(e, key) && e.key !== 'Tab') api.focusHandle(key);
        },
        pointerdown: (e, { api, key, el }) => {
          el?.focus({ preventScroll: true });
          api.reorder.pointerdown(e, key);
        },
      },
    }),
  }),
  agent: { actions: ['move'], items: (api) => api.items() },
});

const {
  Root: SortableListPrimitive,
  Item: SortableListItemPrimitive,
  Handle: SortableListHandle,
} = createParts(sortableList, { root: 'fieldset', item: 'div', handle: 'button' });

function SortableList({
  className,
  variant = 'default',
  ...props
}: ComponentProps<typeof SortableListPrimitive> & { variant?: 'default' | 'bare' | undefined }) {
  return (
    <SortableListPrimitive
      data-variant={variant}
      className={mergeClassName(variant === 'bare' ? 'border-0 p-0' : '', className)}
      {...props}
    />
  );
}

function SortableListItem({
  className,
  density = 'default',
  moving = 'default',
  ...props
}: ComponentProps<typeof SortableListItemPrimitive> & {
  density?: 'default' | 'compact' | undefined;
  moving?: 'default' | 'dim' | undefined;
}) {
  return (
    <SortableListItemPrimitive
      className={mergeClassName(
        cn(density === 'compact' && 'gap-1', moving === 'dim' && 'data-moving:opacity-40'),
        className,
      )}
      {...props}
    />
  );
}

export { SortableList, SortableListHandle, SortableListItem, sortableList };
