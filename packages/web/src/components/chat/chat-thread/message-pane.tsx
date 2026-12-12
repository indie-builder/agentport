import { type OpenUiAction, type OutputFile, type PublicRunQuestion } from '@agentport/shared';
import { ArrowDown, GitBranch, RotateCcw } from 'lucide-react';
import { memo, type ReactNode, useEffect, useMemo, useRef } from 'react';

import type { ApprovalRequest } from '../../../lib/api.js';
import { cachedSegmentOpenUi, type ChatItem, latestTopLevelTodos } from '../../../lib/chat-state.js';
import type { RunMetrics } from '../../../lib/chat-store.js';
import { cn } from '../../../lib/cn.js';
import { useReducedMotion } from '../../../lib/use-reduced-motion.js';
import { CopyButton } from '../../copy-button.js';
import { RunOutputs } from '../../run/run-outputs.js';
import { ErrorState, LoadingState } from '../../states.js';
import { Button } from '../../ui/button.js';
import * as MS from '../../ui/message-scroller.js';
import { Message, MessageContent, MessageGroup } from '../../ui/message.js';
import { defined } from '../../ui/part-class.js';
import type { OutputSelection } from '../conversation-outputs.js';
import { MessagePart, type OpenUiSnapshot } from './message-part.js';
import { ApprovalCard, type ApprovalOps, IconBtn, RunMetricsLine, SpinIcon, TodoProgress } from './parts.js';
import * as TR from './trace.js';

type UserItem = Extract<ChatItem, { kind: 'user' }>;
type Turn = { id: string; user: boolean; items: ChatItem[] };
export type ChatPaneFeatures = {
  approvals?: ApprovalOps | undefined;
  approvalItems?: ApprovalRequest[] | undefined;
  questionsByToolUseId?: ReadonlyMap<string, PublicRunQuestion> | undefined;
  liveRunId?: string | null | undefined;
  lastRun?: RunMetrics | null | undefined;
  historyMetrics?: ReadonlyMap<string, RunMetrics> | undefined;
  runFooter?: ReactNode;
  currentRunId?: string | null | undefined;
  runOutputs?: {
    byRun: ReadonlyMap<string, OutputFile[]>;
    byAnchor: ReadonlyMap<string, OutputFile[]>;
    hasNextPage: boolean;
    loadingMore: boolean;
    onLoadMore: () => void;
  };
  onSelectOutput?: ((selection: OutputSelection) => void) | undefined;
  onBranchMessage?: ((messageId: string) => void) | undefined;
  branchingMessageId?: string | null | undefined;
  onRegenerate?: (() => void) | undefined;
  regenerating?: boolean | undefined;
  openUi?: boolean | undefined;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  openUiSnapshot?: OpenUiSnapshot | undefined;
};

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

const HAS_ROOT = /^\s*root\s*=/m;
const REVEAL_CLS =
  'inline-flex shrink-0 opacity-0 transition-opacity duration-150 ease-out-soft group-hover/turn:opacity-100 group-focus-within/turn:opacity-100 has-focus-visible:opacity-100 motion-reduce:transition-none';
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
const EMPTY_TOOLS: TR.ToolItem[] = [];

type PanePrefixCache = {
  prefixItems: ChatItem[];
  prefixLen: number;
  historyTurns: Turn[];
  historyTools: TR.ToolItem[];
  historyPrevUi: string | undefined;
  tailTurn: Turn | null;
  trailingTurn: Turn | null;
  tailTools: TR.ToolItem[];
};

const sameTurn = (a: Turn | undefined, b: Turn) =>
  a !== undefined &&
  a.id === b.id &&
  a.user === b.user &&
  a.items.length === b.items.length &&
  a.items.every((it, j) => it === b.items[j]);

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

function buildTurnsRange(items: readonly ChatItem[], end: number, prev: readonly Turn[]): Turn[] {
  if (end === 0) return EMPTY_TURNS;
  const out: Turn[] = [];
  for (let i = 0; i < end; i += 1) {
    const item = items[i] as ChatItem;
    const last = out.at(-1);
    if (item.kind !== 'user' && last && !last.user) last.items.push(item);
    else out.push({ id: item.id ?? `turn-${i}`, user: item.kind === 'user', items: [item] });
  }
  for (let i = 0; i < out.length; i += 1) {
    const next = out[i] as Turn;
    if (sameTurn(prev[i], next)) out[i] = prev[i] as Turn;
  }
  return out;
}

