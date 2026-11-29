import { segmentOpenUi } from '@agentport/shared';
import { ArrowDown } from 'lucide-react';
import { useReducedMotion } from 'motion/react';
import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import type { ApprovalRequest } from '../../../lib/api.js';
import type { ChatItem } from '../../../lib/chat-state.js';
import { ErrorState, LoadingState } from '../../states.js';
import { Button } from '../../ui/button.js';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
  useMessageScrollerVisibility,
} from '../../ui/message-scroller.js';
import { MessageTurn, type TurnItem, type TurnSharedProps } from './message-turn.js';
import { assignApprovals, buildStructure, isTool, stableTools, type ToolItem } from './trace.js';

const HAS_ROOT = /^\s*root\s*=/m;

function openUiSegmentsState(text: string): 'none' | 'complete' | 'patch' {
  const openUiSegments = segmentOpenUi(text).filter((segment) => segment.kind === 'openui');
  if (openUiSegments.length === 0) return 'none';
  return openUiSegments.every((segment) => HAS_ROOT.test(segment.text)) ? 'complete' : 'patch';
}

function messageTurns(items: ChatItem[], hasFooter: boolean): TurnItem[] {
  const turns: TurnItem[] = [];
  for (const [index, item] of items.entries()) {
    const previous = turns.at(-1);
    if (item.kind !== 'user' && previous && !previous.user) previous.items.push(item);
    else turns.push({ id: item.id ?? `turn-${index}`, user: item.kind === 'user', items: [item] });
  }
  if (hasFooter && turns.at(-1)?.user) {
    turns.push({ id: `turn-${items.length}`, user: false, items: [] });
  }
  return turns;
}

function VisibleMessageIdsTracker({ onChange }: { onChange: (ids: string[]) => void }) {
  const { visibleMessageIds } = useMessageScrollerVisibility();
  useEffect(() => onChange(visibleMessageIds), [visibleMessageIds, onChange]);
  return null;
}

type UserChatItem = Extract<ChatItem, { kind: 'user' }>;

function sameUserItem(previous: UserChatItem | null, next: UserChatItem): boolean {
  if (previous === next) return true;
  const previousId = previous?.id ?? previous?.messageId;
  const nextId = next.id ?? next.messageId;
  return previousId !== undefined && nextId !== undefined && previousId === nextId;
}

function ScrollToLatest({ userItem }: { userItem: UserChatItem | null }) {
  const { scrollToEnd } = useMessageScroller();
  const seen = useRef(userItem);
  useEffect(() => {
    if (userItem === null || sameUserItem(seen.current, userItem)) return;
    seen.current = userItem;
    if (userItem.self !== false) scrollToEnd();
  }, [userItem, scrollToEnd]);
  return null;
}

export function MessagePane({
  items,
  loading,
  error,
  onRetry,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  olderDisabled,
  welcome,
  onVisibleMessageIdsChange,
  scrollPreviousItemPeek,
  ...turnProps
}: TurnSharedProps & {
  items: ChatItem[];
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder?: () => void;
  olderDisabled: boolean;
  welcome: ReactNode;
  onVisibleMessageIdsChange?: (ids: string[]) => void;
  scrollPreviousItemPeek?: number;
}) {
  const reduce = useReducedMotion();
  const turns = useMemo(
    () =>
      messageTurns(
        items,
        Boolean(turnProps.lastRun) || turnProps.running || turnProps.approvalItems.length > 0,
      ),
    [items, turnProps.lastRun, turnProps.running, turnProps.approvalItems],
  );
  const prevTools = useRef<ToolItem[]>([]);
  const tools = useMemo(() => stableTools(items, prevTools.current), [items]);
  prevTools.current = tools;
  const structure = useMemo(() => buildStructure(tools), [tools]);

  const latestTurn = turns.at(-1);
  const previousUiProgram = useMemo(() => {
    if (!turnProps.streaming) return undefined;
    for (let t = turns.length - 2; t >= 0; t -= 1) {
      const turn = turns[t];
      if (!turn || turn.user) continue;
      for (let i = turn.items.length - 1; i >= 0; i -= 1) {
        const item = turn.items[i];
        if (item?.kind === 'text' && item.parentToolUseId === undefined && item.uiProgram) {
          return item.uiProgram;
        }
      }
    }
    return undefined;
  }, [turns, turnProps.streaming]);

  const approvalHosts = useMemo(() => {
    if (!latestTurn || latestTurn.user) return new Map<string, ApprovalRequest>();
    return assignApprovals(
      latestTurn.items.filter(isTool),
      turnProps.approvals ? turnProps.approvalItems : [],
    );
  }, [latestTurn, turnProps.approvalItems, turnProps.approvals]);
  const placedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const approval of approvalHosts.values()) ids.add(approval.id);
    return ids;
  }, [approvalHosts]);

  const tailItem = items.at(-1);
  const appendedUser = tailItem?.kind === 'user' ? tailItem : null;

  return (
    <MessageScrollerProvider
      autoScroll
      defaultScrollPosition="end"
      scrollEdgeThreshold={80}
      {...(scrollPreviousItemPeek === undefined ? {} : { scrollPreviousItemPeek })}
    >
      {onVisibleMessageIdsChange ? (
        <VisibleMessageIdsTracker onChange={onVisibleMessageIdsChange} />
      ) : null}
      <MessageScroller className="h-auto flex-1">
        <MessageScrollerViewport aria-label="对话消息">
          {onLoadOlder && (hasOlder || loadingOlder) ? (
            <div className="mx-auto flex w-full max-w-220 justify-center px-6 pt-4">
              <Button
                variant="outline"
                size="sm"
                disabled={loadingOlder || olderDisabled}
                aria-busy={loadingOlder}
                onClick={onLoadOlder}
              >
                {loadingOlder ? '加载中…' : '加载更早消息'}
              </Button>
            </div>
          ) : null}
          <MessageScrollerContent
            gap="sm"
            padding={welcome ? 'x' : 'xy'}
            className="mx-auto w-full max-w-220"
          >
            {loading ? (
              <MessageScrollerItem messageId="loading">
                <LoadingState rows={4} />
              </MessageScrollerItem>
            ) : null}
            {error ? (
              <MessageScrollerItem messageId="error">
                <ErrorState error={error} onRetry={onRetry} />
              </MessageScrollerItem>
            ) : null}
            {!loading && !error && items.length === 0 && welcome ? (
              <MessageScrollerItem messageId="welcome" className="flex flex-1 flex-col">
                {welcome}
              </MessageScrollerItem>
            ) : null}
            {!loading && items.length > 0
              ? turns.map((turn, turnIndex) => (
                  <MessageScrollerItem key={turn.id} messageId={turn.id}>
                    <MessageTurn
                      turn={turn}
                      turnIndex={turnIndex}
                      latest={turnIndex === turns.length - 1}
                      nextIsUser={turns[turnIndex + 1]?.user === true}
                      structure={structure}
                      approvalHosts={approvalHosts}
                      placedApprovals={placedIds}
                      previousUiProgram={previousUiProgram}
                      openUiSegmentsState={openUiSegmentsState}
                      {...turnProps}
                    />
                  </MessageScrollerItem>
                ))
              : null}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        {items.length > 0 ? (
          <MessageScrollerButton
            variant="outline"
            size="sm"
            behavior={reduce ? 'instant' : 'smooth'}
          >
            <ArrowDown className="size-3.5" /> 回到底部
          </MessageScrollerButton>
        ) : null}
        <ScrollToLatest userItem={appendedUser} />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}
