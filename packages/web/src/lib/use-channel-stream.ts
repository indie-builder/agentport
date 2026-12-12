import {
  channelEventSchema,
  type ChannelListItem,
  type ChannelMessage,
  type ChatEvent,
  type CursorPage,
  type TerminalRunStatus,
} from '@agentport/shared';
import { type InfiniteData, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';

import type { ChannelApproval } from './api.js';
import { mergeChannelMessages } from './channel-state.js';
import { type ChannelRunStream, useChannelStreamStore } from './channel-stream-store.js';
import { applyEvent, applyTextDeltas } from './chat-state.js';
import {
  channelKeys,
  type RunQuestionList,
  type useChannelMessages,
  type useChannelRuns,
  withRunQuestion,
} from './queries.js';
import { openChatRunStream, openSse, type SseHandle } from './sse-stream.js';

const EMPTY_MESSAGES: ChannelMessage[] = [];
const EMPTY_RUNS: NonNullable<ReturnType<typeof useChannelRuns>['data']> = [];

const OUTCOME_TEXT: Record<TerminalRunStatus, string> = {
  succeeded: '',
  failed: '运行失败，未产生回复。',
  cancelled: '运行已停止。',
  timeout: '运行超时，未产生回复。',
};
const runErr = (e: Extract<ChatEvent, { type: 'run_finished' }>) =>
  e.status === 'failed' && e.error ? e.error : OUTCOME_TEXT[e.status];

export function useChannelStream(
  channelId: string,
  messages: ReturnType<typeof useChannelMessages>,
  runs: ReturnType<typeof useChannelRuns>,
) {
  const client = useQueryClient();
  const cursorRef = useRef({ channelId: '', after: -1 });
  const runHandles = useRef(new Map<string, SseHandle>());
  const terminalRunsRef = useRef(new Set<string>());
  const setStreams = useChannelStreamStore.getState().setStreams;

  const refreshRuns = useCallback(() => {
    void client.invalidateQueries({ queryKey: channelKeys.runs(channelId) });
  }, [channelId, client]);

  const refreshApprovals = useCallback(() => {
    void client.invalidateQueries({ queryKey: channelKeys.approvals(channelId) });
  }, [channelId, client]);

  const refreshChannel = useCallback(() => {
    refreshRuns();
    refreshApprovals();
  }, [refreshRuns, refreshApprovals]);

  const finishRunSync = useCallback(
    (rid: string) => {
      refreshRuns();
      const approvals = client.getQueryData<ChannelApproval[]>(channelKeys.approvals(channelId));
      if (approvals?.some((a) => a.runId === rid)) refreshApprovals();
    },
    [channelId, client, refreshRuns, refreshApprovals],
  );

  const closeRuns = useCallback(() => {
    for (const h of runHandles.current.values()) h.close();
    runHandles.current.clear();
    terminalRunsRef.current.clear();
  }, []);

  useEffect(() => {
    useChannelStreamStore.getState().reset();
    closeRuns();
    cursorRef.current = { channelId: '', after: -1 };
  }, [channelId, closeRuns]);

  useEffect(() => {
    if (!messages.isSuccess) return;
    if (cursorRef.current.channelId !== channelId) {
      cursorRef.current = {
        channelId,
        after: messages.data?.findLast((m) => !m.id.startsWith('local-'))?.seq ?? 0,
      };
    }
    const handle = openSse(
      `/api/channels/${encodeURIComponent(channelId)}/events?after=${cursorRef.current.after}`,
      channelEventSchema,
      {
        onOpen: refreshChannel,
        onMessage: (ev) => {
          if (ev.type === 'message.created') {
            cursorRef.current.after = Math.max(cursorRef.current.after, ev.seq);
            client.setQueryData<ChannelMessage[]>(channelKeys.messages(channelId), (p) =>
              mergeChannelMessages(p ?? [], [ev.message]),
            );
            const rid = ev.message.runId;
            if (rid)
              setStreams((p) => {
                if (!(rid in p)) return p;
                const { [rid]: _, ...rest } = p;
                return rest;
              });
            client.setQueryData<InfiniteData<CursorPage<ChannelListItem>, string | undefined>>(
              channelKeys.all,
              (prev) => {
                if (!prev) return prev;
                let updated = false;
                const pages = prev.pages.map((page) => ({
                  ...page,
                  items: page.items.map((item) => {
                    if (item.id !== channelId) return item;
                    if (item.lastMessage && item.lastMessage.seq >= ev.message.seq) return item;
                    updated = true;
                    return {
                      ...item,
                      updatedAt: ev.message.createdAt,
                      lastMessage: {
                        id: ev.message.id,
                        createdAt: ev.message.createdAt,
                        authorBusinessId: ev.message.authorBusinessId,
                        agentId: ev.message.agentId,
                        seq: ev.message.seq,
                        kind: ev.message.kind,
                        body: ev.message.body.slice(0, 200),
                      },
                    };
                  }),
                }));
                return updated ? { ...prev, pages } : prev;
              },
            );
          } else if (ev.type === 'run.finished') {
            setStreams((p) =>
              p[ev.runId] ? { ...p, [ev.runId]: { ...(p[ev.runId] as ChannelRunStream), status: 'done' } } : p,
            );
            finishRunSync(ev.runId);
          } else if (ev.type === 'run.started') {
            refreshRuns();
          } else if (ev.type === 'approval.requested') {
            refreshApprovals();
          } else if (ev.type === 'error' && ev.code === 'FORBIDDEN') {
            handle.close();
          }
        },
      },
    );
    return () => handle.close();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- 只在首屏成功后开流；后续消息由 SSE 自己写入缓存，重跑会反复重连。
  }, [channelId, client, messages.isSuccess]);

  useEffect(() => {
    const active = runs.data ?? [];
    const live = new Set(active.map((r) => r.runId));
    for (const [id, h] of runHandles.current) {
      if (!live.has(id)) {
        h.close(true);
        runHandles.current.delete(id);
      }
    }
    for (const id of terminalRunsRef.current) if (!live.has(id)) terminalRunsRef.current.delete(id);
    setStreams((p) => {
      let next: Record<string, ChannelRunStream> | null = null;
      for (const [id, item] of Object.entries(p)) {
        if (item.status === 'running' && !live.has(id)) {
          next ??= { ...p };
          next[id] = { ...item, status: 'done' };
        }
      }
      return next ?? p;
    });
    for (const run of active) {
      const rid = run.runId;
      if (runHandles.current.has(rid) || terminalRunsRef.current.has(rid)) continue;
      setStreams((p) =>
        p[rid]
          ? p
          : {
              ...p,
              [rid]: { runId: rid, agentId: run.agentId, initiatedBy: run.initiatedBy, status: 'running', items: [] },
            },
      );
      const finishRun = () => {
        runHandles.current.get(rid)?.close(true);
        runHandles.current.delete(rid);
        terminalRunsRef.current.add(rid);
        setStreams((p) => {
          const cur = p[rid];
          return !cur || cur.status === 'done' ? p : { ...p, [rid]: { ...cur, status: 'done' } };
        });
        finishRunSync(rid);
      };
      const handle = openChatRunStream(
        `/api/channels/${encodeURIComponent(channelId)}/runs/${encodeURIComponent(rid)}/events`,
        {
          isActive: () => runHandles.current.get(rid) === handle,
          maxNativeRetries: 3,
          onExhausted: finishRun,
          onDeltas: (deltas) =>
            setStreams((p) => {
              const cur = p[rid];
              if (!cur) return p;
              const items = applyTextDeltas(cur.items, deltas);
              return items === cur.items ? p : { ...p, [rid]: { ...cur, items } };
            }),
          onEvent: (ev) => {
            if (ev.type === 'question_updated') {
              client.setQueryData<RunQuestionList>(channelKeys.runQuestions(channelId, rid), (p) => ({
                items: withRunQuestion(p?.items, ev.question),
              }));
              return;
            }
            if (ev.type === 'question_requested' || ev.type === 'question_closed') {
              void client.invalidateQueries({ queryKey: channelKeys.runQuestions(channelId, rid) });
              return;
            }
            const terminal = ev.type === 'run_finished' || ev.type === 'error' || ev.type === 'run_unavailable';
            setStreams((p) => {
              const cur = p[rid];
              if (!cur) return p;
              if (ev.type === 'run_started') return { ...p, [rid]: { ...cur, status: 'running', items: [] } };
              let items = applyEvent(cur.items, ev);
              if (ev.type === 'run_finished') {
                const text = runErr(ev);
                if (text) items = [...items, { kind: 'notice', tone: 'muted', text }];
              }
              return { ...p, [rid]: { ...cur, items, ...(terminal ? { status: 'done' as const } : {}) } };
            });
            if (terminal) finishRun();
          },
        },
      );
      runHandles.current.set(rid, handle);
    }
  }, [channelId, client, runs.data, finishRunSync, setStreams]);

  useEffect(() => {
    return () => {
      closeRuns();
      useChannelStreamStore.getState().reset();
    };
  }, [closeRuns]);

  return {
    messages: messages.data ?? EMPTY_MESSAGES,
    messagesQuery: messages,
    activeRuns: runs.data ?? EMPTY_RUNS,
  };
}
