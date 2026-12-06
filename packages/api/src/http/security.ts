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
  const redis = disabled
    ? undefined
    : new RedisClient(context.config.REDIS_URL, {
        connectionTimeout: 3_000,
        idleTimeout: 3_000,
        autoReconnect: false,
      });
  if (redis) redis.onclose = () => undefined;
  const limiters = new Map<string, MiddlewareHandler<HttpEnv>>();
  const trustedOrigins = getTrustedOrigins(context.config);
  let closed = false;

  async function limit(c: HttpContext, max: number, bucket: string): Promise<void> {
    if (disabled || !redis) return;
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
            scriptLoad: (script) => redis.send('SCRIPT', ['LOAD', script]),
            evalsha: (sha, keys, args) =>
              redis.send('EVALSHA', [sha, String(keys.length), ...keys, ...args.map(String)]),
            decr: (k) => redis.decr(k),
            del: (k) => redis.del(k),
          },
        }),
        handler: () => {
          throw new AppError('RATE_LIMITED', '请求过于频繁，请稍后再试', { retryable: true });
        },
      });
      limiters.set(key, limiter);
    }
    try {
      if (closed) throw new Error('rate-limit store closed');
      if (!redis.connected) await redis.connect();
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

  return {
    limit,
    apiLimit: (async (c, next) => {
      await limit(c, 600, 'global');
      await next();
    }) satisfies MiddlewareHandler<HttpEnv>,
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
      if (redis) redis.onclose = () => undefined;
      redis?.close();
    },
  };
}
