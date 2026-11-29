import {
  type OpenUiAction,
  type OpenUiToolResult,
  type OutputFile,
  type PublicRunQuestion,
  segmentOpenUi,
} from '@agentport/shared';
import { FileText, GitBranch, Image, LoaderCircle, RotateCcw } from 'lucide-react';
import { memo, type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import type { ApprovalRequest } from '../../../lib/api.js';
import { type ChatItem, latestTopLevelTodos } from '../../../lib/chat-state.js';
import type { RunMetrics } from '../../../lib/chat-store.js';
import { cn } from '../../../lib/cn.js';
import { formatBytes, formatDateTime } from '../../../lib/format.js';
import type {
  OpenUiApprovalInput,
  OpenUiStateSaveInput,
  OpenUiToolCallInput,
} from '../../../openui/renderer.js';
import { CollapsibleText, LARGE_CONTENT_CHARS } from '../../code-block.js';
import { CopyButton } from '../../copy-button.js';
import { RunOutputs } from '../../run/run-outputs.js';
import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from '../../ui/attachment.js';
import { Bubble, BubbleContent } from '../../ui/bubble.js';
import { Button } from '../../ui/button.js';
import { Marker, MarkerContent, MarkerIcon } from '../../ui/marker.js';
import { Message, MessageContent, MessageGroup } from '../../ui/message.js';
import type { OutputSelection } from '../conversation-outputs.js';
import { AssistantText } from '../openui-message.js';
import { middleTruncate } from './composer.js';
import { ApprovalCard, RunMetricsLine, TodoProgress } from './run-widgets.js';
import {
  type buildStructure,
  foldableToolRoots,
  NO_KIDS,
  ToolGroup,
  type ToolItem,
  TurnTrace,
} from './trace.js';

interface OpenUiSnapshot {
  conversationId?: string;
  messageId?: string;
  uiProgram?: string;
  previousUiProgram?: string;
  uiState?: unknown;
  onToolCall?: (input: OpenUiToolCallInput) => Promise<OpenUiToolResult>;
  onSaveState?: (input: OpenUiStateSaveInput) => Promise<unknown>;
  onApprove?: (input: OpenUiApprovalInput) => Promise<unknown>;
}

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

const NOTICE_STYLE = {
  ok: { tone: 'success', dot: 'bg-success' },
  error: { tone: 'danger', dot: 'bg-danger' },
  warning: { tone: 'warning', dot: 'bg-warning' },
  muted: { tone: 'muted', dot: 'bg-subtle' },
} as const;

function FoldingMessageBody({ text }: { text: string }) {
  const bodyRef = useRef<HTMLParagraphElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const measure = () => setOverflowing(body.scrollHeight > 300);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <p
        ref={bodyRef}
        className={cn(
          'whitespace-pre-wrap break-words',
          overflowing && !expanded && 'max-h-75 overflow-hidden mask-fade-v',
        )}
      >
        {text}
      </p>
      {overflowing ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          aria-expanded={expanded}
          aria-label={expanded ? '收起消息' : '展开完整消息'}
          onClick={() => setExpanded((v) => !v)}
          className="self-start"
        >
          {expanded ? '收起' : '展开'}
        </Button>
      ) : null}
    </>
  );
}

