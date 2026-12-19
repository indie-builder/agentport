import type { ChatContextRef, ChatRequest, OutputRef, TerminalRunStatus } from '@agentport/shared';

export type ChatEffort = NonNullable<ChatRequest['effortOverride']>;
import { create } from 'zustand';

import { applyTextDeltas as mergeTextDeltas, type ChatItem, type TextDeltaEvent } from './chat-state.js';
import { readJsonStorage, readStorage, removeStorage, writeJsonStorage, writeStorage } from './storage.js';

export type RunOutcome = TerminalRunStatus;
export type ChatPhase =
  | { kind: 'idle' }
  | { kind: 'submitting'; startedAt: number }
  | { kind: 'connecting'; runId: string; attempt: number; startedAt: number }
  | { kind: 'streaming'; runId: string; startedAt: number }
  | { kind: 'recovering'; runId: string; startedAt: number }
  | {
      kind: 'detached';
      runId: string;
      reason: 'protocol' | 'retries' | 'history';
      startedAt: number;
    };
export type ActiveChatPhase = Exclude<ChatPhase, { kind: 'idle' } | { kind: 'submitting' }>;
export type LiveChatPhase = Exclude<ChatPhase, { kind: 'idle' }>;
export const isActivePhase = (p: ChatPhase): p is ActiveChatPhase => p.kind !== 'idle' && p.kind !== 'submitting';

export type ChatPhaseEvent =
  | { type: 'submit'; startedAt: number }
  | { type: 'accept'; runId: string; startedAt: number; attempt?: number }
  | { type: 'open' }
  | { type: 'error' }
  | { type: 'retry'; runId: string; attempt: number; startedAt: number }
  | { type: 'recoveryStart' }
  | {
      type: 'detached';
      runId: string;
      reason: 'protocol' | 'retries' | 'history';
      startedAt: number;
    }
  | { type: 'finish' };

export function advancePhase(p: ChatPhase, e: ChatPhaseEvent): ChatPhase {
  switch (e.type) {
    case 'submit':
      return { kind: 'submitting', startedAt: e.startedAt };
    case 'accept':
      return {
        kind: 'connecting',
        runId: e.runId,
        attempt: e.attempt ?? 0,
        startedAt: e.startedAt,
      };
    case 'open':
      return p.kind === 'connecting' ? { kind: 'streaming', runId: p.runId, startedAt: p.startedAt } : p;
    case 'error':
      return isActivePhase(p) ? { kind: 'detached', runId: p.runId, reason: 'protocol', startedAt: p.startedAt } : p;
    case 'retry':
      return isActivePhase(p) ? { kind: 'connecting', runId: e.runId, attempt: e.attempt, startedAt: e.startedAt } : p;
    case 'recoveryStart':
      return isActivePhase(p) ? { kind: 'recovering', runId: p.runId, startedAt: p.startedAt } : p;
    case 'detached':
      return { kind: 'detached', runId: e.runId, reason: e.reason, startedAt: e.startedAt };
    case 'finish':
      return { kind: 'idle' };
  }
}

export interface QueuedMessage {
  id: string;
  text: string;
  attachments: File[];
  outputRef: OutputRef | null;
  contextRefs?: ChatContextRef[];
  modelOverride?: string | null;
  effortOverride?: ChatEffort | null;
}

export interface RunMetrics {
  runId: string;
  status: RunOutcome;
  turns?: number;
  durationMs?: number;
  tokens?: number;
  costUsd?: number;
  error?: string;
  endedAt?: string;
}

const DRAFTS_KEY = 'pace.chat.drafts';
const OWNER_KEY = `${DRAFTS_KEY}.owner`;
const DRAFT_FLUSH_MS = 250;
let memoryOwner: string | null = null;
let draftCache: Record<string, string> | null = null;
let draftFlushTimer: ReturnType<typeof setTimeout> | null = null;
let draftListenersBound = false;

function loadDrafts(): Record<string, string> {
  if (draftCache !== null) return draftCache;
  const raw = readJsonStorage<unknown>(DRAFTS_KEY, {}, 'session');
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return (draftCache = {});
  return (draftCache = Object.fromEntries(
    Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'),
  ));
}

