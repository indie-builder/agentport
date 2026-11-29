import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { createMenuController } from '@ui-sdk/react/menu';
import {
  EllipsisVertical,
  GitBranch,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Search,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { cn } from '../../lib/cn.js';
import { formatRelative } from '../../lib/format.js';

export interface HistoryEntry {
  id: string;
  title: string;
  updatedAt: string;
}

export function HistoryPanel({
  history,
  pending,
  error,
  onRetry,
  conversationId,
  branching,
  onOpen,
  onBranch,
  onOpenSearch,
  onRename,
  hasNextPage,
  loadingMore,
  onLoadMore,
}: {
  history: HistoryEntry[];
  pending: boolean;
  error: unknown;
  onRetry: () => void;
  conversationId: string | null;
  branching: string | null;
  onOpen: (id: string) => void;
  onBranch: (id: string) => void;
  onOpenSearch: (trigger: HTMLElement) => void;
  onRename: (conversation: HistoryEntry, trigger: HTMLElement) => void;
  hasNextPage: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}) {
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const [menu] = useState(() => createMenuController<HistoryEntry>());

  return (
    <>
      <div className="shrink-0 px-3">
        <Button
          variant="outline"
          onClick={(event) => onOpenSearch(event.currentTarget)}
          className="w-full justify-start"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2 font-normal text-muted-foreground group-hover/button:text-foreground">
            <Search aria-hidden="true" className="size-4" />
            <span className="min-w-0 flex-1 truncate text-left text-sm">搜索全部会话</span>
          </span>
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        <ListStateBoundary
          isLoading={pending}
          error={error}
          onRetry={onRetry}
          loadingRows={4}
          isEmpty={history.length === 0}
          empty={{
            scale: 'panel',
            icon: <MessageSquare className="size-5" aria-hidden="true" />,
            title: '还没有历史对话',
            description: '发出第一条消息后，会话会自动保存在这里。',
          }}
        >
          <ul className="flex flex-col gap-0.5">
            {history.map((conversation) => (
              <li key={conversation.id} className="group relative">
                <ButtonPrimitive
                  type="button"
                  aria-current={conversation.id === conversationId ? 'true' : undefined}
                  onClick={() => onOpen(conversation.id)}
                  className={cn(
                    'flex w-full min-w-0 flex-col items-start gap-0 rounded-item px-2.5 py-2 pr-8 text-left text-sm font-normal whitespace-normal outline-none transition-colors duration-150 ease-out-soft focus-visible:ring-2 focus-visible:ring-ring',
                    conversation.id === conversationId
                      ? 'bg-selected text-selected-foreground hover:bg-selected hover:text-selected-foreground'
                      : 'text-muted-foreground hover:bg-hover hover:text-foreground',
                  )}
                >
                  <span className="block w-full truncate text-sm">{conversation.title}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {formatRelative(conversation.updatedAt)}
                  </span>
                </ButtonPrimitive>
                <span className="absolute right-1 top-2.5 inline-flex [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:transition-opacity [@media(hover:hover)_and_(pointer:fine)]:duration-150 ease-out-soft has-focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 has-data-open:opacity-100">
                  <DropdownMenuTrigger
                    controller={menu}
                    payload={conversation}
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`操作「${conversation.title}」`}
                        disabled={branching !== null}
                        onFocus={(e) => {
                          menuTriggerRef.current = e.currentTarget;
                        }}
                        onPointerDown={(e) => {
                          menuTriggerRef.current = e.currentTarget;
                        }}
                        onClick={(e) => {
                          menuTriggerRef.current = e.currentTarget;
                        }}
                      >
                        {branching === conversation.id ? (
                          <LoaderCircle className="size-3.5 animate-spin" />
                        ) : (
                          <EllipsisVertical className="size-3.5" />
                        )}
                      </Button>
                    }
                  />
                </span>
              </li>
            ))}
          </ul>
          {hasNextPage ? (
            <div className="flex justify-center px-2 pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={loadingMore}
                aria-busy={loadingMore}
                onClick={onLoadMore}
              >
                {loadingMore ? '加载中…' : '加载更多'}
              </Button>
            </div>
          ) : null}
        </ListStateBoundary>
      </div>
      <DropdownMenu controller={menu}>
        <DropdownMenuContent align="end" sideOffset={4} className="w-40">
          {(state) => {
            const conversation = state.payload as HistoryEntry | undefined;
            if (!conversation) return null;
            return (
              <DropdownMenuGroup>
                <DropdownMenuItem
                  onSelect={() => {
                    if (menuTriggerRef.current) onRename(conversation, menuTriggerRef.current);
                  }}
                >
                  <Pencil /> 重命名
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={branching !== null}
                  onSelect={() => onBranch(conversation.id)}
                >
                  {branching === conversation.id ? (
                    <LoaderCircle className="animate-spin" />
                  ) : (
                    <GitBranch />
                  )}
                  分支
                </DropdownMenuItem>
              </DropdownMenuGroup>
            );
          }}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
