import type { AuthMe } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import * as C from '@ui-sdk/react/command';
import { useShortcut, useShortcutHint } from '@ui-sdk/react/shortcuts';
import { Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  BUILD_MENU,
  canAny,
  type MenuItem,
  OPERATIONS_MENU,
  PERSONAL_NAV_GROUPS,
  PLATFORM_MENU,
  RESOURCE_MENU,
  WORK_MENU,
} from '../lib/access.js';
import { searchQuery } from '../lib/queries.js';
import { SEARCH_KIND_META, SEARCH_KIND_ORDER, searchItemHref } from '../lib/search-meta.js';
import { useDebouncedValue } from '../lib/use-debounced-value.js';
import { EmptyState } from './states.js';
import { Button } from './ui/button.js';
import { Dialog, DialogContent, DialogTitle } from './ui/dialog.js';
import { Input } from './ui/input.js';

const OPEN_EVENT = 'command-palette:open';
const SOURCES: readonly { label: string; items: readonly MenuItem[] }[] = [
  { label: '工作', items: WORK_MENU },
  { label: '资源', items: RESOURCE_MENU },
  { label: '构建', items: BUILD_MENU.filter((i) => i.to === '/eval') },
  { label: '运维', items: OPERATIONS_MENU },
  { label: '平台', items: PLATFORM_MENU },
  { label: '个人', items: PERSONAL_NAV_GROUPS.flatMap((g) => g.items) },
];
const ITEM_CLS =
  'flex cursor-default items-center gap-2.5 rounded-item px-2 py-2 text-sm text-fg outline-none select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground';
const ICON_CLS = 'flex size-4 shrink-0 items-center justify-center text-muted-foreground';
const KBD_CLS =
  'inline-flex h-[22px] min-w-[22px] items-center justify-center rounded-tag border border-line bg-sunken px-1.5 font-mono text-2xs leading-none text-fg';