function flushDrafts(): void {
  if (draftFlushTimer !== null) {
    clearTimeout(draftFlushTimer);
    draftFlushTimer = null;
  }
  if (draftCache === null) return;
  if (Object.keys(draftCache).length === 0) removeStorage(DRAFTS_KEY, 'session');
  else writeJsonStorage(DRAFTS_KEY, draftCache, 'session');
}

function ensureDraftListeners(): void {
  if (draftListenersBound || typeof window === 'undefined') return;
  draftListenersBound = true;
  window.addEventListener('pagehide', flushDrafts);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushDrafts();
    });
  }
}

const readDraft = (cid: string | null) => loadDrafts()[cid ?? ''] ?? '';
function writeDraft(cid: string | null, input: string, immediate = false): void {
  const drafts = loadDrafts();
  const key = cid ?? '';
  if (input) {
    if (drafts[key] === input) return;
    drafts[key] = input;
  } else {
    if (!(key in drafts)) return;
    delete drafts[key];
  }
  ensureDraftListeners();
  if (immediate) return flushDrafts();
  if (draftFlushTimer !== null) clearTimeout(draftFlushTimer);
  draftFlushTimer = setTimeout(flushDrafts, DRAFT_FLUSH_MS);
}

function findActiveToolName(items: readonly ChatItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item?.kind === 'user') break;
    if (item?.kind === 'tool' && item.result === undefined) return item.name;
  }
  return null;
}

interface ChatWorkspaceState {
  conversationId: string | null;
  items: ChatItem[];
  activeToolName: string | null;
  input: string;
  phase: ChatPhase;
  lastRun: RunMetrics | null;
  lastRunId: string | null;
  outputRef: OutputRef | null;
  contextRefs: ChatContextRef[];
  modelOverride: string | null;
  effortOverride: ChatEffort | null;
  pendingAttachments: File[];
  queuedMessages: QueuedMessage[];
  historyOpen: boolean;
  accountEpoch: number;
  setConversationId: (id: string | null) => void;
  setItems: (items: ChatItem[] | ((prev: ChatItem[]) => ChatItem[])) => void;
  applyTextDeltas: (deltas: readonly TextDeltaEvent[]) => void;
  setInput: (input: string, persist?: boolean) => void;
  clearDraft: (id: string | null, expectedInput: string) => void;
  setPhase: (phase: ChatPhase) => void;
  setLastRun: (run: RunMetrics | null) => void;
  setLastRunId: (runId: string | null) => void;
  setOutputRef: (ref: OutputRef | null) => void;
  setContextRefs: (refs: ChatContextRef[]) => void;
  addContextRef: (ref: ChatContextRef) => void;
  removeContextRef: (kind: ChatContextRef['kind'], id: string) => void;
  setModelOverride: (model: string | null) => void;
  setEffortOverride: (effort: ChatEffort | null) => void;
  setPendingAttachments: (files: File[]) => void;
  enqueueMessage: (msg: Omit<QueuedMessage, 'id'>) => QueuedMessage;
  prependQueuedMessage: (msg: QueuedMessage) => void;
  removeQueuedMessage: (id: string) => void;
  shiftQueuedMessage: () => QueuedMessage | null;
  takeQueuedMessage: (id: string) => QueuedMessage | null;
  setHistoryOpen: (open: boolean) => void;
  resetConversation: (id: string | null, carryInput?: boolean) => void;
  reset: () => void;
}

let queuedSeq = 0;

const initial = {
  conversationId: null,
  items: [] as ChatItem[],
  activeToolName: null as string | null,
  phase: { kind: 'idle' } as ChatPhase,
  lastRun: null,
  lastRunId: null,
  outputRef: null,
  contextRefs: [] as ChatContextRef[],
  modelOverride: null as string | null,
  effortOverride: null as ChatEffort | null,
  pendingAttachments: [] as File[],
  queuedMessages: [] as QueuedMessage[],
  historyOpen: false,
};

