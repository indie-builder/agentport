import { elementScroll, observeElementOffset, observeElementRect } from '@tanstack/react-virtual';
import { ArrowDown } from 'lucide-react';
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import type { ApprovalRequest } from '../../../lib/api.js';
import type { ChatItem } from '../../../lib/chat-state.js';
import { useReducedMotion } from '../../../lib/use-reduced-motion.js';
import { useRowVirtualizer } from '../../data-table-virtual.js';
import { ErrorState, LoadingState } from '../../states.js';
import { Button } from '../../ui/button.js';
import * as MS from '../../ui/message-scroller.js';
import { defined } from '../../ui/part-class.js';
import { type MinimapEntry, QuestionMinimap } from './question-minimap.js';
import * as TR from './trace.js';
import {
  type ChatPaneFeatures,
  type HistoryChatFeatures,
  type LatestCtx,
  type Turn,
  type TurnCtx,
  TurnView,
  type UserItem,
} from './turn-view.js';

export type { ChatPaneFeatures };

type MessagePaneProps = {
  items: ChatItem[];
  loading?: boolean;
  error?: unknown;
  onRetry: () => void;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  olderDisabled?: boolean;
  welcome?: ReactNode;
  running?: boolean;
  streaming?: boolean;
  chat?: ChatPaneFeatures;
  renderItemHeader?: (item: ChatItem) => ReactNode;
  renderItemFooter?: (item: ChatItem) => ReactNode;
  onVisibleMessageIdsChange?: (ids: string[]) => void;
  scrollPreviousItemPeek?: number;
  tail?: ReactNode;
  hasTail?: boolean;
};

const MESSAGE_VIRTUALIZE_THRESHOLD = 24;
const VIRTUAL_TAIL_PIN = 2;
const TURN_ESTIMATE_PX = 140;
const TURN_GAP_PX = 16;

const EMPTY_APPROVALS: ApprovalRequest[] = [];
const EMPTY_APPROVAL_STATE = { hosts: new Map<string, ApprovalRequest>(), placed: new Set<string>() };
const EMPTY_STRUCTURE: ReturnType<typeof TR.buildStructure> = { root: new Map(), kids: new Map() };
const HISTORY_TOOL_CTX: TR.ToolCtx = {
  approvalHosts: EMPTY_APPROVAL_STATE.hosts,
  approvals: undefined,
  questions: undefined,
  liveRunId: null,
};
const EMPTY_TURNS: Turn[] = [];

function findTailStart(items: readonly ChatItem[]): number {
  const n = items.length;
  if (n === 0) return 0;
  if (items[n - 1]?.kind === 'user') return n - 1;
  let i = n - 1;
  while (i > 0 && items[i - 1]?.kind !== 'user') i -= 1;
  return i;
}

function findPrevUiInTurns(turns: readonly Turn[]): string | undefined {
  for (let ti = turns.length - 1; ti >= 0; ti -= 1) {
    const t = turns[ti];
    if (!t || t.user) continue;
    for (let ii = t.items.length - 1; ii >= 0; ii -= 1) {
      const it = t.items[ii];
      if (it?.kind === 'text' && it.parentToolUseId === undefined && it.uiProgram) return it.uiProgram;
    }
  }
  return undefined;
}

function buildTurnsRange(items: readonly ChatItem[], end: number): Turn[] {
  if (end === 0) return EMPTY_TURNS;
  const out: Turn[] = [];
  for (let i = 0; i < end; i += 1) {
    const item = items[i] as ChatItem;
    const last = out.at(-1);
    if (item.kind !== 'user' && last && !last.user) last.items.push(item);
    else out.push({ id: item.id ?? `turn-${i}`, user: item.kind === 'user', items: [item] });
  }
  return out;
}

