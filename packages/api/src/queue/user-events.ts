import { isUnifiedMode, localBus } from '@agentport/core';
import * as S from '@agentport/shared';
import { RedisClient } from 'bun';

import { getCommandClient, hasRedisUrl, logQueueErr, requireRedisUrl } from './queues.js';

export type UserEventListener = (event: S.UserRealtimeEvent) => void;

export interface UserEventsSubscriberClient {
  subscribe(channel: string, listener: (message: string, channel: string) => void): Promise<unknown>;
  unsubscribe(channel: string, listener?: (message: string, channel: string) => void): Promise<unknown>;
  close(): void;
  onclose?: ((err: Error) => void) | null;
  onconnect?: (() => void) | null;
}

export interface UserEventsPublisherClient {
  publish(channel: string, message: string): Promise<unknown>;
}

export interface UserEventsHub {
  subscribe(businessId: string, listener: UserEventListener): { ready: Promise<void>; close(): void };
  publish(businessId: string, event: S.UserRealtimeEvent): Promise<void>;
  stats(): { users: number; listeners: number; hasSubscriber: boolean };
  close(): void;
}

export function createUserEventsHub(deps: {
  createSubscriber: () => UserEventsSubscriberClient;
  getPublisher: () => UserEventsPublisherClient | null;
  onError?: ((err: unknown) => void) | undefined;
  useLocalBus?: (() => boolean) | undefined;
}): UserEventsHub {
  type Entry = {
    channel: string;
    listeners: Set<UserEventListener>;
    onMsg: (payload: string, received: string) => void;
    ready: Promise<void>;
    unsubscribeLocal?: (() => void) | undefined;
    viaRedis: boolean;
  };
  const shouldUseLocalBus = deps.useLocalBus ?? isUnifiedMode;
  let sub: UserEventsSubscriberClient | undefined;
  let connected = false;
  const channels = new Map<string, Entry>();

  const getSub = (): UserEventsSubscriberClient => {
    if (sub) return sub;
    const c = (sub = deps.createSubscriber());
    connected = false;
    c.onclose = (err) => {
      if (channels.size > 0 && err) deps.onError?.(err);
    };
    c.onconnect = () => {
      if (!connected) {
        connected = true;
        return;
      }
      for (const entry of channels.values()) {
        if (!entry.viaRedis) continue;
        void Promise.resolve(c.subscribe(entry.channel, entry.onMsg)).catch((err) => deps.onError?.(err));
      }
    };
    return c;
  };

  return {
    subscribe(businessId: string, listener: UserEventListener) {
      let entry = channels.get(businessId);
      if (!entry) {
        const channel = S.userEventsChannel(businessId);
        const listeners = new Set<UserEventListener>();
        const onMsg = (payload: string, received: string) => {
          if (received !== channel) return;
          const ev = S.parseJsonAs(payload, S.userRealtimeEventSchema);
          if (!ev) return;
          for (const fn of listeners) {
            try {
              fn(ev);
            } catch (err) {
              deps.onError?.(err);
            }
          }
        };
        if (shouldUseLocalBus()) {
          const unsubscribeLocal = localBus.subscribe(channel, (payload) => onMsg(payload, channel));
          entry = { channel, listeners, onMsg, ready: Promise.resolve(), unsubscribeLocal, viaRedis: false };
          channels.set(businessId, entry);
        } else {
          const c = getSub();
          const cur: Entry = { channel, listeners, onMsg, ready: Promise.resolve(), viaRedis: true };
          const drop = (err: unknown) => {
            if (channels.get(businessId) === cur) channels.delete(businessId);
            throw err;
          };
          cur.ready = Promise.resolve(c.subscribe(channel, onMsg)).then(() => undefined, drop);
          cur.ready.catch(() => undefined);
          channels.set(businessId, (entry = cur));
        }
      }
      entry.listeners.add(listener);
      const bound = entry;
      let closed = false;
      return {
        ready: bound.ready,
        close() {
          if (closed) return;
          closed = true;
          const cur = channels.get(businessId);
          if (!cur || cur !== bound) return;
          cur.listeners.delete(listener);
          if (cur.listeners.size > 0) return;
          channels.delete(businessId);
          cur.unsubscribeLocal?.();
          if (cur.viaRedis) void Promise.resolve(sub?.unsubscribe(cur.channel, cur.onMsg)).catch(() => undefined);
        },
      };
    },
    async publish(businessId: string, event: S.UserRealtimeEvent): Promise<void> {
      const channel = S.userEventsChannel(businessId);
      const payload = JSON.stringify(event);
      if (shouldUseLocalBus()) {
        localBus.publish(channel, payload);
        return;
      }
      const pub = deps.getPublisher();
      if (!pub) return;
      try {
        await pub.publish(channel, payload);
      } catch (err) {
        deps.onError?.(err);
      }
    },
    stats() {
      let listeners = 0;
      for (const entry of channels.values()) listeners += entry.listeners.size;
      return { users: channels.size, listeners, hasSubscriber: sub !== undefined };
    },
    close() {
      for (const entry of channels.values()) entry.unsubscribeLocal?.();
      channels.clear();
      if (sub) {
        sub.onclose = () => undefined;
        sub.onconnect = () => undefined;
        sub.close();
      }
      sub = undefined;
      connected = false;
    },
  };
}

const defaultUserEventsHub = createUserEventsHub({
  createSubscriber: () => new RedisClient(requireRedisUrl()),
  getPublisher: () => (hasRedisUrl() ? getCommandClient() : null),
  onError: logQueueErr('redis'),
});

export const subscribeUserEvents = (businessId: string, listener: UserEventListener) =>
  defaultUserEventsHub.subscribe(businessId, listener);
export const publishUserEvent = (businessId: string, event: S.UserRealtimeEvent): Promise<void> =>
  defaultUserEventsHub.publish(businessId, event);
export const closeUserEventsHub = (): void => defaultUserEventsHub.close();

export async function publishChatPrewarm(payload: {
  agentId: string;
  userId: string;
  requestedAt: number;
  conversationId?: string | undefined;
}): Promise<boolean> {
  if (isUnifiedMode()) {
    localBus.publish(S.CHAT_PREWARM_CHANNEL, JSON.stringify(payload));
    return true;
  }
  if (!hasRedisUrl()) return false;
  try {
    await getCommandClient().publish(S.CHAT_PREWARM_CHANNEL, JSON.stringify(payload));
    return true;
  } catch (err) {
    logQueueErr('redis')(err);
    return false;
  }
}