function VisibleTracker({ onChange }: { onChange: (ids: string[]) => void }) {
  const { visibleMessageIds } = MS.useMessageScrollerVisibility();
  useEffect(() => onChange(visibleMessageIds), [visibleMessageIds, onChange]);
  return null;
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

const openUiSegState = (text: string): 'none' | 'complete' | 'patch' => {
  let has = false;
  for (const seg of cachedSegmentOpenUi(text)) {
    if (seg.kind !== 'openui') continue;
    has = true;
    if (!HAS_ROOT.test(seg.text)) return 'patch';
  }
  return has ? 'complete' : 'none';
};

const itemMsgId = (i: ChatItem) =>
  i.kind === 'notice' ? undefined : i.kind !== 'tool' && i.messageId !== undefined ? i.messageId : i.id?.split(':')[0];

function anchoredOutputs(items: ChatItem[], byAnchor?: ReadonlyMap<string, OutputFile[]>) {
  if (!byAnchor) return [];
  const seen = new Map<string, OutputFile>();
  for (const i of items) {
    for (const id of i.kind === 'tool' ? [itemMsgId(i), i.toolUseId, i.resultMessageId] : [itemMsgId(i)]) {
      if (!id) continue;
      for (const f of byAnchor.get(id) ?? []) seen.set(`${f.runId}:${f.path}`, f);
    }
  }
  return [...seen.values()].sort((a, b) => a.path.localeCompare(b.path));
}

type HistoryChatFeatures = Pick<
  ChatPaneFeatures,
  | 'historyMetrics'
  | 'onSelectOutput'
  | 'onBranchMessage'
  | 'branchingMessageId'
  | 'openUi'
  | 'onAction'
  | 'openUiSnapshot'
> & {
  runOutputs?: Pick<NonNullable<ChatPaneFeatures['runOutputs']>, 'byRun' | 'byAnchor'> | undefined;
};

type TurnCtx = {
  structure: ReturnType<typeof TR.buildStructure>;
  toolCtx: TR.ToolCtx;
  running: boolean;
  chat?: HistoryChatFeatures | undefined;
  renderItemHeader?: ((item: ChatItem) => ReactNode) | undefined;
  renderItemFooter?: ((item: ChatItem) => ReactNode) | undefined;
};

type LatestCtx = {
  streaming: boolean;
  prevUi: string | undefined;
  latestSnap: OpenUiSnapshot | undefined;
  placed: Set<string>;
  approvalItems: ApprovalRequest[];
  currentRunId?: string | null | undefined;
  lastRun?: RunMetrics | null | undefined;
  runFooter?: ReactNode;
  onRegenerate?: (() => void) | undefined;
  regenerating?: boolean | undefined;
  outputsPagination?:
    Pick<NonNullable<ChatPaneFeatures['runOutputs']>, 'hasNextPage' | 'loadingMore' | 'onLoadMore'> | undefined;
};

const TurnView = memo(function TurnView(p: {
  ctx: TurnCtx;
  turn: Turn;
  index: number;
  latest: boolean;
  nextIsUser: boolean;
  latestCtx?: LatestCtx | undefined;
}) {
  const { ctx, turn, latest, nextIsUser, latestCtx } = p;
  const { structure, toolCtx, chat } = ctx;
  const openUi = chat?.openUi ?? false;
  const firstUser = turn.items.find((i): i is UserItem => i.kind === 'user');
  const messageId = turn.user
    ? turn.items.find((i): i is UserItem => i.kind === 'user' && Boolean(i.messageId))?.messageId
    : undefined;
  const turnSelf = firstUser ? firstUser.self !== false : true;
  const assistantText = turn.items.flatMap((i) => (i.kind === 'text' ? [i.text] : [])).join('\n\n');
  const copyReply = assistantText.trim() ? (
    <span className={REVEAL_CLS}>
      <CopyButton value={assistantText} label="复制回复" variant="ghost" />
    </span>
  ) : null;
  const turnRunId = turn.items.map((i) => (i.kind === 'notice' ? undefined : i.runId)).find((id) => id !== undefined);
  const noReply = turn.user && nextIsUser;
  const outputRunId = turn.user
    ? noReply || latest
      ? turnRunId
      : undefined
    : (turnRunId ?? (latest ? (latestCtx?.currentRunId ?? undefined) : undefined));
  const runFiles = outputRunId
    ? (chat?.runOutputs?.byRun.get(outputRunId) ?? [])
    : !turn.user || noReply || latest
      ? anchoredOutputs(turn.items, chat?.runOutputs?.byAnchor)
      : [];
  const historyRun = latest || (turn.user && !noReply) || !turnRunId ? undefined : chat?.historyMetrics?.get(turnRunId);
  const persistentRun =
    historyRun !== undefined &&
    (historyRun.status === 'failed' || historyRun.status === 'timeout' || Boolean(historyRun.error));
  const turnTodos = turn.user ? undefined : latestTopLevelTodos(turn.items);
  const foldableRoots = turn.user ? [] : TR.foldableToolRoots(turn.items, structure, toolCtx);
  const foldableIds = new Set(foldableRoots.map((t) => t.toolUseId));
  const isStreaming = latest && Boolean(latestCtx?.streaming);
  const prevUi = isStreaming ? latestCtx?.prevUi : undefined;
  const approvals = toolCtx.approvals;
  const firstFoldableIdx = turn.items.findIndex(
    (it) => it.kind === 'tool' && !structure.root.has(it.toolUseId) && foldableIds.has(it.toolUseId),
  );
  const prevUiBefore: (string | undefined)[] = [];
  let curPrevUi = prevUi;
  for (const it of turn.items) {
    prevUiBefore.push(curPrevUi);
    if (isStreaming && it.kind === 'text' && it.parentToolUseId === undefined) {
      const st = (it.uiFormat ? it.uiFormat === 'openui' : openUi) ? openUiSegState(it.text) : 'none';
      curPrevUi = it.uiProgram ?? (st === 'complete' ? it.text : null) ?? curPrevUi;
    }
  }

  return (
    <MS.MessageScrollerItem messageId={turn.id}>
      <div className={cn('group/turn message-fade-up', p.index > 0 && 'pt-2', !latest && 'cv-turn')}>
        <Message align={turn.user && turnSelf ? 'end' : 'start'} size="base">
          <MessageContent gap="lg" className="min-w-0 max-w-full [overflow-wrap:anywhere]">
            <span className="sr-only">{turn.user ? (turnSelf ? '我' : '成员') : '助手'}</span>
            <MessageGroup gap="lg" className="min-w-0">
              {turn.items.map((item, seq) => {
                if (item.kind === 'tool') {
                  if (structure.root.has(item.toolUseId)) return null;
                  if (foldableIds.has(item.toolUseId)) {
                    if (seq !== firstFoldableIdx) return null;
                    return (
                      <TR.TurnTrace
                        key={`trace-${turn.id}`}
                        roots={foldableRoots}
                        kids={structure.kids}
                        ctx={toolCtx}
                        live={latest && ctx.running}
                      />
                    );
                  }
                  return (
                    <TR.ToolGroup
                      key={item.toolUseId}
                      tool={item}
                      kids={structure.kids.get(item.toolUseId) ?? TR.NO_KIDS}
                      ctx={toolCtx}
                    />
                  );
                }
                const header = ctx.renderItemHeader?.(item);
                const footer = ctx.renderItemFooter?.(item);
                const topText = isStreaming && item.kind === 'text' && item.parentToolUseId === undefined;
                const uiState =
                  topText && (item.uiFormat ? item.uiFormat === 'openui' : openUi) ? openUiSegState(item.text) : 'none';
                const itemStreaming =
                  isStreaming &&
                  (item.kind !== 'text' ||
                    item.messageId === undefined ||
                    (item.uiProgram === undefined && uiState === 'patch'));
                const itemPrevUi = prevUiBefore[seq];
                const turnSnap = itemStreaming
                  ? itemPrevUi === prevUi
                    ? latestCtx?.latestSnap
                    : itemPrevUi === undefined
                      ? chat?.openUiSnapshot
                      : { ...chat?.openUiSnapshot, previousUiProgram: itemPrevUi }
                  : chat?.openUiSnapshot;
                const key = item.id ?? `${turn.id}-${seq}-${item.kind}`;
                const part = (
                  <MessagePart
                    key={key}
                    item={item}
                    openUi={openUi}
                    streaming={itemStreaming}
                    onAction={chat?.onAction}
                    {...defined({ openUiSnapshot: turnSnap })}
                  />
                );
                return !header && !footer ? (
                  part
                ) : (
                  <div key={key} className="flex min-w-0 flex-col gap-1.5">
                    {header}
                    {part}
                    {footer}
                  </div>
                );
              })}
            </MessageGroup>
            {turnTodos && <TodoProgress todos={turnTodos} />}
            {!turn.user && latest && latestCtx && (
              <>
                {(latestCtx.runFooter || latestCtx.lastRun || copyReply || latestCtx.onRegenerate) && (
                  <div className="flex min-w-0 items-start gap-1.5">
                    <div className="min-w-0 flex-1">
                      {latestCtx.runFooter}
                      {latestCtx.lastRun && <RunMetricsLine run={latestCtx.lastRun} />}
                    </div>
                    {copyReply}
                    {latestCtx.onRegenerate && (
                      <IconBtn
                        variant="ghost"
                        size="icon-sm"
                        label="重新生成回复"
                        disabled={ctx.running || Boolean(latestCtx.regenerating)}
                        onClick={latestCtx.onRegenerate}
                        className="shrink-0"
                        icon={
                          <SpinIcon busy={Boolean(latestCtx.regenerating)} icon={<RotateCcw aria-hidden="true" />} />
                        }
                      />
                    )}
                  </div>
                )}
                {approvals &&
                  latestCtx.approvalItems
                    .filter((a) => !latestCtx.placed.has(a.id))
                    .map((a) => <ApprovalCard key={a.id} item={a} ops={approvals} />)}
              </>
            )}
          </MessageContent>
        </Message>
        {historyRun ? (
          <div
            className={cn(
              'mt-1 flex min-w-0 items-start gap-1.5 transition-opacity duration-150 ease-out-soft motion-reduce:transition-none',
              persistentRun
                ? 'opacity-100'
                : 'opacity-0 group-focus-within/turn:opacity-100 group-hover/turn:opacity-100 pointer-coarse:opacity-100',
            )}
          >
            <div className="min-w-0 flex-1">
              <RunMetricsLine run={historyRun} />
            </div>
            {copyReply}
          </div>
        ) : (
          !latest && copyReply && <div className="mt-1 flex items-center">{copyReply}</div>
        )}
        {chat?.onSelectOutput && runFiles.length > 0 && (
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-2">
            <RunOutputs files={runFiles} onSelect={chat.onSelectOutput} />
            {latest && latestCtx?.outputsPagination?.hasNextPage && (
              <Button
                variant="muted"
                size="none"
                disabled={latestCtx.outputsPagination.loadingMore}
                onClick={latestCtx.outputsPagination.onLoadMore}
              >
                <span className="inline-flex h-7 items-center px-1.5">
                  {latestCtx.outputsPagination.loadingMore ? '正在加载…' : '加载更多成果'}
                </span>
              </Button>
            )}
          </div>
        )}
        {chat?.onBranchMessage && messageId && (
          <div className="mt-1 flex justify-end">
            <span className={cn(REVEAL_CLS, chat.branchingMessageId === messageId && 'opacity-100')}>
              <IconBtn
                variant="ghost"
                size="icon-sm"
                label="从这条消息分支"
                disabled={chat.branchingMessageId != null || ctx.running}
                onClick={() => chat.onBranchMessage?.(messageId)}
                icon={<SpinIcon busy={chat.branchingMessageId === messageId} icon={<GitBranch aria-hidden="true" />} />}
              />
            </span>
          </div>
        )}
      </div>
    </MS.MessageScrollerItem>
  );
});

export function MessagePane(p: MessagePaneProps) {
  const reduce = useReducedMotion();
  const c = p.chat;
  const approvalItems = c?.approvalItems ?? EMPTY_APPROVALS;
  const hasTail = Boolean(p.hasTail);
  const running = p.running ?? false;
  const streaming = p.streaming ?? false;
  const needTrailingTurn = !hasTail && (Boolean(c?.lastRun) || running || approvalItems.length > 0);
  const prefixCache = useRef<PanePrefixCache>({
    prefixItems: [],
    prefixLen: 0,
    historyTurns: EMPTY_TURNS,
    historyTools: EMPTY_TOOLS,
    historyPrevUi: undefined,
    tailTurn: null,
    trailingTurn: null,
    tailTools: EMPTY_TOOLS,
  });

  const { turns, historyTools, tailTools, historyPrevUi } = useMemo(() => {
    const items = p.items;
    const prev = prefixCache.current;
    const tailStart = hasTail ? items.length : findTailStart(items);
    let prefixMatched = prev.prefixLen === tailStart;
    if (prefixMatched) {
      for (let i = 0; i < tailStart; i += 1) {
        if (items[i] !== prev.prefixItems[i]) {
          prefixMatched = false;
          break;
        }
      }
    }

    let historyTurns: Turn[];
    let historyTools: TR.ToolItem[];
    let historyPrevUi: string | undefined;
    if (prefixMatched) {
      historyTurns = prev.historyTurns;
      historyTools = prev.historyTools;
      historyPrevUi = prev.historyPrevUi;
    } else {
      historyTurns = buildTurnsRange(items, tailStart, prev.historyTurns);
      const nextHistTools: TR.ToolItem[] = [];
      for (let i = 0; i < tailStart; i += 1) {
        const it = items[i];
        if (it?.kind === 'tool') nextHistTools.push(it);
      }
      historyTools =
        nextHistTools.length === prev.historyTools.length && nextHistTools.every((t, i) => t === prev.historyTools[i])
          ? prev.historyTools
          : nextHistTools;
      historyPrevUi = findPrevUiInTurns(historyTurns);
    }

    let tailTurn: Turn | null = null;
    const tailTools: TR.ToolItem[] = [];
    if (tailStart < items.length) {
      const first = items[tailStart] as ChatItem;
      const tailItems = items.slice(tailStart);
      const nextTail: Turn = { id: first.id ?? `turn-${tailStart}`, user: first.kind === 'user', items: tailItems };
      tailTurn = sameTurn(prev.tailTurn ?? undefined, nextTail) ? prev.tailTurn : nextTail;
      for (const it of tailItems) if (it.kind === 'tool') tailTools.push(it);
    }

    const tailToolsSame =
      tailTools.length === prev.tailTools.length && tailTools.every((t, i) => t === prev.tailTools[i]);
    const stableTailTools = tailToolsSame ? prev.tailTools : tailTools;

    const addTrailing = needTrailingTurn && tailTurn?.user === true;
    let trailingTurn: Turn | null = null;
    if (addTrailing) {
      const id = `turn-${items.length}`;
      trailingTurn =
        prev.trailingTurn && prev.trailingTurn.id === id ? prev.trailingTurn : { id, user: false, items: [] };
    }

    const turns =
      tailTurn === null
        ? historyTurns
        : trailingTurn !== null
          ? [...historyTurns, tailTurn, trailingTurn]
          : [...historyTurns, tailTurn];

    prefixCache.current = {
      prefixItems: items,
      prefixLen: tailStart,
      historyTurns,
      historyTools,
      historyPrevUi,
      tailTurn,
      trailingTurn,
      tailTools: stableTailTools,
    };

    return { turns, historyTools, tailTools: stableTailTools, historyPrevUi };
  }, [p.items, needTrailingTurn, hasTail]);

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
      renderItemHeader: p.renderItemHeader,
      renderItemFooter: p.renderItemFooter,
    }),
    [historyStructure, running, historyChat, p.renderItemHeader, p.renderItemFooter],
  );
  const latestTurnCtx = useMemo<TurnCtx>(
    () => ({
      structure: tailStructure,
      toolCtx: latestToolCtx,
      running,
      chat: historyChat,
      renderItemHeader: p.renderItemHeader,
      renderItemFooter: p.renderItemFooter,
    }),
    [tailStructure, latestToolCtx, running, historyChat, p.renderItemHeader, p.renderItemFooter],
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

  return (
    <MS.MessageScrollerProvider
      autoScroll
      defaultScrollPosition="end"
      scrollEdgeThreshold={80}
      {...defined({ scrollPreviousItemPeek: p.scrollPreviousItemPeek })}
    >
      {p.onVisibleMessageIdsChange && <VisibleTracker onChange={p.onVisibleMessageIdsChange} />}
      <MS.MessageScroller className="h-auto flex-1">
        <MS.MessageScrollerViewport aria-label="对话消息">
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
          <MS.MessageScrollerContent gap="sm" padding={p.welcome ? 'x' : 'xy'} className="mx-auto w-full max-w-220">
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
              turns.map((turn, i) => {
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
              })}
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