export function CommandPalette({ me }: { me: AuthMe | undefined }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const composing = useRef(false);
  const dq = useDebouncedValue(query.trim().slice(0, 128), 200);
  const search = useQuery({
    ...searchQuery(dq, 5),
    enabled: open && me?.authenticated === true && dq.length > 0,
  });
  const searchGroups = SEARCH_KIND_ORDER.map((kind) => ({
    kind,
    ...SEARCH_KIND_META[kind],
    items: (search.data?.items ?? []).filter((i) => i.kind === kind),
  })).filter((g) => g.items.length > 0);

  useShortcut('mod+k', () => setOpen(true), { description: '打开命令面板' });
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(OPEN_EVENT, show);
    return () => window.removeEventListener(OPEN_EVENT, show);
  }, []);

  const seen = new Set<string>();
  const groups = SOURCES.map((g) => ({
    label: g.label,
    items: g.items.filter((i) => {
      if (
        !me?.authenticated ||
        (i.permissionIds.length > 0 && !canAny(me, i.permissionIds)) ||
        seen.has(i.to)
      )
        return false;
      seen.add(i.to);
      return true;
    }),
  })).filter((g) => g.items.length > 0);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery('');
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent
        showCloseButton={false}
        animated={false}
        aria-describedby={undefined}
        className="top-[12%] flex max-h-[min(72vh,36rem)] w-full max-w-[calc(100%-2rem)] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-[36rem]"
      >
        <DialogTitle className="sr-only">命令面板</DialogTitle>
        <C.Command
          filter="contains"
          query={query}
          onQueryChange={setQuery}
          onAction={(to) => {
            changeOpen(false);
            void navigate({ href: to });
          }}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex shrink-0 items-center gap-2.5 border-b border-line px-4 transition-colors focus-within:border-subtle">
            <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <C.CommandInput
              autoFocus
              aria-label="搜索页面或操作"
              placeholder="搜索页面或操作…"
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={() => {
                composing.current = false;
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') return;
                e.preventDefault();
                if (
                  !composing.current &&
                  !e.nativeEvent.isComposing &&
                  e.nativeEvent.keyCode !== 229
                )
                  changeOpen(false);
              }}
              render={<Input variant="bare" className="h-11 flex-1" />}
            />
            <span
              aria-hidden="true"
              className="hidden h-[22px] min-w-[22px] items-center justify-center rounded-tag border border-line bg-sunken px-1.5 font-mono text-2xs leading-none text-muted-foreground sm:inline-flex"
            >
              esc
            </span>
          </div>
          <C.CommandEmpty>
            {!(dq !== '' && (search.isFetching || search.isError)) && (
              <EmptyState
                variant="filter"
                scale="inline"
                title={query.trim() ? `没有匹配「${query.trim()}」的页面或内容` : '没有匹配的结果'}
                description="尝试更简短的关键词，或按 Esc 关闭。"
                action={
                  query.trim() ? (
                    <Button type="button" variant="outline" size="sm" onClick={() => setQuery('')}>
                      清空输入
                    </Button>
                  ) : undefined
                }
                secondaryAction={
                  query.trim() ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const t = `/search?${new URLSearchParams({ q: query.trim() }).toString()}`;
                        changeOpen(false);
                        void navigate({ href: t });
                      }}
                    >
                      在搜索页查看全部
                    </Button>
                  ) : undefined
                }
              />
            )}
          </C.CommandEmpty>
          {dq !== '' && search.isFetching && (
            <div role="status" className="shrink-0 px-4 py-2 text-xs text-muted-foreground">
              搜索中…
            </div>
          )}
          {dq !== '' && !search.isFetching && search.isError && (
            <div
              role="alert"
              className="flex shrink-0 items-center justify-between gap-2 px-4 py-2 text-xs text-danger"
            >
              <span>搜索暂时不可用</span>
              <Button type="button" variant="ghost" size="xs" onClick={() => void search.refetch()}>
                重试
              </Button>
            </div>
          )}
          <C.CommandList className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
            {dq !== '' &&
              searchGroups.map((g) => (
                <C.CommandGroup key={g.kind}>
                  <C.CommandGroupLabel className="px-2 pb-1 pt-3 text-xs font-medium text-muted-foreground">
                    {g.label}
                  </C.CommandGroupLabel>
                  {g.items.map((item) => (
                    <C.CommandItem
                      key={item.id}
                      value={searchItemHref(item)}
                      label={item.title}
                      keywords={item.subtitle ? [item.subtitle, dq] : [dq]}
                      className={ITEM_CLS}
                    >
                      <C.CommandItemIcon className={ICON_CLS}>
                        <g.icon aria-hidden="true" />
                      </C.CommandItemIcon>
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate">{item.title}</span>
                        {item.subtitle && (
                          <span className="truncate text-xs text-muted-foreground">
                            {item.subtitle}
                          </span>
                        )}
                      </span>
                    </C.CommandItem>
                  ))}
                </C.CommandGroup>
              ))}
            {dq !== '' && (
              <C.CommandGroup>
                <C.CommandItem
                  value={`/search?${new URLSearchParams({ q: dq }).toString()}`}
                  label="查看全部搜索结果"
                  keywords={[dq]}
                  className={ITEM_CLS}
                >
                  <C.CommandItemIcon className={ICON_CLS}>
                    <Search aria-hidden="true" />
                  </C.CommandItemIcon>
                  <span className="truncate">查看全部搜索结果</span>
                </C.CommandItem>
              </C.CommandGroup>
            )}
            {groups.map((g) => (
              <C.CommandGroup key={g.label}>
                <C.CommandGroupLabel className="px-2 pb-1 pt-3 text-xs font-medium text-muted-foreground">
                  {g.label}
                </C.CommandGroupLabel>
                {g.items.map((item) => (
                  <C.CommandItem
                    key={item.to}
                    value={item.to}
                    label={item.label}
                    className={ITEM_CLS}
                  >
                    <C.CommandItemIcon className={ICON_CLS}>
                      <item.icon aria-hidden="true" />
                    </C.CommandItemIcon>
                    <span className="truncate">{item.label}</span>
                  </C.CommandItem>
                ))}
              </C.CommandGroup>
            ))}
          </C.CommandList>
          <div
            aria-hidden="true"
            className="flex shrink-0 items-center gap-3 border-t border-line px-4 py-2 text-xs text-muted-foreground"
          >
            {[
              ['↑↓', '选择'],
              ['↵', '打开'],
              ['esc', '关闭'],
            ].map(([k, text]) => (
              <span key={k} className="flex items-center gap-1.5">
                <kbd className={KBD_CLS}>{k}</kbd>
                {text}
              </span>
            ))}
          </div>
        </C.Command>
      </DialogContent>
    </Dialog>
  );
}

export function CommandPaletteTrigger() {
  const hint = useShortcutHint('mod+k');
  return (
    <Button
      variant="nav"
      size="nav"
      aria-label={`搜索（${hint.text}）`}
      aria-keyshortcuts={hint.ariaKeyshortcuts}
      onClick={() => window.dispatchEvent(new CustomEvent(OPEN_EVENT))}
      className="w-full"
    >
      <span className="flex w-full min-w-0 items-center gap-2.5">
        <Search aria-hidden="true" className="shrink-0" />
        <span className="truncate">搜索…</span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{hint.text}</span>
      </span>
    </Button>
  );
}
