import {
  type ChatEvent,
  type ConversationRunMetrics,
  parseJsonAs,
  type TerminalRunStatus,
} from '@agentport/shared';
import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { ZodType } from 'zod';
import type { ConversationDetail, RunDetail } from '../api.js';
import type { ChatItem, HistorySnapshot } from '../chat-state.js';
import { advancePhase, type ChatPhaseEvent, type RunMetrics, useChatStore } from '../chat-store.js';
import { chatKeys, type RunQuestionList, runQuestionsQueryKey } from '../queries.js';

type PersistedBlock = NonNullable<
  Extract<ChatEvent, { type: 'run_finished' }>['messageIds']
>[number];

export type RegenerateSnapshot = {
  generation: number;
  runId?: string;
  items: ChatItem[];
  lastRun: RunMetrics | null;
  lastRunId: string | null;
  historyPrefix: HistorySnapshot | null;
};

export function createChatSession(
  client: QueryClient,
  setHistoryPrefix: Dispatch<SetStateAction<HistorySnapshot | null>>,
  setRegenerating: Dispatch<SetStateAction<boolean>>,
) {
  const session = {
    client,
    generation: 0,
    mounted: true,
    request: 0,
    recovery: null as number | null,
    historyRequest: null as string | null,
    baseItems: [] as ChatItem[],
    source: null as EventSource | null,
    retry: null as number | null,
    startedAt: 0,
    hydratedRef: { current: null } as MutableRefObject<string | null>,
    replayTruncated: false,
    regenerateSnapshot: null as RegenerateSnapshot | null,
    setHistoryPrefix,
    setRegenerating,
    closeSource() {
      if (session.retry !== null) window.clearTimeout(session.retry);
      session.retry = null;
      session.source?.close();
      session.source = null;
    },
    closeStream() {
      session.generation += 1;
      session.recovery = null;
      session.historyRequest = null;
      session.regenerateSnapshot = null;
      session.setRegenerating(false);
      session.closeSource();
    },
  };
  return session;
}

export type ChatSession = ReturnType<typeof createChatSession>;

const OUTCOME_TEXT: Record<TerminalRunStatus, string> = {
  succeeded: '',
  failed: '运行失败，未产生回复。',
  cancelled: '运行已停止。',
  timeout: '运行超时，未产生回复。',
};

export const runOutcomeNotice = (status: TerminalRunStatus, error?: string): string =>
  status === 'failed' && error ? error : OUTCOME_TEXT[status];

export function openEventStream<T>({
  url,
  schema,
  onOpen,
  onEvent,
  onError,
  isActive,
}: {
  url: string;
  schema: ZodType<T>;
  onOpen?: () => void;
  onEvent: (event: T, source: EventSource) => void;
  onError?: (source: EventSource) => void;
  isActive?: (source: EventSource) => boolean;
}): EventSource {
  const source = new EventSource(url);
  const owns = () => (isActive ? isActive(source) : true);
  if (onOpen) source.onopen = () => owns() && onOpen();
  source.onmessage = (message) => {
    if (!owns()) return;
    const event = parseJsonAs(message.data, schema);
    if (event !== null) onEvent(event, source);
  };
  if (onError) source.onerror = () => owns() && onError(source);
  return source;
}

export function dispatchPhase(event: ChatPhaseEvent): void {
  const store = useChatStore.getState();
  store.setPhase(advancePhase(store.phase, event));
}

export function invalidateChatQueries(
  client: QueryClient,
  conversationId: string,
  includeConversation = true,
): void {
  if (includeConversation) {
    void client.invalidateQueries({ queryKey: chatKeys.conversation(conversationId) });
  }
  void client.invalidateQueries({ queryKey: chatKeys.outputs(conversationId) });
  void client.invalidateQueries({ queryKey: chatKeys.conversations() });
}

export function replaceLastUser(items: ChatItem[], prompt: ChatItem): ChatItem[] {
  const index = items.findLastIndex((item) => item.kind === 'user');
  return index < 0 ? items : items.with(index, prompt);
}

export const sumRunTokens = (
  inTokens: number | null | undefined,
  outTokens: number | null | undefined,
): number | null =>
  inTokens == null && outTokens == null ? null : (inTokens ?? 0) + (outTokens ?? 0);

