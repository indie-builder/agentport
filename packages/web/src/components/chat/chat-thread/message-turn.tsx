import type { OpenUiAction, OutputFile, PublicRunQuestion } from '@agentport/shared';
import { GitBranch, LoaderCircle, RotateCcw } from 'lucide-react';
import type { ReactNode } from 'react';
import type { ApprovalRequest } from '../../../lib/api.js';
import { type ChatItem, latestTopLevelTodos } from '../../../lib/chat-state.js';
import type { RunMetrics } from '../../../lib/chat-store.js';
import { cn } from '../../../lib/cn.js';
import { formatDateTime } from '../../../lib/format.js';
import { CopyButton } from '../../copy-button.js';
import { RunOutputs } from '../../run/run-outputs.js';
import { Button } from '../../ui/button.js';
import { Message, MessageContent, MessageGroup } from '../../ui/message.js';
import type { OutputSelection } from '../conversation-outputs.js';
import { ApprovalCard } from './approval.js';
import { MessagePart, type OpenUiSnapshot } from './message-part.js';
import { RunMetricsLine } from './run-metrics.js';
import { TodoProgress } from './todo-progress.js';
import {
  type buildStructure,
  foldableToolRoots,
  NO_KIDS,
  ToolGroup,
  type ToolItem,
  TurnTrace,
} from './trace.js';

export interface TurnItem {
  id: string;
  user: boolean;
  items: ChatItem[];
}

export interface TurnSharedProps {
  approvals?:
    | {
        pending: string | null;
        denying?: string | null;
        onApprove: (item: ApprovalRequest) => void;
        onDeny?: (item: ApprovalRequest) => void;
      }
    | undefined;
  approvalItems: ApprovalRequest[];
  questionsByToolUseId?: ReadonlyMap<string, PublicRunQuestion> | undefined;
  liveRunId?: string | null | undefined;
  lastRun: RunMetrics | null;
  historyMetrics: ReadonlyMap<string, RunMetrics>;
  runFooter?: ReactNode | undefined;
  currentRunId: string | null;
  runOutputs?:
    | {
        byRun: ReadonlyMap<string, OutputFile[]>;
        byAnchor: ReadonlyMap<string, OutputFile[]>;
        hasNextPage: boolean;
        loadingMore: boolean;
        onLoadMore: () => void;
      }
    | undefined;
  onSelectOutput?: ((selection: OutputSelection) => void) | undefined;
  onBranchMessage?: ((messageId: string) => void) | undefined;
  branchingMessageId: string | null;
  onRegenerate?: (() => void) | undefined;
  regenerating?: boolean | undefined;
  running: boolean;
  openUi: boolean;
  streaming: boolean;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  openUiSnapshot?: OpenUiSnapshot | undefined;
  renderItemHeader?: ((item: ChatItem) => ReactNode) | undefined;
  renderItemFooter?: ((item: ChatItem) => ReactNode) | undefined;
}

function itemMessageId(item: ChatItem): string | undefined {
  if (item.kind === 'notice') return undefined;
  if (item.kind !== 'tool' && item.messageId !== undefined) return item.messageId;
  return item.id?.split(':')[0];
}