const MessagePart = memo(function MessagePart({
  item,
  openUi,
  streaming,
  onAction,
  openUiSnapshot,
}: {
  item: Exclude<ChatItem, { kind: 'tool' }>;
  openUi: boolean;
  streaming: boolean;
  openUiSnapshot?: OpenUiSnapshot;
  onAction?: ((action: OpenUiAction) => void) | undefined;
}) {
  if (item.kind === 'user') {
    return (
      <div className="flex min-w-0 flex-col gap-2">
        {item.text ? (
          <Bubble
            align={item.self === false ? 'start' : 'end'}
            variant="secondary"
            className="max-w-[85%]"
          >
            <BubbleContent size="lg">
              <FoldingMessageBody text={item.text} />
            </BubbleContent>
          </Bubble>
        ) : null}
        {item.attachments && item.attachments.length > 0 ? (
          <AttachmentGroup role="list" aria-label="附件">
            {item.attachments.map((att, index) => (
              <Attachment
                key={att.id ?? `${att.filename}-${index}`}
                role="listitem"
                size="sm"
                state="done"
              >
                <AttachmentMedia variant={att.mimeType.startsWith('image/') ? 'image' : 'icon'}>
                  {att.mimeType.startsWith('image/') ? (
                    <Image aria-hidden="true" />
                  ) : (
                    <FileText aria-hidden="true" />
                  )}
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle title={att.filename}>
                    {middleTruncate(att.filename)}
                  </AttachmentTitle>
                  <AttachmentDescription>{formatBytes(att.size)}</AttachmentDescription>
                </AttachmentContent>
                {att.downloadUrl ? (
                  <AttachmentTrigger
                    render={
                      <a
                        href={att.downloadUrl}
                        aria-label={`下载 ${att.filename}（${formatBytes(att.size)}）`}
                      />
                    }
                  />
                ) : null}
              </Attachment>
            ))}
          </AttachmentGroup>
        ) : null}
      </div>
    );
  }

  if (item.kind === 'notice') {
    const style = NOTICE_STYLE[item.tone ?? 'muted'];
    return (
      <Marker variant="default" tone={style.tone}>
        <MarkerIcon className="flex items-center justify-center">
          <span className={cn('size-1 rounded-full', style.dot)} aria-hidden="true" />
        </MarkerIcon>
        <MarkerContent>{item.text}</MarkerContent>
      </Marker>
    );
  }

  const subAgentText = item.parentToolUseId !== undefined;
  const messageOpenUi = subAgentText ? false : item.uiFormat ? item.uiFormat === 'openui' : openUi;
  const uiProgram = item.uiProgram ?? openUiSnapshot?.uiProgram;
  const uiState = item.uiState ?? openUiSnapshot?.uiState;
  const isLargePlain =
    item.text.length > LARGE_CONTENT_CHARS &&
    !(
      messageOpenUi &&
      (Boolean(uiProgram) || segmentOpenUi(item.text, streaming).some((s) => s.kind === 'openui'))
    );
  const messageId = item.messageId ?? item.id?.split(':')[0];

  return (
    <div className="min-w-0">
      {isLargePlain ? (
        <CollapsibleText
          text={item.text}
          className="whitespace-pre-wrap break-words text-base text-fg"
        />
      ) : (
        <AssistantText
          text={item.text}
          openUi={messageOpenUi}
          streaming={streaming}
          onAction={onAction}
          {...(openUiSnapshot?.conversationId
            ? { conversationId: openUiSnapshot.conversationId }
            : {})}
          {...(messageId !== undefined ? { messageId } : {})}
          {...(uiProgram !== undefined ? { uiProgram } : {})}
          {...(openUiSnapshot?.previousUiProgram !== undefined
            ? { previousUiProgram: openUiSnapshot.previousUiProgram }
            : {})}
          {...(uiState !== undefined ? { uiState } : {})}
          {...(openUiSnapshot?.onToolCall ? { onToolCall: openUiSnapshot.onToolCall } : {})}
          {...(openUiSnapshot?.onSaveState ? { onSaveState: openUiSnapshot.onSaveState } : {})}
          {...(openUiSnapshot?.onApprove ? { onApprove: openUiSnapshot.onApprove } : {})}
        />
      )}
      {item.truncated ? (
        <p className="text-sm text-muted-foreground">该段内容超过单块上限，只显示了前一部分。</p>
      ) : null}
    </div>
  );
});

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