export const useChatStore = create<ChatWorkspaceState>()((set, get) => ({
  ...initial,
  accountEpoch: 0,
  input: readDraft(null),
  setConversationId: (conversationId) =>
    set((s) => {
      if (s.conversationId === null && conversationId !== null) {
        const pending = readDraft(null);
        if (pending) {
          writeDraft(conversationId, pending, true);
          writeDraft(null, '', true);
        }
      }
      return {
        conversationId,
        ...(s.conversationId !== null && s.conversationId !== conversationId ? { pendingAttachments: [] } : {}),
      };
    }),
  setItems: (items) =>
    set((s) => {
      const next = typeof items === 'function' ? items(s.items) : items;
      if (next === s.items) return s;
      const activeToolName = findActiveToolName(next);
      return activeToolName === s.activeToolName ? { items: next } : { items: next, activeToolName };
    }),
  applyTextDeltas: (deltas) =>
    set((s) => {
      const next = mergeTextDeltas(s.items, deltas);
      return next === s.items ? s : { items: next };
    }),
  setInput: (input, persist = true) =>
    set((s) => {
      if (persist) writeDraft(s.conversationId, input);
      return { input };
    }),
  clearDraft: (id, expected) => {
    if (readDraft(id) === expected) writeDraft(id, '', true);
  },
  setPhase: (phase) => set({ phase }),
  setLastRun: (lastRun) => set({ lastRun }),
  setLastRunId: (lastRunId) => set({ lastRunId }),
  setOutputRef: (outputRef) => set({ outputRef }),
  setContextRefs: (contextRefs) => set({ contextRefs: contextRefs.slice(0, 10) }),
  addContextRef: (ref) =>
    set((s) => {
      if (s.contextRefs.length >= 10 || s.contextRefs.some((r) => r.kind === ref.kind && r.id === ref.id)) return s;
      return { contextRefs: [...s.contextRefs, ref] };
    }),
  removeContextRef: (kind, id) =>
    set((s) => ({ contextRefs: s.contextRefs.filter((r) => !(r.kind === kind && r.id === id)) })),
  setModelOverride: (modelOverride) => set({ modelOverride }),
  setEffortOverride: (effortOverride) => set({ effortOverride }),
  setPendingAttachments: (pendingAttachments) => set({ pendingAttachments }),
  enqueueMessage: (msg) => {
    const entry: QueuedMessage = { ...msg, id: `q_${++queuedSeq}` };
    set((s) => ({ queuedMessages: [...s.queuedMessages, entry] }));
    return entry;
  },
  prependQueuedMessage: (msg) => set((s) => ({ queuedMessages: [msg, ...s.queuedMessages] })),
  removeQueuedMessage: (id) => set((s) => ({ queuedMessages: s.queuedMessages.filter((m) => m.id !== id) })),
  shiftQueuedMessage: () => {
    const first = get().queuedMessages[0] ?? null;
    if (!first) return null;
    set((s) => ({ queuedMessages: s.queuedMessages.slice(1) }));
    return first;
  },
  takeQueuedMessage: (id) => {
    const found = get().queuedMessages.find((m) => m.id === id) ?? null;
    if (!found) return null;
    set((s) => ({ queuedMessages: s.queuedMessages.filter((m) => m.id !== id) }));
    return found;
  },
  setHistoryOpen: (historyOpen) => set({ historyOpen }),
  resetConversation: (conversationId, carryInput = false) =>
    set((s) => {
      if (carryInput && s.conversationId !== conversationId) writeDraft(conversationId, s.input, true);
      return {
        ...initial,
        historyOpen: s.historyOpen,
        conversationId,
        input: readDraft(conversationId),
      };
    }),
  reset: () => {
    memoryOwner = null;
    if (draftFlushTimer !== null) {
      clearTimeout(draftFlushTimer);
      draftFlushTimer = null;
    }
    draftCache = {};
    removeStorage(DRAFTS_KEY, 'session');
    removeStorage(OWNER_KEY, 'session');
    set((s) => ({ ...initial, input: '', accountEpoch: s.accountEpoch + 1 }));
  },
}));

export function bindChatIdentity(businessId: string): void {
  if ((readStorage(OWNER_KEY, 'session') ?? memoryOwner) === businessId) return;
  useChatStore.getState().reset();
  memoryOwner = businessId;
  writeStorage(OWNER_KEY, businessId, 'session');
}
