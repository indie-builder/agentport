import {
  attachmentMimeForFilename,
  type ChatRequest,
  type ConversationMessage,
} from '@agentport/shared';
import type { UseQueryResult } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  ApiError,
  api,
  type ChatAccepted,
  type ChatAttachmentInput,
  type ConversationDetail,
  errorMessage,
} from '../api.js';
import { readFileBase64 } from '../browser-files.js';
import {
  attachmentDownloadUrl,
  type ChatItem,
  type HistorySnapshot,
  historyToItems,
  snapshotHistory,
} from '../chat-state.js';
import { useChatStore } from '../chat-store.js';
import { chatKeys, runQuery } from '../queries.js';
import { toastError } from '../toast.js';
import {
  loadRunMessages,
  restoreRegenerateSnapshot,
  trimHistoryPrefix,
  uniqueMessages,
} from './stream-recovery.js';
import {
  type ChatSession,
  dispatchPhase,
  type RegenerateSnapshot,
  recordRunDetailOutcome,
  replaceLastUser,
} from './stream-runtime.js';

export type ChatHistoryQuery = Pick<
  UseQueryResult<ConversationDetail>,
  'data' | 'isFetching' | 'isFetchedAfterMount' | 'isError'
>;

export function useChatHistoryHydration(
  session: ChatSession,
  conversationId: string | null,
  history: ChatHistoryQuery | undefined,
  openStream: (accepted: ChatAccepted, generation: number, attempt?: number) => void,
): void {
  const data = history?.data;
  const isFetching = history?.isFetching;
  const isFetchedAfterMount = history?.isFetchedAfterMount;
  const isError = history?.isError;

  useEffect(() => {
    if (
      !conversationId ||
      !data ||
      data.conversation.id !== conversationId ||
      isFetching ||
      !isFetchedAfterMount ||
      isError ||
      session.hydratedRef.current === conversationId ||
      session.historyRequest === conversationId
    )
      return;

    const generation = session.generation;
    session.historyRequest = conversationId;
    const owns = () =>
      session.mounted &&
      session.generation === generation &&
      useChatStore.getState().conversationId === conversationId;

    void (async () => {
      const store = useChatStore.getState();
      const latestRunId = data.messages.findLast((m) => m.runId !== null)?.runId;
      const runStart = latestRunId ? data.messages.findIndex((m) => m.runId === latestRunId) : -1;
      const loadedItems = historyToItems(data.messages);
      const commitHistory = (messages: ConversationMessage[]) => {
        session.hydratedRef.current = conversationId;
        const items = historyToItems(messages);
        session.setHistoryPrefix(snapshotHistory({ ...data, messages }, items));
        store.setItems(items);
      };
      try {
        const detail = latestRunId
          ? await session.client.query({ ...runQuery(latestRunId), staleTime: 0 })
          : null;
        if (!owns()) return;
        if (
          detail &&
          (detail.run.id !== latestRunId || detail.run.conversationId !== conversationId)
        ) {
          throw new Error('运行记录与会话不匹配，请重新打开会话');
        }
        if (detail && (detail.run.status === 'queued' || detail.run.status === 'running')) {
          const userLoaded = runStart >= 0 && data.messages[runStart]?.role === 'user';
          const paged = userLoaded
            ? null
            : await loadRunMessages(conversationId, latestRunId as string);
          if (!owns()) return;
          const prompt = paged?.messages.find((m) => m.role === 'user');
          const baseMessages = userLoaded
            ? data.messages.slice(0, runStart + 1)
            : [...(paged?.prefix ?? []), ...(prompt ? [prompt] : [])];
          const base = historyToItems(baseMessages);
          session.baseItems = base;
          session.hydratedRef.current = conversationId;
          store.setLastRunId(latestRunId ?? null);
          session.setHistoryPrefix(snapshotHistory({ ...data, messages: baseMessages }, base));
          store.setItems(userLoaded ? loadedItems : [...base, ...loadedItems]);
          session.startedAt = detail.run.startedAt ? Date.parse(detail.run.startedAt) : Date.now();
          const accepted = { runId: detail.run.id, conversationId };
          dispatchPhase({
            type: 'accept',
            runId: accepted.runId,
            startedAt: session.startedAt,
            attempt: 1,
          });
          session.replayTruncated = false;
          openStream(accepted, generation, 1);
          return;
        }

        let canonicalMessages = data.messages;
        if (detail) {
          try {
            const paged = await loadRunMessages(conversationId, latestRunId as string);
            if (!owns()) return;
            const prefix =
              runStart === 0
                ? paged.prefix
                : runStart < 0
                  ? data.messages
                  : data.messages.slice(0, runStart);
            canonicalMessages = uniqueMessages([...prefix, ...paged.messages]);
          } catch (error) {
            if (!owns()) return;
            toastError(error);
          }
        }
        store.setLastRunId(latestRunId ?? null);
        commitHistory(canonicalMessages);
        if (detail && detail.run.status !== 'queued' && detail.run.status !== 'running') {
          recordRunDetailOutcome(
            session.client,
            detail.run,
            detail.run.status,
            detail.run.latencyMs,
            false,
          );
        }
      } catch (error) {
        if (!owns()) return;
        commitHistory(data.messages);
        if (latestRunId && !(error instanceof ApiError && error.status === 404)) {
          toastError(error);
          session.startedAt = Date.now();
          store.setLastRunId(latestRunId);
          dispatchPhase({
            type: 'detached',
            runId: latestRunId,
            reason: 'history',
            startedAt: session.startedAt,
          });
          if (runStart >= 0) {
            const beforeReply = runStart + (data.messages[runStart]?.role === 'user' ? 1 : 0);
            session.baseItems = historyToItems(data.messages.slice(0, beforeReply));
          }
        } else if (latestRunId) {
          store.setLastRunId(null);
          dispatchPhase({ type: 'finish' });
        }
      } finally {
        if (owns()) session.historyRequest = null;
      }
    })();
  }, [session, conversationId, data, isFetching, isFetchedAfterMount, isError, openStream]);
}

