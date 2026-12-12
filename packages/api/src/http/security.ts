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
const RATE_LIMIT_LUA = `local c = redis.call("INCR", KEYS[1])
if c == 1 then redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[1])) return { c, tonumber(ARGV[1]) } end
local t = redis.call("PTTL", KEYS[1])
if t <= 0 then redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[1])) t = tonumber(ARGV[1]) end
return { c, t }`;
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
  const [count, pttl] = [Number(raw[0]), Number(raw[1])];
  if (!Number.isFinite(count) || !Number.isFinite(pttl)) throw new Error('invalid redis rate-limit reply');
  return [count, pttl];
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

  async function limit(c: HttpContext, max: number, bucket: string): Promise<void> {
    if (disabled) return;
    let count: number;
    let pttl: number;
    try {
      if (closed) throw new Error('rate-limit store closed');
      [count, pttl] = await evalRateLimit(
        await pool.get(context.config.REDIS_URL),
        `http:rl:${bucket}:${max}:${rateLimitKey(c)}`,
      );
    } catch (cause) {
      throw new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause, retryable: true });
    }
    const remaining = Math.max(0, max - count);
    const resetSeconds = Math.max(1, Math.ceil(pttl / 1000));
    const headers = c.get('context').responseHeaders;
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
      cors({ origin: (origin) => (isTrustedOrigin(origin, trustedOrigins) ? origin : ''), credentials: true }),
      compress(),
    ],
    close: async () => {
      closed = true;
      pool.close();
    },
  };
}
