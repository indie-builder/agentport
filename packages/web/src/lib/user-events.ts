import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { create } from 'zustand';

export const USER_EVENTS_URL = '/api/events/stream';
export const MAX_BACKGROUND_RUN_SLOTS = 4;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_HIDDEN_DISCONNECT_MS = 15_000;

type BackgroundPendingAction = 'approval' | 'question' | null;

interface BackgroundRunSlot {
  conversationId: string;
  runId: string;
  status: string;
  pendingAction: BackgroundPendingAction;
  updatedAt: number;
}

type UserEventName = 'run_status' | 'approval_pending' | 'question_pending' | 'notification_unread';

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'timeout']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function evictOverflowSlots(slots: Record<string, BackgroundRunSlot>): Record<string, BackgroundRunSlot> {
  const entries = Object.entries(slots);
  if (entries.length <= MAX_BACKGROUND_RUN_SLOTS) return slots;
  entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const kept = entries.slice(entries.length - MAX_BACKGROUND_RUN_SLOTS);
  return Object.fromEntries(kept);
}

interface BackgroundRunsState {
  slots: Record<string, BackgroundRunSlot>;
  upsertSlot: (slot: BackgroundRunSlot) => void;
  removeSlot: (conversationId: string) => void;
  clearPendingAction: (conversationId: string) => void;
  reset: () => void;
}

export const useBackgroundRunsStore = create<BackgroundRunsState>()((set) => ({
  slots: {},
  upsertSlot: (slot) =>
    set((state) => {
      const next = { ...state.slots, [slot.conversationId]: slot };
      return { slots: evictOverflowSlots(next) };
    }),
  removeSlot: (conversationId) =>
    set((state) => {
      if (!(conversationId in state.slots)) return state;
      const next = { ...state.slots };
      delete next[conversationId];
      return { slots: next };
    }),
  clearPendingAction: (conversationId) =>
    set((state) => {
      const cur = state.slots[conversationId];
      if (!cur || cur.pendingAction === null) return state;
      return { slots: { ...state.slots, [conversationId]: { ...cur, pendingAction: null } } };
    }),
  reset: () => set({ slots: {} }),
}));

export function computeReconnectDelayMs(
  attempt: number,
  baseMs = DEFAULT_RECONNECT_BASE_MS,
  maxMs = DEFAULT_RECONNECT_MAX_MS,
): number {
  const safeAttempt = Math.max(0, Math.min(attempt, 16));
  return Math.min(maxMs, baseMs * 2 ** safeAttempt);
}

function parseEventPayload(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isRecord(raw) ? raw : {};
}

