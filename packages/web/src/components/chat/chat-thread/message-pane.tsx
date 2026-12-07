import { type OpenUiAction, type OutputFile, type PublicRunQuestion } from '@agentport/shared';
import { ArrowDown, GitBranch, LoaderCircle, RotateCcw } from 'lucide-react';
import { memo, type ReactNode, useEffect, useMemo, useRef } from 'react';

import type { ApprovalRequest } from '../../../lib/api.js';
import { cachedSegmentOpenUi, type ChatItem, latestTopLevelTodos } from '../../../lib/chat-state.js';
import type { RunMetrics } from '../../../lib/chat-store.js';
import { cn } from '../../../lib/cn.js';
import { formatDateTime } from '../../../lib/format.js';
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
import { ApprovalCard, IconBtn, RunMetricsLine, TodoProgress } from './parts.js';
import * as TR from './trace.js';

type UserChatItem = Extract<ChatItem, { kind: 'user' }>;
type Turn = { id: string; user: boolean; items: ChatItem[] };

const HAS_ROOT = /^\s*root\s*=/m;
const REVEAL_CLS =
  'inline-flex shrink-0 opacity-0 transition-opacity duration-150 ease-out-soft group-hover/turn:opacity-100 group-focus-within/turn:opacity-100 has-focus-visible:opacity-100 motion-reduce:transition-none';

function VisibleMessageIdsTracker({ onChange }: { onChange: (ids: string[]) => void }) {
  const { visibleMessageIds } = MS.useMessageScrollerVisibility();
  useEffect(() => onChange(visibleMessageIds), [visibleMessageIds, onChange]);
  return null;
}

