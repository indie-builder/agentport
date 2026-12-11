import { AppError } from '@agentport/core';
import { RedisClient } from 'bun';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';

import { getTrustedOrigins, isTrustedOrigin, resolveRuntimeFlags } from '../config.js';
import type { AppContext, HttpContext } from './context.js';
import { SERVICE_UNAVAILABLE_MESSAGE } from './errors.js';

const WINDOW_MS = 60_000;
const RATE_LIMIT_LUA = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[1]))
  return { count, tonumber(ARGV[1]) }
end
local pttl = redis.call("PTTL", KEYS[1])
if pttl <= 0 then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[1]))
  pttl = tonumber(ARGV[1])
end
return { count, pttl }
`.trim();
const RATE_LIMIT_SHA = new Bun.CryptoHasher('sha1').update(RATE_LIMIT_LUA).digest('hex');

async function evalRateLimit(client: RedisClient, key: string): Promise<[number, number]> {
  const args = ['1', key, String(WINDOW_MS)];
  let raw: unknown;
  try {
    raw = await client.send('EVALSHA', [RATE_LIMIT_SHA, ...args]);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('NOSCRIPT')) throw err;
    raw = await client.send('EVAL', [RATE_LIMIT_LUA, ...args]);
  }
  if (!Array.isArray(raw) || raw.length < 2) throw new Error('unexpected redis rate-limit reply');
  const count = Number(raw[0]);
  const pttl = Number(raw[1]);
  if (!Number.isFinite(count) || !Number.isFinite(pttl)) throw new Error('invalid redis rate-limit reply');
  return [count, pttl];
}

function rateLimitKey(c: HttpContext): string {
  const req = c.get('context');
  if (req.apiTokenId !== undefined) return `token:${req.apiTokenId}`;
  if (req.principal !== null) {
    return req.principal.kind === 'user' ? `user:${req.principal.businessId}` : `service:${req.principal.serviceId}`;
  }
  return `ip:${req.remoteAddress}`;
}

export function createSecurity(context: AppContext) {
  const disabled = resolveRuntimeFlags(context.config).rateLimitDisabled;
  let redis: RedisClient | undefined;
  let connecting: Promise<RedisClient> | undefined;
  const trustedOrigins = getTrustedOrigins(context.config);
  let closed = false;

  async function ensureRedis(): Promise<RedisClient> {
    if (closed) throw new Error('rate-limit store closed');
    if (!redis) {
      const created = new RedisClient(context.config.REDIS_URL, {
        connectionTimeout: 3_000,
        idleTimeout: 3_000,
        autoReconnect: false,
      });
      created.onclose = () => {
        if (redis === created) redis = undefined;
      };
      redis = created;
    }
    if (redis.connected) return redis;
    const target = redis;
    if (!connecting) {
      const pending = target
        .connect()
        .then(() => target)
        .catch((err) => {
          if (redis === target) redis = undefined;
          target.onclose = () => undefined;
          target.close();
          throw err;
        })
        .finally(() => {
          if (connecting === pending) connecting = undefined;
        });
      connecting = pending;
    }
    return connecting;
  }

  async function limit(c: HttpContext, max: number, bucket: string): Promise<void> {
    if (disabled) return;
    const redisKey = `http:rl:${bucket}:${max}:${rateLimitKey(c)}`;
    let count: number;
    let pttl: number;
    try {
      const client = await ensureRedis();
      [count, pttl] = await evalRateLimit(client, redisKey);
    } catch (error) {
      throw new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, {
        cause: error,
        retryable: true,
      });
    }
    const remaining = Math.max(0, max - count);
    const resetSeconds = Math.max(1, Math.ceil(pttl / 1000));
    const headers = c.get('context').responseHeaders;
    const prevRaw = headers.get('RateLimit-Remaining');
    const prevRemaining = prevRaw === null ? null : Number(prevRaw);
    if (prevRemaining === null || !Number.isFinite(prevRemaining) || count > max || remaining < prevRemaining) {
      headers.set('RateLimit-Policy', `${max};w=60`);
      headers.set('RateLimit-Limit', String(max));
      headers.set('RateLimit-Remaining', String(remaining));
      headers.set('RateLimit-Reset', String(resetSeconds));
    }
    if (count > max) {
      headers.set('Retry-After', String(resetSeconds));
      throw new AppError('RATE_LIMITED', '请求过于频繁，请稍后再试', { retryable: true });
    }
  }

  async function limitGlobal(c: HttpContext): Promise<void> {
    if (!c.req.path.startsWith('/api/') || c.get('globalRateLimited')) return;
    c.set('globalRateLimited', true);
    await limit(c, 600, 'global');
  }

  return {
    limit,
    limitGlobal,
    middleware: [
      secureHeaders({
        contentSecurityPolicy: {
          defaultSrc: ["'self'"],
          baseUri: ["'self'"],
          fontSrc: ["'self'", 'https:', 'data:'],
          formAction: ["'self'"],
          frameAncestors: ["'self'"],
          imgSrc: ["'self'", 'https:', 'data:', 'blob:'],
          frameSrc: ["'self'", 'blob:'],
          objectSrc: ["'none'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
        },
      }),
      cors({
        origin: (origin) => (isTrustedOrigin(origin, trustedOrigins) ? origin : ''),
        credentials: true,
      }),
      compress(),
    ],
    close: async () => {
      closed = true;
      const open = redis;
      redis = undefined;
      connecting = undefined;
      if (open) {
        open.onclose = () => undefined;
        open.close();
      }
    },
  };
}