export function useChatActions(
  session: ChatSession,
  agentId: string | null,
  onAccepted: (accepted: ChatAccepted, text: string) => void,
  historyPrefix: HistorySnapshot | null,
  openStream: (accepted: ChatAccepted, generation: number, attempt?: number) => void,
) {
  const beginSubmission = (nextItems: ChatItem[]) => {
    const store = useChatStore.getState();
    const generation = ++session.generation;
    session.replayTruncated = false;
    store.setLastRun(null);
    store.setLastRunId(null);
    session.baseItems = nextItems;
    store.setItems(nextItems);
    session.startedAt = Date.now();
    dispatchPhase({ type: 'submit', startedAt: session.startedAt });
    return { generation, owns: () => session.mounted && session.generation === generation };
  };

  const acceptRun = (
    accepted: ChatAccepted,
    generation: number,
    attachments?: ChatAccepted['attachments'],
  ): void => {
    const store = useChatStore.getState();
    const basePrompt = session.baseItems.findLast((item) => item.kind === 'user');
    if (basePrompt?.kind === 'user') {
      const serverAttachments = attachments?.map(({ id, filename, mimeType, size }) => ({
        id,
        filename,
        mimeType,
        size,
        downloadUrl: attachmentDownloadUrl(accepted.conversationId, id),
      }));
      const prompt: ChatItem = {
        ...basePrompt,
        runId: accepted.runId,
        ...(serverAttachments ? { attachments: serverAttachments } : {}),
      };
      session.baseItems = replaceLastUser(session.baseItems, prompt);
      store.setItems((prev) => replaceLastUser(prev, prompt));
    }
    store.setLastRunId(accepted.runId);
    session.hydratedRef.current = accepted.conversationId;
    dispatchPhase({ type: 'accept', runId: accepted.runId, startedAt: session.startedAt });
    void session.client.invalidateQueries({ queryKey: chatKeys.conversations() });
    openStream(accepted, generation);
  };

  const send = async (text?: string, action?: ChatRequest['openuiAction']): Promise<void> => {
    const store = useChatStore.getState();
    const { input, items, phase, conversationId } = store;
    const outputRef = text === undefined ? store.outputRef : null;
    const attachments = text === undefined ? store.pendingAttachments : [];
    const body = (text ?? input).trim();
    if (!session.mounted || (!body && attachments.length === 0) || phase.kind !== 'idle') return;
    if (
      conversationId !== null &&
      (session.hydratedRef.current !== conversationId || agentId === null)
    )
      return;
    session.regenerateSnapshot = null;
    session.setRegenerating(false);
    if (text === undefined) store.setInput('', false);
    const optimistic = attachments.map((file) => ({
      filename: file.name,
      mimeType: file.type || attachmentMimeForFilename(file.name) || 'application/octet-stream',
      size: file.size,
    }));
    const { generation, owns } = beginSubmission([
      ...items,
      { kind: 'user', text: body, ...(optimistic.length > 0 ? { attachments: optimistic } : {}) },
    ]);
    try {
      const payload: ChatAttachmentInput[] = await Promise.all(
        attachments.map(async (f) => ({ filename: f.name, dataBase64: await readFileBase64(f) })),
      );
      if (!owns()) return;
      const accepted = await api.sendChat({
        ...(agentId === null ? {} : { agentId }),
        message: body,
        ...(conversationId ? { conversationId } : {}),
        ...(action ? { openuiAction: action } : {}),
        ...(payload.length > 0 ? { attachments: payload } : {}),
        ...(outputRef ? { output: outputRef } : {}),
      });
      if (!owns()) return;
      if (text === undefined && useChatStore.getState().input === '')
        store.clearDraft(conversationId, input);
      store.setConversationId(accepted.conversationId);
      if (outputRef && useChatStore.getState().outputRef === outputRef) store.setOutputRef(null);
      if (attachments.length > 0 && useChatStore.getState().pendingAttachments === attachments)
        store.setPendingAttachments([]);
      acceptRun(accepted, generation, accepted.attachments);
      onAccepted(accepted, body);
    } catch (error) {
      if (!owns()) return;
      const latest = useChatStore.getState();
      dispatchPhase({ type: 'finish' });
      if (text === undefined && latest.input === '') latest.setInput(input);
      store.setItems([...items, { kind: 'notice', tone: 'error', text: errorMessage(error) }]);
      toastError(error);
    }
  };

  const regenerate = async (): Promise<void> => {
    const store = useChatStore.getState();
    const { items, phase, conversationId } = store;
    if (
      !session.mounted ||
      conversationId === null ||
      phase.kind !== 'idle' ||
      session.hydratedRef.current !== conversationId ||
      agentId === null
    )
      return;
    const lastUserIndex = items.findLastIndex((item) => item.kind === 'user');
    if (lastUserIndex < 0) return;
    const snapshot: RegenerateSnapshot = {
      generation: session.generation + 1,
      items,
      lastRun: store.lastRun,
      lastRunId: store.lastRunId,
      historyPrefix,
    };
    session.regenerateSnapshot = snapshot;
    session.setRegenerating(true);
    const { generation, owns } = beginSubmission(items.slice(0, lastUserIndex + 1));
    if (historyPrefix?.conversationId === conversationId && historyPrefix.count > lastUserIndex) {
      session.setHistoryPrefix(trimHistoryPrefix(historyPrefix));
    }
    try {
      const accepted = await api.regenerate(conversationId);
      if (!owns()) return;
      session.regenerateSnapshot = { ...snapshot, runId: accepted.runId };
      acceptRun(accepted, generation);
    } catch (error) {
      if (!owns()) return;
      session.regenerateSnapshot = null;
      session.setRegenerating(false);
      restoreRegenerateSnapshot(session, snapshot);
      void session.client.invalidateQueries({ queryKey: chatKeys.conversation(conversationId) });
      toastError(error);
    }
  };

  return { send, regenerate };
}
