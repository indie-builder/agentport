import type { ConversationMessage } from '@agentport/shared';
import type { UseQueryResult } from '@tanstack/react-query';
import { useEffect } from 'react';
import { ApiError, type ChatAccepted, type ConversationDetail } from '../api.js';
import { historyToItems, snapshotHistory } from '../chat-state.js';
import { useChatStore } from '../chat-store.js';
import { runQuery } from '../queries.js';
import { toastError } from '../toast.js';
import { loadRunMessages, uniqueMessages } from './stream-recovery.js';
import { type ChatSession, dispatchPhase, recordRunDetailOutcome } from './stream-runtime.js';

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
