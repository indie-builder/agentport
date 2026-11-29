import { appendStreamEvent, RunFailure } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import {
  type ChannelEvent,
  type ChatEvent,
  channelStreamKey,
  errorText,
  RUN_CANCEL_PAYLOAD,
  runCancelKey,
  runStreamKey,
} from '@agentport/shared';
import { RedisClient } from 'bun';
import { Effect, type Scope } from 'effect';
import type { Logger } from 'pino';

let redisUrl = 'redis://localhost:6379';
let serviceLogger: Logger | undefined;
let publisher: RedisClient | undefined;
let cancelSubscriber: RedisClient | undefined;
const cancelHandlers = new Map<string, Set<(message: string, channel: string) => void>>();

export function configureRunnerClient(url: string, logger?: Logger): void {
  redisUrl = url;
  if (logger !== undefined) serviceLogger = logger;
}

function getPublisher(logger: Logger): RedisClient {
  if (!publisher) {
    publisher = new RedisClient(redisUrl);
    publisher.onclose = (err) => (serviceLogger ?? logger).warn({ err }, 'redis error');
  }
  return publisher;
}

function attachResubscribe(
  redis: RedisClient,
  entries: () => Iterable<[string, Iterable<(message: string, channel: string) => void>]>,
  lookup: () => RedisClient,
  onError: (err: unknown) => void,
  skipInitialConnect = true,
): void {
  let connected = !skipInitialConnect;
  redis.onconnect = () => {
    if (!connected) {
      connected = true;
      return;
    }
    for (const [channel, handlers] of entries()) {
      for (const handler of handlers) {
        void redis
          .subscribe(channel, handler)
          .then(async () => {
            if (await lookup().exists(channel)) handler(RUN_CANCEL_PAYLOAD, channel);
          })
          .catch(onError);
      }
    }
  };
}

function getCancelSubscriber(logger: Logger): RedisClient {
  if (!cancelSubscriber) {
    cancelSubscriber = new RedisClient(redisUrl);
    cancelSubscriber.onclose = (err) => (serviceLogger ?? logger).warn({ err }, 'redis error');
    attachResubscribe(
      cancelSubscriber,
      () => cancelHandlers,
      () => getPublisher(logger),
      (err) => (serviceLogger ?? logger).warn({ err }, 'cancel resubscribe failed'),
    );
  }
  return cancelSubscriber;
}

export async function publishRun(runId: string, event: ChatEvent, logger: Logger): Promise<void> {
  await appendStreamEvent(getPublisher(logger), runStreamKey(runId), event);
}

export async function clearRunCancel(runId: string, logger: Logger): Promise<void> {
  await getPublisher(logger).send('DEL', [runCancelKey(runId)]);
}

const CHANNEL_PUBLISH_TIMEOUT_MS = 2_000;

async function publishChannelEvent(
  channelId: string,
  event: ChannelEvent,
  logger: Logger,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('channel event publish timed out')),
      CHANNEL_PUBLISH_TIMEOUT_MS,
    );
    timer.unref();
  });
  await Promise.race([
    appendStreamEvent(getPublisher(logger), channelStreamKey(channelId), event),
    timeout,
  ]).finally(() => clearTimeout(timer));
}

export async function publishChannelEventSafely(
  channelId: string,
  event: ChannelEvent,
  logger: Logger,
  context: Record<string, unknown> = {},
): Promise<void> {
  try {
    await publishChannelEvent(channelId, event, logger);
  } catch (err) {
    logger.warn({ err, channelId, ...context }, 'channel event publish failed');
  }
}

export async function closeRunnerClient(): Promise<void> {
  const closing = [publisher, cancelSubscriber] as const;
  publisher = undefined;
  cancelSubscriber = undefined;
  cancelHandlers.clear();
  for (const client of closing) {
    if (!client) continue;
    client.onclose = () => undefined;
    client.close();
  }
}

export function subscribeCancel(
  runId: string,
  logger: Logger,
  onCancel: () => void,
  signal?: AbortSignal,
): Effect.Effect<void, RunFailure, Scope.Scope> {
  return Effect.gen(function* () {
    const redis = getCancelSubscriber(logger);
    const channel = runCancelKey(runId);
    const handler = (_message: string, received: string): void => {
      if (received === channel) onCancel();
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const handlers = cancelHandlers.get(channel) ?? new Set();
        handlers.add(handler);
        cancelHandlers.set(channel, handlers);
        signal?.addEventListener('abort', onCancel, { once: true });
        if (signal?.aborted) onCancel();
      }),
      () =>
        Effect.sync(() => {
          const handlers = cancelHandlers.get(channel);
          handlers?.delete(handler);
          if (handlers?.size === 0) cancelHandlers.delete(channel);
          signal?.removeEventListener('abort', onCancel);
          void Promise.resolve()
            .then(() => redis.unsubscribe(channel, handler))
            .catch((err: unknown) => {
              logger.warn({ err, runId }, 'cancel unsubscribe failed');
            });
        }),
    );
    yield* Effect.tryPromise({
      try: () => redis.subscribe(channel, handler),
      catch: (err) => new RunFailure('infra', errorText(err)),
    });
    const exists = yield* Effect.tryPromise({
      try: () => getPublisher(logger).exists(channel),
      catch: (err) => new RunFailure('infra', errorText(err)),
    });
    if (exists) onCancel();
  });
}

export async function watchRunCancel(
  targetRedisUrl: string,
  runId: string,
  onCancel: () => void,
  logger?: Logger,
): Promise<() => Promise<void>> {
  const redis = new RedisClient(targetRedisUrl);
  redis.onclose = () => undefined;
  const lookup = new RedisClient(targetRedisUrl);
  lookup.onclose = () => undefined;
  try {
    await redis.connect();
    const channel = runCancelKey(runId);
    const listener = () => onCancel();
    attachResubscribe(
      redis,
      () => [[channel, [listener]]],
      () => lookup,
      (err) => {
        if (logger !== undefined) {
          logEvent(logger, 'queue error', { queue: 'memory-review-cancel' }, 'error', { err });
        }
      },
      false,
    );
    await redis.subscribe(channel, listener);
    if (await lookup.exists(channel)) onCancel();
    return async () => {
      redis.onconnect = () => undefined;
      redis.close();
      lookup.close();
    };
  } catch (err) {
    redis.close();
    lookup.close();
    throw err;
  }
}
