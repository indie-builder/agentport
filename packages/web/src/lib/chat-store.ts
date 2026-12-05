import type { OutputRef, TerminalRunStatus } from '@agentport/shared';
import { create } from 'zustand';
import type { ChatItem } from './chat-state.js';
import {
  readJsonStorage,
  readStorage,
  removeStorage,
  writeJsonStorage,
  writeStorage,
} from './storage.js';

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
export const isActivePhase = (p: ChatPhase): p is ActiveChatPhase =>
  p.kind !== 'idle' && p.kind !== 'submitting';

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
      return p.kind === 'connecting'
        ? { kind: 'streaming', runId: p.runId, startedAt: p.startedAt }
        : p;
    case 'error':
      return isActivePhase(p)
        ? { kind: 'detached', runId: p.runId, reason: 'protocol', startedAt: p.startedAt }
        : p;
    case 'retry':
      return isActivePhase(p)
        ? { kind: 'connecting', runId: e.runId, attempt: e.attempt, startedAt: e.startedAt }
        : p;
    case 'recoveryStart':
      return isActivePhase(p) ? { kind: 'recovering', runId: p.runId, startedAt: p.startedAt } : p;
    case 'detached':
      return { kind: 'detached', runId: e.runId, reason: e.reason, startedAt: e.startedAt };
    case 'finish':
      return { kind: 'idle' };
  }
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
let memoryOwner: string | null = null;

function readDrafts(): Record<string, string> {
  const raw = readJsonStorage<unknown>(DRAFTS_KEY, {}, 'session');
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
}
const readDraft = (cid: string | null) => readDrafts()[cid ?? ''] ?? '';
function writeDraft(cid: string | null, input: string): void {
  const drafts = readDrafts();
  if (input) drafts[cid ?? ''] = input;
  else delete drafts[cid ?? ''];
  if (Object.keys(drafts).length === 0) removeStorage(DRAFTS_KEY, 'session');
  else writeJsonStorage(DRAFTS_KEY, drafts, 'session');
}

interface ChatWorkspaceState {
  conversationId: string | null;
  items: ChatItem[];
  input: string;
  phase: ChatPhase;
  lastRun: RunMetrics | null;
  lastRunId: string | null;
  outputRef: OutputRef | null;
  pendingAttachments: File[];
  historyOpen: boolean;
  accountEpoch: number;
  setConversationId: (id: string | null) => void;
  setItems: (items: ChatItem[] | ((prev: ChatItem[]) => ChatItem[])) => void;
  setInput: (input: string, persist?: boolean) => void;
  clearDraft: (id: string | null, expectedInput: string) => void;
  setPhase: (phase: ChatPhase) => void;
  setLastRun: (run: RunMetrics | null) => void;
  setLastRunId: (runId: string | null) => void;
  setOutputRef: (ref: OutputRef | null) => void;
  setPendingAttachments: (files: File[]) => void;
  setHistoryOpen: (open: boolean) => void;
  resetConversation: (id: string | null, carryInput?: boolean) => void;
  reset: () => void;
}

const initial = {
  conversationId: null,
  items: [] as ChatItem[],
  phase: { kind: 'idle' } as ChatPhase,
  lastRun: null,
  lastRunId: null,
  outputRef: null,
  pendingAttachments: [] as File[],
  historyOpen: false,
};

export const useChatStore = create<ChatWorkspaceState>()((set) => ({
  ...initial,
  accountEpoch: 0,
  input: readDraft(null),
  setConversationId: (conversationId) =>
    set((s) => {
      if (s.conversationId === null && conversationId !== null) {
        const pending = readDraft(null);
        if (pending) {
          writeDraft(conversationId, pending);
          writeDraft(null, '');
        }
      }
      return {
        conversationId,
        ...(s.conversationId !== null && s.conversationId !== conversationId
          ? { pendingAttachments: [] }
          : {}),
      };
    }),
  setItems: (items) =>
    set((s) => ({ items: typeof items === 'function' ? items(s.items) : items })),
  setInput: (input, persist = true) =>
    set((s) => {
      if (persist) writeDraft(s.conversationId, input);
      return { input };
    }),
  clearDraft: (id, expected) => {
    if (readDraft(id) === expected) writeDraft(id, '');
  },
  setPhase: (phase) => set({ phase }),
  setLastRun: (lastRun) => set({ lastRun }),
  setLastRunId: (lastRunId) => set({ lastRunId }),
  setOutputRef: (outputRef) => set({ outputRef }),
  setPendingAttachments: (pendingAttachments) => set({ pendingAttachments }),
  setHistoryOpen: (historyOpen) => set({ historyOpen }),
  resetConversation: (conversationId, carryInput = false) =>
    set((s) => {
      if (carryInput && s.conversationId !== conversationId) writeDraft(conversationId, s.input);
      return {
        ...initial,
        historyOpen: s.historyOpen,
        conversationId,
        input: readDraft(conversationId),
      };
    }),
  reset: () => {
    memoryOwner = null;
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
