'use client';

import { createListbox, definePrimitive, selects } from '@ui-sdk/core';
import { type PrimitiveHandle, usePart, usePrimitive } from '@ui-sdk/react/primitive';
import { type RefObject, useEffect } from 'react';

type MentionOption = { agentId: string; name: string };
type MentionListOptions = {
  open: boolean;
  options: readonly MentionOption[];
  onSelect: (agentId: string) => void;
  onClose: () => void;
};

const INPUT_ATTRS = [
  'aria-autocomplete',
  'aria-haspopup',
  'aria-controls',
  'aria-activedescendant',
];

export const mentionList = definePrimitive({
  name: 'mention-list',
  options: { open: 'boolean', options: 'value', onSelect: 'callback', onClose: 'callback' },
  state: (o: MentionListOptions) => ({
    highlighted: o.open ? (o.options[0]?.agentId ?? null) : null,
    shown: o.open,
  }),
  sync: (o) => ({ shown: o.open }),
  api: (ctx) => {
    const listbox = createListbox(ctx, { key: 'highlighted', focus: 'virtual' });
    ctx.onOptions((next) => {
      const prev = ctx.store.get();
      if (!next.open) {
        if (prev.highlighted !== null) ctx.store.set({ highlighted: null });
        return;
      }
      if (!prev.shown || !next.options.some((o) => o.agentId === prev.highlighted)) {
        const first = next.options[0]?.agentId ?? null;
        if (prev.highlighted !== first) ctx.store.set({ highlighted: first });
      }
    });
    const choose = (key: string) => {
      if (!ctx.store.get().shown) throw new Error('Mention list is closed.');
      const { options, onSelect } = ctx.options();
      if (!options.some((o) => o.agentId === key)) {
        throw new Error(
          `Unknown mention "${key}". Options: ${options.map((o) => o.agentId).join(', ')}.`,
        );
      }
      onSelect(key);
    };
    const items = () => ctx.options().options.map((o) => ({ value: o.agentId, label: o.name }));
    const keydown = (e: KeyboardEvent) => {
      if (!ctx.store.get().shown) return false;
      if (e.key === 'Escape') {
        e.preventDefault();
        ctx.options().onClose();
        return true;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (ctx.store.get().highlighted === null) listbox.move('first');
        const key = ctx.store.get().highlighted;
        if (key === null) return false;
        e.preventDefault();
        choose(key);
        return true;
      }
      return listbox.keydown(e) !== undefined;
    };
    const bindInput = (el: HTMLTextAreaElement) => {
      const clear = () => {
        for (const n of INPUT_ATTRS) el.removeAttribute(n);
      };
      const apply = () => {
        if (!ctx.store.get().shown) return clear();
        el.setAttribute('aria-autocomplete', 'list');
        el.setAttribute('aria-haspopup', 'listbox');
        el.setAttribute('aria-controls', `${ctx.id}-list`);
        const active = listbox.activeId(ctx.store.get());
        if (active === undefined) el.removeAttribute('aria-activedescendant');
        else el.setAttribute('aria-activedescendant', active);
      };
      apply();
      const unsub = ctx.store.subscribe(apply);
      return () => {
        unsub();
        clear();
      };
    };
    return { listbox, keydown, bindInput, choose, items };
  },
  slots: (slot) => ({
    root: slot({ present: (s) => s.shown }),
    list: slot({
      role: 'listbox',
      present: (s) => s.shown,
      keys: { none: '输入框处理键盘导航。' },
      attrs: (_s, { id }) => ({ id: `${id}-list` }),
    }),
    option: slot<{ value: string }>({
      role: 'option',
      focus: 'active-descendant',
      props: { value: 'string' },
      selects: selects({ highlighted: ({ key }) => [key, null] }),
      attrs: (s, part) => ({
        ...part.api.listbox.attrs(s, part),
        'aria-selected': String(s.highlighted === part.key),
      }),
      press: ({ key, api }) => api.choose(key),
      on: {
        pointerdown: (e) => e.preventDefault(),
        pointermove: (e, { key, api }) => api.listbox.highlight(key, { event: e }),
      },
      bind: (el, part) => part.api.listbox.bind(el, part),
    }),
  }),
  agent: { actions: ['choose'], shown: (s) => s.shown, items: (api) => api.items() },
});

type MentionListHandle = PrimitiveHandle<typeof mentionList>;

function MentionListItem({
  handle,
  value,
  name,
  active,
}: {
  handle: MentionListHandle;
  value: string;
  name: string;
  active: boolean;
}) {
  return usePart(
    handle,
    'option',
    { value },
    {
      className:
        'flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-item px-3 py-1.5 text-start text-sm text-fg data-highlighted:bg-accent data-highlighted:text-accent-foreground',
      children: (
        <>
          <span className="min-w-0 flex-1 truncate">{name}</span>
          {active ? <span className="shrink-0 text-xs text-muted-foreground">运行中</span> : null}
        </>
      ),
    },
    'div',
  );
}

export function useMentionList(
  options: MentionListOptions,
  input: RefObject<HTMLTextAreaElement | null>,
) {
  const handle = usePrimitive(mentionList, options);
  useEffect(
    () => (input.current ? handle.instance.api.bindInput(input.current) : undefined),
    [handle.instance, input],
  );
  return handle;
}

export function MentionList({
  handle,
  options,
  activeAgentIds,
}: {
  handle: MentionListHandle;
  options: readonly MentionOption[];
  activeAgentIds: ReadonlySet<string>;
}) {
  const list = usePart(
    handle,
    'list',
    {},
    {
      'aria-label': '提及智能体',
      className:
        'mb-2 max-h-56 overflow-y-auto rounded-popover border border-line bg-surface py-1 shadow-md',
      children: options.map((o) => (
        <MentionListItem
          key={o.agentId}
          handle={handle}
          value={o.agentId}
          name={o.name}
          active={activeAgentIds.has(o.agentId)}
        />
      )),
    },
    'div',
  );
  return usePart(
    handle,
    'root',
    {},
    { className: 'mx-auto w-full max-w-220 shrink-0 px-6', children: list },
    'div',
  );
}
