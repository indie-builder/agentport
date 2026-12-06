import { AppError } from '@agentport/core';
import { RedisClient } from 'bun';
import type { MiddlewareHandler } from 'hono';
import { rateLimiter, RedisStore } from 'hono-rate-limiter';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';

import { getTrustedOrigins, isTrustedOrigin, resolveRuntimeFlags } from '../config.js';
import type { AppContext, HttpContext, HttpEnv } from './context.js';
import { SERVICE_UNAVAILABLE_MESSAGE } from './errors.js';

const RATE_LIMIT_HEADERS = [
  'Retry-After',
  'RateLimit-Policy',
  'RateLimit-Limit',
  'RateLimit-Remaining',
  'RateLimit-Reset',
] as const;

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
  const limiters = new Map<string, MiddlewareHandler<HttpEnv>>();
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
    const key = `${bucket}:${max}`;
    let limiter = limiters.get(key);
    if (!limiter) {
      limiter = rateLimiter<HttpEnv>({
        windowMs: 60_000,
        limit: max,
        keyGenerator: rateLimitKey,
        store: new RedisStore({
          prefix: `http:rl:${key}:`,
          client: {
            scriptLoad: async (script) => (await ensureRedis()).send('SCRIPT', ['LOAD', script]),
            evalsha: async (sha, keys, args) =>
              (await ensureRedis()).send('EVALSHA', [sha, String(keys.length), ...keys, ...args.map(String)]),
            decr: async (k) => (await ensureRedis()).decr(k),
            del: async (k) => (await ensureRedis()).del(k),
          },
        }),
        handler: () => {
          throw new AppError('RATE_LIMITED', '请求过于频繁，请稍后再试', { retryable: true });
        },
      });
      limiters.set(key, limiter);
    }
    try {
      await ensureRedis();
      await limiter(c, async () => undefined);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, {
        cause: error,
        retryable: true,
      });
    } finally {
      // OpenAPIHandler returns a raw Response that bypasses Hono's #preparedHeaders when c.#res is unset,
      // so sync rate-limit headers into responseHeaders (applied in app.ts) before returning or throwing.
      const headers = c.res.headers;
      const target = c.get('context').responseHeaders;
      for (const name of RATE_LIMIT_HEADERS) {
        const value = headers.get(name);
        if (value !== null) target.set(name, value);
      }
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