function derivePaneTurns(items: readonly ChatItem[], needTrailingTurn: boolean, hasTail: boolean) {
  const tailStart = hasTail ? items.length : findTailStart(items);
  const historyTurns = buildTurnsRange(items, tailStart);
  const historyTools: TR.ToolItem[] = [];
  for (let i = 0; i < tailStart; i += 1) {
    const it = items[i];
    if (it?.kind === 'tool') historyTools.push(it);
  }
  const historyPrevUi = findPrevUiInTurns(historyTurns);

  let tailTurn: Turn | null = null;
  const tailTools: TR.ToolItem[] = [];
  if (tailStart < items.length) {
    const first = items[tailStart] as ChatItem;
    const tailItems = items.slice(tailStart);
    tailTurn = { id: first.id ?? `turn-${tailStart}`, user: first.kind === 'user', items: tailItems };
    for (const it of tailItems) if (it.kind === 'tool') tailTools.push(it);
  }

  const trailingTurn: Turn | null =
    needTrailingTurn && tailTurn?.user === true ? { id: `turn-${items.length}`, user: false, items: [] } : null;

  const turns =
    tailTurn === null
      ? historyTurns
      : trailingTurn !== null
        ? [...historyTurns, tailTurn, trailingTurn]
        : [...historyTurns, tailTurn];

  return { turns, historyTools, tailTools, historyPrevUi };
}

function VisibleTracker({ onChange }: { onChange: (ids: string[]) => void }) {
  const { visibleMessageIds } = MS.useMessageScrollerVisibility();
  useEffect(() => onChange(visibleMessageIds), [visibleMessageIds, onChange]);
  return null;
}

function MinimapOverlay(p: { entries: readonly MinimapEntry[]; onJump: (entry: MinimapEntry) => void }) {
  const { visibleMessageIds } = MS.useMessageScrollerVisibility();
  const visibleSet = useMemo(() => new Set(visibleMessageIds), [visibleMessageIds]);
  const activeTurnId = p.entries.find((e) => visibleSet.has(e.turnId))?.turnId ?? p.entries.at(-1)?.turnId ?? null;
  return <QuestionMinimap entries={p.entries} activeTurnId={activeTurnId} onJump={p.onJump} />;
}

function ScrollToLatest({ userItem }: { userItem: UserItem | null }) {
  const { scrollToEnd } = MS.useMessageScroller();
  const seen = useRef(userItem);
  useEffect(() => {
    if (!userItem) return;
    const prev = seen.current;
    const prevId = prev?.id ?? prev?.messageId;
    const nextId = userItem.id ?? userItem.messageId;
    if (prev === userItem || (prevId !== undefined && prevId === nextId)) return;
    seen.current = userItem;
    if (userItem.self !== false) scrollToEnd();
  }, [userItem, scrollToEnd]);
  return null;
}

