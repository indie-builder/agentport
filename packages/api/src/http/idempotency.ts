import { AppError, canonicalJson, fail, sha256Hex } from '@agentport/core';
import {
  IDEMPOTENCY_CONFLICT_MESSAGE,
  IDEMPOTENCY_IN_PROGRESS_MESSAGE,
  IDEMPOTENCY_KEY_INVALID_MESSAGE,
  isValidIdempotencyKey,
} from '@agentport/shared';
import type { RedisClient } from 'bun';

import { createLazyRedis } from '../queue/producer.js';
import type { RequestContext } from './context.js';
import { SERVICE_UNAVAILABLE_MESSAGE } from './errors.js';

const IN_PROGRESS_TTL_SECONDS = 60;
const COMPLETED_TTL_SECONDS = 86_400;
type LuaScript = { source: string; sha: string };
const luaScript = (source: string): LuaScript => ({
  source,
  sha: new Bun.CryptoHasher('sha1').update(source).digest('hex'),
});
const RELEASE_LOCK_LUA = luaScript(
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
);
const COMMIT_DONE_LUA = luaScript(
  "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]); return 1 else return 0 end",
);
const RENEW_LOCK_LUA = luaScript(
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('EXPIRE', KEYS[1], ARGV[2]) else return 0 end",
);

type IdempotencyRecord<T, R = never> =
  | { state: 'in_progress'; requestHash: string; owner: string }
  | { state: 'retry'; requestHash: string; recovery: R }
  | { state: 'done'; requestHash: string; value?: T };

export interface IdempotencyOptions {
  scope: string;
  actor: string;
  payload: unknown;
  inProgressTtlSeconds?: number | undefined;
  renewIntervalMs?: number | undefined;
}
export interface IdempotencyControl<R = never> {
  recovery: R | undefined;
  checkpoint: (recovery: R) => Promise<void>;
}

const redisPool = createLazyRedis({ connectionTimeout: 3_000, idleTimeout: 3_000 });
const unavailable = (cause: unknown) =>
  new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause, retryable: true });

export const closeIdempotency = () => redisPool.close();
async function evalRedis(url: string, script: LuaScript, key: string, ...args: string[]) {
  const client = await redisPool.get(url);
  const evalArgs = ['1', key, ...args];
  try {
    return await client.send('EVALSHA', [script.sha, ...evalArgs]);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('NOSCRIPT')) throw err;
    return client.send('EVAL', [script.source, ...evalArgs]);
  }
}
const logCommitFailure = (ctx: RequestContext, scope: string, err: unknown, msg: string) =>
  (typeof ctx.log.error === 'function' ? ctx.log.error.bind(ctx.log) : ctx.log.warn.bind(ctx.log))({ err, scope }, msg);

export function readIdempotencyKey(ctx: RequestContext): string | undefined {
  const raw = ctx.request.headers.get('idempotency-key');
  if (raw === null) return undefined;
  if (!isValidIdempotencyKey(raw))
    fail('INVALID_INPUT', IDEMPOTENCY_KEY_INVALID_MESSAGE, { path: '/headers/idempotency-key' });
  ctx.responseHeaders.set('idempotency-key', raw);
  return raw;
}

const failInProgress = (ctx: RequestContext): never => {
  ctx.responseHeaders.set('retry-after', '2');
  return fail('IDEMPOTENCY_IN_PROGRESS', IDEMPOTENCY_IN_PROGRESS_MESSAGE);
};

