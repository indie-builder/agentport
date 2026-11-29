import type { ConversationMessage } from '@agentport/shared';
import { api, type ChatAccepted, errorMessage, type RunDetail } from '../api.js';
import { applyEvent, type ChatItem, type HistorySnapshot, historyToItems } from '../chat-state.js';
import { isActivePhase, useChatStore } from '../chat-store.js';
import { chatKeys } from '../queries.js';
import { toastError } from '../toast.js';
import {
  type ChatSession,
  dispatchPhase,
  invalidateChatQueries,
  type RegenerateSnapshot,
  recordRunDetailOutcome,
} from './stream-runtime.js';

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

export async function loadRunMessages(
  conversationId: string,
  runId: string,
): Promise<{ messages: ConversationMessage[]; prefix: ConversationMessage[] }> {
  let cursor: string | undefined;
  let all: ConversationMessage[] = [];
  for (let page = 0; page < 10; page += 1) {
    const detail = await api.conversation(conversationId, {
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (detail.conversation.id !== conversationId)
      throw new Error('会话历史不匹配，请重新打开会话');
    all = [...detail.messages, ...all];
    const oldest = detail.messages[0];
    if (
      oldest !== undefined &&
      oldest.runId === runId &&
      oldest.role !== 'user' &&
      detail.nextCursor != null
    ) {
      cursor = detail.nextCursor;
      continue;
    }
    const start = all.findIndex((message) => message.runId === runId);
    return {
      messages: start < 0 ? [] : all.slice(start).filter((message) => message.runId === runId),
      prefix: start < 0 ? all : all.slice(0, start),
    };
  }
  throw new Error('本轮输出超出可恢复范围，请刷新后查看会话历史');
}

export function uniqueMessages(messages: ConversationMessage[]): ConversationMessage[] {
  const seen = new Set<string>();
  return messages.filter((m) => !seen.has(m.id) && Boolean(seen.add(m.id)));
}

export function trimHistoryPrefix(snapshot: HistorySnapshot): HistorySnapshot | null {
  const promptIndex = snapshot.messages.findLastIndex((m) => m.role === 'user');
  const kept = promptIndex > 0 ? snapshot.messages.slice(0, promptIndex) : [];
  return kept.length === 0
    ? null
    : {
        conversationId: snapshot.conversationId,
        boundaryId: kept.at(-1)?.id ?? null,
        messages: kept,
        count: historyToItems(kept).length,
      };
}

function spliceRunTail(
  items: ChatItem[],
  runId: string,
  tail: ChatItem[],
  fallbackPrompt?: ChatItem,
) {
  const shared = fallbackPrompt === undefined ? -1 : items.indexOf(fallbackPrompt);
  const promptIndex =
    shared >= 0 ? shared : items.findLastIndex((i) => i.kind === 'user' && i.runId === runId);
  return { promptIndex, items: promptIndex < 0 ? tail : [...items.slice(0, promptIndex), ...tail] };
}

export async function recoverPersistedRun(
  session: ChatSession,
  accepted: ChatAccepted,
  generation: number,
): Promise<void> {
  const owns = () => {
    if (!session.mounted || session.generation !== generation) return false;
    const current = useChatStore.getState();
    const currentRunId = isActivePhase(current.phase) ? current.phase.runId : null;
    return (
      current.conversationId === accepted.conversationId &&
      (current.phase.kind === 'idle' || currentRunId === accepted.runId) &&
      current.lastRunId === accepted.runId
    );
  };
  try {
    const { messages } = await loadRunMessages(accepted.conversationId, accepted.runId);
    if (!owns()) return;
    const store = useChatStore.getState();
    store.setItems(
      messages.some((m) => m.role !== 'user')
        ? spliceRunTail(
            store.items,
            accepted.runId,
            historyToItems(messages),
            session.baseItems.at(-1),
          ).items
        : [
            ...store.items,
            {
              kind: 'notice',
              tone: 'muted',
              text: '运行已结束，未找到已保存结果，请查看运行详情。',
            },
          ],
    );
  } catch {
    if (!owns()) return;
    useChatStore
      .getState()
      .setItems((prev) => [
        ...prev,
        { kind: 'notice', tone: 'error', text: '无法读取已保存结果，请刷新后重试。' },
      ]);
  }
  if (!owns()) return;
  dispatchPhase({ type: 'finish' });
  session.recovery = null;
}

export async function reconcileRunDetail(
  session: ChatSession,
  detail: RunDetail['run'],
): Promise<void> {
  const store = useChatStore.getState();
  const current = store.phase;
  if (!session.mounted || !isActivePhase(current) || current.runId !== detail.id) return;
  if (detail.status === 'queued' || detail.status === 'running') return;
  const terminalStatus = detail.status;
  if (current.kind === 'streaming' && terminalStatus !== 'cancelled') return;
  if (session.recovery !== null) return;

  const regenerateSnapshot = session.regenerateSnapshot;
  session.closeStream();
  const generation = session.generation;
  session.recovery = generation;
  const owns = () => {
    const phase = useChatStore.getState().phase;
    return (
      session.mounted &&
      session.generation === generation &&
      useChatStore.getState().conversationId === detail.conversationId &&
      isActivePhase(phase) &&
      phase.runId === current.runId
    );
  };
  try {
    const { messages } = await loadRunMessages(detail.conversationId, current.runId);
    if (!owns()) return;
    if (regenerateSnapshot?.runId === current.runId && messages.length === 0) {
      restoreRegenerateSnapshot(session, regenerateSnapshot);
      session.recovery = null;
      session.hydratedRef.current = detail.conversationId;
      void session.client.invalidateQueries({
        queryKey: chatKeys.conversation(detail.conversationId),
      });
      return;
    }
    const { items, promptIndex } = spliceRunTail(
      useChatStore.getState().items,
      current.runId,
      historyToItems(messages),
    );
    useChatStore.getState().setItems(items);
    session.setHistoryPrefix((previous) => {
      if (previous !== null && previous.conversationId !== detail.conversationId) return previous;
      const covered =
        previous === null
          ? promptIndex === 0
          : promptIndex === previous.count - 1 || promptIndex === previous.count;
      if (!covered) return previous;
      const merged = uniqueMessages([
        ...(previous?.messages.filter((m) => m.runId !== current.runId) ?? []),
        ...messages,
      ]);
      return {
        conversationId: detail.conversationId,
        boundaryId: merged.at(-1)?.id ?? null,
        messages: merged,
        count: items.length,
      };
    });
  } catch (error) {
    if (!owns()) return;
    toastError(new Error(`未能恢复完整会话，请重新打开会话重试：${errorMessage(error)}`));
  }
  if (!owns()) return;
  session.recovery = null;
  session.hydratedRef.current = detail.conversationId;
  store.setItems((items) => applyEvent(items, { type: 'run_finished', status: terminalStatus }));
  dispatchPhase({ type: 'finish' });
  recordRunDetailOutcome(
    session.client,
    detail,
    terminalStatus,
    detail.latencyMs ?? Date.now() - current.startedAt,
  );
  invalidateChatQueries(session.client, detail.conversationId, false);
}
