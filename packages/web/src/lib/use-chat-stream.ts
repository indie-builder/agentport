import {
  attachmentMimeForFilename,
  type ChatRequest,
  type ConversationMessage,
  type ConversationRunMetrics,
  type OutputRef,
} from '@agentport/shared';
import type { InfiniteData, QueryClient, UseQueryResult } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { api, ApiError, type ChatAccepted, type ConversationDetail, errorMessage, type RunDetail } from './api.js';
import { resolveChatAttachmentsPayload } from './browser-files.js';
import * as CS from './chat-state.js';
import { shouldAutoFlushQueuedMessage } from './chat-steering.js';
import {
  advancePhase,
  type ChatPhaseEvent,
  isActivePhase,
  type QueuedMessage,
  type RunMetrics,
  useChatStore,
} from './chat-store.js';
import {
  AGENTS_QUERY_KEY,
  chatKeys,
  runQuery,
  type RunQuestionList,
  runQuestionsQueryKey,
  withRunQuestion,
} from './queries.js';
import { openChatRunStream, type SseHandle } from './sse-stream.js';
import { toast, toastError, toastSuccess } from './toast.js';

type TerminalStatus = RunMetrics['status'];
type MetricWithStatus = ConversationRunMetrics & { status: TerminalStatus };
type RegenSnap = {
  generation: number;
  runId?: string;
  items: CS.ChatItem[];
  lastRun: RunMetrics | null;
  lastRunId: string | null;
  historyPrefix: CS.HistorySnapshot | null;
};

const gs = () => useChatStore.getState();
const dispatchPhase = (e: ChatPhaseEvent) => gs().setPhase(advancePhase(gs().phase, e));
const pushNotice = (tone: 'muted' | 'error', text: string) =>
  gs().setItems((p) => [...p, { kind: 'notice', tone, text }]);
const isRunning = (s: string) => s === 'queued' || s === 'running';
const tokenSum = (i?: number | null, o?: number | null) => (i == null && o == null ? null : (i ?? 0) + (o ?? 0));
const resolveAgentIdForList = (c: QueryClient, agentId?: string | null): string | null => {
  if (agentId) return agentId;
  const cached = c.getQueryData<{ items: ReadonlyArray<{ id: string; isDefault?: boolean }> }>(AGENTS_QUERY_KEY);
  return cached?.items.find((a) => a.isDefault)?.id ?? null;
};
export function isAuthAgentBackfill(params: {
  prevAgentId: string | null;
  nextAgentId: string | null;
  conversationId: string | null;
  hydratedConversationId: string | null;
  historyConversationId?: string | null | undefined;
  historyAgentId?: string | null | undefined;
}): boolean {
  return (
    params.prevAgentId === null &&
    params.nextAgentId !== null &&
    params.conversationId !== null &&
    params.hydratedConversationId === params.conversationId &&
    params.historyConversationId === params.conversationId &&
    params.historyAgentId === params.nextAgentId
  );
}

export function mergeReconciledHistoryPrefix(
  prev: CS.HistorySnapshot | null,
  conversationId: string,
  runId: string,
  messages: ConversationMessage[],
  items: CS.ChatItem[],
  promptIndex: number,
): CS.HistorySnapshot | null {
  if (prev && prev.conversationId !== conversationId) return prev;
  if (!(prev ? promptIndex === prev.count - 1 || promptIndex === prev.count : promptIndex === 0)) return prev;
  const merged = CS.uniqueMessages([...(prev?.messages.filter((m) => m.runId !== runId) ?? []), ...messages]);
  return {
    conversationId,
    boundaryId: merged.at(-1)?.id ?? null,
    messages: merged,
    count: items.length,
  };
}

