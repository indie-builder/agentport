import {
  channelEventSchema,
  type ChannelMessage,
  type ChatEvent,
  chatEventSchema,
  parseJsonAs,
  type TerminalRunStatus,
} from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';

import { mergeChannelMessages } from './channel-state.js';
import { applyEvent, applyTextDeltas, type ChatItem, type TextDeltaEvent } from './chat-state.js';
import { channelKeys, useChannelMessages, useChannelRuns } from './queries.js';
import { createFrameBatcher } from './raf-batch.js';

interface ChannelRunStream {
  runId: string;
  agentId: string;
  initiatedBy: string | null;
  status: 'running' | 'done';
  items: ChatItem[];
}

const MAX_RUN_SSE_RETRIES = 3;
const OUTCOME_TEXT: Record<TerminalRunStatus, string> = {
  succeeded: '',
  failed: '运行失败，未产生回复。',
  cancelled: '运行已停止。',
  timeout: '运行超时，未产生回复。',
};
const runErr = (e: Extract<ChatEvent, { type: 'run_finished' }>) =>
  e.status === 'failed' && e.error ? e.error : OUTCOME_TEXT[e.status];

export function useChannelStream(channelId: string) {
  const client = useQueryClient();
  const messages = useChannelMessages(channelId);
  const runs = useChannelRuns(channelId);
  const [streams, setStreams] = useState<Record<string, ChannelRunStream>>({});
  const streamsRef = useRef(streams);
  streamsRef.current = streams;
  const cursorRef = useRef({ channelId: '', after: -1 });
  const runSources = useRef(new Map<string, EventSource>());
  const terminalRunsRef = useRef(new Set<string>());
  const [deltaBatcher] = useState(() =>
    createFrameBatcher<{ runId: string; ev: TextDeltaEvent }>((batch) => {
      const byRun = new Map<string, TextDeltaEvent[]>();
      for (const entry of batch) {
        const list = byRun.get(entry.runId);
        if (list) list.push(entry.ev);
        else byRun.set(entry.runId, [entry.ev]);
      }
      setStreams((p) => {
        let next: Record<string, ChannelRunStream> | null = null;
        for (const [rid, deltas] of byRun) {
          const cur = (next ?? p)[rid];
          if (!cur) continue;
          const items = applyTextDeltas(cur.items, deltas);
          if (items !== cur.items) {
            next ??= { ...p };
            next[rid] = { ...cur, items };
          }
        }
        return next ?? p;
      });
    }),
  );

  const closeRuns = useCallback(() => {
    deltaBatcher.clear();
    for (const s of runSources.current.values()) s.close();
    runSources.current.clear();
    terminalRunsRef.current.clear();
  }, [deltaBatcher]);

  useEffect(() => {
    setStreams({});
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
    const source = new EventSource(
      `/api/channels/${encodeURIComponent(channelId)}/events?after=${cursorRef.current.after}`,
    );
    const refresh = () => {
      void client.invalidateQueries({ queryKey: channelKeys.runs(channelId) });
      void client.invalidateQueries({ queryKey: channelKeys.approvals(channelId) });
    };
    source.onopen = refresh;
    source.onmessage = (msg) => {
      const ev = parseJsonAs(msg.data, channelEventSchema);
      if (!ev) return;
      if (ev.type === 'message.created') {
        cursorRef.current.after = Math.max(cursorRef.current.after, ev.seq);
        client.setQueryData<ChannelMessage[]>(channelKeys.messages(channelId), (p) =>
          mergeChannelMessages(p ?? [], [ev.message]),
        );
        if (ev.message.runId) {
          const rid = ev.message.runId;
          setStreams((p) => {
            if (!(rid in p)) return p;
            const { [rid]: _, ...rest } = p;
            return rest;
          });
        }
        void client.invalidateQueries({ queryKey: channelKeys.all });
      } else if (ev.type === 'run.finished') {
        setStreams((p) =>
          p[ev.runId] ? { ...p, [ev.runId]: { ...(p[ev.runId] as ChannelRunStream), status: 'done' } } : p,
        );
        refresh();
      } else if (ev.type === 'run.started' || ev.type === 'approval.requested') {
        refresh();
      } else if (ev.type === 'error' && ev.code === 'FORBIDDEN') {
        source.close();
      }
    };
    return () => source.close();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- 只在首屏成功后开流；后续消息由 SSE 自己写入缓存，重跑会反复重连。
  }, [channelId, client, messages.isSuccess]);

  useEffect(() => {
    const active = runs.data ?? [];
    const live = new Set(active.map((r) => r.runId));
    if (Object.values(streamsRef.current).some((item) => item.status === 'running' && !live.has(item.runId))) {
      deltaBatcher.flush();
    }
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
    for (const [id, s] of runSources.current) {
      if (!live.has(id)) {
        s.close();
        runSources.current.delete(id);
      }
    }
    for (const id of terminalRunsRef.current) {
      if (!live.has(id)) terminalRunsRef.current.delete(id);
    }
    for (const run of active) {
      if (runSources.current.has(run.runId) || terminalRunsRef.current.has(run.runId)) continue;
      setStreams((p) =>
        p[run.runId]
          ? p
          : {
              ...p,
              [run.runId]: {
                runId: run.runId,
                agentId: run.agentId,
                initiatedBy: run.initiatedBy,
                status: 'running',
                items: [],
              },
            },
      );
      const source = new EventSource(
        `/api/channels/${encodeURIComponent(channelId)}/runs/${encodeURIComponent(run.runId)}/events`,
      );
      runSources.current.set(run.runId, source);
      let closed = false;
      let retries = 0;
      const closeRunSource = () => {
        if (closed || runSources.current.get(run.runId) !== source) return;
        closed = true;
        runSources.current.delete(run.runId);
        terminalRunsRef.current.add(run.runId);
        deltaBatcher.flush();
        source.close();
        setStreams((p) => {
          const cur = p[run.runId];
          if (!cur || cur.status === 'done') return p;
          return { ...p, [run.runId]: { ...cur, status: 'done' } };
        });
        void client.invalidateQueries({ queryKey: channelKeys.runs(channelId) });
        void client.invalidateQueries({ queryKey: channelKeys.approvals(channelId) });
      };
      source.onopen = () => {
        if (closed || runSources.current.get(run.runId) !== source) return;
        retries = 0;
      };
      source.onmessage = (msg) => {
        if (closed || runSources.current.get(run.runId) !== source) return;
        retries = 0;
        const ev = parseJsonAs(msg.data, chatEventSchema);
        if (!ev) return;
        if (ev.type === 'question_requested' || ev.type === 'question_updated' || ev.type === 'question_closed') {
          void client.invalidateQueries({
            queryKey: channelKeys.runQuestions(channelId, run.runId),
          });
          return;
        }
        if (ev.type === 'text_delta') {
          deltaBatcher.enqueue({ runId: run.runId, ev });
          return;
        }
        deltaBatcher.flush();
        const terminal = ev.type === 'run_finished' || ev.type === 'error' || ev.type === 'run_unavailable';
        setStreams((p) => {
          const cur = p[run.runId];
          if (!cur) return p;
          if (ev.type === 'run_started') return { ...p, [run.runId]: { ...cur, status: 'running', items: [] } };
          let items = applyEvent(cur.items, ev);
          if (ev.type === 'run_finished') {
            const text = runErr(ev);
            if (text) items = [...items, { kind: 'notice', tone: 'muted', text }];
            return { ...p, [run.runId]: { ...cur, items, status: 'done' } };
          }
          return {
            ...p,
            [run.runId]: { ...cur, items, ...(terminal ? { status: 'done' as const } : {}) },
          };
        });
        if (terminal) closeRunSource();
      };
      source.onerror = () => {
        if (closed || runSources.current.get(run.runId) !== source) return;
        if (source.readyState === EventSource.CONNECTING && retries < MAX_RUN_SSE_RETRIES) {
          retries += 1;
          return;
        }
        closeRunSource();
      };
    }
  }, [channelId, client, runs.data, deltaBatcher]);

  useEffect(() => closeRuns, [closeRuns]);

  return {
    messages: messages.data ?? [],
    messagesQuery: messages,
    activeRuns: runs.data ?? [],
    streams,
    lastSeq: messages.data?.findLast((m) => !m.id.startsWith('local-'))?.seq ?? 0,
  };
}
