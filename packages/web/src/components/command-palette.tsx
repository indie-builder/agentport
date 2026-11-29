import type { AuthMe } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandItemIcon,
  CommandList,
} from '@ui-sdk/react/command';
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
const ITEM_CLS =
  'flex cursor-default items-center gap-2.5 rounded-item px-2 py-2 text-sm text-fg outline-none select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground';
const LABEL_CLS = 'px-2 pb-1 pt-3 text-xs font-medium text-muted-foreground';
const KBD_CLS =
  'h-[22px] min-w-[22px] items-center justify-center rounded-tag border border-line bg-sunken px-1.5 font-mono text-2xs leading-none';

const COMMAND_SOURCES: ReadonlyArray<readonly [string, readonly MenuItem[]]> = [
  ['工作', WORK_MENU],
  ['资源', RESOURCE_MENU],
  ['构建', BUILD_MENU.filter((i) => i.to === '/eval')],
  ['运维', OPERATIONS_MENU],
  ['平台', PLATFORM_MENU],
  ['个人', PERSONAL_NAV_GROUPS.flatMap((g) => g.items)],
];

function PaletteItem({
  value,
  label,
  keywords,
  icon: Icon,
  subtitle,
}: {
  value: string;
  label: string;
  keywords?: string[];
  icon: MenuItem['icon'];
  subtitle?: string;
}) {
  return (
    <CommandItem
      value={value}
      label={label}
      {...(keywords ? { keywords } : {})}
      className={ITEM_CLS}
    >
      <CommandItemIcon className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <Icon aria-hidden="true" />
      </CommandItemIcon>
      {subtitle ? (
        <span className="flex min-w-0 flex-col">
          <span className="truncate">{label}</span>
          <span className="truncate text-xs text-muted-foreground">{subtitle}</span>
        </span>
      ) : (
        <span className="truncate">{label}</span>
      )}
    </CommandItem>
  );
}

export function CommandPalette({ me }: { me: AuthMe | undefined }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const composing = useRef(false);
  const trimmed = query.trim();
  const debouncedQuery = useDebouncedValue(trimmed.slice(0, 128), 200);
  const search = useQuery({
    ...searchQuery(debouncedQuery, 5),
    enabled: open && me?.authenticated === true && debouncedQuery.length > 0,
  });
  const searchGroups = SEARCH_KIND_ORDER.map((kind) => ({
    kind,
    ...SEARCH_KIND_META[kind],
    items: (search.data?.items ?? []).filter((item) => item.kind === kind),
  })).filter((g) => g.items.length > 0);

  useShortcut('mod+k', () => setOpen(true), { description: '打开命令面板' });
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(OPEN_EVENT, show);
    return () => window.removeEventListener(OPEN_EVENT, show);
  }, []);

  const seen = new Set<string>();
  const groups = COMMAND_SOURCES.map(([label, items]) => ({
    label,
    items: items.filter((item) => {
      if (!me?.authenticated) return false;
      if (item.permissionIds.length > 0 && !canAny(me, item.permissionIds)) return false;
      if (seen.has(item.to)) return false;
      seen.add(item.to);
      return true;
    }),
  })).filter((g) => g.items.length > 0);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery('');
  };
  const go = (href: string) => {
    changeOpen(false);
    void navigate({ href });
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
        <Command
          filter="contains"
          query={query}
          onQueryChange={setQuery}
          onAction={go}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex shrink-0 items-center gap-2.5 border-b border-line px-4 transition-colors focus-within:border-subtle">
            <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <CommandInput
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
              className={`hidden text-muted-foreground sm:inline-flex ${KBD_CLS}`}
            >
              esc
            </span>
          </div>
          <CommandEmpty>
            {debouncedQuery !== '' && (search.isFetching || search.isError) ? null : (
              <EmptyState
                variant="filter"
                scale="inline"
                title={trimmed ? `没有匹配「${trimmed}」的页面或内容` : '没有匹配的结果'}
                description="尝试更简短的关键词，或按 Esc 关闭。"
                action={
                  trimmed ? (
                    <Button type="button" variant="outline" size="sm" onClick={() => setQuery('')}>
                      清空输入
                    </Button>
                  ) : undefined
                }
                secondaryAction={
                  trimmed ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        go(`/search?${new URLSearchParams({ q: trimmed }).toString()}`)
                      }
                    >
                      在搜索页查看全部
                    </Button>
                  ) : undefined
                }
              />
            )}
          </CommandEmpty>
          {debouncedQuery !== '' && search.isFetching ? (
            <div role="status" className="shrink-0 px-4 py-2 text-xs text-muted-foreground">
              搜索中…
            </div>
          ) : null}
          {debouncedQuery !== '' && !search.isFetching && search.isError ? (
            <div
              role="alert"
              className="flex shrink-0 items-center justify-between gap-2 px-4 py-2 text-xs text-danger"
            >
              <span>搜索暂时不可用</span>
              <Button type="button" variant="ghost" size="xs" onClick={() => void search.refetch()}>
                重试
              </Button>
            </div>
          ) : null}
          <CommandList className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
            {debouncedQuery !== '' ? (
              <>
                {searchGroups.map((group) => (
                  <CommandGroup key={group.kind}>
                    <CommandGroupLabel className={LABEL_CLS}>{group.label}</CommandGroupLabel>
                    {group.items.map((item) => (
                      <PaletteItem
                        key={item.id}
                        value={searchItemHref(item)}
                        label={item.title}
                        icon={group.icon}
                        {...(item.subtitle ? { subtitle: item.subtitle } : {})}
                        keywords={
                          item.subtitle ? [item.subtitle, debouncedQuery] : [debouncedQuery]
                        }
                      />
                    ))}
                  </CommandGroup>
                ))}
                <CommandGroup>
                  <PaletteItem
                    value={`/search?${new URLSearchParams({ q: debouncedQuery }).toString()}`}
                    label="查看全部搜索结果"
                    icon={Search}
                    keywords={[debouncedQuery]}
                  />
                </CommandGroup>
              </>
            ) : null}
            {groups.map((group) => (
              <CommandGroup key={group.label}>
                <CommandGroupLabel className={LABEL_CLS}>{group.label}</CommandGroupLabel>
                {group.items.map((item) => (
                  <PaletteItem key={item.to} value={item.to} label={item.label} icon={item.icon} />
                ))}
              </CommandGroup>
            ))}
          </CommandList>
          <div
            aria-hidden="true"
            className="flex shrink-0 items-center gap-3 border-t border-line px-4 py-2 text-xs text-muted-foreground"
          >
            {(
              [
                ['↑↓', '选择'],
                ['↵', '打开'],
                ['esc', '关闭'],
              ] as const
            ).map(([key, label]) => (
              <span key={key} className="flex items-center gap-1.5">
                <kbd className={`inline-flex ${KBD_CLS} text-fg`}>{key}</kbd>
                {label}
              </span>
            ))}
          </div>
        </Command>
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
