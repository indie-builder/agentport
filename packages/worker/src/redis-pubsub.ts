import { isUnifiedMode, localBus } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { CHAT_PREWARM_CHANNEL } from '@agentport/shared';
import { RedisClient } from 'bun';

export const USER_EVENTS_CHANNEL_PREFIX = 'agentport:user:events:';
export const userEventsChannel = (userId: string): string => `${USER_EVENTS_CHANNEL_PREFIX}${userId}`;
const isLocalBusChannel = (channel: string): boolean =>
  channel === CHAT_PREWARM_CHANNEL || channel.startsWith(USER_EVENTS_CHANNEL_PREFIX);

export interface UserRealtimeEvent {
  type: 'run_status' | 'approval_pending' | 'question_pending' | 'notification_unread';
  conversationId?: string;
  runId?: string;
  status?: string;
  count?: number;
}

export interface SharedSubscription {
  readonly ready: Promise<void>;
  close(): Promise<void>;
}

type ListenerEntry = {
  fn: (message: string, channel: string) => void;
  onReconnect?: (() => void) | undefined;
};

type ChannelState = {
  listeners: Set<ListenerEntry>;
  dispatch: (message: string, channel: string) => void;
  ready: Promise<void>;
  subscribed: boolean;
};

let redisUrl = 'redis://localhost:6379';
let configured = false;
let serviceLogger: Logger | undefined;
let publisher: RedisClient | undefined;
let subscriber: RedisClient | undefined;
let createRedisClient: ((url: string) => RedisClient) | undefined;

const channels = new Map<string, ChannelState>();

export function configureSharedRedis(url: string, logger?: Logger, createClient?: (url: string) => RedisClient): void {
  redisUrl = url;
  configured = true;
  if (logger) serviceLogger = logger;
  if (createClient !== undefined) createRedisClient = createClient;
}

function resolveUrl(urlOverride?: string): string {
  if (!configured && urlOverride) {
    redisUrl = urlOverride;
    configured = true;
  }
  return redisUrl;
}

function openRedis(logger?: Logger, urlOverride?: string): RedisClient {
  const url = resolveUrl(urlOverride);
  const c = createRedisClient ? createRedisClient(url) : new RedisClient(url);
  c.onclose = (err) => (serviceLogger ?? logger)?.warn({ err }, 'redis error');
  return c;
}

export function getSharedPublisher(logger?: Logger, urlOverride?: string): RedisClient {
  return (publisher ??= openRedis(logger, urlOverride));
}

function getSharedSubscriber(logger?: Logger, urlOverride?: string): RedisClient {
  if (subscriber) return subscriber;
  const sub = (subscriber = openRedis(logger, urlOverride));
  let connected = false;
  sub.onconnect = () => {
    if (!connected) {
      connected = true;
      return;
    }
    const onErr = (err: unknown) => (serviceLogger ?? logger)?.warn({ err }, 'shared pubsub resubscribe failed');
    for (const [ch, state] of channels) {
      void sub
        .subscribe(ch, state.dispatch)
        .then(() => {
          state.subscribed = true;
          for (const entry of state.listeners) entry.onReconnect?.();
        })
        .catch(onErr);
    }
  };
  return sub;
}

export function subscribeSharedChannel(
  channel: string,
  listener: (message: string, channel: string) => void,
  opts?: { logger?: Logger; redisUrl?: string; onReconnect?: () => void },
): SharedSubscription {
  if (isUnifiedMode() && isLocalBusChannel(channel)) {
    const unsubscribe = localBus.subscribe(channel, (msg) => listener(msg, channel));
    return {
      ready: Promise.resolve(),
      close: () => {
        unsubscribe();
        return Promise.resolve();
      },
    };
  }
  const sub = getSharedSubscriber(opts?.logger, opts?.redisUrl);
  let state = channels.get(channel);
  if (!state) {
    const listeners = new Set<ListenerEntry>();
    const dispatch = (msg: string, ch: string) => {
      if (ch !== channel) return;
      for (const entry of Array.from(listeners)) entry.fn(msg, ch);
    };
    const cur: ChannelState = {
      listeners,
      dispatch,
      ready: Promise.resolve(),
      subscribed: false,
    };
    cur.ready = sub.subscribe(channel, dispatch).then(
      () => {
        cur.subscribed = true;
      },
      (err) => {
        if (channels.get(channel) === cur) channels.delete(channel);
        throw err;
      },
    );
    cur.ready.catch(() => undefined);
    channels.set(channel, (state = cur));
  }

  const entry: ListenerEntry = { fn: listener, onReconnect: opts?.onReconnect };
  state.listeners.add(entry);
  const ownedState = state;
  let closed = false;

  return {
    ready: ownedState.ready,
    close(): Promise<void> {
      if (closed) return Promise.resolve();
      closed = true;
      if (channels.get(channel) !== ownedState) return Promise.resolve();
      ownedState.listeners.delete(entry);
      if (ownedState.listeners.size > 0) return Promise.resolve();
      channels.delete(channel);
      return ownedState.ready
        .catch(() => undefined)
        .then(() =>
          ownedState.subscribed && subscriber === sub ? sub.unsubscribe(channel, ownedState.dispatch) : undefined,
        )
        .catch((err) => {
          (opts?.logger ?? serviceLogger)?.warn({ err, channel }, 'shared pubsub unsubscribe failed');
        });
    },
  };
}

export async function publishSharedChannel(
  channel: string,
  payload: string,
  logger?: Logger,
  urlOverride?: string,
): Promise<number> {
  if (isUnifiedMode() && isLocalBusChannel(channel)) {
    return localBus.publish(channel, payload);
  }
  const pub = getSharedPublisher(logger, urlOverride);
  if (typeof pub.publish === 'function') return pub.publish(channel, payload);
  return Number(await pub.send('PUBLISH', [channel, payload]));
}

export function publishUserEvent(userId: string | null | undefined, event: UserRealtimeEvent, logger: Logger): void {
  if (!userId) return;
  const ch = userEventsChannel(userId);
  const payload = JSON.stringify(event);
  if (isUnifiedMode()) {
    localBus.publish(ch, payload);
    return;
  }
  void publishSharedChannel(ch, payload, logger).catch((err) => {
    logger.warn({ err, userId, eventType: event.type }, 'user realtime event publish failed');
  });
}

export async function closeSharedRedis(): Promise<void> {
  const clients = [publisher, subscriber];
  publisher = subscriber = undefined;
  createRedisClient = undefined;
  configured = false;
  channels.clear();
  for (const c of clients) {
    if (!c) continue;
    c.onclose = () => undefined;
    c.close();
  }
}
