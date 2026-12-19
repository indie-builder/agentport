import { type OpenUiAction, type OutputFile, type PublicRunQuestion } from '@agentport/shared';
import { BookPlus, ClipboardList, GitBranch, Pencil, RotateCcw, Sparkles, Undo2 } from 'lucide-react';
import { memo, type ReactNode, useMemo } from 'react';

import type { ApprovalRequest } from '../../../lib/api.js';
import { cachedSegmentOpenUi, type ChatItem, latestTopLevelTodos } from '../../../lib/chat-state.js';
import type { RunMetrics } from '../../../lib/chat-store.js';
import { cn } from '../../../lib/cn.js';
import { CopyButton } from '../../copy-button.js';
import { RunOutputs } from '../../run/run-outputs.js';
import { Button } from '../../ui/button.js';
import * as MS from '../../ui/message-scroller.js';
import { Message, MessageContent, MessageGroup } from '../../ui/message.js';
import { defined } from '../../ui/part-class.js';
import type { OutputSelection } from '../conversation-outputs.js';
import { MessagePart, type OpenUiSnapshot } from './message-part.js';
import { ApprovalCard, type ApprovalOps, IconBtn, RunMetricsLine, SpinIcon, TodoProgress } from './parts.js';
import * as TR from './trace.js';
import { extractTurnCitations, TurnCitationStrip } from './turn-citations.js';
import { TurnFeedbackActions } from './turn-feedback-popover.js';

export type UserItem = Extract<ChatItem, { kind: 'user' }>;
export type Turn = { id: string; user: boolean; items: ChatItem[] };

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
  onEditResendMessage?: ((info: { messageId: string; text: string; trigger: HTMLElement | null }) => void) | undefined;
  onRewindMessage?: ((info: { messageId: string; trigger: HTMLElement | null }) => void) | undefined;
  rewindingMessageId?: string | null | undefined;
  onRegenerate?: (() => void) | undefined;
  regenerating?: boolean | undefined;
  onCreateSkillDraft?: ((runId: string) => void) | undefined;
  creatingSkillDraftRunId?: string | null | undefined;
  onCreateEvalCase?: ((runId: string, trigger: HTMLElement | null) => void) | undefined;
  onSaveToKnowledge?:
    | ((info: {
        answer: string;
        messageId: string | null;
        runId: string | undefined;
        trigger: HTMLElement | null;
      }) => void)
    | undefined;
  conversationTitle?: string | undefined;
  canEvaluate?: boolean | undefined;
  openUi?: boolean | undefined;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  openUiSnapshot?: OpenUiSnapshot | undefined;
};

export type HistoryChatFeatures = Pick<
  ChatPaneFeatures,
  | 'historyMetrics'
  | 'onSelectOutput'
  | 'onBranchMessage'
  | 'branchingMessageId'
  | 'onEditResendMessage'
  | 'onRewindMessage'
  | 'rewindingMessageId'
  | 'onCreateSkillDraft'
  | 'creatingSkillDraftRunId'
  | 'onCreateEvalCase'
  | 'onSaveToKnowledge'
  | 'conversationTitle'
  | 'canEvaluate'
  | 'openUi'
  | 'onAction'
  | 'openUiSnapshot'
> & {
  runOutputs?: Pick<NonNullable<ChatPaneFeatures['runOutputs']>, 'byRun' | 'byAnchor'> | undefined;
};

export type TurnCtx = {
  structure: ReturnType<typeof TR.buildStructure>;
  toolCtx: TR.ToolCtx;
  running: boolean;
  chat?: HistoryChatFeatures | undefined;
  renderItemHeader?: ((item: ChatItem) => ReactNode) | undefined;
  renderItemFooter?: ((item: ChatItem) => ReactNode) | undefined;
};

