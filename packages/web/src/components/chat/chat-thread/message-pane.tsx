import {
  type OpenUiAction,
  type OutputFile,
  type PublicRunQuestion,
  segmentOpenUi,
} from '@agentport/shared';
import { ArrowDown, GitBranch, LoaderCircle, RotateCcw } from 'lucide-react';
import { useReducedMotion } from 'motion/react';
import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import type { ApprovalRequest } from '../../../lib/api.js';
import { type ChatItem, latestTopLevelTodos } from '../../../lib/chat-state.js';
import type { RunMetrics } from '../../../lib/chat-store.js';
import { cn } from '../../../lib/cn.js';
import { formatDateTime } from '../../../lib/format.js';
import { CopyButton } from '../../copy-button.js';
import { RunOutputs } from '../../run/run-outputs.js';
import { ErrorState, LoadingState } from '../../states.js';
import { Button } from '../../ui/button.js';
import { Message, MessageContent, MessageGroup } from '../../ui/message.js';
import * as MS from '../../ui/message-scroller.js';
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

const openUiSegState = (text: string): 'none' | 'complete' | 'patch' => {
  const segs = segmentOpenUi(text, true).filter((s) => s.kind === 'openui');
  return segs.length === 0
    ? 'none'
    : segs.every((s) => HAS_ROOT.test(s.text))
      ? 'complete'
      : 'patch';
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
      item.kind === 'tool'
        ? [itemMessageId(item), item.toolUseId, item.resultMessageId]
        : [itemMessageId(item)];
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

const runTitle = (run: RunMetrics) =>
  run.endedAt ? { title: `完成于 ${formatDateTime(run.endedAt)}` } : {};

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
  p: MessagePaneProps;
  structure: ReturnType<typeof TR.buildStructure>;
  toolCtx: TR.ToolCtx;
  placed: Set<string>;
  previousUiProgram: string | undefined;
  latestOpenUiSnapshot: OpenUiSnapshot | undefined;
};