function ScrollToLatest({ userItem }: { userItem: UserChatItem | null }) {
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

const EMPTY_APPROVAL_HOSTS = new Map<string, ApprovalRequest>();
const EMPTY_PLACED = new Set<string>();

const openUiSegState = (text: string): 'none' | 'complete' | 'patch' => {
  let hasOpenUi = false;
  for (const seg of cachedSegmentOpenUi(text)) {
    if (seg.kind !== 'openui') continue;
    hasOpenUi = true;
    if (!HAS_ROOT.test(seg.text)) return 'patch';
  }
  return hasOpenUi ? 'complete' : 'none';
};

const itemMessageId = (item: ChatItem) =>
  item.kind === 'notice'
    ? undefined
    : item.kind !== 'tool' && item.messageId !== undefined
      ? item.messageId
      : item.id?.split(':')[0];

function anchoredOutputs(items: ChatItem[], byAnchor?: ReadonlyMap<string, OutputFile[]>) {
  if (!byAnchor) return [];
  const seen = new Set<string>();
  const files: OutputFile[] = [];
  for (const item of items) {
    const ids =
      item.kind === 'tool' ? [itemMessageId(item), item.toolUseId, item.resultMessageId] : [itemMessageId(item)];
    for (const id of ids) {
      if (!id) continue;
      for (const f of byAnchor.get(id) ?? []) {
        const key = `${f.runId}:${f.path}`;
        if (!seen.has(key)) {
          seen.add(key);
          files.push(f);
        }
      }
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

const runTitle = (run: RunMetrics) => (run.endedAt ? { title: `完成于 ${formatDateTime(run.endedAt)}` } : {});

type MessagePaneProps = {
  items: ChatItem[];
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder?: () => void;
  olderDisabled: boolean;
  welcome: ReactNode;
  approvals?: {
    pending: string | null;
    denying?: string | null;
    onApprove: (item: ApprovalRequest) => void;
    onDeny?: (item: ApprovalRequest) => void;
  };
  approvalItems: ApprovalRequest[];
  questionsByToolUseId?: ReadonlyMap<string, PublicRunQuestion>;
  liveRunId?: string | null;
  lastRun: RunMetrics | null;
  historyMetrics: ReadonlyMap<string, RunMetrics>;
  runFooter?: ReactNode;
  currentRunId: string | null;
  runOutputs?: {
    byRun: ReadonlyMap<string, OutputFile[]>;
    byAnchor: ReadonlyMap<string, OutputFile[]>;
    hasNextPage: boolean;
    loadingMore: boolean;
    onLoadMore: () => void;
  };
  onSelectOutput?: (selection: OutputSelection) => void;
  onBranchMessage?: (messageId: string) => void;
  branchingMessageId: string | null;
  onRegenerate?: () => void;
  regenerating?: boolean;
  running: boolean;
  openUi: boolean;
  streaming: boolean;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  openUiSnapshot?: OpenUiSnapshot;
  renderItemHeader?: (item: ChatItem) => ReactNode;
  renderItemFooter?: (item: ChatItem) => ReactNode;
  onVisibleMessageIdsChange?: (ids: string[]) => void;
  scrollPreviousItemPeek?: number;
};

type TurnCtx = {
  structure: ReturnType<typeof TR.buildStructure>;
  toolCtx: TR.ToolCtx;
  running: boolean;
  openUi: boolean;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  openUiSnapshot?: OpenUiSnapshot | undefined;
  historyMetrics: ReadonlyMap<string, RunMetrics>;
  byRun?: ReadonlyMap<string, OutputFile[]> | undefined;
  byAnchor?: ReadonlyMap<string, OutputFile[]> | undefined;
  onSelectOutput?: ((selection: OutputSelection) => void) | undefined;
  onBranchMessage?: ((messageId: string) => void) | undefined;
  branchingMessageId: string | null;
  renderItemHeader?: ((item: ChatItem) => ReactNode) | undefined;
  renderItemFooter?: ((item: ChatItem) => ReactNode) | undefined;
};

type LatestTurnCtx = {
  streaming: boolean;
  previousUiProgram: string | undefined;
  latestOpenUiSnapshot: OpenUiSnapshot | undefined;
  runFooter?: ReactNode;
  lastRun: RunMetrics | null;
  currentRunId: string | null;
  placed: Set<string>;
  approvalItems: ApprovalRequest[];
  onRegenerate?: (() => void) | undefined;
  regenerating?: boolean | undefined;
  outputsHasNextPage?: boolean | undefined;
  outputsLoadingMore?: boolean | undefined;
  onLoadMoreOutputs?: (() => void) | undefined;
};

const TurnView = memo(function TurnView({
  ctx,
  turn,
  index,
  latest,
  nextIsUser,
  latestCtx,
}: {
  ctx: TurnCtx;
  turn: Turn;
  index: number;
  latest: boolean;
  nextIsUser: boolean;
  latestCtx?: LatestTurnCtx | undefined;
}) {
  const { structure, toolCtx } = ctx;
  const firstUser = turn.items.find((i) => i.kind === 'user');
  const messageId = turn.user
    ? turn.items.find((i): i is UserChatItem => i.kind === 'user' && Boolean(i.messageId))?.messageId
    : undefined;
  const turnSelf = firstUser?.kind === 'user' ? firstUser.self !== false : true;
  const assistantText = turn.items.flatMap((i) => (i.kind === 'text' ? [i.text] : [])).join('\n\n');
  const copyReply = assistantText.trim() ? (
    <span className={REVEAL_CLS}>
      <CopyButton value={assistantText} label="复制回复" variant="ghost" />
    </span>
  ) : null;
  const regenerate =
    latest && latestCtx?.onRegenerate ? (
      <IconBtn
        variant="ghost"
        size="icon-sm"
        label="重新生成回复"
        disabled={ctx.running || Boolean(latestCtx.regenerating)}
        onClick={latestCtx.onRegenerate}
        className="shrink-0"
        icon={
          latestCtx.regenerating ? (
            <LoaderCircle className="animate-spin" aria-hidden="true" />
          ) : (
            <RotateCcw aria-hidden="true" />
          )
        }
      />
    ) : null;
  const turnRunId = turn.items.map((i) => (i.kind === 'notice' ? undefined : i.runId)).find((id) => id !== undefined);
  const noReply = turn.user && nextIsUser;
  const outputRunId = turn.user
    ? noReply || latest
      ? turnRunId
      : undefined
    : (turnRunId ?? (latest ? (latestCtx?.currentRunId ?? undefined) : undefined));
  const runFiles = outputRunId
    ? (ctx.byRun?.get(outputRunId) ?? [])
    : !turn.user || noReply || latest
      ? anchoredOutputs(turn.items, ctx.byAnchor)
      : [];
  const historyRun = latest || (turn.user && !noReply) || !turnRunId ? undefined : ctx.historyMetrics.get(turnRunId);
  const persistentRun =
    historyRun !== undefined &&
    (historyRun.status === 'failed' || historyRun.status === 'timeout' || Boolean(historyRun.error));
  const turnTodos = turn.user ? undefined : latestTopLevelTodos(turn.items);
  const foldableRoots = turn.user ? [] : TR.foldableToolRoots(turn.items, structure, toolCtx);
  const foldableIds = new Set(foldableRoots.map((t) => t.toolUseId));
  const isStreaming = latest && Boolean(latestCtx?.streaming);
  const previousUiProgram = isStreaming ? latestCtx?.previousUiProgram : undefined;
  let tracePlaced = false;
  let runningPrevUi = previousUiProgram;
  let partSeq = 0;

  return (
    <MS.MessageScrollerItem messageId={turn.id}>
      <div className={cn('group/turn message-fade-up', index > 0 && 'pt-2')}>
        <Message align={turn.user && turnSelf ? 'end' : 'start'} size="base">
          <MessageContent gap="lg" className="min-w-0 max-w-full [overflow-wrap:anywhere]">
            <span className="sr-only">{turn.user ? (turnSelf ? '我' : '成员') : '助手'}</span>
            <MessageGroup gap="lg" className="min-w-0">
              {turn.items.map((item) => {
                const seq = partSeq++;
                if (item.kind === 'tool') {
                  if (structure.root.has(item.toolUseId)) return null;
                  if (foldableIds.has(item.toolUseId)) {
                    if (tracePlaced) return null;
                    tracePlaced = true;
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
                const itemOpenUi = item.kind === 'text' && (item.uiFormat ? item.uiFormat === 'openui' : ctx.openUi);
                const uiState = topText && itemOpenUi ? openUiSegState(item.text) : 'none';
                const itemStreaming =
                  isStreaming &&
                  (item.kind !== 'text' ||
                    item.messageId === undefined ||
                    (item.uiProgram === undefined && uiState === 'patch'));
                const turnSnap = itemStreaming
                  ? runningPrevUi === previousUiProgram
                    ? latestCtx?.latestOpenUiSnapshot
                    : runningPrevUi === undefined
                      ? ctx.openUiSnapshot
                      : { ...ctx.openUiSnapshot, previousUiProgram: runningPrevUi }
                  : ctx.openUiSnapshot;
                if (topText) {
                  const cand = item.uiProgram ?? (uiState === 'complete' ? item.text : null);
                  if (cand) runningPrevUi = cand;
                }
                const key = `${seq}-${item.kind}`;
                const part = (
                  <MessagePart
                    key={key}
                    item={item}
                    openUi={ctx.openUi}
                    streaming={itemStreaming}
                    onAction={ctx.onAction}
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
                {(latestCtx.runFooter || latestCtx.lastRun || copyReply || regenerate) && (
                  <div className="flex min-w-0 items-start gap-1.5">
                    <div className="min-w-0 flex-1">
                      {latestCtx.runFooter}
                      {latestCtx.lastRun && <RunMetricsLine run={latestCtx.lastRun} {...runTitle(latestCtx.lastRun)} />}
                    </div>
                    {copyReply}
                    {regenerate}
                  </div>
                )}
                {toolCtx.approvals &&
                  latestCtx.approvalItems
                    .filter((a) => !latestCtx.placed.has(a.id))
                    .map((a) => (
                      <ApprovalCard
                        key={a.id}
                        item={a}
                        pending={toolCtx.approvals?.pending ?? null}
                        denying={toolCtx.approvals?.denying ?? null}
                        onApprove={toolCtx.approvals?.onApprove ?? (() => {})}
                        {...defined({ onDeny: toolCtx.approvals?.onDeny })}
                      />
                    ))}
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
              <RunMetricsLine run={historyRun} {...runTitle(historyRun)} />
            </div>
            {copyReply}
          </div>
        ) : (
          !latest && copyReply && <div className="mt-1 flex items-center">{copyReply}</div>
        )}
        {ctx.onSelectOutput && runFiles.length > 0 && (
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-2">
            <RunOutputs files={runFiles} onSelect={ctx.onSelectOutput} />
            {latest && latestCtx?.outputsHasNextPage && (
              <Button
                variant="muted"
                size="none"
                disabled={Boolean(latestCtx.outputsLoadingMore)}
                {...defined({ onClick: latestCtx.onLoadMoreOutputs })}
              >
                <span className="inline-flex h-7 items-center px-1.5">
                  {latestCtx.outputsLoadingMore ? '正在加载…' : '加载更多成果'}
                </span>
              </Button>
            )}
          </div>
        )}
        {ctx.onBranchMessage && messageId && (
          <div className="mt-1 flex justify-end">
            <span className={cn(REVEAL_CLS, ctx.branchingMessageId === messageId && 'opacity-100')}>
              <IconBtn
                variant="ghost"
                size="icon-sm"
                label="从这条消息分支"
                disabled={ctx.branchingMessageId !== null || ctx.running}
                onClick={() => ctx.onBranchMessage?.(messageId)}
                icon={
                  ctx.branchingMessageId === messageId ? (
                    <LoaderCircle className="animate-spin" aria-hidden="true" />
                  ) : (
                    <GitBranch aria-hidden="true" />
                  )
                }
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
  const prevTurns = useRef<Turn[]>([]);
  const turns = useMemo(() => {
    const out: Turn[] = [];
    for (const [i, item] of p.items.entries()) {
      const prev = out.at(-1);
      if (item.kind !== 'user' && prev && !prev.user) prev.items.push(item);
      else out.push({ id: item.id ?? `turn-${i}`, user: item.kind === 'user', items: [item] });
    }
    if ((Boolean(p.lastRun) || p.running || p.approvalItems.length > 0) && out.at(-1)?.user) {
      out.push({ id: `turn-${p.items.length}`, user: false, items: [] });
    }
    const prevList = prevTurns.current;
    for (let i = 0; i < out.length; i += 1) {
      const next = out[i] as Turn;
      const prev = prevList[i];
      if (
        prev &&
        prev.id === next.id &&
        prev.user === next.user &&
        prev.items.length === next.items.length &&
        prev.items.every((it, j) => it === next.items[j])
      ) {
        out[i] = prev;
      }
    }
    prevTurns.current = out;
    return out;
  }, [p.items, p.lastRun, p.running, p.approvalItems]);
  const prevTools = useRef<TR.ToolItem[]>([]);
  const tools = useMemo(() => TR.stableTools(p.items, prevTools.current), [p.items]);
  prevTools.current = tools;
  const structure = useMemo(() => TR.buildStructure(tools), [tools]);
  const latestTurn = turns.at(-1);
  const previousUiProgram = useMemo(() => {
    if (!p.streaming) return undefined;
    for (let ti = turns.length - 2; ti >= 0; ti -= 1) {
      const t = turns[ti];
      if (!t || t.user) continue;
      for (let ii = t.items.length - 1; ii >= 0; ii -= 1) {
        const it = t.items[ii];
        if (it?.kind === 'text' && it.parentToolUseId === undefined && it.uiProgram) return it.uiProgram;
      }
    }
    return undefined;
  }, [turns, p.streaming]);
  const latestOpenUiSnapshot = useMemo(
    () => (previousUiProgram === undefined ? p.openUiSnapshot : { ...p.openUiSnapshot, previousUiProgram }),
    [p.openUiSnapshot, previousUiProgram],
  );
  const prevLatestTools = useRef<TR.ToolItem[]>([]);
  const latestTools = useMemo(() => {
    if (!p.approvals || p.approvalItems.length === 0 || !latestTurn || latestTurn.user) {
      prevLatestTools.current = TR.NO_KIDS;
      return TR.NO_KIDS;
    }
    return (prevLatestTools.current = TR.stableTools(latestTurn.items, prevLatestTools.current));
  }, [p.approvals, p.approvalItems.length, latestTurn]);
  const approvalHosts = useMemo(
    () =>
      latestTools.length === 0 || !p.approvals || p.approvalItems.length === 0
        ? EMPTY_APPROVAL_HOSTS
        : TR.assignApprovals(latestTools, p.approvalItems),
    [latestTools, p.approvalItems, p.approvals],
  );
  const placed = useMemo(
    () => (approvalHosts.size === 0 ? EMPTY_PLACED : new Set([...approvalHosts.values()].map((a) => a.id))),
    [approvalHosts],
  );
  const toolCtx = useMemo<TR.ToolCtx>(
    () => ({
      approvalHosts,
      approvals: p.approvals,
      questions: p.questionsByToolUseId,
      liveRunId: p.liveRunId ?? null,
    }),
    [approvalHosts, p.approvals, p.questionsByToolUseId, p.liveRunId],
  );
  const turnCtx = useMemo<TurnCtx>(
    () => ({
      structure,
      toolCtx,
      running: p.running,
      openUi: p.openUi,
      onAction: p.onAction,
      openUiSnapshot: p.openUiSnapshot,
      historyMetrics: p.historyMetrics,
      byRun: p.runOutputs?.byRun,
      byAnchor: p.runOutputs?.byAnchor,
      onSelectOutput: p.onSelectOutput,
      onBranchMessage: p.onBranchMessage,
      branchingMessageId: p.branchingMessageId,
      renderItemHeader: p.renderItemHeader,
      renderItemFooter: p.renderItemFooter,
    }),
    [
      structure,
      toolCtx,
      p.running,
      p.openUi,
      p.onAction,
      p.openUiSnapshot,
      p.historyMetrics,
      p.runOutputs?.byRun,
      p.runOutputs?.byAnchor,
      p.onSelectOutput,
      p.onBranchMessage,
      p.branchingMessageId,
      p.renderItemHeader,
      p.renderItemFooter,
    ],
  );
  const latestCtx = useMemo<LatestTurnCtx>(
    () => ({
      streaming: p.streaming,
      previousUiProgram,
      latestOpenUiSnapshot,
      runFooter: p.runFooter,
      lastRun: p.lastRun,
      currentRunId: p.currentRunId,
      placed,
      approvalItems: p.approvalItems,
      onRegenerate: p.onRegenerate,
      regenerating: p.regenerating,
      outputsHasNextPage: p.runOutputs?.hasNextPage,
      outputsLoadingMore: p.runOutputs?.loadingMore,
      onLoadMoreOutputs: p.runOutputs?.onLoadMore,
    }),
    [
      p.streaming,
      previousUiProgram,
      latestOpenUiSnapshot,
      p.runFooter,
      p.lastRun,
      p.currentRunId,
      placed,
      p.approvalItems,
      p.onRegenerate,
      p.regenerating,
      p.runOutputs?.hasNextPage,
      p.runOutputs?.loadingMore,
      p.runOutputs?.onLoadMore,
    ],
  );
  const tail = p.items.at(-1);

  return (
    <MS.MessageScrollerProvider
      autoScroll
      defaultScrollPosition="end"
      scrollEdgeThreshold={80}
      {...defined({ scrollPreviousItemPeek: p.scrollPreviousItemPeek })}
    >
      {p.onVisibleMessageIdsChange && <VisibleMessageIdsTracker onChange={p.onVisibleMessageIdsChange} />}
      <MS.MessageScroller className="h-auto flex-1">
        <MS.MessageScrollerViewport aria-label="对话消息">
          {p.onLoadOlder && (p.hasOlder || p.loadingOlder) && (
            <div className="mx-auto flex w-full max-w-220 justify-center px-6 pt-4">
              <Button
                variant="outline"
                size="sm"
                disabled={p.loadingOlder || p.olderDisabled}
                aria-busy={p.loadingOlder}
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
            {!p.loading && !p.error && p.items.length === 0 && p.welcome && (
              <MS.MessageScrollerItem messageId="welcome" className="flex flex-1 flex-col">
                {p.welcome}
              </MS.MessageScrollerItem>
            )}
            {!p.loading &&
              p.items.length > 0 &&
              turns.map((turn, i) => {
                const latest = i === turns.length - 1;
                return (
                  <TurnView
                    key={turn.id}
                    ctx={turnCtx}
                    turn={turn}
                    index={i}
                    latest={latest}
                    nextIsUser={turns[i + 1]?.user === true}
                    latestCtx={latest ? latestCtx : undefined}
                  />
                );
              })}
          </MS.MessageScrollerContent>
        </MS.MessageScrollerViewport>
        {p.items.length > 0 && (
          <MS.MessageScrollerButton variant="outline" size="sm" behavior={reduce ? 'instant' : 'smooth'}>
            <ArrowDown className="size-3.5" /> 回到底部
          </MS.MessageScrollerButton>
        )}
        <ScrollToLatest userItem={tail?.kind === 'user' ? tail : null} />
      </MS.MessageScroller>
    </MS.MessageScrollerProvider>
  );
}
