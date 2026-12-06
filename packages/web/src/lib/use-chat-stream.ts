import {
  attachmentMimeForFilename,
  chatEventSchema,
  type ChatRequest,
  type ConversationMessage,
  type ConversationRunMetrics,
  parseJsonAs,
} from '@agentport/shared';
import type { InfiniteData, QueryClient, UseQueryResult } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';

import { api, ApiError, type ChatAccepted, type ConversationDetail, errorMessage, type RunDetail } from './api.js';
import { readFileBase64 } from './browser-files.js';
import {
  applyEvent,
  applyTextDeltas,
  attachmentDownloadUrl,
  type ChatItem,
  type HistorySnapshot,
  historyToItems,
  reconcileFinishedItems,
  replaceLastUserItem,
  snapshotHistory,
  type TextDeltaEvent,
  trimHistoryPrefix,
  uniqueMessages,
} from './chat-state.js';
import { advancePhase, type ChatPhaseEvent, isActivePhase, type RunMetrics, useChatStore } from './chat-store.js';
import { chatKeys, runQuery, type RunQuestionList, runQuestionsQueryKey, withRunQuestion } from './queries.js';
import { createFrameBatcher } from './raf-batch.js';
import { toastError } from './toast.js';

type TerminalStatus = RunMetrics['status'];
type RegenSnap = {
  generation: number;
  runId?: string;
  items: ChatItem[];
  lastRun: RunMetrics | null;
  lastRunId: string | null;
  historyPrefix: HistorySnapshot | null;
};

const gs = () => useChatStore.getState();
const dispatchPhase = (e: ChatPhaseEvent) => gs().setPhase(advancePhase(gs().phase, e));
const pushNotice = (tone: 'muted' | 'error', text: string) =>
  gs().setItems((p) => [...p, { kind: 'notice', tone, text }]);
const isRunning = (s: string) => s === 'queued' || s === 'running';
const tokenSum = (i: number | null | undefined, o: number | null | undefined) =>
  i == null && o == null ? null : (i ?? 0) + (o ?? 0);
const invChat = (c: QueryClient, cid: string, conv = true) => {
  if (conv) void c.invalidateQueries({ queryKey: chatKeys.conversation(cid) });
  void c.invalidateQueries({ queryKey: chatKeys.outputs(cid) });
  void c.invalidateQueries({ queryKey: chatKeys.conversations() });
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
  metric: ConversationRunMetrics & { status: TerminalStatus },
  endedAt?: string,
  conv = true,
) {
  gs().setLastRun(toLastRun(metric, endedAt));
  c.setQueryData<InfiniteData<ConversationDetail>>(chatKeys.conversation(cid), (prev) => {
    const first = prev?.pages[0];
    if (!prev || !first) return prev;
    const runMetrics = [...(first.runMetrics ?? []).filter((r) => r.runId !== metric.runId), metric];
    return { ...prev, pages: [{ ...first, runMetrics }, ...prev.pages.slice(1)] };
  });
  invChat(c, cid, conv);
}

