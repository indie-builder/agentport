import { create } from 'zustand';

import type { ChatItem } from './chat-state.js';

export interface ChannelRunStream {
  runId: string;
  agentId: string;
  initiatedBy: string | null;
  status: 'running' | 'done';
  items: ChatItem[];
}

export interface ChannelStreamRunMeta {
  runId: string;
  agentId: string;
  initiatedBy: string | null;
}

const EMPTY_STREAMS: Record<string, ChannelRunStream> = {};
const EMPTY_META: Record<string, ChannelStreamRunMeta> = {};

function nextStreamMeta(
  prev: Record<string, ChannelStreamRunMeta>,
  streams: Record<string, ChannelRunStream>,
): Record<string, ChannelStreamRunMeta> {
  const keys = Object.keys(streams);
  const prevKeys = Object.keys(prev);
  if (keys.length === 0) return prevKeys.length === 0 ? prev : EMPTY_META;
  let same = keys.length === prevKeys.length;
  if (same) {
    for (const k of keys) {
      const a = prev[k];
      const b = streams[k];
      if (!a || !b || a.agentId !== b.agentId || a.initiatedBy !== b.initiatedBy) {
        same = false;
        break;
      }
    }
  }
  if (same) return prev;
  const out: Record<string, ChannelStreamRunMeta> = {};
  for (const k of keys) {
    const s = streams[k];
    if (s) out[k] = { runId: s.runId, agentId: s.agentId, initiatedBy: s.initiatedBy };
  }
  return out;
}

interface ChannelStreamStoreState {
  streams: Record<string, ChannelRunStream>;
  hasRunningStream: boolean;
  streamMetaByRun: Record<string, ChannelStreamRunMeta>;
  setStreams: (
    next:
      Record<string, ChannelRunStream> | ((prev: Record<string, ChannelRunStream>) => Record<string, ChannelRunStream>),
  ) => void;
  reset: () => void;
}

export const useChannelStreamStore = create<ChannelStreamStoreState>()((set) => ({
  streams: EMPTY_STREAMS,
  hasRunningStream: false,
  streamMetaByRun: EMPTY_META,
  setStreams: (updater) =>
    set((s) => {
      const streams = typeof updater === 'function' ? updater(s.streams) : updater;
      if (streams === s.streams) return s;
      let hasRunningStream = false;
      for (const st of Object.values(streams)) {
        if (st.status === 'running') {
          hasRunningStream = true;
          break;
        }
      }
      const streamMetaByRun = nextStreamMeta(s.streamMetaByRun, streams);
      return { streams, hasRunningStream, streamMetaByRun };
    }),
  reset: () =>
    set((s) =>
      s.streams === EMPTY_STREAMS && !s.hasRunningStream && s.streamMetaByRun === EMPTY_META
        ? s
        : { streams: EMPTY_STREAMS, hasRunningStream: false, streamMetaByRun: EMPTY_META },
    ),
}));