export function MessageTurn(
  p: TurnSharedProps & {
    turn: TurnItem;
    turnIndex: number;
    latest: boolean;
    nextIsUser: boolean;
    structure: ReturnType<typeof buildStructure>;
    approvalHosts: ReadonlyMap<string, ApprovalRequest>;
    placedApprovals: ReadonlySet<string>;
    previousUiProgram: string | undefined;
    openUiSegmentsState: (text: string) => 'none' | 'complete' | 'patch';
  },
) {
  const { turn, latest, structure, approvals } = p;
  const firstUser = turn.items.find((item) => item.kind === 'user');
  const messageId = turn.user && firstUser?.kind === 'user' ? firstUser.messageId : undefined;
  const turnSelf = firstUser?.kind === 'user' ? firstUser.self !== false : true;
  const assistantText = turn.items.flatMap((i) => (i.kind === 'text' ? [i.text] : [])).join('\n\n');
  const copyReply = assistantText.trim() ? (
    <span className="inline-flex shrink-0 opacity-0 transition-opacity duration-150 ease-out-soft group-hover/turn:opacity-100 group-focus-within/turn:opacity-100 has-focus-visible:opacity-100 motion-reduce:transition-none">
      <CopyButton value={assistantText} label="复制回复" variant="ghost" />
    </span>
  ) : null;
  const regenerateAction =
    p.onRegenerate && latest ? (
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="重新生成回复"
        title="重新生成回复"
        disabled={p.running || Boolean(p.regenerating)}
        onClick={p.onRegenerate}
        className="shrink-0"
      >
        {p.regenerating ? (
          <LoaderCircle className="animate-spin" aria-hidden="true" />
        ) : (
          <RotateCcw aria-hidden="true" />
        )}
      </Button>
    ) : null;

  const turnRunId = turn.items
    .map((item) => (item.kind === 'notice' ? undefined : item.runId))
    .find((id) => id !== undefined);
  const noReply = turn.user && p.nextIsUser;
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
    latest || (turn.user && !noReply) || turnRunId === undefined
      ? undefined
      : p.historyMetrics.get(turnRunId);
  const persistentRun =
    historyRun !== undefined &&
    (historyRun.status === 'failed' ||
      historyRun.status === 'timeout' ||
      Boolean(historyRun.error));
  const turnTodos = turn.user ? undefined : latestTopLevelTodos(turn.items);
  const foldableRoots: ToolItem[] = turn.user
    ? []
    : foldableToolRoots(turn.items, structure, p.approvalHosts, p.questionsByToolUseId);
  const foldableIds = new Set(foldableRoots.map((tool) => tool.toolUseId));
  const seenItemKeys = new Map<string, number>();
  let tracePlaced = false;
  let runningPreviousUiProgram = latest && p.streaming ? p.previousUiProgram : undefined;
  const toolRuntime = {
    approvalHosts: p.approvalHosts,
    pending: approvals?.pending ?? null,
    denying: approvals?.denying ?? null,
    onApprove: approvals?.onApprove,
    onDeny: approvals?.onDeny,
    questionsByToolUseId: p.questionsByToolUseId,
    liveRunId: p.liveRunId ?? null,
  };

  return (
    <div className={cn('group/turn message-fade-up', p.turnIndex > 0 && 'pt-2')}>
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
                      live={latest && p.running}
                      {...toolRuntime}
                    />
                  );
                }
                return (
                  <ToolGroup
                    key={item.toolUseId}
                    tool={item}
                    kids={structure.kids.get(item.toolUseId) ?? NO_KIDS}
                    {...toolRuntime}
                  />
                );
              }
              const header = p.renderItemHeader?.(item);
              const footer = p.renderItemFooter?.(item);
              const textUiState =
                latest && p.streaming && item.kind === 'text' && item.parentToolUseId === undefined
                  ? p.openUiSegmentsState(item.text)
                  : 'none';
              const unresolvedPatch =
                item.kind === 'text' && item.uiProgram === undefined && textUiState === 'patch';
              const itemStreaming =
                latest &&
                p.streaming &&
                (!(item.kind === 'text' && item.closed === true) || unresolvedPatch);
              const turnOpenUiSnapshot =
                itemStreaming && runningPreviousUiProgram !== undefined
                  ? { ...p.openUiSnapshot, previousUiProgram: runningPreviousUiProgram }
                  : p.openUiSnapshot;
              if (
                latest &&
                p.streaming &&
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
                  key={!header && !footer ? itemKey : undefined}
                  item={item}
                  openUi={p.openUi}
                  streaming={itemStreaming}
                  onAction={p.onAction}
                  {...(turnOpenUiSnapshot ? { openUiSnapshot: turnOpenUiSnapshot } : {})}
                />
              );
              return !header && !footer ? (
                part
              ) : (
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
              {p.runFooter || p.lastRun || copyReply || regenerateAction ? (
                <div className="flex min-w-0 items-start gap-1.5">
                  <div className="min-w-0 flex-1">
                    {p.runFooter}
                    {p.lastRun ? (
                      <RunMetricsLine
                        run={p.lastRun}
                        {...(p.lastRun.endedAt
                          ? { title: `完成于 ${formatDateTime(p.lastRun.endedAt)}` }
                          : {})}
                      />
                    ) : null}
                  </div>
                  {copyReply}
                  {regenerateAction}
                </div>
              ) : null}
              {approvals
                ? p.approvalItems
                    .filter((item) => !p.placedApprovals.has(item.id))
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
      {p.onSelectOutput && runFiles.length > 0 ? (
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-2">
          <RunOutputs files={runFiles} onSelect={p.onSelectOutput} />
          {latest && p.runOutputs?.hasNextPage ? (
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
          ) : null}
        </div>
      ) : null}
      {p.onBranchMessage && messageId ? (
        <div className="mt-1 flex justify-end">
          <span
            className={cn(
              'inline-flex opacity-0 transition-opacity duration-150 ease-out-soft group-hover/turn:opacity-100 group-focus-within/turn:opacity-100 has-focus-visible:opacity-100 motion-reduce:transition-none',
              p.branchingMessageId === messageId && 'opacity-100',
            )}
          >
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="从这条消息分支"
              title="从这条消息分支"
              disabled={p.branchingMessageId !== null || p.running}
              onClick={() => p.onBranchMessage?.(messageId)}
            >
              {p.branchingMessageId === messageId ? (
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