export async function withIdempotency<T, R = never>(
  ctx: RequestContext,
  opts: IdempotencyOptions,
  fn: (control: IdempotencyControl<R>) => Promise<T>,
): Promise<T> {
  const key = readIdempotencyKey(ctx);
  if (key === undefined) return fn({ recovery: undefined, checkpoint: async () => undefined });

  const lockTtl = opts.inProgressTtlSeconds ?? IN_PROGRESS_TTL_SECONDS;
  const renewMs = opts.renewIntervalMs ?? Math.max(50, Math.floor((lockTtl * 1000) / 3));
  const requestHash = sha256Hex(canonicalJson(opts.payload));
  const redisKey = `http:idem:${opts.scope}:${opts.actor}:${sha256Hex(key)}`;
  const inProgress = JSON.stringify({
    state: 'in_progress',
    requestHash,
    owner: crypto.randomUUID(),
  } satisfies IdempotencyRecord<T, R>);
  const redisUrl = ctx.config.REDIS_URL;
  const commit = (expected: string, next: IdempotencyRecord<T, R>, ttl: number) =>
    evalRedis(redisUrl, COMMIT_DONE_LUA, redisKey, expected, JSON.stringify(next), String(ttl));

  let redis: RedisClient;
  let acquired: boolean;
  try {
    redis = await redisPool.get(redisUrl);
    acquired = (await redis.send('SET', [redisKey, inProgress, 'EX', String(lockTtl), 'NX'])) !== null;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw unavailable(err);
  }

  let recovery: R | undefined;
  if (!acquired) {
    let raw: string | null;
    try {
      raw = await redis.get(redisKey);
      if (raw === null) {
        acquired = (await redis.send('SET', [redisKey, inProgress, 'EX', String(lockTtl), 'NX'])) !== null;
        if (!acquired) raw = await redis.get(redisKey);
      }
    } catch (err) {
      throw unavailable(err);
    }
    if (!acquired) {
      if (raw === null) return failInProgress(ctx);
      let existing: IdempotencyRecord<T, R>;
      try {
        existing = JSON.parse(raw) as IdempotencyRecord<T, R>;
      } catch (err) {
        throw unavailable(err);
      }
      if (existing.requestHash !== requestHash) fail('IDEMPOTENCY_KEY_CONFLICT', IDEMPOTENCY_CONFLICT_MESSAGE);
      if (existing.state === 'in_progress') return failInProgress(ctx);
      if (existing.state !== 'retry') {
        ctx.responseHeaders.set('idempotency-replayed', 'true');
        return existing.value as T;
      }
      const claimed = await evalRedis(redisUrl, COMMIT_DONE_LUA, redisKey, raw, inProgress, String(lockTtl)).catch(
        (err) => {
          throw unavailable(err);
        },
      );
      if (Number(claimed) !== 1) return failInProgress(ctx);
      recovery = existing.recovery;
    }
  }

  let savedRecovery: R | undefined = recovery;
  let stopped = false;
  let inflight: Promise<void> | null = null;
  const renewTimer = setInterval(() => {
    if (stopped || inflight !== null) return;
    inflight = evalRedis(redisUrl, RENEW_LOCK_LUA, redisKey, inProgress, String(lockTtl))
      .then((renewed) => {
        if (Number(renewed) !== 1) {
          stopped = true;
          clearInterval(renewTimer);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        inflight = null;
      });
  }, renewMs);
  renewTimer.unref?.();
  const stopRenew = async () => {
    stopped = true;
    clearInterval(renewTimer);
    if (inflight) await inflight;
  };

  let result: T;
  try {
    result = await fn({
      recovery,
      checkpoint: async (next) => {
        savedRecovery = next;
      },
    });
  } catch (err) {
    await stopRenew();
    if (savedRecovery !== undefined) {
      await commit(inProgress, { state: 'retry', requestHash, recovery: savedRecovery }, COMPLETED_TTL_SECONDS).catch(
        (e) => logCommitFailure(ctx, opts.scope, e, 'failed to persist idempotency retry checkpoint'),
      );
    } else {
      await evalRedis(redisUrl, RELEASE_LOCK_LUA, redisKey, inProgress).catch(() => undefined);
    }
    throw err;
  }

  await stopRenew();
  await commit(
    inProgress,
    { state: 'done', requestHash, ...(result === undefined ? {} : { value: result }) },
    COMPLETED_TTL_SECONDS,
  ).catch((err) =>
    logCommitFailure(
      ctx,
      opts.scope,
      err,
      'failed to persist idempotency result; keeping in-progress lock until ttl expiry',
    ),
  );
  return result;
}