function TurnView({
  ctx,
  turn,
  index,
  latest,
  nextIsUser,
}: {
  ctx: TurnCtx;
  turn: Turn;
  index: number;
  latest: boolean;
  nextIsUser: boolean;
}) {
  const { p, structure, toolCtx, placed, previousUiProgram, latestOpenUiSnapshot } = ctx;
  const firstUser = turn.items.find((i) => i.kind === 'user');
  const messageId = turn.user
    ? turn.items.find((i): i is UserChatItem => i.kind === 'user' && Boolean(i.messageId))
        ?.messageId
    : undefined;
  const turnSelf = firstUser?.kind === 'user' ? firstUser.self !== false : true;
  const assistantText = turn.items.flatMap((i) => (i.kind === 'text' ? [i.text] : [])).join('\n\n');
  const copyReply = assistantText.trim() ? (
    <span className={REVEAL_CLS}>
      <CopyButton value={assistantText} label="复制回复" variant="ghost" />
    </span>
  ) : null;
  const regenerate =
    p.onRegenerate && latest ? (
      <IconBtn
        variant="ghost"
        size="icon-sm"
        label="重新生成回复"
        disabled={p.running || Boolean(p.regenerating)}
        onClick={p.onRegenerate}
        className="shrink-0"
        icon={
          p.regenerating ? (
            <LoaderCircle className="animate-spin" aria-hidden="true" />
          ) : (
            <RotateCcw aria-hidden="true" />
          )
        }
      />
    ) : null;
  const turnRunId = turn.items
    .map((i) => (i.kind === 'notice' ? undefined : i.runId))
    .find((id) => id !== undefined);
  const noReply = turn.user && nextIsUser;
  const outputRunId = turn.user
    ? noReply || latest
      ? turnRunId
      : undefined
    : (turnRunId ?? (latest ? (p.currentRunId ?? undefined) : undefined));
  const runFiles = outputRunId
    ? (p.runOutputs?.byRun.get(outputRunId) ?? [])
    : !turn.user || noReply || latest
      ? anchoredOutputs(turn.items, p.runOutputs?.byAnchor)
      : [];
  const historyRun =
    latest || (turn.user && !noReply) || !turnRunId ? undefined : p.historyMetrics.get(turnRunId);
  const persistentRun =
    historyRun !== undefined &&
    (historyRun.status === 'failed' ||
      historyRun.status === 'timeout' ||
      Boolean(historyRun.error));
  const turnTodos = turn.user ? undefined : latestTopLevelTodos(turn.items);
  const foldableRoots = turn.user ? [] : TR.foldableToolRoots(turn.items, structure, toolCtx);
  const foldableIds = new Set(foldableRoots.map((t) => t.toolUseId));
  let tracePlaced = false;
  let runningPrevUi = latest && p.streaming ? previousUiProgram : undefined;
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
                        live={latest && p.running}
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
                const header = p.renderItemHeader?.(item);
                const footer = p.renderItemFooter?.(item);
                const topText =
                  latest &&
                  p.streaming &&
                  item.kind === 'text' &&
                  item.parentToolUseId === undefined;
                const uiState = topText ? openUiSegState(item.text) : 'none';
                const itemStreaming =
                  latest &&
                  p.streaming &&
                  (item.kind !== 'text' ||
                    item.messageId === undefined ||
                    (item.uiProgram === undefined && uiState === 'patch'));
                const turnSnap = itemStreaming
                  ? runningPrevUi === previousUiProgram
                    ? latestOpenUiSnapshot
                    : runningPrevUi === undefined
                      ? p.openUiSnapshot
                      : { ...p.openUiSnapshot, previousUiProgram: runningPrevUi }
                  : p.openUiSnapshot;
                if (topText) {
                  const cand = item.uiProgram ?? (uiState === 'complete' ? item.text : null);
                  if (cand) runningPrevUi = cand;
                }
                const key = `${seq}-${item.kind}`;
                const part = (
                  <MessagePart
                    key={key}
                    item={item}
                    openUi={p.openUi}
                    streaming={itemStreaming}
                    onAction={p.onAction}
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
            {!turn.user && latest && (
              <>
                {(p.runFooter || p.lastRun || copyReply || regenerate) && (
                  <div className="flex min-w-0 items-start gap-1.5">
                    <div className="min-w-0 flex-1">
                      {p.runFooter}
                      {p.lastRun && <RunMetricsLine run={p.lastRun} {...runTitle(p.lastRun)} />}
                    </div>
                    {copyReply}
                    {regenerate}
                  </div>
                )}
                {toolCtx.approvals &&
                  p.approvalItems
                    .filter((a) => !placed.has(a.id))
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
        {p.onSelectOutput && runFiles.length > 0 && (
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-2">
            <RunOutputs files={runFiles} onSelect={p.onSelectOutput} />
            {latest && p.runOutputs?.hasNextPage && (
              <Button
                variant="muted"
                size="none"
                disabled={p.runOutputs.loadingMore}
                onClick={p.runOutputs.onLoadMore}
              >
                <span className="inline-flex h-7 items-center px-1.5">
                  {p.runOutputs.loadingMore ? '正在加载…' : '加载更多成果'}
                </span>
              </Button>
            )}
          </div>
        )}
        {p.onBranchMessage && messageId && (
          <div className="mt-1 flex justify-end">
            <span className={cn(REVEAL_CLS, p.branchingMessageId === messageId && 'opacity-100')}>
              <IconBtn
                variant="ghost"
                size="icon-sm"
                label="从这条消息分支"
                disabled={p.branchingMessageId !== null || p.running}
                onClick={() => p.onBranchMessage?.(messageId)}
                icon={
                  p.branchingMessageId === messageId ? (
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
}

export function MessagePane(p: MessagePaneProps) {
  const reduce = useReducedMotion();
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
        if (it?.kind === 'text' && it.parentToolUseId === undefined && it.uiProgram)
          return it.uiProgram;
      }
    }
    return undefined;
  }, [turns, p.streaming]);
  const latestOpenUiSnapshot = useMemo(
    () =>
      previousUiProgram === undefined
        ? p.openUiSnapshot
        : { ...p.openUiSnapshot, previousUiProgram },
    [p.openUiSnapshot, previousUiProgram],
  );
  const approvalHosts = useMemo(
    () =>
      !latestTurn || latestTurn.user
        ? new Map<string, ApprovalRequest>()
        : TR.assignApprovals(
            latestTurn.items.filter(TR.isTool),
            p.approvals ? p.approvalItems : [],
          ),
    [latestTurn, p.approvalItems, p.approvals],
  );
  const placed = useMemo(
    () => new Set([...approvalHosts.values()].map((a) => a.id)),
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
  const turnCtx: TurnCtx = {
    p,
    structure,
    toolCtx,
    placed,
    previousUiProgram,
    latestOpenUiSnapshot,
  };
  const tail = p.items.at(-1);

  return (
    <MS.MessageScrollerProvider
      autoScroll
      defaultScrollPosition="end"
      scrollEdgeThreshold={80}
      {...defined({ scrollPreviousItemPeek: p.scrollPreviousItemPeek })}
    >
      {p.onVisibleMessageIdsChange && (
        <VisibleMessageIdsTracker onChange={p.onVisibleMessageIdsChange} />
      )}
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
          <MS.MessageScrollerContent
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
            {!p.loading && !p.error && p.items.length === 0 && p.welcome && (
              <MS.MessageScrollerItem messageId="welcome" className="flex flex-1 flex-col">
                {p.welcome}
              </MS.MessageScrollerItem>
            )}
            {!p.loading &&
              p.items.length > 0 &&
              turns.map((turn, i) => (
                <TurnView
                  key={turn.id}
                  ctx={turnCtx}
                  turn={turn}
                  index={i}
                  latest={i === turns.length - 1}
                  nextIsUser={turns[i + 1]?.user === true}
                />
              ))}
          </MS.MessageScrollerContent>
        </MS.MessageScrollerViewport>
        {p.items.length > 0 && (
          <MS.MessageScrollerButton
            variant="outline"
            size="sm"
            behavior={reduce ? 'instant' : 'smooth'}
          >
            <ArrowDown className="size-3.5" /> 回到底部
          </MS.MessageScrollerButton>
        )}
        <ScrollToLatest userItem={tail?.kind === 'user' ? tail : null} />
      </MS.MessageScroller>
    </MS.MessageScrollerProvider>
  );
}