const invConversations = (c: QueryClient, agentId?: string | null) => {
  const target = resolveAgentIdForList(c, agentId);
  void c.invalidateQueries({ queryKey: target ? chatKeys.conversations(target) : chatKeys.conversations() });
};
const invChat = (c: QueryClient, cid: string, conv = true, agentId?: string | null) => {
  if (conv) void c.invalidateQueries({ queryKey: chatKeys.conversation(cid) });
  void c.invalidateQueries({ queryKey: chatKeys.outputs(cid) });
  invConversations(c, agentId);
};
const toLastRun = (
  m: {
    runId: string;
    status: TerminalStatus;
    durationMs?: number | null;
    turns?: number | null;
    tokens?: number | null;
    costUsd?: number | null;
    error?: string | null;
  },
  endedAt?: string,
): RunMetrics => ({
  runId: m.runId,
  status: m.status,
  ...(m.durationMs != null ? { durationMs: m.durationMs } : {}),
  ...(m.turns != null ? { turns: m.turns } : {}),
  ...(m.tokens != null ? { tokens: m.tokens } : {}),
  ...(m.costUsd != null ? { costUsd: m.costUsd } : {}),
  ...(m.error != null ? { error: m.error } : {}),
  ...(endedAt ? { endedAt } : {}),
});
const detailToMetric = (r: RunDetail['run'], status: TerminalStatus, fallbackMs?: number): MetricWithStatus => ({
  runId: r.id,
  status,
  turns: r.turns,
  durationMs: r.latencyMs ?? fallbackMs ?? null,
  tokens: tokenSum(r.inputTokens, r.outputTokens),
  costUsd: r.costUsd == null ? null : Number(r.costUsd),
  error: r.error,
  endedAt: r.endedAt,
});

async function loadRunMessages(cid: string, runId: string) {
  let cursor: string | undefined;
  let all: ConversationMessage[] = [];
  for (let p = 0; p < 10; p += 1) {
    const d = await api.conversation(cid, { limit: 100, ...(cursor ? { cursor } : {}) });
    if (d.conversation.id !== cid) throw new Error('会话历史不匹配，请重新打开会话');
    all = [...d.messages, ...all];
    const oldest = d.messages[0];
    if (!oldest || oldest.runId !== runId || oldest.role === 'user' || d.nextCursor == null) {
      const i = all.findIndex((m) => m.runId === runId);
      return {
        messages: i < 0 ? [] : all.slice(i).filter((m) => m.runId === runId),
        prefix: i < 0 ? all : all.slice(0, i),
      };
    }
    cursor = d.nextCursor;
  }
  throw new Error('本轮输出超出可恢复范围，请刷新后查看会话历史');
}

function commitMetrics(
  c: QueryClient,
  cid: string,
  metric: MetricWithStatus,
  endedAt?: string,
  conv = true,
  agentId?: string | null,
) {
  gs().setLastRun(toLastRun(metric, endedAt));
  c.setQueryData<InfiniteData<ConversationDetail>>(chatKeys.conversation(cid), (prev) => {
    const first = prev?.pages[0];
    if (!prev || !first) return prev;
    const runMetrics = [...(first.runMetrics ?? []).filter((r) => r.runId !== metric.runId), metric];
    return { ...prev, pages: [{ ...first, runMetrics }, ...prev.pages.slice(1)] };
  });
  invChat(c, cid, conv, agentId);
}

