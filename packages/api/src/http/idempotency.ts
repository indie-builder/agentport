import { AppError, canonicalJson, fail, sha256Hex } from '@agentport/core';
import {
  IDEMPOTENCY_CONFLICT_MESSAGE,
  IDEMPOTENCY_IN_PROGRESS_MESSAGE,
  IDEMPOTENCY_KEY_INVALID_MESSAGE,
  isValidIdempotencyKey,
} from '@agentport/shared';
import { RedisClient } from 'bun';

import type { RequestContext } from './context.js';
import { SERVICE_UNAVAILABLE_MESSAGE } from './errors.js';

const IN_PROGRESS_TTL_SECONDS = 60;
const COMPLETED_TTL_SECONDS = 86_400;
const RELEASE_LOCK_LUA =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";
const COMMIT_DONE_LUA =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]); return 1 else return 0 end";
const RENEW_LOCK_LUA =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('EXPIRE', KEYS[1], ARGV[2]) else return 0 end";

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

const logCommitFailure = (ctx: RequestContext, opts: IdempotencyOptions, err: unknown, msg: string) => {
  const fn = typeof ctx.log.error === 'function' ? ctx.log.error.bind(ctx.log) : ctx.log.warn.bind(ctx.log);
  fn({ err, scope: opts.scope }, msg);
};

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

  let redis: RedisClient;
  let acquired: boolean;
  try {
    redis = await getRedis(ctx.config.REDIS_URL);
    acquired = (await redis.send('SET', [redisKey, inProgress, 'EX', String(lockTtl), 'NX'])) !== null;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause: err, retryable: true });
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
      throw new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause: err, retryable: true });
    }

    if (!acquired) {
      if (raw === null) return failInProgress(ctx);
      let existing: IdempotencyRecord<T, R>;
      try {
        existing = JSON.parse(raw) as IdempotencyRecord<T, R>;
      } catch (err) {
        throw new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause: err, retryable: true });
      }
      if (existing.requestHash !== requestHash) fail('IDEMPOTENCY_KEY_CONFLICT', IDEMPOTENCY_CONFLICT_MESSAGE);
      if (existing.state === 'in_progress') return failInProgress(ctx);
      if (existing.state === 'retry') {
        let claimed: unknown;
        try {
          claimed = await evalRedis(ctx.config.REDIS_URL, COMMIT_DONE_LUA, redisKey, raw, inProgress, String(lockTtl));
        } catch (err) {
          throw new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause: err, retryable: true });
        }
        if (Number(claimed) !== 1) return failInProgress(ctx);
        recovery = existing.recovery;
      } else {
        ctx.responseHeaders.set('idempotency-replayed', 'true');
        return existing.value as T;
      }
    }
  }

  let savedRecovery: R | undefined = recovery;
  let stopped = false;
  const renewState: { inflight: Promise<void> | null } = { inflight: null };
  const renewTimer = setInterval(() => {
    if (stopped || renewState.inflight !== null) return;
    renewState.inflight = evalRedis(ctx.config.REDIS_URL, RENEW_LOCK_LUA, redisKey, inProgress, String(lockTtl))
      .then((renewed) => {
        if (Number(renewed) !== 1) {
          stopped = true;
          clearInterval(renewTimer);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        renewState.inflight = null;
      });
  }, renewMs);
  renewTimer.unref?.();
  const stopRenew = async () => {
    stopped = true;
    clearInterval(renewTimer);
    if (renewState.inflight) await renewState.inflight;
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
      const retryPayload = JSON.stringify({
        state: 'retry',
        requestHash,
        recovery: savedRecovery,
      } satisfies IdempotencyRecord<T, R>);
      await evalRedis(
        ctx.config.REDIS_URL,
        COMMIT_DONE_LUA,
        redisKey,
        inProgress,
        retryPayload,
        String(COMPLETED_TTL_SECONDS),
      ).catch((commitErr) => logCommitFailure(ctx, opts, commitErr, 'failed to persist idempotency retry checkpoint'));
    } else {
      await evalRedis(ctx.config.REDIS_URL, RELEASE_LOCK_LUA, redisKey, inProgress).catch(() => undefined);
    }
    throw err;
  }

  await stopRenew();
  const donePayload = JSON.stringify({
    state: 'done',
    requestHash,
    ...(result === undefined ? {} : { value: result }),
  } satisfies IdempotencyRecord<T, R>);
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
    logCommitFailure(ctx, opts, err, 'failed to persist idempotency result; keeping in-progress lock until ttl expiry');
  }
  return result;
}