export type LatestCtx = {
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

type TurnViewProps = {
  ctx: TurnCtx;
  turn: Turn;
  index: number;
  latest: boolean;
  nextIsUser: boolean;
  latestCtx?: LatestCtx | undefined;
};

const HAS_ROOT = /^\s*root\s*=/m;
const REVEAL_CLS =
  'inline-flex shrink-0 opacity-0 transition-opacity duration-150 ease-out-soft group-hover/turn:opacity-100 group-focus-within/turn:opacity-100 has-focus-visible:opacity-100 motion-reduce:transition-none';

const sameTurn = (a: Turn, b: Turn) =>
  a === b ||
  (a.id === b.id &&
    a.user === b.user &&
    a.items.length === b.items.length &&
    a.items.every((it, j) => it === b.items[j]));

const sameKids = (a: TR.ToolItem[] | undefined, b: TR.ToolItem[] | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.length === b.length && a.every((k, j) => k === b[j]));

function sameTurnCtx(turn: Turn, a: TurnCtx, b: TurnCtx): boolean {
  if (a === b) return true;
  if (
    a.toolCtx !== b.toolCtx ||
    a.running !== b.running ||
    a.chat !== b.chat ||
    a.renderItemHeader !== b.renderItemHeader ||
    a.renderItemFooter !== b.renderItemFooter
  )
    return false;
  if (turn.user) return true;
  for (const item of turn.items) {
    if (item.kind !== 'tool') continue;
    if (a.structure.root.get(item.toolUseId) !== b.structure.root.get(item.toolUseId)) return false;
    if (!sameKids(a.structure.kids.get(item.toolUseId), b.structure.kids.get(item.toolUseId))) return false;
  }
  return true;
}

const areTurnPropsEqual = (a: TurnViewProps, b: TurnViewProps) =>
  a.index === b.index &&
  a.latest === b.latest &&
  a.nextIsUser === b.nextIsUser &&
  a.latestCtx === b.latestCtx &&
  sameTurn(a.turn, b.turn) &&
  sameTurnCtx(a.turn, a.ctx, b.ctx);

const openUiSegState = (text: string): 'none' | 'complete' | 'patch' => {
  let has = false;
  for (const seg of cachedSegmentOpenUi(text, false)) {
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

export const TurnView = memo(function TurnView(p: TurnViewProps) {
  const { ctx, turn, latest, nextIsUser, latestCtx } = p;
  const { structure, toolCtx, chat } = ctx;
  const openUi = chat?.openUi ?? false;
  const firstUser = turn.items.find((i): i is UserItem => i.kind === 'user');
  const messageId = turn.user
    ? turn.items.find((i): i is UserItem => i.kind === 'user' && Boolean(i.messageId))?.messageId
    : undefined;
  const turnSelf = firstUser ? firstUser.self !== false : true;
  const assistantText = turn.items.flatMap((i) => (i.kind === 'text' ? [i.text] : [])).join('\n\n');
  const hasAssistantText = Boolean(assistantText.trim());
  const turnRunId = turn.items.map((i) => (i.kind === 'notice' ? undefined : i.runId)).find((id) => id !== undefined);
  const assistantMessageId = turn.user
    ? null
    : (turn.items
        .map((i) => (i.kind === 'text' ? (i.messageId ?? i.id?.split(':')[0] ?? null) : null))
        .find((id): id is string => Boolean(id)) ?? null);
  const completedRunId =
    !turn.user && !ctx.running && hasAssistantText
      ? (turnRunId ?? (latest ? (latestCtx?.lastRun?.runId ?? latestCtx?.currentRunId ?? undefined) : undefined))
      : undefined;
  const turnCitations = useMemo(() => (turn.user ? [] : extractTurnCitations(turn.items)), [turn.user, turn.items]);
  const skillBusy = completedRunId !== undefined && chat?.creatingSkillDraftRunId === completedRunId;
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
  const replyActions =
    hasAssistantText || (completedRunId && (chat?.onCreateSkillDraft || chat?.onCreateEvalCase)) ? (
      <span className={cn(REVEAL_CLS, 'items-center gap-0.5', skillBusy && 'opacity-100')}>
        {hasAssistantText && <CopyButton value={assistantText} label="复制回复" variant="ghost" />}
        {completedRunId && chat?.conversationTitle !== undefined && (
          <TurnFeedbackActions
            runId={completedRunId}
            conversationTitle={chat.conversationTitle}
            prompt=""
            messageId={assistantMessageId}
            files={runFiles}
            canEvaluate={Boolean(chat.canEvaluate)}
          />
        )}
        {hasAssistantText && !ctx.running && chat?.onSaveToKnowledge && (
          <IconBtn
            variant="ghost"
            size="icon-sm"
            label="沉淀到知识库"
            onClick={(e) =>
              chat.onSaveToKnowledge?.({
                answer: assistantText,
                messageId: assistantMessageId,
                runId: completedRunId,
                trigger: e.currentTarget,
              })
            }
            icon={<BookPlus aria-hidden="true" />}
          />
        )}
        {completedRunId && chat?.onCreateSkillDraft && (
          <IconBtn
            variant="ghost"
            size="icon-sm"
            label="提炼技能草稿"
            disabled={chat.creatingSkillDraftRunId != null}
            aria-busy={skillBusy}
            onClick={() => chat.onCreateSkillDraft?.(completedRunId)}
            icon={<SpinIcon busy={skillBusy} icon={<Sparkles aria-hidden="true" />} />}
          />
        )}
        {completedRunId && chat?.onCreateEvalCase && (
          <IconBtn
            variant="ghost"
            size="icon-sm"
            label="加入评估用例"
            onClick={(e) => chat.onCreateEvalCase?.(completedRunId, e.currentTarget)}
            icon={<ClipboardList aria-hidden="true" />}
          />
        )}
      </span>
    ) : null;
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
      <div
        data-turn-id={turn.id}
        className={cn('group/turn message-fade-up', p.index > 0 && 'pt-2', !latest && 'cv-turn')}
      >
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
            {!turn.user && turnCitations.length > 0 && <TurnCitationStrip citations={turnCitations} />}
            {!turn.user && latest && latestCtx && (
              <>
                {(latestCtx.runFooter || latestCtx.lastRun || replyActions || latestCtx.onRegenerate) && (
                  <div className="flex min-w-0 items-start gap-1.5">
                    <div className="min-w-0 flex-1">
                      {latestCtx.runFooter}
                      {latestCtx.lastRun && <RunMetricsLine run={latestCtx.lastRun} />}
                    </div>
                    {replyActions}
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
            {replyActions}
          </div>
        ) : (
          !latest && replyActions && <div className="mt-1 flex items-center">{replyActions}</div>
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
        {messageId && (chat?.onBranchMessage || chat?.onEditResendMessage || chat?.onRewindMessage) && (
          <div className="mt-1 flex justify-end">
            <span
              className={cn(
                REVEAL_CLS,
                'items-center gap-0.5',
                (chat.branchingMessageId === messageId || chat.rewindingMessageId === messageId) && 'opacity-100',
              )}
            >
              {chat.onEditResendMessage && firstUser && (
                <IconBtn
                  variant="ghost"
                  size="icon-sm"
                  label="编辑并重发"
                  disabled={chat.branchingMessageId != null || chat.rewindingMessageId != null || ctx.running}
                  onClick={(e) =>
                    chat.onEditResendMessage?.({
                      messageId,
                      text: firstUser.text,
                      trigger: e.currentTarget,
                    })
                  }
                  icon={<Pencil aria-hidden="true" />}
                />
              )}
              {chat.onRewindMessage && (
                <IconBtn
                  variant="ghost"
                  size="icon-sm"
                  label="回退到此处"
                  disabled={chat.branchingMessageId != null || chat.rewindingMessageId != null || ctx.running}
                  aria-busy={chat.rewindingMessageId === messageId}
                  onClick={(e) =>
                    chat.onRewindMessage?.({
                      messageId,
                      trigger: e.currentTarget,
                    })
                  }
                  icon={<SpinIcon busy={chat.rewindingMessageId === messageId} icon={<Undo2 aria-hidden="true" />} />}
                />
              )}
              {chat.onBranchMessage && (
                <IconBtn
                  variant="ghost"
                  size="icon-sm"
                  label="从这条消息分支"
                  disabled={chat.branchingMessageId != null || chat.rewindingMessageId != null || ctx.running}
                  onClick={() => chat.onBranchMessage?.(messageId)}
                  icon={
                    <SpinIcon busy={chat.branchingMessageId === messageId} icon={<GitBranch aria-hidden="true" />} />
                  }
                />
              )}
            </span>
          </div>
        )}
      </div>
    </MS.MessageScrollerItem>
  );
}, areTurnPropsEqual);