export function useChatStream({
  agentId,
  onAccepted,
  history,
}: {
  agentId: string | null;
  onAccepted: (accepted: ChatAccepted, text: string) => void;
  history?: Pick<UseQueryResult<ConversationDetail>, 'data' | 'isFetching' | 'isFetchedAfterMount' | 'isError'> & {
    isStale?: boolean;
  };
}) {
  const client = useQueryClient();
  const conversationId = useChatStore((s) => s.conversationId);
  const phaseKind = useChatStore((s) => s.phase.kind);
  const queuedCount = useChatStore((s) => s.queuedMessages.length);
  const histReq = useRef<string | null>(null);
  const baseItems = useRef<CS.ChatItem[]>([]);
  const handleRef = useRef<SseHandle | null>(null);
  const retryRef = useRef<number | null>(null);
  const startedAt = useRef(0);
  const hydratedRef = useRef<string | null>(null);
  const truncRef = useRef(false);
  const [historyPrefix, setHistoryPrefix] = useState<CS.HistorySnapshot | null>(null);
  const regenSnap = useRef<RegenSnap | null>(null);
  const [regenerating, setRegenerating] = useState(false);
  const [steering, setSteering] = useState(false);
  const steeringRef = useRef(false);
  const lastTerminalStatusRef = useRef<TerminalStatus | null>(null);
  const genRef = useRef(0);
  const mounted = useRef(true);
  const reqRef = useRef(0);
  const recovRef = useRef<number | null>(null);
  const resolvedAgentId = agentId ?? history?.data?.conversation.agentId ?? null;
  const onAcceptedRef = useRef(onAccepted);
  const agentIdRef = useRef<string | null>(resolvedAgentId);
  useLayoutEffect(() => {
    onAcceptedRef.current = onAccepted;
    agentIdRef.current = resolvedAgentId;
  });

  const isGen = (g: number) => mounted.current && genRef.current === g;
  const captureRequest = useCallback(() => {
    const [r, g] = [++reqRef.current, genRef.current];
    return () => mounted.current && genRef.current === g && reqRef.current === r;
  }, []);
  const closeSource = useCallback(() => {
    if (retryRef.current !== null) {
      window.clearTimeout(retryRef.current);
      retryRef.current = null;
    }
    handleRef.current?.close();
    handleRef.current = null;
  }, []);
  const closeStream = useCallback(() => {
    genRef.current += 1;
    recovRef.current = histReq.current = regenSnap.current = lastTerminalStatusRef.current = null;
    setRegenerating(false);
    closeSource();
  }, [closeSource]);
  const resetWorkspace = useCallback(
    (nextCid: string | null, carryDraft = false) => (
      closeStream(),
      (hydratedRef.current = null),
      gs().resetConversation(nextCid, carryDraft)
    ),
    [closeStream],
  );
  const restoreRegen = useCallback((snap: RegenSnap) => {
    const s = gs();
    s.setItems(snap.items);
    s.setLastRun(snap.lastRun);
    s.setLastRunId(snap.lastRunId);
    baseItems.current = snap.items;
    setHistoryPrefix(snap.historyPrefix);
    dispatchPhase({ type: 'finish' });
  }, []);
  const beginTurn = (items: CS.ChatItem[]) => {
    const gen = ++genRef.current;
    const s = gs();
    truncRef.current = false;
    s.setLastRun(null);
    s.setLastRunId(null);
    baseItems.current = items;
    s.setItems(items);
    startedAt.current = Date.now();
    dispatchPhase({ type: 'submit', startedAt: startedAt.current });
    return gen;
  };

  useEffect(() => useChatStore.subscribe((s, p) => s.accountEpoch !== p.accountEpoch && closeStream()), [closeStream]);
  useEffect(() => ((mounted.current = true), () => ((mounted.current = false), closeStream())), [closeStream]);

  const prevAgent = useRef(agentId);
  useEffect(() => {
    if (prevAgent.current === agentId) return;
    const authFill = isAuthAgentBackfill({
      prevAgentId: prevAgent.current,
      nextAgentId: agentId,
      conversationId,
      hydratedConversationId: hydratedRef.current,
      historyConversationId: history?.data?.conversation.id,
      historyAgentId: history?.data?.conversation.agentId,
    });
    prevAgent.current = agentId;
    if (!authFill) closeStream();
  }, [agentId, conversationId, history?.data, closeStream]);

  const recoverPersisted = useCallback(async (acc: ChatAccepted, gen: number) => {
    const owns = () => {
      const cur = gs();
      return (
        isGen(gen) &&
        cur.conversationId === acc.conversationId &&
        cur.lastRunId === acc.runId &&
        (cur.phase.kind === 'idle' || (isActivePhase(cur.phase) && cur.phase.runId === acc.runId))
      );
    };
    try {
      const { messages } = await loadRunMessages(acc.conversationId, acc.runId);
      if (!owns()) return;
      const s = gs();
      if (!messages.some((m) => m.role !== 'user')) {
        pushNotice('muted', '运行已结束，未找到已保存结果，请查看运行详情。');
      } else {
        const tail = CS.historyToItems(messages);
        const prompt = baseItems.current.at(-1);
        const shared = prompt ? s.items.indexOf(prompt) : -1;
        const idx = shared >= 0 ? shared : s.items.findLastIndex((x) => x.kind === 'user' && x.runId === acc.runId);
        s.setItems(idx < 0 ? tail : [...s.items.slice(0, idx), ...tail]);
      }
    } catch {
      if (!owns()) return;
      pushNotice('error', '无法读取已保存结果，请刷新后重试。');
    }
    if (!owns()) return;
    dispatchPhase({ type: 'finish' });
    recovRef.current = null;
  }, []);

  const openStream = useCallback(
    function openStreamImpl(acc: ChatAccepted, gen: number, attempt = 0) {
      if (!isGen(gen)) return;
      const s = gs();
      closeSource();
      let [finished, errored] = [false, false];
      const handle = openChatRunStream(`/api/chat/${acc.runId}/events`, {
        isActive: () => isGen(gen) && handleRef.current === handle,
        onOpen: () => dispatchPhase({ type: 'open' }),
        onFirstEvent: attempt > 0 ? () => s.setItems(baseItems.current) : undefined,
        onDeltas: (batch) => s.applyTextDeltas(batch),
        onEvent: (ev) => {
          if (ev.type === 'replay_truncated') truncRef.current = true;
          s.setItems((p) => CS.applyEvent(p, ev));
          if (ev.type === 'question_updated') {
            client.setQueryData<RunQuestionList>(runQuestionsQueryKey(ev.question.runId), (p) => ({
              items: withRunQuestion(p?.items, ev.question),
            }));
          } else if (ev.type === 'error') {
            errored = true;
            dispatchPhase({ type: 'error' });
          } else if (ev.type === 'run_unavailable') {
            finished = true;
            closeStream();
            dispatchPhase({ type: 'finish' });
            s.setLastRunId(null);
            invChat(client, acc.conversationId, true, agentIdRef.current);
          } else if (ev.type === 'run_finished') {
            finished = true;
            const regen = regenSnap.current;
            closeStream();
            if (
              regen?.generation === gen &&
              regen.runId === acc.runId &&
              ev.status !== 'succeeded' &&
              !(ev.messageIds ?? []).length
            ) {
              restoreRegen(regen);
              void client.invalidateQueries({ queryKey: chatKeys.conversation(acc.conversationId) });
              return;
            }
            const [recovGen, needsRecov] = [genRef.current, truncRef.current];
            lastTerminalStatusRef.current = ev.status;
            if (needsRecov) {
              recovRef.current = recovGen;
              dispatchPhase({ type: 'recoveryStart' });
            } else dispatchPhase({ type: 'finish' });
            const qs = client.getQueryData<RunQuestionList>(runQuestionsQueryKey(acc.runId))?.items ?? [];
            s.setItems((p) => CS.reconcileFinishedItems(p, acc.runId, ev.messageIds ?? [], qs));
            commitMetrics(
              client,
              acc.conversationId,
              {
                runId: acc.runId,
                status: ev.status,
                turns: ev.turns ?? null,
                durationMs: Date.now() - startedAt.current,
                tokens: tokenSum(ev.inputTokens, ev.outputTokens),
                costUsd: ev.costUsd ?? null,
                error: ev.error ?? null,
                endedAt: null,
              },
              new Date().toISOString(),
              true,
              agentIdRef.current,
            );
            if (needsRecov) void recoverPersisted(acc, recovGen);
          }
        },
        onError: () => {
          if (finished) return;
          handle.close();
          handleRef.current = null;
          if (errored) return dispatchPhase({ type: 'error' });
          if (attempt < 3) {
            dispatchPhase({ type: 'retry', runId: acc.runId, attempt: attempt + 1, startedAt: startedAt.current });
            retryRef.current = window.setTimeout(() => openStreamImpl(acc, gen, attempt + 1), 1500);
            return;
          }
          dispatchPhase({ type: 'detached', runId: acc.runId, reason: 'retries', startedAt: startedAt.current });
          pushNotice('error', '事件流多次中断，已停止重连。');
        },
      });
      handleRef.current = handle;
    },
    [closeSource, closeStream, client, recoverPersisted, restoreRegen],
  );

  useEffect(() => {
    const data = history?.data;
    const readyFromCache = history?.isStale === false;
    if (
      !conversationId ||
      !data ||
      data.conversation.id !== conversationId ||
      history.isFetching ||
      (!readyFromCache && !history.isFetchedAfterMount) ||
      history.isError ||
      hydratedRef.current === conversationId ||
      histReq.current === conversationId
    )
      return;
    const gen = genRef.current;
    histReq.current = conversationId;
    const owns = () => isGen(gen) && gs().conversationId === conversationId;
    void (async () => {
      const s = gs();
      const latestRunId = data.messages.findLast((m) => m.runId !== null)?.runId;
      const runStart = latestRunId ? data.messages.findIndex((m) => m.runId === latestRunId) : -1;
      const loadedItems = CS.historyToItems(data.messages);
      const latestMetric = latestRunId ? data.runMetrics.find((r) => r.runId === latestRunId) : undefined;
      const hydrate = (
        snapMsgs: ConversationMessage[],
        snapItems: CS.ChatItem[],
        viewItems = snapItems,
        runId: string | null = latestRunId ?? null,
      ) => {
        hydratedRef.current = conversationId;
        s.setLastRunId(runId);
        setHistoryPrefix(CS.snapshotHistory({ ...data, messages: snapMsgs }, snapItems));
        s.setItems(viewItems);
      };
      const loadCanonical = async (slicePrefix: boolean) => {
        try {
          const paged = await loadRunMessages(conversationId, latestRunId as string);
          if (!owns()) return null;
          const prefix =
            !slicePrefix || runStart === 0
              ? paged.prefix
              : runStart < 0
                ? data.messages
                : data.messages.slice(0, runStart);
          return CS.uniqueMessages([...prefix, ...paged.messages]);
        } catch (e) {
          if (!owns()) return null;
          toastError(e);
          return data.messages;
        }
      };
      try {
        if (!latestRunId) return hydrate(data.messages, loadedItems);
        if (latestMetric && !isRunning(latestMetric.status)) {
          const mayBeTrunc = runStart === 0 && data.nextCursor !== null && data.messages[0]?.role !== 'user';
          if (mayBeTrunc && loadedItems.length > 0) s.setItems(loadedItems);
          const canonical = mayBeTrunc ? await loadCanonical(false) : data.messages;
          if (!canonical) return;
          hydrate(canonical, canonical === data.messages ? loadedItems : CS.historyToItems(canonical));
          s.setLastRun(
            toLastRun(
              { ...latestMetric, status: latestMetric.status as TerminalStatus },
              latestMetric.endedAt ?? undefined,
            ),
          );
          return;
        }
        if (loadedItems.length > 0) s.setItems(loadedItems);
        const detail = await client.query({ ...runQuery(latestRunId), staleTime: 0 });
        if (!owns()) return;
        if (detail.run.id !== latestRunId || detail.run.conversationId !== conversationId)
          throw new Error('运行记录与会话不匹配，请重新打开会话');
        if (isRunning(detail.run.status)) {
          const userLoaded = runStart >= 0 && data.messages[runStart]?.role === 'user';
          const paged = userLoaded ? { messages: [], prefix: [] } : await loadRunMessages(conversationId, latestRunId);
          if (!owns()) return;
          const prefixMsgs = userLoaded ? data.messages.slice(0, runStart) : paged.prefix;
          const promptMsg = userLoaded ? data.messages[runStart] : paged.messages.find((m) => m.role === 'user');
          const promptItem = promptMsg
            ? (loadedItems.find((x) => x.id === `${promptMsg.id}:0`) ?? CS.historyToItems([promptMsg])[0])
            : undefined;
          const base = [...CS.historyToItems(prefixMsgs), ...(promptItem ? [promptItem] : [])];
          baseItems.current = base;
          hydrate(
            promptMsg ? [...prefixMsgs, promptMsg] : prefixMsgs,
            base,
            userLoaded ? loadedItems : [...base, ...loadedItems],
          );
          startedAt.current = detail.run.startedAt ? Date.parse(detail.run.startedAt) : Date.now();
          dispatchPhase({ type: 'accept', runId: detail.run.id, startedAt: startedAt.current, attempt: 1 });
          truncRef.current = false;
          openStream({ runId: detail.run.id, conversationId }, gen, 1);
          return;
        }
        const canonical = await loadCanonical(true);
        if (!canonical) return;
        hydrate(canonical, canonical === data.messages ? loadedItems : CS.historyToItems(canonical));
        s.setLastRun(toLastRun(detailToMetric(detail.run, detail.run.status as TerminalStatus)));
      } catch (e) {
        if (!owns()) return;
        hydrate(data.messages, loadedItems, loadedItems, gs().lastRunId);
        if (latestRunId && !(e instanceof ApiError && e.status === 404)) {
          toastError(e);
          startedAt.current = Date.now();
          s.setLastRunId(latestRunId);
          dispatchPhase({ type: 'detached', runId: latestRunId, reason: 'history', startedAt: startedAt.current });
          if (runStart >= 0)
            baseItems.current = CS.historyToItems(
              data.messages.slice(0, runStart + (data.messages[runStart]?.role === 'user' ? 1 : 0)),
            );
        } else if (latestRunId) {
          s.setLastRunId(null);
          dispatchPhase({ type: 'finish' });
        }
      } finally {
        if (owns()) histReq.current = null;
      }
    })();
  }, [
    conversationId,
    history?.data,
    history?.isFetching,
    history?.isFetchedAfterMount,
    history?.isStale,
    history?.isError,
    openStream,
    client,
  ]);

  const attachAccepted = useCallback(
    (acc: ChatAccepted, gen: number, withAtts = false) => {
      const s = gs();
      const bp = baseItems.current.findLast((x) => x.kind === 'user');
      if (bp?.kind === 'user') {
        const atts = withAtts
          ? acc.attachments?.map((a) => ({ ...a, downloadUrl: CS.attachmentDownloadUrl(acc.conversationId, a.id) }))
          : undefined;
        const prompt: CS.ChatItem = { ...bp, runId: acc.runId, ...(atts ? { attachments: atts } : {}) };
        baseItems.current = CS.replaceLastUserItem(baseItems.current, prompt);
        s.setItems((p) => CS.replaceLastUserItem(p, prompt));
      }
      s.setLastRunId(acc.runId);
      hydratedRef.current = acc.conversationId;
      dispatchPhase({ type: 'accept', runId: acc.runId, startedAt: startedAt.current });
      invConversations(client, agentIdRef.current);
      openStream(acc, gen);
    },
    [client, openStream],
  );

  const send = useCallback(
    async (
      text?: string,
      action?: ChatRequest['openuiAction'],
      override?: Pick<
        QueuedMessage,
        'text' | 'attachments' | 'outputRef' | 'contextRefs' | 'modelOverride' | 'effortOverride'
      > & {
        id?: string;
      },
    ) => {
      const s = gs();
      const { input, items, phase, conversationId: cid } = s;
      const fromComposer = text === undefined && override === undefined;
      const outputRef: OutputRef | null = override ? override.outputRef : fromComposer ? s.outputRef : null;
      const contextRefs = override ? (override.contextRefs ?? []) : fromComposer ? s.contextRefs : [];
      const modelOverride = override ? (override.modelOverride ?? null) : s.modelOverride;
      const effortOverride = override ? (override.effortOverride ?? null) : s.effortOverride;
      const atts = override ? override.attachments : fromComposer ? s.pendingAttachments : [];
      const body = (override ? override.text : (text ?? input)).trim();
      if (!mounted.current || (!body && !atts.length) || phase.kind !== 'idle') return;
      if (cid !== null && (hydratedRef.current !== cid || agentId === null)) return;
      lastTerminalStatusRef.current = null;
      regenSnap.current = null;
      setRegenerating(false);
      if (fromComposer) s.setInput('', false);
      const optAtts = atts.map((f) => ({
        filename: f.name,
        mimeType: f.type || attachmentMimeForFilename(f.name) || 'application/octet-stream',
        size: f.size,
      }));
      const gen = beginTurn([
        ...items,
        { kind: 'user', text: body, ...(optAtts.length ? { attachments: optAtts } : {}) },
      ]);
      try {
        const { attachmentIds } = atts.length ? await resolveChatAttachmentsPayload(atts) : { attachmentIds: [] };
        if (!isGen(gen)) return;
        const acc = await api.sendChat({
          ...(agentId === null ? {} : { agentId }),
          message: body,
          ...(cid ? { conversationId: cid } : {}),
          ...(action ? { openuiAction: action } : {}),
          ...(attachmentIds.length ? { attachmentIds } : {}),
          ...(outputRef ? { output: outputRef } : {}),
          ...(contextRefs.length ? { contextRefs } : {}),
          ...(modelOverride ? { modelOverride } : {}),
          ...(effortOverride ? { effortOverride } : {}),
        });
        if (!isGen(gen)) return;
        if (fromComposer && gs().input === '') s.clearDraft(cid, input);
        s.setConversationId(acc.conversationId);
        if (fromComposer && outputRef && gs().outputRef === outputRef) s.setOutputRef(null);
        if (fromComposer && contextRefs.length && gs().contextRefs === contextRefs) s.setContextRefs([]);
        if (fromComposer && atts.length && gs().pendingAttachments === atts) s.setPendingAttachments([]);
        onAcceptedRef.current(acc, body);
        attachAccepted(acc, gen, true);
      } catch (e) {
        if (!isGen(gen)) return;
        dispatchPhase({ type: 'finish' });
        if (fromComposer && gs().input === '') gs().setInput(input);
        else if (override)
          gs().prependQueuedMessage({
            id: override.id ?? `q_retry_${Date.now()}`,
            text: override.text,
            attachments: override.attachments,
            outputRef: override.outputRef,
            ...(override.contextRefs ? { contextRefs: override.contextRefs } : {}),
            ...(override.modelOverride !== undefined ? { modelOverride: override.modelOverride } : {}),
            ...(override.effortOverride !== undefined ? { effortOverride: override.effortOverride } : {}),
          });
        s.setItems([...items, { kind: 'notice', tone: 'error', text: errorMessage(e) }]);
        toastError(e);
      }
    },
    [agentId, attachAccepted],
  );

  const steer = useCallback(async (text?: string) => {
    const s = gs();
    if (!mounted.current || steeringRef.current || !isActivePhase(s.phase)) return false;
    if (text === undefined && s.pendingAttachments.length > 0) {
      toast.info('运行中插话仅支持文字，请直接按 Enter 排队发送附件');
      return false;
    }
    const raw = text ?? s.input;
    const body = raw.trim();
    if (!body) return false;
    steeringRef.current = true;
    setSteering(true);
    try {
      await api.addInstruction(s.phase.runId, body);
      if (!mounted.current) return false;
      if (text === undefined && gs().input === raw) {
        gs().setInput('', false);
        gs().clearDraft(s.conversationId, raw);
      }
      pushNotice('muted', `已实时插话：${body}`);
      toastSuccess('已向运行中的助手插话');
      return true;
    } catch (e) {
      if (mounted.current) toastError(e);
      return false;
    } finally {
      steeringRef.current = false;
      if (mounted.current) setSteering(false);
    }
  }, []);

  useEffect(() => {
    if (
      !shouldAutoFlushQueuedMessage({
        phaseKind,
        queuedCount,
        lastTerminalStatus: lastTerminalStatusRef.current,
        conversationId,
        hydratedConversationId: hydratedRef.current,
        agentId,
      })
    )
      return;
    const next = gs().shiftQueuedMessage();
    if (!next) return;
    lastTerminalStatusRef.current = null;
    void send(undefined, undefined, next);
  }, [phaseKind, queuedCount, conversationId, agentId, send]);

  const regenerate = useCallback(async () => {
    const s = gs();
    const { items, phase, conversationId: cid } = s;
    if (!mounted.current || !cid || phase.kind !== 'idle' || hydratedRef.current !== cid || !agentId) return;
    const ui = items.findLastIndex((x) => x.kind === 'user');
    if (ui < 0) return;
    const snap: RegenSnap = {
      generation: genRef.current + 1,
      items,
      lastRun: s.lastRun,
      lastRunId: s.lastRunId,
      historyPrefix,
    };
    regenSnap.current = snap;
    setRegenerating(true);
    if (historyPrefix?.conversationId === cid && historyPrefix.count > ui)
      setHistoryPrefix(CS.trimHistoryPrefix(historyPrefix));
    const gen = beginTurn(items.slice(0, ui + 1));
    try {
      const acc = await api.regenerate(cid);
      if (!isGen(gen)) return;
      regenSnap.current = { ...snap, runId: acc.runId };
      attachAccepted(acc, gen);
    } catch (e) {
      if (!isGen(gen)) return;
      regenSnap.current = null;
      setRegenerating(false);
      restoreRegen(snap);
      void client.invalidateQueries({ queryKey: chatKeys.conversation(cid) });
      toastError(e);
    }
  }, [agentId, historyPrefix, restoreRegen, attachAccepted, client]);

  const reconcileRun = useCallback(
    async (detail: RunDetail['run']) => {
      const s = gs();
      const cur = s.phase;
      if (!mounted.current || !isActivePhase(cur) || cur.runId !== detail.id || isRunning(detail.status)) return;
      if ((cur.kind === 'streaming' && detail.status !== 'cancelled') || recovRef.current !== null) return;
      const regen = regenSnap.current;
      closeStream();
      const gen = (recovRef.current = genRef.current);
      const owns = () => {
        const st = gs();
        return (
          isGen(gen) &&
          st.conversationId === detail.conversationId &&
          isActivePhase(st.phase) &&
          st.phase.runId === cur.runId
        );
      };
      try {
        const { messages } = await loadRunMessages(detail.conversationId, cur.runId);
        if (!owns()) return;
        if (regen?.runId === cur.runId && !messages.length) {
          restoreRegen(regen);
          recovRef.current = null;
          hydratedRef.current = detail.conversationId;
          void client.invalidateQueries({ queryKey: chatKeys.conversation(detail.conversationId) });
          return;
        }
        const loaded = gs().items;
        const pi = loaded.findLastIndex((x) => x.kind === 'user' && x.runId === cur.runId);
        const items = [...(pi < 0 ? [] : loaded.slice(0, pi)), ...CS.historyToItems(messages)];
        gs().setItems(items);
        setHistoryPrefix((prev) =>
          mergeReconciledHistoryPrefix(prev, detail.conversationId, cur.runId, messages, items, pi),
        );
      } catch (e) {
        if (!owns()) return;
        toastError(new Error(`未能恢复完整会话，请重新打开会话重试：${errorMessage(e)}`));
      }
      if (!owns()) return;
      recovRef.current = null;
      hydratedRef.current = detail.conversationId;
      const status = detail.status as TerminalStatus;
      s.setItems((it) => CS.applyEvent(it, { type: 'run_finished', status }));
      lastTerminalStatusRef.current = status;
      dispatchPhase({ type: 'finish' });
      commitMetrics(
        client,
        detail.conversationId,
        detailToMetric(detail, status, Date.now() - cur.startedAt),
        undefined,
        false,
        agentIdRef.current,
      );
    },
    [closeStream, client, restoreRegen],
  );

  const retryStream = useCallback(() => {
    const { phase, conversationId: cid } = gs();
    if (!cid || !isActivePhase(phase) || phase.kind !== 'detached' || !mounted.current || recovRef.current !== null)
      return;
    gs().setItems(baseItems.current);
    dispatchPhase({ type: 'retry', runId: phase.runId, attempt: 1, startedAt: phase.startedAt });
    openStream({ runId: phase.runId, conversationId: cid }, genRef.current, 1);
  }, [openStream]);

  return {
    send,
    steer,
    steering,
    regenerate,
    regenerating,
    closeStream,
    resetWorkspace,
    captureRequest,
    hydratedRef,
    reconcileRun,
    retryStream,
    historyPrefix,
    setHistoryPrefix,
  };
}