export function applyUserEvent(
  eventName: UserEventName,
  rawPayload: unknown,
  queryClient?: Pick<QueryClient, 'invalidateQueries' | 'setQueryData'>,
  now = Date.now(),
): void {
  const payload = parseEventPayload(rawPayload);
  const store = useBackgroundRunsStore.getState();

  if (eventName === 'notification_unread') {
    if (!queryClient) return;
    const count = asNonNegativeNumber(payload.count);
    if (count !== undefined) queryClient.setQueryData(['notifications', 'unread-count'], { unreadCount: count });
    else void queryClient.invalidateQueries({ queryKey: ['notifications', 'unread-count'] });
    void queryClient.invalidateQueries({ queryKey: ['notifications', 'list'] });
    void queryClient.invalidateQueries({ queryKey: ['attention'] });
    return;
  }

  const conversationId = asNonEmptyString(payload.conversationId);
  const runId = asNonEmptyString(payload.runId);

  if (eventName === 'approval_pending') {
    if (conversationId) {
      const existing = store.slots[conversationId];
      store.upsertSlot({
        conversationId,
        runId: runId ?? existing?.runId ?? '',
        status: existing?.status ?? 'running',
        pendingAction: 'approval',
        updatedAt: now,
      });
    }
    if (queryClient) {
      void queryClient.invalidateQueries({ queryKey: ['attention'] });
      void queryClient.invalidateQueries({ queryKey: ['security', 'approvals'] });
      if (runId) void queryClient.invalidateQueries({ queryKey: ['run-approvals', runId] });
      if (conversationId) void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    }
    return;
  }

  if (eventName === 'question_pending') {
    if (conversationId) {
      const existing = store.slots[conversationId];
      store.upsertSlot({
        conversationId,
        runId: runId ?? existing?.runId ?? '',
        status: existing?.status ?? 'running',
        pendingAction: 'question',
        updatedAt: now,
      });
    }
    if (queryClient) {
      void queryClient.invalidateQueries({ queryKey: ['attention'] });
      if (runId) void queryClient.invalidateQueries({ queryKey: ['run-questions', runId] });
      if (conversationId) void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    }
    return;
  }

  const status = asNonEmptyString(payload.status) ?? 'running';
  const terminal = TERMINAL_RUN_STATUSES.has(status);
  if (conversationId) {
    if (terminal) {
      store.removeSlot(conversationId);
    } else {
      const existing = store.slots[conversationId];
      const keepPending = existing && (!runId || existing.runId === runId) ? existing.pendingAction : null;
      store.upsertSlot({
        conversationId,
        runId: runId ?? existing?.runId ?? '',
        status,
        pendingAction: keepPending,
        updatedAt: now,
      });
    }
  }
  if (queryClient) {
    void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    void queryClient.invalidateQueries({ queryKey: ['attention'] });
    if (runId) void queryClient.invalidateQueries({ queryKey: ['run', runId] });
    if (conversationId && terminal) {
      void queryClient.invalidateQueries({ queryKey: ['conversation', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['conversation-outputs', conversationId] });
    }
  }
}

export interface EventSourceLike {
  addEventListener: (type: string, listener: (event: MessageEvent) => void) => void;
  close: () => void;
  onopen: ((ev: Event) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
}

interface UserEventsConnectionOptions {
  url?: string;
  queryClient?: Pick<QueryClient, 'invalidateQueries' | 'setQueryData'>;
  createEventSource?: (url: string) => EventSourceLike;
  visibilityTarget?: {
    readonly visibilityState: string;
    addEventListener: (type: string, listener: () => void) => void;
    removeEventListener: (type: string, listener: () => void) => void;
  };
  baseReconnectMs?: number;
  maxReconnectMs?: number;
  hiddenDisconnectMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
}

const USER_EVENT_NAMES: readonly UserEventName[] = [
  'run_status',
  'approval_pending',
  'question_pending',
  'notification_unread',
];

function createBrowserEventSource(targetUrl: string): EventSourceLike {
  const es = new EventSource(targetUrl, { withCredentials: true });
  let onopenHandler: ((ev: Event) => unknown) | null = null;
  let onerrorHandler: ((ev: Event) => unknown) | null = null;
  return {
    addEventListener: (type, listener) => {
      es.addEventListener(type, (ev) => {
        if (ev instanceof MessageEvent) listener(ev);
      });
    },
    close: () => es.close(),
    get onopen() {
      return onopenHandler;
    },
    set onopen(fn) {
      onopenHandler = fn;
      es.onopen = fn ? (ev) => fn(ev) : null;
    },
    get onerror() {
      return onerrorHandler;
    },
    set onerror(fn) {
      onerrorHandler = fn;
      es.onerror = fn ? (ev) => fn(ev) : null;
    },
  };
}

export function connectUserEventsStream(opts: UserEventsConnectionOptions = {}): { close: () => void } {
  const url = opts.url ?? USER_EVENTS_URL;
  const queryClient = opts.queryClient;
  const createEventSource = opts.createEventSource ?? createBrowserEventSource;
  const visibilityTarget = opts.visibilityTarget ?? (typeof document !== 'undefined' ? document : undefined);
  const baseReconnectMs = opts.baseReconnectMs ?? DEFAULT_RECONNECT_BASE_MS;
  const maxReconnectMs = opts.maxReconnectMs ?? DEFAULT_RECONNECT_MAX_MS;
  const hiddenDisconnectMs = opts.hiddenDisconnectMs ?? DEFAULT_HIDDEN_DISCONNECT_MS;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((id) => clearTimeout(id));
  const now = opts.now ?? (() => Date.now());

  let closed = false;
  let source: EventSourceLike | null = null;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
    if (hiddenTimer !== null) {
      clearTimer(hiddenTimer);
      hiddenTimer = null;
    }
  };

  const disconnect = () => {
    if (source) {
      source.onopen = null;
      source.onerror = null;
      source.close();
      source = null;
    }
  };

  const isHidden = () => visibilityTarget?.visibilityState === 'hidden';

  const scheduleReconnect = () => {
    if (closed || isHidden() || reconnectTimer !== null) return;
    const delay = computeReconnectDelayMs(attempt, baseReconnectMs, maxReconnectMs);
    attempt += 1;
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (closed || source !== null || isHidden()) return;
    if (typeof EventSource === 'undefined' && !opts.createEventSource) return;
    const es = createEventSource(url);
    source = es;

    es.onopen = () => {
      if (closed || source !== es) return;
      attempt = 0;
    };

    for (const name of USER_EVENT_NAMES) {
      es.addEventListener(name, (ev) => {
        if (closed || source !== es) return;
        attempt = 0;
        applyUserEvent(name, ev.data, queryClient, now());
      });
    }

    es.onerror = () => {
      if (closed || source !== es) return;
      disconnect();
      scheduleReconnect();
    };
  };

  const onVisibilityChange = () => {
    if (closed) return;
    if (isHidden()) {
      if (reconnectTimer !== null) {
        clearTimer(reconnectTimer);
        reconnectTimer = null;
      }
      if (source !== null && hiddenTimer === null) {
        hiddenTimer = setTimer(() => {
          hiddenTimer = null;
          if (!closed && isHidden()) disconnect();
        }, hiddenDisconnectMs);
      }
      return;
    }
    if (hiddenTimer !== null) {
      clearTimer(hiddenTimer);
      hiddenTimer = null;
    }
    attempt = 0;
    if (source === null) {
      connect();
      if (queryClient) {
        void queryClient.invalidateQueries({ queryKey: ['notifications', 'unread-count'] });
        void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      }
    }
  };

  visibilityTarget?.addEventListener('visibilitychange', onVisibilityChange);
  if (!isHidden()) connect();

  return {
    close: () => {
      if (closed) return;
      closed = true;
      clearTimers();
      visibilityTarget?.removeEventListener('visibilitychange', onVisibilityChange);
      disconnect();
    },
  };
}

export function useUserEventsStream(enabled: boolean): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled) {
      useBackgroundRunsStore.getState().reset();
      return;
    }
    const handle = connectUserEventsStream({ queryClient });
    return () => {
      handle.close();
    };
  }, [enabled, queryClient]);
}
