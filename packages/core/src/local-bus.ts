export type LocalBusListener = (payload: string) => void;

export interface LocalBus {
  publish(channel: string, payload: string): number;
  subscribe(channel: string, listener: LocalBusListener): () => void;
  clear(): void;
  setUnifiedMode(enabled: boolean): void;
  isUnifiedMode(): boolean;
}

let unifiedMode = false;
const channels = new Map<string, Set<LocalBusListener>>();

export function setUnifiedMode(enabled: boolean): void {
  unifiedMode = enabled;
}

export function isUnifiedMode(): boolean {
  return unifiedMode;
}

export const localBus: LocalBus = {
  publish(channel: string, payload: string): number {
    const listeners = channels.get(channel);
    if (!listeners || listeners.size === 0) return 0;
    let delivered = 0;
    for (const listener of Array.from(listeners)) {
      if (!listeners.has(listener)) continue;
      try {
        listener(payload);
        delivered += 1;
      } catch {
        // Isolate single listener failure so sibling subscribers on the same channel still receive the message.
      }
    }
    return delivered;
  },

  subscribe(channel: string, listener: LocalBusListener): () => void {
    let listeners = channels.get(channel);
    if (!listeners) {
      listeners = new Set();
      channels.set(channel, listeners);
    }
    listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const cur = channels.get(channel);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) channels.delete(channel);
    };
  },

  clear(): void {
    channels.clear();
  },

  setUnifiedMode,
  isUnifiedMode,
};