export function MessagePane(p: MessagePaneProps) {
  const reduce = useReducedMotion();
  const c = p.chat;
  const { renderItemHeader, renderItemFooter } = p;
  const approvalItems = c?.approvalItems ?? EMPTY_APPROVALS;
  const hasTail = Boolean(p.hasTail);
  const running = p.running ?? false;
  const streaming = p.streaming ?? false;
  const needTrailingTurn = !hasTail && (Boolean(c?.lastRun) || running || approvalItems.length > 0);

  const { turns, historyTools, tailTools, historyPrevUi } = useMemo(
    () => derivePaneTurns(p.items, needTrailingTurn, hasTail),
    [p.items, needTrailingTurn, hasTail],
  );

  const historyStructure = useMemo(
    () => (historyTools.length === 0 ? EMPTY_STRUCTURE : TR.buildStructure(historyTools)),
    [historyTools],
  );
  const tailStructure = useMemo(
    () => (tailTools.length === 0 ? EMPTY_STRUCTURE : TR.buildStructure(tailTools)),
    [tailTools],
  );
  const latestTurn = turns.at(-1);
  const hasLatestAssistant = !hasTail && latestTurn !== undefined && !latestTurn.user;
  const hasChat = c !== undefined;
  const {
    historyMetrics,
    runOutputs,
    onSelectOutput,
    onBranchMessage,
    branchingMessageId,
    onEditResendMessage,
    onRewindMessage,
    rewindingMessageId,
    onCreateSkillDraft,
    creatingSkillDraftRunId,
    onCreateEvalCase,
    onSaveToKnowledge,
    conversationTitle,
    canEvaluate,
    openUi,
    onAction,
    openUiSnapshot,
    approvals,
    questionsByToolUseId,
    liveRunId,
    currentRunId,
    lastRun,
    runFooter,
    onRegenerate,
    regenerating,
  } = c ?? {};
  const {
    byRun: outputsByRun,
    byAnchor: outputsByAnchor,
    hasNextPage: outputsHasNextPage,
    loadingMore: outputsLoadingMore,
    onLoadMore: outputsOnLoadMore,
  } = runOutputs ?? {};

  const { prevUi, latestSnap } = useMemo(() => {
    const prev = streaming ? historyPrevUi : undefined;
    return {
      prevUi: prev,
      latestSnap: prev === undefined ? openUiSnapshot : { ...openUiSnapshot, previousUiProgram: prev },
    };
  }, [historyPrevUi, streaming, openUiSnapshot]);
  const { hosts: approvalHosts, placed } = useMemo(() => {
    if (!approvals || approvalItems.length === 0 || !hasLatestAssistant) return EMPTY_APPROVAL_STATE;
    const hosts = TR.assignApprovals(tailTools, approvalItems);
    return hosts.size === 0 ? EMPTY_APPROVAL_STATE : { hosts, placed: new Set([...hosts.values()].map((a) => a.id)) };
  }, [approvals, approvalItems, hasLatestAssistant, tailTools]);
  const latestToolCtx = useMemo<TR.ToolCtx>(
    () => ({
      approvalHosts,
      approvals,
      questions: questionsByToolUseId,
      liveRunId: liveRunId ?? null,
    }),
    [approvalHosts, approvals, questionsByToolUseId, liveRunId],
  );
  const historyRunOutputs = useMemo(
    () => (outputsByRun && outputsByAnchor ? { byRun: outputsByRun, byAnchor: outputsByAnchor } : undefined),
    [outputsByRun, outputsByAnchor],
  );
  const historyChat = useMemo<HistoryChatFeatures | undefined>(
    () =>
      hasChat
        ? {
            historyMetrics,
            runOutputs: historyRunOutputs,
            onSelectOutput,
            onBranchMessage,
            branchingMessageId,
            onEditResendMessage,
            onRewindMessage,
            rewindingMessageId,
            onCreateSkillDraft,
            creatingSkillDraftRunId,
            onCreateEvalCase,
            onSaveToKnowledge,
            conversationTitle,
            canEvaluate,
            openUi,
            onAction,
            openUiSnapshot,
          }
        : undefined,
    [
      hasChat,
      historyMetrics,
      historyRunOutputs,
      onSelectOutput,
      onBranchMessage,
      branchingMessageId,
      onEditResendMessage,
      onRewindMessage,
      rewindingMessageId,
      onCreateSkillDraft,
      creatingSkillDraftRunId,
      onCreateEvalCase,
      onSaveToKnowledge,
      conversationTitle,
      canEvaluate,
      openUi,
      onAction,
      openUiSnapshot,
    ],
  );
  const historyTurnCtx = useMemo<TurnCtx>(
    () => ({
      structure: historyStructure,
      toolCtx: HISTORY_TOOL_CTX,
      running,
      chat: historyChat,
      renderItemHeader,
      renderItemFooter,
    }),
    [historyStructure, running, historyChat, renderItemHeader, renderItemFooter],
  );
  const latestTurnCtx = useMemo<TurnCtx>(
    () => ({
      structure: tailStructure,
      toolCtx: latestToolCtx,
      running,
      chat: historyChat,
      renderItemHeader,
      renderItemFooter,
    }),
    [tailStructure, latestToolCtx, running, historyChat, renderItemHeader, renderItemFooter],
  );
  const outputsPagination = useMemo(
    () =>
      outputsHasNextPage !== undefined && outputsLoadingMore !== undefined && outputsOnLoadMore !== undefined
        ? { hasNextPage: outputsHasNextPage, loadingMore: outputsLoadingMore, onLoadMore: outputsOnLoadMore }
        : undefined,
    [outputsHasNextPage, outputsLoadingMore, outputsOnLoadMore],
  );
  const latestCtx = useMemo<LatestCtx>(
    () => ({
      streaming,
      prevUi,
      latestSnap,
      placed,
      approvalItems,
      currentRunId,
      lastRun,
      runFooter,
      onRegenerate,
      regenerating,
      outputsPagination,
    }),
    [
      streaming,
      prevUi,
      latestSnap,
      placed,
      approvalItems,
      currentRunId,
      lastRun,
      runFooter,
      onRegenerate,
      regenerating,
      outputsPagination,
    ],
  );
  const tail = p.items.at(-1);
  const hasContent = p.items.length > 0 || hasTail;
  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const pinnedCount = hasTail ? 0 : Math.min(VIRTUAL_TAIL_PIN, turns.length);
  const virtualCount = Math.max(0, turns.length - pinnedCount);
  const virtualized = !p.loading && turns.length > MESSAGE_VIRTUALIZE_THRESHOLD && virtualCount > 0;

  useLayoutEffect(() => {
    if (!virtualized || !viewportEl || !contentRef.current) return;
    const nextMargin = Math.max(
      0,
      Math.round(
        contentRef.current.getBoundingClientRect().top - viewportEl.getBoundingClientRect().top + viewportEl.scrollTop,
      ),
    );
    setScrollMargin((prev) => (prev === nextMargin ? prev : nextMargin));
  }, [virtualized, viewportEl, p.hasOlder, p.loadingOlder, turns.length]);

  const getScrollElement = useCallback(() => viewportEl, [viewportEl]);
  const estimateSize = useCallback(() => TURN_ESTIMATE_PX, []);
  const getItemKey = useCallback((index: number) => (turns[index] as Turn).id, [turns]);
  const measureElement = useCallback((el: Element) => el.getBoundingClientRect().height, []);
  const historyVirtualizer = useRowVirtualizer({
    count: virtualized ? virtualCount : 0,
    getScrollElement,
    estimateSize,
    getItemKey,
    measureElement,
    scrollMargin,
    gap: TURN_GAP_PX,
    overscan: 6,
    enabled: virtualized && viewportEl !== null,
    observeElementRect,
    observeElementOffset,
    scrollToFn: elementScroll,
  });

  const virtualItems = historyVirtualizer.virtualItems;
  const firstVirtual = virtualItems[0];
  const lastVirtual = virtualItems.at(-1);
  const topPad =
    virtualized && firstVirtual
      ? Math.max(0, firstVirtual.start - historyVirtualizer.scrollMargin - TURN_GAP_PX)
      : virtualized && historyVirtualizer.totalSize > 0
        ? historyVirtualizer.totalSize
        : 0;
  const bottomPad =
    virtualized && lastVirtual
      ? Math.max(0, historyVirtualizer.totalSize - (lastVirtual.end - historyVirtualizer.scrollMargin) - TURN_GAP_PX)
      : 0;

  const renderTurn = (turn: Turn, i: number) => {
    const isLatest = i === turns.length - 1 && !hasTail;
    return (
      <TurnView
        key={turn.id}
        ctx={isLatest ? latestTurnCtx : historyTurnCtx}
        turn={turn}
        index={i}
        latest={isLatest}
        nextIsUser={turns[i + 1]?.user === true}
        latestCtx={isLatest ? latestCtx : undefined}
      />
    );
  };

  const userTurnEntries = useMemo<MinimapEntry[]>(() => {
    const out: MinimapEntry[] = [];
    for (let i = 0; i < turns.length; i += 1) {
      const t = turns[i];
      if (!t?.user) continue;
      const label = t.items.find((it): it is UserItem => it.kind === 'user')?.text ?? '';
      out.push({ turnId: t.id, turnIndex: i, label });
    }
    return out;
  }, [turns]);

  const jumpToTurn = useCallback(
    (entry: MinimapEntry) => {
      if (virtualized && entry.turnIndex < virtualCount) {
        historyVirtualizer.scrollToIndex(entry.turnIndex, { align: 'start' });
        return;
      }
      const target = viewportEl?.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(entry.turnId)}"]`);
      target?.scrollIntoView({ behavior: reduce ? 'instant' : 'smooth', block: 'start' });
    },
    [virtualized, virtualCount, historyVirtualizer, reduce, viewportEl],
  );

  return (
    <MS.MessageScrollerProvider
      autoScroll
      defaultScrollPosition="end"
      scrollEdgeThreshold={80}
      {...defined({ scrollPreviousItemPeek: p.scrollPreviousItemPeek })}
    >
      {p.onVisibleMessageIdsChange && <VisibleTracker onChange={p.onVisibleMessageIdsChange} />}
      <MS.MessageScroller className="relative h-auto flex-1">
        {userTurnEntries.length >= 3 && <MinimapOverlay entries={userTurnEntries} onJump={jumpToTurn} />}
        <MS.MessageScrollerViewport ref={setViewportEl} aria-label="对话消息">
          {p.onLoadOlder && (p.hasOlder || p.loadingOlder) && (
            <div className="mx-auto flex w-full max-w-220 justify-center px-6 pt-4">
              <Button
                variant="outline"
                size="sm"
                disabled={Boolean(p.loadingOlder || p.olderDisabled)}
                aria-busy={Boolean(p.loadingOlder)}
                onClick={p.onLoadOlder}
              >
                {p.loadingOlder ? '加载中…' : '加载更早消息'}
              </Button>
            </div>
          )}
          <MS.MessageScrollerContent
            ref={contentRef}
            gap="sm"
            padding={p.welcome ? 'x' : 'xy'}
            className="mx-auto w-full max-w-220"
          >
            {p.loading && (
              <MS.MessageScrollerItem messageId="loading">
                <LoadingState rows={4} />
              </MS.MessageScrollerItem>
            )}
            {p.error ? (
              <MS.MessageScrollerItem messageId="error">
                <ErrorState error={p.error} onRetry={p.onRetry} />
              </MS.MessageScrollerItem>
            ) : null}
            {!p.loading && !p.error && !hasContent && p.welcome && (
              <MS.MessageScrollerItem messageId="welcome" className="flex flex-1 flex-col">
                {p.welcome}
              </MS.MessageScrollerItem>
            )}
            {!p.loading &&
              p.items.length > 0 &&
              (virtualized ? (
                <>
                  {topPad > 0 && (
                    <div
                      aria-hidden="true"
                      className="h-(--vt-h) shrink-0"
                      style={{ '--vt-h': `${topPad}px` } as CSSProperties}
                    />
                  )}
                  {virtualItems.map((vItem) => {
                    const turn = turns[vItem.index] as Turn;
                    return (
                      <div
                        key={turn.id}
                        data-index={vItem.index}
                        ref={historyVirtualizer.measureElement}
                        className="min-w-0 shrink-0"
                      >
                        {renderTurn(turn, vItem.index)}
                      </div>
                    );
                  })}
                  {bottomPad > 0 && (
                    <div
                      aria-hidden="true"
                      className="h-(--vt-h) shrink-0"
                      style={{ '--vt-h': `${bottomPad}px` } as CSSProperties}
                    />
                  )}
                  {turns.slice(virtualCount).map((turn, offset) => renderTurn(turn, virtualCount + offset))}
                </>
              ) : (
                turns.map((turn, i) => renderTurn(turn, i))
              ))}
            {!p.loading && p.tail}
          </MS.MessageScrollerContent>
        </MS.MessageScrollerViewport>
        {hasContent && (
          <MS.MessageScrollerButton variant="outline" size="sm" behavior={reduce ? 'instant' : 'smooth'}>
            <ArrowDown className="size-3.5" /> 回到底部
          </MS.MessageScrollerButton>
        )}
        <ScrollToLatest userItem={tail?.kind === 'user' ? tail : null} />
      </MS.MessageScroller>
    </MS.MessageScrollerProvider>
  );
}
