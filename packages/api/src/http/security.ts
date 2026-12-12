import { AppError } from '@agentport/core';
import type { RedisClient } from 'bun';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';

import { getTrustedOrigins, isTrustedOrigin, resolveRuntimeFlags } from '../config.js';
import { createLazyRedis } from '../queue/producer.js';
import type { AppContext, HttpContext } from './context.js';
import { SERVICE_UNAVAILABLE_MESSAGE } from './errors.js';

const WINDOW_MS = 60_000;
const RATE_LIMIT_LUA = `local ttl_ms = tonumber(ARGV[1])
local out = {}
for i = 1, #KEYS do
  local max = tonumber(ARGV[i + 1])
  local c = redis.call("INCR", KEYS[i])
  local t
  if c == 1 then
    redis.call("PEXPIRE", KEYS[i], ttl_ms)
    t = ttl_ms
  else
    t = redis.call("PTTL", KEYS[i])
    if t <= 0 then
      redis.call("PEXPIRE", KEYS[i], ttl_ms)
      t = ttl_ms
    end
  end
  out[#out + 1] = c
  out[#out + 1] = t
  if c > max then
    break
  end
end
return out`;
const RATE_LIMIT_SHA = new Bun.CryptoHasher('sha1').update(RATE_LIMIT_LUA).digest('hex');

export type RateLimitBucket = { max: number; bucket: string };

async function evalRateLimits(
  client: RedisClient,
  keys: readonly string[],
  maxes: readonly number[],
): Promise<Array<[number, number]>> {
  const args = [String(keys.length), ...keys, String(WINDOW_MS), ...maxes.map(String)];
  let raw: unknown;
  try {
    raw = await client.send('EVALSHA', [RATE_LIMIT_SHA, ...args]);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('NOSCRIPT')) throw err;
    raw = await client.send('EVAL', [RATE_LIMIT_LUA, ...args]);
  }
  if (!Array.isArray(raw) || raw.length < 2 || raw.length % 2 !== 0 || raw.length > keys.length * 2)
    throw new Error('unexpected redis rate-limit reply');
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < raw.length; i += 2) {
    const [count, pttl] = [Number(raw[i]), Number(raw[i + 1])];
    if (!Number.isFinite(count) || !Number.isFinite(pttl)) throw new Error('invalid redis rate-limit reply');
    pairs.push([count, pttl]);
  }
  return pairs;
}

function rateLimitKey(c: HttpContext): string {
  const req = c.get('context');
  if (req.apiTokenId !== undefined) return `token:${req.apiTokenId}`;
  if (req.principal !== null)
    return req.principal.kind === 'user' ? `user:${req.principal.businessId}` : `service:${req.principal.serviceId}`;
  return `ip:${req.remoteAddress}`;
}

export function createSecurity(context: AppContext) {
  const disabled = resolveRuntimeFlags(context.config).rateLimitDisabled;
  const trustedOrigins = getTrustedOrigins(context.config);
  const pool = createLazyRedis({ connectionTimeout: 3_000, idleTimeout: 3_000 });
  let closed = false;

  async function limitBuckets(c: HttpContext, buckets: readonly RateLimitBucket[]): Promise<void> {
    if (disabled || buckets.length === 0) return;
    const subject = rateLimitKey(c);
    const keys = buckets.map((b) => `http:rl:${b.bucket}:${b.max}:${subject}`);
    const maxes = buckets.map((b) => b.max);
    let results: Array<[number, number]>;
    try {
      if (closed) throw new Error('rate-limit store closed');
      results = await evalRateLimits(await pool.get(context.config.REDIS_URL), keys, maxes);
    } catch (cause) {
      throw new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause, retryable: true });
    }
    const headers = c.get('context').responseHeaders;
    for (const [i, pair] of results.entries()) {
      const bucket = buckets[i];
      if (!bucket) continue;
      const [count, pttl] = pair;
      const max = bucket.max;
      const remaining = Math.max(0, max - count);
      const resetSeconds = Math.max(1, Math.ceil(pttl / 1000));
      const prevRaw = headers.get('RateLimit-Remaining');
      const prev = prevRaw === null ? null : Number(prevRaw);
      if (prev === null || !Number.isFinite(prev) || count > max || remaining < prev) {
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
  }

  async function limit(c: HttpContext, max: number, bucket: string): Promise<void> {
    await limitBuckets(c, [{ max, bucket }]);
  }

  async function limitGlobal(c: HttpContext, routeLimit?: RateLimitBucket): Promise<void> {
    const runGlobal = c.req.path.startsWith('/api/') && !c.get('globalRateLimited');
    if (runGlobal) c.set('globalRateLimited', true);
    const buckets: RateLimitBucket[] = [];
    if (runGlobal) buckets.push({ max: 600, bucket: 'global' });
    if (routeLimit !== undefined) buckets.push(routeLimit);
    if (buckets.length > 0) await limitBuckets(c, buckets);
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
      cors({ origin: (origin) => (isTrustedOrigin(origin, trustedOrigins) ? origin : ''), credentials: true }),
      compress(),
    ],
    close: async () => {
      closed = true;
      pool.close();
    },
  };
}