export function useChatStream({
  agentId,
  onAccepted,
  history,
}: {
  agentId: string | null;
  onAccepted: (accepted: ChatAccepted, text: string) => void;
  history?: Pick<UseQueryResult<ConversationDetail>, 'data' | 'isFetching' | 'isFetchedAfterMount' | 'isError'>;
}) {
  const client = useQueryClient();
  const conversationId = useChatStore((s) => s.conversationId);
  const histReq = useRef<string | null>(null);
  const baseItems = useRef<ChatItem[]>([]);
  const srcRef = useRef<EventSource | null>(null);
  const retryRef = useRef<number | null>(null);
  const startedAt = useRef(0);
  const hydratedRef = useRef<string | null>(null);
  const truncRef = useRef(false);
  const [historyPrefix, setHistoryPrefix] = useState<HistorySnapshot | null>(null);
  const regenSnap = useRef<RegenSnap | null>(null);
  const [regenerating, setRegenerating] = useState(false);
  const genRef = useRef(0);
  const mounted = useRef(true);
  const reqRef = useRef(0);
  const recovRef = useRef<number | null>(null);
  const deltaBatcherRef = useRef<ReturnType<typeof createFrameBatcher<TextDeltaEvent>> | null>(null);
  const onAcceptedRef = useRef(onAccepted);
  onAcceptedRef.current = onAccepted;

  const captureRequest = useCallback(() => {
    const r = ++reqRef.current;
    const g = genRef.current;
    return () => mounted.current && genRef.current === g && reqRef.current === r;
  }, []);
  const closeSource = useCallback(() => {
    deltaBatcherRef.current?.clear();
    deltaBatcherRef.current = null;
    if (retryRef.current !== null) {
      window.clearTimeout(retryRef.current);
      retryRef.current = null;
    }
    srcRef.current?.close();
    srcRef.current = null;
  }, []);
  const closeStream = useCallback(() => {
    genRef.current += 1;
    recovRef.current = null;
    histReq.current = null;
    regenSnap.current = null;
    setRegenerating(false);
    closeSource();
  }, [closeSource]);
  const resetWorkspace = useCallback(
    (nextCid: string | null, carryDraft = false) => {
      closeStream();
      hydratedRef.current = null;
      gs().resetConversation(nextCid, carryDraft);
    },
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

  useEffect(() => useChatStore.subscribe((s, p) => s.accountEpoch !== p.accountEpoch && closeStream()), [closeStream]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      closeStream();
    };
  }, [closeStream]);

  const prevAgent = useRef(agentId);
  useEffect(() => {
    if (prevAgent.current === agentId) return;
    const authFill =
      prevAgent.current === null &&
      agentId !== null &&
      conversationId !== null &&
      hydratedRef.current === conversationId &&
      history?.data?.conversation.id === conversationId &&
      history.data.conversation.agentId === agentId;
    prevAgent.current = agentId;
    if (!authFill) closeStream();
  }, [agentId, conversationId, history?.data, closeStream]);

  const recoverPersisted = useCallback(async (acc: ChatAccepted, gen: number) => {
    const owns = () => {
      if (!mounted.current || genRef.current !== gen) return false;
      const cur = gs();
      return (
        cur.conversationId === acc.conversationId &&
        (cur.phase.kind === 'idle' || (isActivePhase(cur.phase) && cur.phase.runId === acc.runId)) &&
        cur.lastRunId === acc.runId
      );
    };
    try {
      const { messages } = await loadRunMessages(acc.conversationId, acc.runId);
      if (!owns()) return;
      const s = gs();
      if (!messages.some((m) => m.role !== 'user')) {
        pushNotice('muted', '运行已结束，未找到已保存结果，请查看运行详情。');
      } else {
        const tail = historyToItems(messages);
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
    (acc: ChatAccepted, gen: number, attempt = 0) => {
      if (!mounted.current || genRef.current !== gen) return;
      const s = gs();
      closeSource();
      let replayPending = attempt > 0;
      const src = new EventSource(`/api/chat/${acc.runId}/events`);
      srcRef.current = src;
      const owns = () => mounted.current && genRef.current === gen && srcRef.current === src;
      const batcher = createFrameBatcher<TextDeltaEvent>((batch) => {
        if (!owns()) return;
        s.setItems((p) => applyTextDeltas(p, batch));
      });
      deltaBatcherRef.current = batcher;
      let finished = false;
      let errored = false;

      src.onopen = () => owns() && dispatchPhase({ type: 'open' });
      src.onmessage = (msg) => {
        if (!owns()) return;
        const ev = parseJsonAs(msg.data, chatEventSchema);
        if (!ev) return;
        if (replayPending) {
          replayPending = false;
          batcher.clear();
          s.setItems(baseItems.current);
        }
        if (ev.type === 'text_delta') {
          batcher.enqueue(ev);
          return;
        }
        batcher.flush();
        if (ev.type === 'replay_truncated') truncRef.current = true;
        s.setItems((p) => applyEvent(p, ev));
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
          invChat(client, acc.conversationId);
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
          const recovGen = genRef.current;
          const needsRecov = truncRef.current;
          if (needsRecov) {
            recovRef.current = recovGen;
            dispatchPhase({ type: 'recoveryStart' });
          } else dispatchPhase({ type: 'finish' });

          const qs = client.getQueryData<RunQuestionList>(runQuestionsQueryKey(acc.runId))?.items ?? [];
          s.setItems((p) => reconcileFinishedItems(p, acc.runId, ev.messageIds ?? [], qs));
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
          );
          if (needsRecov) void recoverPersisted(acc, recovGen);
        }
      };
      src.onerror = () => {
        if (finished || !owns()) return;
        batcher.flush();
        src.close();
        srcRef.current = null;
        if (errored && attempt === 0) return dispatchPhase({ type: 'error' });
        if (attempt < 3) {
          dispatchPhase({
            type: 'retry',
            runId: acc.runId,
            attempt: attempt + 1,
            startedAt: startedAt.current,
          });
          retryRef.current = window.setTimeout(() => openStream(acc, gen, attempt + 1), 1500);
          return;
        }
        dispatchPhase({
          type: 'detached',
          runId: acc.runId,
          reason: 'retries',
          startedAt: startedAt.current,
        });
        pushNotice('error', '事件流多次中断，已停止重连。');
      };
    },
    [closeSource, closeStream, client, recoverPersisted, restoreRegen],
  );

  useEffect(() => {
    const data = history?.data;
    if (
      !conversationId ||
      !data ||
      data.conversation.id !== conversationId ||
      history.isFetching ||
      !history.isFetchedAfterMount ||
      history.isError ||
      hydratedRef.current === conversationId ||
      histReq.current === conversationId
    )
      return;
    const gen = genRef.current;
    histReq.current = conversationId;
    const owns = () => mounted.current && genRef.current === gen && gs().conversationId === conversationId;
    void (async () => {
      const s = gs();
      const latestRunId = data.messages.findLast((m) => m.runId !== null)?.runId;
      const runStart = latestRunId ? data.messages.findIndex((m) => m.runId === latestRunId) : -1;
      const loadedItems = historyToItems(data.messages);
      const latestMetric = latestRunId ? data.runMetrics.find((r) => r.runId === latestRunId) : undefined;
      const hydrate = (
        snapMsgs: ConversationMessage[],
        snapItems: ChatItem[],
        viewItems = snapItems,
        runId: string | null = latestRunId ?? null,
      ) => {
        hydratedRef.current = conversationId;
        s.setLastRunId(runId);
        setHistoryPrefix(snapshotHistory({ ...data, messages: snapMsgs }, snapItems));
        s.setItems(viewItems);
      };
      const mayBeTruncated = runStart === 0 && data.nextCursor !== null && data.messages[0]?.role !== 'user';
      try {
        if (!latestRunId) {
          hydrate(data.messages, loadedItems);
          return;
        }
        if (latestMetric && latestMetric.status !== 'queued' && latestMetric.status !== 'running') {
          const metric = { ...latestMetric, status: latestMetric.status };
          let canonical = data.messages;
          if (mayBeTruncated) {
            if (loadedItems.length > 0) s.setItems(loadedItems);
            try {
              const paged = await loadRunMessages(conversationId, latestRunId);
              if (!owns()) return;
              canonical = uniqueMessages([...paged.prefix, ...paged.messages]);
            } catch (e) {
              if (!owns()) return;
              toastError(e);
            }
          }
          hydrate(canonical, canonical === data.messages ? loadedItems : historyToItems(canonical));
          s.setLastRun(toLastRun(metric, metric.endedAt ?? undefined));
          return;
        }
        if (loadedItems.length > 0) s.setItems(loadedItems);
        const detail = await client.query({ ...runQuery(latestRunId), staleTime: 0 });
        if (!owns()) return;
        if (detail.run.id !== latestRunId || detail.run.conversationId !== conversationId)
          throw new Error('运行记录与会话不匹配，请重新打开会话');
        if (isRunning(detail.run.status)) {
          const userLoaded = runStart >= 0 && data.messages[runStart]?.role === 'user';
          const paged = userLoaded
            ? { messages: [] as ConversationMessage[], prefix: [] as ConversationMessage[] }
            : await loadRunMessages(conversationId, latestRunId);
          if (!owns()) return;
          const prefixMsgs = userLoaded ? data.messages.slice(0, runStart) : paged.prefix;
          const promptMsg = userLoaded ? data.messages[runStart] : paged.messages.find((m) => m.role === 'user');
          const promptItem = promptMsg
            ? (loadedItems.find((x) => x.id === `${promptMsg.id}:0`) ?? historyToItems([promptMsg])[0])
            : undefined;
          const base = [...historyToItems(prefixMsgs), ...(promptItem ? [promptItem] : [])];
          baseItems.current = base;
          hydrate(
            promptMsg ? [...prefixMsgs, promptMsg] : prefixMsgs,
            base,
            userLoaded ? loadedItems : [...base, ...loadedItems],
          );
          startedAt.current = detail.run.startedAt ? Date.parse(detail.run.startedAt) : Date.now();
          dispatchPhase({
            type: 'accept',
            runId: detail.run.id,
            startedAt: startedAt.current,
            attempt: 1,
          });
          truncRef.current = false;
          openStream({ runId: detail.run.id, conversationId }, gen, 1);
          return;
        }
        let canonical = data.messages;
        try {
          const paged = await loadRunMessages(conversationId, latestRunId);
          if (!owns()) return;
          const prefix =
            runStart === 0 ? paged.prefix : runStart < 0 ? data.messages : data.messages.slice(0, runStart);
          canonical = uniqueMessages([...prefix, ...paged.messages]);
        } catch (e) {
          if (!owns()) return;
          toastError(e);
        }
        hydrate(canonical, canonical === data.messages ? loadedItems : historyToItems(canonical));
        const r = detail.run;
        if (r.status !== 'queued' && r.status !== 'running')
          s.setLastRun(
            toLastRun({
              runId: r.id,
              status: r.status,
              durationMs: r.latencyMs,
              turns: r.turns,
              tokens: tokenSum(r.inputTokens, r.outputTokens),
              costUsd: r.costUsd != null ? Number(r.costUsd) : null,
              error: r.error,
            }),
          );
      } catch (e) {
        if (!owns()) return;
        hydrate(data.messages, loadedItems, loadedItems, gs().lastRunId);
        if (latestRunId && !(e instanceof ApiError && e.status === 404)) {
          toastError(e);
          startedAt.current = Date.now();
          s.setLastRunId(latestRunId);
          dispatchPhase({
            type: 'detached',
            runId: latestRunId,
            reason: 'history',
            startedAt: startedAt.current,
          });
          if (runStart >= 0)
            baseItems.current = historyToItems(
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
          ? acc.attachments?.map((a) => ({
              ...a,
              downloadUrl: attachmentDownloadUrl(acc.conversationId, a.id),
            }))
          : undefined;
        const prompt: ChatItem = { ...bp, runId: acc.runId, ...(atts ? { attachments: atts } : {}) };
        baseItems.current = replaceLastUserItem(baseItems.current, prompt);
        s.setItems((p) => replaceLastUserItem(p, prompt));
      }
      s.setLastRunId(acc.runId);
      hydratedRef.current = acc.conversationId;
      dispatchPhase({ type: 'accept', runId: acc.runId, startedAt: startedAt.current });
      void client.invalidateQueries({ queryKey: chatKeys.conversations() });
      openStream(acc, gen);
    },
    [client, openStream],
  );

  const send = useCallback(
    async (text?: string, action?: ChatRequest['openuiAction']) => {
      const s = gs();
      const { input, items, phase, conversationId: cid } = s;
      const outputRef = text === undefined ? s.outputRef : null;
      const atts = text === undefined ? s.pendingAttachments : [];
      const body = (text ?? input).trim();
      if (!mounted.current || (!body && !atts.length) || phase.kind !== 'idle') return;
      if (cid !== null && (hydratedRef.current !== cid || agentId === null)) return;
      regenSnap.current = null;
      setRegenerating(false);
      const gen = ++genRef.current;
      const owns = () => mounted.current && genRef.current === gen;
      truncRef.current = false;
      if (text === undefined) s.setInput('', false);
      s.setLastRun(null);
      s.setLastRunId(null);
      const optAtts = atts.map((f) => ({
        filename: f.name,
        mimeType: f.type || attachmentMimeForFilename(f.name) || 'application/octet-stream',
        size: f.size,
      }));
      const next: ChatItem[] = [
        ...items,
        { kind: 'user', text: body, ...(optAtts.length ? { attachments: optAtts } : {}) },
      ];
      baseItems.current = next;
      s.setItems(next);
      startedAt.current = Date.now();
      dispatchPhase({ type: 'submit', startedAt: startedAt.current });
      try {
        const payload = atts.length
          ? await Promise.all(atts.map(async (f) => ({ filename: f.name, dataBase64: await readFileBase64(f) })))
          : [];
        if (!owns()) return;
        const acc = await api.sendChat({
          ...(agentId === null ? {} : { agentId }),
          message: body,
          ...(cid ? { conversationId: cid } : {}),
          ...(action ? { openuiAction: action } : {}),
          ...(payload.length ? { attachments: payload } : {}),
          ...(outputRef ? { output: outputRef } : {}),
        });
        if (!owns()) return;
        if (text === undefined && gs().input === '') s.clearDraft(cid, input);
        s.setConversationId(acc.conversationId);
        if (outputRef && gs().outputRef === outputRef) s.setOutputRef(null);
        if (atts.length && gs().pendingAttachments === atts) s.setPendingAttachments([]);
        onAcceptedRef.current(acc, body);
        attachAccepted(acc, gen, true);
      } catch (e) {
        if (!owns()) return;
        dispatchPhase({ type: 'finish' });
        if (text === undefined && gs().input === '') gs().setInput(input);
        s.setItems([...items, { kind: 'notice', tone: 'error', text: errorMessage(e) }]);
        toastError(e);
      }
    },
    [agentId, attachAccepted],
  );

  const regenerate = useCallback(async () => {
    const s = gs();
    const { items, phase, conversationId: cid } = s;
    if (!mounted.current || !cid || phase.kind !== 'idle' || hydratedRef.current !== cid || !agentId) return;
    const ui = items.findLastIndex((x) => x.kind === 'user');
    if (ui < 0) return;
    const gen = ++genRef.current;
    const owns = () => mounted.current && genRef.current === gen;
    truncRef.current = false;
    const snap: RegenSnap = {
      generation: gen,
      items,
      lastRun: s.lastRun,
      lastRunId: s.lastRunId,
      historyPrefix,
    };
    regenSnap.current = snap;
    setRegenerating(true);
    s.setLastRun(null);
    s.setLastRunId(null);
    const trimmed = items.slice(0, ui + 1);
    baseItems.current = trimmed;
    s.setItems(trimmed);
    if (historyPrefix?.conversationId === cid && historyPrefix.count > ui)
      setHistoryPrefix(trimHistoryPrefix(historyPrefix));
    startedAt.current = Date.now();
    dispatchPhase({ type: 'submit', startedAt: startedAt.current });
    try {
      const acc = await api.regenerate(cid);
      if (!owns()) return;
      regenSnap.current = { ...snap, runId: acc.runId };
      attachAccepted(acc, gen);
    } catch (e) {
      if (!owns()) return;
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
      if (!mounted.current || !isActivePhase(cur) || cur.runId !== detail.id) return;
      if (detail.status === 'queued' || detail.status === 'running') return;
      if ((cur.kind === 'streaming' && detail.status !== 'cancelled') || recovRef.current !== null) return;
      const regen = regenSnap.current;
      closeStream();
      const gen = genRef.current;
      recovRef.current = gen;
      const owns = () => {
        const st = gs();
        return (
          mounted.current &&
          genRef.current === gen &&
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
        const items = [...(pi < 0 ? [] : loaded.slice(0, pi)), ...historyToItems(messages)];
        gs().setItems(items);
        setHistoryPrefix((prev) => {
          if (prev && prev.conversationId !== detail.conversationId) return prev;
          if (!(prev ? pi === prev.count - 1 || pi === prev.count : pi === 0)) return prev;
          const merged = uniqueMessages([...(prev?.messages.filter((m) => m.runId !== cur.runId) ?? []), ...messages]);
          return {
            conversationId: detail.conversationId,
            boundaryId: merged.at(-1)?.id ?? null,
            messages: merged,
            count: items.length,
          };
        });
      } catch (e) {
        if (!owns()) return;
        toastError(new Error(`未能恢复完整会话，请重新打开会话重试：${errorMessage(e)}`));
      }
      if (!owns()) return;
      recovRef.current = null;
      hydratedRef.current = detail.conversationId;
      const status = detail.status;
      s.setItems((it) => applyEvent(it, { type: 'run_finished', status }));
      dispatchPhase({ type: 'finish' });
      commitMetrics(
        client,
        detail.conversationId,
        {
          runId: detail.id,
          status,
          turns: detail.turns,
          durationMs: detail.latencyMs ?? Date.now() - cur.startedAt,
          tokens: tokenSum(detail.inputTokens, detail.outputTokens),
          costUsd: detail.costUsd === null ? null : Number(detail.costUsd),
          error: detail.error,
          endedAt: detail.endedAt,
        },
        undefined,
        false,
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
