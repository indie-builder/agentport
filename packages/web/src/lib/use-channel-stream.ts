import { type ChannelMessage, channelEventSchema, chatEventSchema } from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from 'react';
import { mergeChannelMessages } from './channel-state.js';
import { openEventStream, runOutcomeNotice } from './chat/stream-runtime.js';
import { applyEvent, type ChatItem } from './chat-state.js';
import { channelKeys, useChannelMessages, useChannelRuns } from './queries.js';

export interface ChannelRunStream {
  runId: string;
  agentId: string;
  initiatedBy: string | null;
  status: 'running' | 'done';
  items: ChatItem[];
}

const QUESTION_EVENTS = new Set(['question_requested', 'question_updated', 'question_closed']);

function patchStream(
  setStreams: Dispatch<SetStateAction<Record<string, ChannelRunStream>>>,
  runId: string,
  update: (current: ChannelRunStream) => ChannelRunStream,
): void {
  setStreams((previous) => {
    const current = previous[runId];
    return current === undefined ? previous : { ...previous, [runId]: update(current) };
  });
}

export function useChannelStream(channelId: string) {
  const client = useQueryClient();
  const messages = useChannelMessages(channelId);
  const runs = useChannelRuns(channelId);
  const [streams, setStreams] = useState<Record<string, ChannelRunStream>>({});
  const cursorRef = useRef<{ channelId: string; after: number }>({ channelId: '', after: -1 });
  const runSources = useRef(new Map<string, EventSource>());
  const messagesDataRef = useRef(messages.data);
  messagesDataRef.current = messages.data;

  useEffect(() => {
    setStreams({});
    for (const source of runSources.current.values()) source.close();
    runSources.current.clear();
    cursorRef.current = { channelId, after: -1 };
  }, [channelId]);

  useEffect(() => {
    if (!messages.isSuccess) return;
    if (cursorRef.current.channelId !== channelId || cursorRef.current.after < 0) {
      cursorRef.current = {
        channelId,
        after: messagesDataRef.current?.findLast((m) => !m.id.startsWith('local-'))?.seq ?? 0,
      };
    }
    const refreshLifecycle = (): void => {
      void client.invalidateQueries({ queryKey: channelKeys.runs(channelId) });
      void client.invalidateQueries({ queryKey: channelKeys.approvals(channelId) });
    };
    const source = openEventStream({
      url: `/api/channels/${encodeURIComponent(channelId)}/events?after=${cursorRef.current.after}`,
      schema: channelEventSchema,
      onOpen: refreshLifecycle,
      onEvent: (event, currentSource) => {
        if (event.type === 'message.created') {
          cursorRef.current.after = Math.max(cursorRef.current.after, event.seq);
          client.setQueryData<ChannelMessage[]>(channelKeys.messages(channelId), (prev) =>
            mergeChannelMessages(prev ?? [], [event.message]),
          );
          const runId = event.message.runId;
          if (runId) {
            setStreams((prev) => {
              if (prev[runId] === undefined) return prev;
              const { [runId]: _, ...rest } = prev;
              return rest;
            });
          }
          void client.invalidateQueries({ queryKey: channelKeys.all });
        } else if (event.type === 'run.finished') {
          patchStream(setStreams, event.runId, (c) => ({ ...c, status: 'done' }));
          refreshLifecycle();
        } else if (event.type === 'run.started' || event.type === 'approval.requested') {
          refreshLifecycle();
        } else if (event.type === 'error' && event.code === 'FORBIDDEN') {
          currentSource.close();
        }
      },
    });
    return () => source.close();
  }, [channelId, client, messages.isSuccess]);

  useEffect(() => {
    const active = runs.data ?? [];
    const live = new Set(active.map((run) => run.runId));
    setStreams((prev) => {
      let next: Record<string, ChannelRunStream> | null = null;
      for (const [runId, item] of Object.entries(prev)) {
        if (item.status === 'running' && !live.has(runId)) {
          next ??= { ...prev };
          next[runId] = { ...item, status: 'done' };
        }
      }
      for (const run of active) {
        if (prev[run.runId] !== undefined || next?.[run.runId] !== undefined) continue;
        next ??= { ...prev };
        next[run.runId] = { ...run, status: 'running', items: [] };
      }
      return next ?? prev;
    });
    for (const [runId, source] of runSources.current) {
      if (!live.has(runId)) {
        source.close();
        runSources.current.delete(runId);
      }
    }
    for (const run of active) {
      if (runSources.current.has(run.runId)) continue;
      const source = openEventStream({
        url: `/api/channels/${encodeURIComponent(channelId)}/runs/${encodeURIComponent(run.runId)}/events`,
        schema: chatEventSchema,
        onEvent: (event, currentSource) => {
          if (QUESTION_EVENTS.has(event.type)) {
            void client.invalidateQueries({
              queryKey: channelKeys.runQuestions(channelId, run.runId),
            });
            return;
          }
          if (event.type === 'run_started') {
            patchStream(setStreams, run.runId, (c) => ({ ...c, status: 'running', items: [] }));
            return;
          }
          patchStream(setStreams, run.runId, (c) => {
            let items = applyEvent(c.items, event);
            if (event.type !== 'run_finished') return { ...c, items };
            const text = runOutcomeNotice(event.status, event.error);
            if (text) items = [...items, { kind: 'notice', tone: 'muted', text }];
            return { ...c, items, status: 'done' };
          });
          if (event.type === 'run_finished') {
            currentSource.close();
            runSources.current.delete(run.runId);
            void client.invalidateQueries({ queryKey: channelKeys.runs(channelId) });
            void client.invalidateQueries({ queryKey: channelKeys.approvals(channelId) });
          }
        },
      });
      runSources.current.set(run.runId, source);
    }
  }, [channelId, client, runs.data]);

  useEffect(
    () => () => {
      for (const source of runSources.current.values()) source.close();
      runSources.current.clear();
    },
    [],
  );

  const lastSeq = messages.data?.findLast((m) => !m.id.startsWith('local-'))?.seq ?? 0;
  return {
    messages: messages.data ?? [],
    messagesQuery: messages,
    activeRuns: runs.data ?? [],
    streams,
    lastSeq,
  };
}
