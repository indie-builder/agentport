import { AppError, canonicalJson, fail, sha256Hex } from '@agentport/core';
import { IDEMPOTENCY_KEY_INVALID_MESSAGE, isValidIdempotencyKey } from '@agentport/shared';
import { RedisClient } from 'bun';

import type { RequestContext } from './context.js';
import { SERVICE_UNAVAILABLE_MESSAGE } from './errors.js';

const IN_PROGRESS_TTL_SECONDS = 60;
const COMPLETED_TTL_SECONDS = 86_400;
const IDEMPOTENCY_CONFLICT_MESSAGE = '同一幂等键已用于不同的请求';
const IDEMPOTENCY_IN_PROGRESS_MESSAGE = '同一幂等键的请求仍在处理中，请稍后重试';
const RELEASE_LOCK_LUA =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";
const COMMIT_DONE_LUA =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]); return 1 else return 0 end";

type IdempotencyRecord<T> =
  { state: 'in_progress'; requestHash: string; owner: string } | { state: 'done'; requestHash: string; value?: T };

export interface IdempotencyOptions {
  scope: string;
  actor: string;
  payload: unknown;
}

type RedisEntry = {
  client: RedisClient;
  connecting?: Promise<void> | undefined;
};

const clients = new Map<string, RedisEntry>();

async function getRedis(url: string): Promise<RedisClient> {
  let entry = clients.get(url);
  if (!entry) {
    const client = new RedisClient(url, {
      connectionTimeout: 3_000,
      idleTimeout: 3_000,
      autoReconnect: false,
    });
    const created: RedisEntry = { client };
    client.onclose = () => {
      if (clients.get(url) === created) clients.delete(url);
    };
    clients.set(url, created);
    entry = created;
  }
  if (!entry.client.connected) {
    const target = entry;
    target.connecting ??= target.client
      .connect()
      .catch((err) => {
        if (clients.get(url) === target) clients.delete(url);
        target.client.onclose = () => undefined;
        target.client.close();
        throw err;
      })
      .finally(() => {
        target.connecting = undefined;
      });
    await target.connecting;
  }
  return entry.client;
}

export function closeIdempotency(): void {
  for (const { client } of clients.values()) {
    client.onclose = () => undefined;
    client.close();
  }
  clients.clear();
}

async function evalRedis(redisUrl: string, script: string, key: string, ...args: string[]) {
  const redis = await getRedis(redisUrl);
  return redis.send('EVAL', [script, '1', key, ...args]);
}

export function readIdempotencyKey(ctx: RequestContext): string | undefined {
  const raw = ctx.request.headers.get('idempotency-key');
  if (raw === null) return undefined;
  if (!isValidIdempotencyKey(raw)) {
    fail('INVALID_INPUT', IDEMPOTENCY_KEY_INVALID_MESSAGE, { path: '/headers/idempotency-key' });
  }
  return raw;
}

export async function withIdempotency<T>(
  ctx: RequestContext,
  opts: IdempotencyOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const key = readIdempotencyKey(ctx);
  if (key === undefined) return fn();

  const requestHash = sha256Hex(canonicalJson(opts.payload));
  const redisKey = `http:idem:${opts.scope}:${opts.actor}:${sha256Hex(key)}`;
  const inProgress = JSON.stringify({
    state: 'in_progress',
    requestHash,
    owner: crypto.randomUUID(),
  } satisfies IdempotencyRecord<T>);

  let redis: RedisClient;
  let acquired: boolean;
  try {
    redis = await getRedis(ctx.config.REDIS_URL);
    acquired = (await redis.send('SET', [redisKey, inProgress, 'EX', String(IN_PROGRESS_TTL_SECONDS), 'NX'])) !== null;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause: err, retryable: true });
  }

  if (!acquired) {
    let raw: string | null;
    try {
      raw = await redis.get(redisKey);
      if (raw === null) {
        acquired =
          (await redis.send('SET', [redisKey, inProgress, 'EX', String(IN_PROGRESS_TTL_SECONDS), 'NX'])) !== null;
        if (!acquired) raw = await redis.get(redisKey);
      }
    } catch (err) {
      throw new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause: err, retryable: true });
    }

    if (!acquired) {
      if (raw === null) fail('CONFLICT', IDEMPOTENCY_IN_PROGRESS_MESSAGE);
      let existing: IdempotencyRecord<T>;
      try {
        existing = JSON.parse(raw) as IdempotencyRecord<T>;
      } catch (err) {
        throw new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause: err, retryable: true });
      }
      if (existing.requestHash !== requestHash) fail('CONFLICT', IDEMPOTENCY_CONFLICT_MESSAGE);
      if (existing.state === 'in_progress') fail('CONFLICT', IDEMPOTENCY_IN_PROGRESS_MESSAGE);
      ctx.responseHeaders.set('idempotency-replayed', 'true');
      return existing.value as T;
    }
  }

  let result: T;
  try {
    result = await fn();
  } catch (err) {
    await evalRedis(ctx.config.REDIS_URL, RELEASE_LOCK_LUA, redisKey, inProgress).catch(() => undefined);
    throw err;
  }

  const donePayload = JSON.stringify({
    state: 'done',
    requestHash,
    ...(result === undefined ? {} : { value: result }),
  } satisfies IdempotencyRecord<T>);
  try {
    await evalRedis(
      ctx.config.REDIS_URL,
      COMMIT_DONE_LUA,
      redisKey,
      inProgress,
      donePayload,
      String(COMPLETED_TTL_SECONDS),
    );
  } catch (err) {
    ctx.log.warn({ err, scope: opts.scope }, 'failed to persist idempotency result');
    await evalRedis(ctx.config.REDIS_URL, RELEASE_LOCK_LUA, redisKey, inProgress).catch(() => undefined);
  }
  return result;
}
