import { chatEventSchema } from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatAccepted, RunDetail } from './api.js';
import { reconcileRunDetail, recoverPersistedRun } from './chat/stream-recovery.js';
import {
  createChatSession,
  dispatchPhase,
  invalidateChatQueries,
  openEventStream,
  patchFinishedRunItems,
  recordRunOutcome,
  restoreRegenerateSnapshot,
  sumRunTokens,
} from './chat/stream-runtime.js';
import { useChatActions } from './chat/use-chat-actions.js';
import {
  type ChatHistoryQuery,
  useChatHistoryHydration,
} from './chat/use-chat-history-hydration.js';
import { applyEvent, type HistorySnapshot } from './chat-state.js';
import { isActivePhase, useChatStore } from './chat-store.js';
import {
  chatKeys,
  type RunQuestionList,
  runQuestionsQueryKey,
  withRunQuestion,
} from './queries.js';

export function useChatStream({
  agentId,
  onAccepted,
  history,
}: {
  agentId: string | null;
  onAccepted: (accepted: ChatAccepted, text: string) => void;
  history?: ChatHistoryQuery;
}) {
  const client = useQueryClient();
  const conversationId = useChatStore((state) => state.conversationId);
  const [historyPrefix, setHistoryPrefix] = useState<HistorySnapshot | null>(null);
  const [regenerating, setRegenerating] = useState(false);
  const [session] = useState(() => createChatSession(client, setHistoryPrefix, setRegenerating));

  const captureRequest = () => {
    const request = ++session.request;
    const generation = session.generation;
    return () =>
      session.mounted && session.generation === generation && session.request === request;
  };
  const closeStream = useCallback(() => session.closeStream(), [session]);
  const resetWorkspace = useCallback(
    (nextConversationId: string | null, carryDraft = false): void => {
      session.closeStream();
      session.hydratedRef.current = null;
      useChatStore.getState().resetConversation(nextConversationId, carryDraft);
    },
    [session],
  );

  useEffect(
    () =>
      useChatStore.subscribe((state, previous) => {
        if (state.accountEpoch !== previous.accountEpoch) session.closeStream();
      }),
    [session],
  );

  useEffect(() => {
    session.mounted = true;
    return () => {
      session.mounted = false;
      session.closeStream();
    };
  }, [session]);

  const previousAgentId = useRef(agentId);
  useEffect(() => {
    if (previousAgentId.current === agentId) return;
    const authoritativeFill =
      previousAgentId.current === null &&
      agentId !== null &&
      conversationId !== null &&
      session.hydratedRef.current === conversationId &&
      history?.data?.conversation.id === conversationId &&
      history.data.conversation.agentId === agentId;
    previousAgentId.current = agentId;
    if (!authoritativeFill) session.closeStream();
  }, [agentId, conversationId, history?.data, session]);

  const openStream = useCallback(
    (accepted: ChatAccepted, generation: number, attempt = 0): void => {
      if (!session.mounted || session.generation !== generation) return;
      const store = useChatStore.getState();
      session.closeSource();
      let replayPending = attempt > 0;
      let finished = false;
      let errored = false;

      session.source = openEventStream({
        url: `/api/chat/${accepted.runId}/events`,
        schema: chatEventSchema,
        isActive: (current) =>
          session.mounted && session.generation === generation && session.source === current,
        onOpen: () => dispatchPhase({ type: 'open' }),
        onEvent: (event) => {
          if (replayPending) {
            replayPending = false;
            store.setItems(session.baseItems);
          }
          if (event.type === 'replay_truncated') session.replayTruncated = true;
          store.setItems((previous) => applyEvent(previous, event));
          if (event.type === 'question_updated') {
            client.setQueryData<RunQuestionList>(
              runQuestionsQueryKey(event.question.runId),
              (p) => ({
                items: withRunQuestion(p?.items, event.question),
              }),
            );
          } else if (event.type === 'error') {
            errored = true;
            dispatchPhase({ type: 'error' });
          } else if (event.type === 'run_unavailable') {
            finished = true;
            session.closeStream();
            dispatchPhase({ type: 'finish' });
            store.setLastRunId(null);
            invalidateChatQueries(client, accepted.conversationId);
          } else if (event.type === 'run_finished') {
            finished = true;
            const regenerate = session.regenerateSnapshot;
            session.closeStream();
            if (
              regenerate?.generation === generation &&
              regenerate.runId === accepted.runId &&
              event.status !== 'succeeded' &&
              (event.messageIds ?? []).length === 0
            ) {
              restoreRegenerateSnapshot(session, regenerate);
              void client.invalidateQueries({
                queryKey: chatKeys.conversation(accepted.conversationId),
              });
              return;
            }
            const recoveryGeneration = session.generation;
            const needsRecovery = session.replayTruncated;
            if (needsRecovery) {
              session.recovery = recoveryGeneration;
              dispatchPhase({ type: 'recoveryStart' });
            } else {
              dispatchPhase({ type: 'finish' });
            }
            patchFinishedRunItems(client, accepted.runId, event.messageIds ?? []);
            recordRunOutcome(
              client,
              accepted.conversationId,
              {
                runId: accepted.runId,
                status: event.status,
                turns: event.turns ?? null,
                durationMs: Date.now() - session.startedAt,
                tokens: sumRunTokens(event.inputTokens, event.outputTokens),
                costUsd: event.costUsd ?? null,
                error: event.error ?? null,
                endedAt: null,
              },
              new Date().toISOString(),
            );
            invalidateChatQueries(client, accepted.conversationId);
            if (needsRecovery) void recoverPersistedRun(session, accepted, recoveryGeneration);
          }
        },
        onError: (current) => {
          if (finished) return;
          current.close();
          session.source = null;
          if (errored && attempt === 0) return dispatchPhase({ type: 'error' });
          if (attempt < 3) {
            dispatchPhase({
              type: 'retry',
              runId: accepted.runId,
              attempt: attempt + 1,
              startedAt: session.startedAt,
            });
            session.retry = window.setTimeout(
              () => openStream(accepted, generation, attempt + 1),
              1500,
            );
            return;
          }
          dispatchPhase({
            type: 'detached',
            runId: accepted.runId,
            reason: 'retries',
            startedAt: session.startedAt,
          });
          store.setItems((prev) => [
            ...prev,
            { kind: 'notice', tone: 'error', text: '事件流多次中断，已停止重连。' },
          ]);
        },
      });
    },
    [client, session],
  );

  useChatHistoryHydration(session, conversationId, history, openStream);
  const { send, regenerate } = useChatActions(
    session,
    agentId,
    onAccepted,
    historyPrefix,
    openStream,
  );
  const reconcileRun = useCallback(
    (detail: RunDetail['run']) => reconcileRunDetail(session, detail),
    [session],
  );

  const retryStream = () => {
    const { phase, conversationId: currentId } = useChatStore.getState();
    if (
      !currentId ||
      !isActivePhase(phase) ||
      phase.kind !== 'detached' ||
      !session.mounted ||
      session.recovery !== null
    )
      return;
    useChatStore.getState().setItems(session.baseItems);
    dispatchPhase({ type: 'retry', runId: phase.runId, attempt: 1, startedAt: phase.startedAt });
    openStream({ runId: phase.runId, conversationId: currentId }, session.generation, 1);
  };

  return {
    send,
    regenerate,
    regenerating,
    closeStream,
    resetWorkspace,
    captureRequest,
    hydratedRef: session.hydratedRef,
    reconcileRun,
    retryStream,
    historyPrefix,
    setHistoryPrefix,
  };
}