function anchoredOutputs(
  items: ChatItem[],
  byAnchor: ReadonlyMap<string, OutputFile[]> | undefined,
): OutputFile[] {
  if (byAnchor === undefined) return [];
  const seen = new Set<string>();
  const files: OutputFile[] = [];
  for (const item of items) {
    const ids =
      item.kind === 'tool'
        ? [itemMessageId(item), item.toolUseId, item.resultMessageId]
        : [itemMessageId(item)];
    for (const id of ids) {
      if (id === undefined) continue;
      for (const file of byAnchor.get(id) ?? []) {
        const key = `${file.runId}:${file.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        files.push(file);
      }
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function MessageTurn({
  turn,
  turnIndex,
  latest,
  nextIsUser,
  structure,
  approvalHosts,
  placedApprovals,
  previousUiProgram,
  openUiSegmentsState,
  approvals,
  approvalItems,
  questionsByToolUseId,
  liveRunId = null,
  lastRun,
  historyMetrics,
  runFooter,
  currentRunId,
  runOutputs,
  onSelectOutput,
  onBranchMessage,
  branchingMessageId,
  onRegenerate,
  regenerating,
  running,
  openUi,
  streaming,
  onAction,
  openUiSnapshot,
  renderItemHeader,
  renderItemFooter,
}: TurnSharedProps & {
  turn: TurnItem;
  turnIndex: number;
  latest: boolean;
  nextIsUser: boolean;
  structure: ReturnType<typeof buildStructure>;
  approvalHosts: ReadonlyMap<string, ApprovalRequest>;
  placedApprovals: ReadonlySet<string>;
  previousUiProgram: string | undefined;
  openUiSegmentsState: (text: string) => 'none' | 'complete' | 'patch';
}) {
  const firstUser = turn.items.find((item) => item.kind === 'user');
  const messageId = turn.user && firstUser?.kind === 'user' ? firstUser.messageId : undefined;
  const turnSelf = firstUser?.kind === 'user' ? firstUser.self !== false : true;
  const assistantText = turn.items
    .flatMap((item) => (item.kind === 'text' ? [item.text] : []))
    .join('\n\n');
  const copyReply = assistantText.trim() ? (
    <span className="inline-flex shrink-0 opacity-0 transition-opacity duration-150 ease-out-soft group-hover/turn:opacity-100 group-focus-within/turn:opacity-100 has-focus-visible:opacity-100 motion-reduce:transition-none">
      <CopyButton value={assistantText} label="复制回复" variant="ghost" />
    </span>
  ) : null;
  const regenerateAction =
    onRegenerate && latest ? (
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="重新生成回复"
        title="重新生成回复"
        disabled={running || Boolean(regenerating)}
        onClick={onRegenerate}
        className="shrink-0"
      >
        {regenerating ? (
          <LoaderCircle className="animate-spin" aria-hidden="true" />
        ) : (
          <RotateCcw aria-hidden="true" />
        )}
      </Button>
    ) : null;

  const turnRunId = turn.items
    .map((item) => (item.kind === 'notice' ? undefined : item.runId))
    .find((id) => id !== undefined);
  const noReply = turn.user && nextIsUser;
  const userOnlyRunId = turn.user && (noReply || latest) ? turnRunId : undefined;
  const outputRunId = turn.user
    ? userOnlyRunId
    : (turnRunId ?? (latest ? (currentRunId ?? undefined) : undefined));
  const runFiles = outputRunId
    ? (runOutputs?.byRun.get(outputRunId) ?? [])
    : !turn.user || noReply || latest
      ? anchoredOutputs(turn.items, runOutputs?.byAnchor)
      : [];
  const historyRun =
    latest || (turn.user && !noReply) || turnRunId === undefined
      ? undefined
      : historyMetrics.get(turnRunId);
  const persistentRun =
    historyRun !== undefined &&
    (historyRun.status === 'failed' ||
      historyRun.status === 'timeout' ||
      Boolean(historyRun.error));
  const turnTodos = turn.user ? undefined : latestTopLevelTodos(turn.items);
  const foldableRoots: ToolItem[] = turn.user
    ? []
    : foldableToolRoots(turn.items, structure, approvalHosts, questionsByToolUseId);
  const foldableIds = new Set(foldableRoots.map((tool) => tool.toolUseId));
  const seenItemKeys = new Map<string, number>();
  let tracePlaced = false;
  let runningPreviousUiProgram = latest && streaming ? previousUiProgram : undefined;

  return (
    <div className={cn('group/turn message-fade-up', turnIndex > 0 && 'pt-2')}>
      <Message align={turn.user ? (turnSelf ? 'end' : 'start') : 'start'} size="base">
        <MessageContent gap="lg" className="min-w-0 max-w-full [overflow-wrap:anywhere]">
          <span className="sr-only">{turn.user ? (turnSelf ? '我' : '成员') : '助手'}</span>
          <MessageGroup gap="lg" className="min-w-0">
            {turn.items.map((item) => {
              if (item.kind === 'tool') {
                if (structure.root.has(item.toolUseId)) return null;
                if (foldableIds.has(item.toolUseId)) {
                  if (tracePlaced) return null;
                  tracePlaced = true;
                  return (
                    <TurnTrace
                      key={`trace-${turn.id}`}
                      roots={foldableRoots}
                      kids={structure.kids}
                      approvalHosts={approvalHosts}
                      pending={approvals?.pending ?? null}
                      denying={approvals?.denying ?? null}
                      onApprove={approvals?.onApprove}
                      onDeny={approvals?.onDeny}
                      questionsByToolUseId={questionsByToolUseId}
                      liveRunId={liveRunId}
                      live={latest && running}
                    />
                  );
                }
                return (
                  <ToolGroup
                    key={item.toolUseId}
                    tool={item}
                    kids={structure.kids.get(item.toolUseId) ?? NO_KIDS}
                    approvalHosts={approvalHosts}
                    pending={approvals?.pending ?? null}
                    denying={approvals?.denying ?? null}
                    onApprove={approvals?.onApprove}
                    onDeny={approvals?.onDeny}
                    questionsByToolUseId={questionsByToolUseId}
                    liveRunId={liveRunId}
                  />
                );
              }
              const header = renderItemHeader?.(item);
              const footer = renderItemFooter?.(item);
              const textUiState =
                latest && streaming && item.kind === 'text' && item.parentToolUseId === undefined
                  ? openUiSegmentsState(item.text)
                  : 'none';
              const unresolvedPatch =
                item.kind === 'text' && item.uiProgram === undefined && textUiState === 'patch';
              const itemStreaming =
                latest &&
                streaming &&
                (!(item.kind === 'text' && item.closed === true) || unresolvedPatch);
              const turnOpenUiSnapshot =
                itemStreaming && runningPreviousUiProgram !== undefined
                  ? { ...openUiSnapshot, previousUiProgram: runningPreviousUiProgram }
                  : openUiSnapshot;
              if (
                latest &&
                streaming &&
                item.kind === 'text' &&
                item.parentToolUseId === undefined
              ) {
                const candidate = item.uiProgram ?? (textUiState === 'complete' ? item.text : null);
                if (candidate) runningPreviousUiProgram = candidate;
              }
              const baseKey =
                item.id ??
                (item.kind === 'text'
                  ? (item.streamBlockId ??
                    (item.blockIndex !== undefined
                      ? `${item.runId ?? ''}:${item.blockIndex}`
                      : item.kind))
                  : item.kind === 'notice'
                    ? `${item.kind}:${item.tone}`
                    : item.kind);
              const seq = seenItemKeys.get(baseKey) ?? 0;
              seenItemKeys.set(baseKey, seq + 1);
              const itemKey = `${baseKey}#${seq}`;
              const part = (
                <MessagePart
                  item={item}
                  openUi={openUi}
                  streaming={itemStreaming}
                  onAction={onAction}
                  {...(turnOpenUiSnapshot ? { openUiSnapshot: turnOpenUiSnapshot } : {})}
                />
              );
              if (!header && !footer) {
                return (
                  <MessagePart
                    key={itemKey}
                    item={item}
                    openUi={openUi}
                    streaming={itemStreaming}
                    onAction={onAction}
                    {...(turnOpenUiSnapshot ? { openUiSnapshot: turnOpenUiSnapshot } : {})}
                  />
                );
              }
              return (
                <div key={itemKey} className="flex min-w-0 flex-col gap-1.5">
                  {header}
                  {part}
                  {footer}
                </div>
              );
            })}
          </MessageGroup>
          {turnTodos ? <TodoProgress todos={turnTodos} /> : null}
          {!turn.user && latest ? (
            <>
              {runFooter || lastRun || copyReply || regenerateAction ? (
                <div className="flex min-w-0 items-start gap-1.5">
                  <div className="min-w-0 flex-1">
                    {runFooter}
                    {lastRun ? (
                      <RunMetricsLine
                        run={lastRun}
                        {...(lastRun.endedAt
                          ? { title: `完成于 ${formatDateTime(lastRun.endedAt)}` }
                          : {})}
                      />
                    ) : null}
                  </div>
                  {copyReply}
                  {regenerateAction}
                </div>
              ) : null}
              {approvals
                ? approvalItems
                    .filter((item) => !placedApprovals.has(item.id))
                    .map((item) => (
                      <ApprovalCard
                        key={item.id}
                        item={item}
                        pending={approvals.pending}
                        denying={approvals.denying ?? null}
                        onApprove={approvals.onApprove}
                        {...(approvals.onDeny ? { onDeny: approvals.onDeny } : {})}
                      />
                    ))
                : null}
            </>
          ) : null}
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
            <RunMetricsLine
              run={historyRun}
              {...(historyRun.endedAt
                ? { title: `完成于 ${formatDateTime(historyRun.endedAt)}` }
                : {})}
            />
          </div>
          {copyReply}
        </div>
      ) : !latest && copyReply ? (
        <div className="mt-1 flex items-center">{copyReply}</div>
      ) : null}
      {onSelectOutput && runFiles.length > 0 ? (
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-2">
          <RunOutputs files={runFiles} onSelect={onSelectOutput} />
          {latest && runOutputs?.hasNextPage ? (
            <Button
              variant="muted"
              size="none"
              disabled={runOutputs.loadingMore}
              onClick={runOutputs.onLoadMore}
            >
              <span className="inline-flex h-7 items-center px-1.5">
                {runOutputs.loadingMore ? '正在加载…' : '加载更多成果'}
              </span>
            </Button>
          ) : null}
        </div>
      ) : null}
      {onBranchMessage && messageId ? (
        <div className="mt-1 flex justify-end">
          <span
            className={cn(
              'inline-flex opacity-0 transition-opacity duration-150 ease-out-soft group-hover/turn:opacity-100 group-focus-within/turn:opacity-100 has-focus-visible:opacity-100 motion-reduce:transition-none',
              branchingMessageId === messageId && 'opacity-100',
            )}
          >
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="从这条消息分支"
              title="从这条消息分支"
              disabled={branchingMessageId !== null || running}
              onClick={() => onBranchMessage(messageId)}
            >
              {branchingMessageId === messageId ? (
                <LoaderCircle className="animate-spin" aria-hidden="true" />
              ) : (
                <GitBranch aria-hidden="true" />
              )}
            </Button>
          </span>
        </div>
      ) : null}
    </div>
  );
}