export function recordRunOutcome(
  client: QueryClient,
  conversationId: string,
  metric: ConversationRunMetrics & { status: TerminalRunStatus },
  endedAt?: string,
  cacheToHistory = true,
): void {
  const lastRun: RunMetrics = { runId: metric.runId, status: metric.status };
  if (metric.durationMs !== null) lastRun.durationMs = metric.durationMs;
  if (metric.turns !== null) lastRun.turns = metric.turns;
  if (metric.tokens !== null) lastRun.tokens = metric.tokens;
  if (metric.costUsd !== null) lastRun.costUsd = metric.costUsd;
  if (metric.error !== null) lastRun.error = metric.error;
  if (endedAt !== undefined) lastRun.endedAt = endedAt;
  useChatStore.getState().setLastRun(lastRun);
  if (!cacheToHistory || metric.durationMs === null) return;
  client.setQueryData<InfiniteData<ConversationDetail>>(
    chatKeys.conversation(conversationId),
    (prev) => {
      const first = prev?.pages[0];
      if (!prev || !first) return prev;
      const runMetrics = [
        ...(first.runMetrics ?? []).filter((run) => run.runId !== metric.runId),
        metric,
      ];
      return { ...prev, pages: [{ ...first, runMetrics }, ...prev.pages.slice(1)] };
    },
  );
}

export const recordRunDetailOutcome = (
  client: QueryClient,
  detail: RunDetail['run'],
  status: TerminalRunStatus,
  durationMs: number | null,
  cacheToHistory = true,
): void =>
  recordRunOutcome(
    client,
    detail.conversationId,
    {
      runId: detail.id,
      status,
      turns: detail.turns,
      durationMs,
      tokens: sumRunTokens(detail.inputTokens, detail.outputTokens),
      costUsd: detail.costUsd === null ? null : Number(detail.costUsd),
      error: detail.error,
      endedAt: detail.endedAt,
    },
    undefined,
    cacheToHistory,
  );

export function patchFinishedRunItems(
  client: QueryClient,
  runId: string,
  blocks: PersistedBlock[],
): void {
  useChatStore.getState().setItems((previous) => {
    const userIndex = previous.findLastIndex((item) => item.kind === 'user');
    if (userIndex < 0) return previous;
    const used = new Set<number>();
    const matched = new Map<number, PersistedBlock>();
    const queues = new Map<string, PersistedBlock[]>();
    const live = new Map<string, number[]>();
    for (const [index, item] of previous.entries()) {
      if (index <= userIndex || item.kind !== 'text') continue;
      if (item.streamBlockId !== undefined) {
        const found = blocks.findIndex(
          (b, bi) =>
            !used.has(bi) &&
            b.streamBlockId === item.streamBlockId &&
            b.parentToolUseId === item.parentToolUseId,
        );
        if (found >= 0) {
          used.add(found);
          matched.set(index, blocks[found] as PersistedBlock);
        }
      } else {
        const key = `${item.blockIndex ?? 0}|${item.parentToolUseId ?? ''}`;
        live.set(key, [...(live.get(key) ?? []), index]);
      }
    }
    for (const [index, block] of blocks.entries()) {
      if (used.has(index) || block.streamBlockId !== undefined) continue;
      const key = `${block.blockIndex}|${block.parentToolUseId ?? ''}`;
      queues.set(key, [...(queues.get(key) ?? []), block]);
    }
    for (const [key, indexes] of live) {
      const queue = queues.get(key);
      if (queue?.length === indexes.length) {
        indexes.forEach((index, pos) => {
          matched.set(index, queue[pos] as PersistedBlock);
        });
      }
    }
    const questions = new Map(
      (client.getQueryData<RunQuestionList>(runQuestionsQueryKey(runId))?.items ?? []).map((q) => [
        q.toolUseId,
        q,
      ]),
    );
    return previous.map((item, index) => {
      if (index <= userIndex || (item.kind !== 'text' && item.kind !== 'tool')) return item;
      const block = matched.get(index);
      if (item.runId !== undefined && block === undefined) return item;
      const question =
        item.kind === 'tool' && item.question === undefined
          ? questions.get(item.toolUseId)
          : undefined;
      return {
        ...item,
        ...(item.runId === undefined ? { runId } : {}),
        ...(question ? { question } : {}),
        ...(block
          ? {
              id: block.id,
              messageId: block.id,
              ...(block.uiFormat === undefined ? {} : { uiFormat: block.uiFormat }),
              ...(block.uiProgram == null ? {} : { uiProgram: block.uiProgram }),
              ...(block.uiState === undefined ? {} : { uiState: block.uiState }),
            }
          : {}),
      };
    });
  });
}

export function restoreRegenerateSnapshot(
  session: ChatSession,
  snapshot: RegenerateSnapshot,
): void {
  const store = useChatStore.getState();
  store.setItems(snapshot.items);
  store.setLastRun(snapshot.lastRun);
  store.setLastRunId(snapshot.lastRunId);
  session.baseItems = snapshot.items;
  session.setHistoryPrefix(snapshot.historyPrefix);
  dispatchPhase({ type: 'finish' });
}
