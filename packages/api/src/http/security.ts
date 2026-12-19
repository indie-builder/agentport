import { AppError } from '@agentport/core';
import { repo } from '@agentport/db';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';

import { getTrustedOrigins, isTrustedOrigin, resolveRuntimeFlags } from '../config.js';
import { defineLuaScript, evalLua, getSharedRedis } from '../redis/client.js';
import type { AppContext, HttpContext } from './context.js';
import { SERVICE_UNAVAILABLE_MESSAGE } from './errors.js';

const EMBED_BASE_CSP =
  "default-src 'self'; base-uri 'self'; font-src 'self' https: data:; form-action 'self'; img-src 'self' https: data: blob:; frame-src 'self' blob:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'";
const EMBED_WILDCARD_ORIGIN_RE = /^(https?):\/\/\*\.([a-z0-9.-]+)(?::(\d+))?$/i;
const EMBED_HOST_PATTERN_RE =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d+)?$/i;
const EMBED_PAGE_RE = /^\/embed\/([^/]+)$/;

function toEmbedCspFrameSource(rule: string): string | null {
  const r = rule.trim().toLowerCase().replace(/\/+$/, '');
  if (!r || /[\s;,'"\p{Cc}]/u.test(r)) return null;
  if (r === '*') return '*';
  if (EMBED_WILDCARD_ORIGIN_RE.test(r) || r.startsWith('http://') || r.startsWith('https://')) return r;
  if (EMBED_HOST_PATTERN_RE.test(r)) return `https://${r} http://${r}`;
  return null;
}

export function buildEmbedCspHeader(allowedOrigins: readonly string[]): string {
  if (allowedOrigins.length === 0) return `${EMBED_BASE_CSP}; frame-ancestors *`;
  const cspSources = allowedOrigins.map(toEmbedCspFrameSource).filter((v): v is string => v !== null);
  const frameAncestors = cspSources.includes('*')
    ? 'frame-ancestors *'
    : `frame-ancestors 'self' ${cspSources.join(' ')}`.trim();
  return `${EMBED_BASE_CSP}; ${frameAncestors}`;
}

const WINDOW_MS = 60_000;
const RATE_LIMIT_LUA = defineLuaScript(`local ttl_ms = tonumber(ARGV[1])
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
return out`);

export type RateLimitBucket = { max: number; bucket: string };

async function evalRateLimits(
  redisUrl: string,
  keys: readonly string[],
  maxes: readonly number[],
): Promise<Array<[number, number]>> {
  const client = await getSharedRedis(redisUrl);
  const raw = await evalLua(client, RATE_LIMIT_LUA, keys, [String(WINDOW_MS), ...maxes.map(String)]);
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

const isGlobalRateLimitPath = (path: string): boolean =>
  path.startsWith('/api/') || path === '/mcp' || path.startsWith('/mcp/');

export type SecurityDeps = {
  evalRateLimits?: typeof evalRateLimits | undefined;
};

export function createSecurity(context: AppContext, deps?: SecurityDeps) {
  const runRateLimits = deps?.evalRateLimits ?? evalRateLimits;
  const disabled = resolveRuntimeFlags(context.config).rateLimitDisabled;
  const trustedOrigins = getTrustedOrigins(context.config);
  let closed = false;

  async function limitBuckets(c: HttpContext, buckets: readonly RateLimitBucket[]): Promise<void> {
    if (disabled || buckets.length === 0) return;
    const subject = rateLimitKey(c);
    const keys = buckets.map((b) => `http:rl:${b.bucket}:${b.max}:${subject}`);
    const maxes = buckets.map((b) => b.max);
    let results: Array<[number, number]>;
    try {
      if (closed) throw new Error('rate-limit store closed');
      results = await runRateLimits(context.config.REDIS_URL, keys, maxes);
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
    const runGlobal = isGlobalRateLimitPath(c.req.path) && !c.get('globalRateLimited');
    if (runGlobal) c.set('globalRateLimited', true);
    const buckets: RateLimitBucket[] = [];
    if (runGlobal) buckets.push({ max: 600, bucket: 'global' });
    if (routeLimit !== undefined) buckets.push(routeLimit);
    if (buckets.length > 0) await limitBuckets(c, buckets);
  }

  const corsMw = cors({
    origin: (origin) => (isTrustedOrigin(origin, trustedOrigins) ? origin : ''),
    credentials: true,
  });

  return {
    limit,
    limitGlobal,
    middleware: [
      async (c: HttpContext, next: () => Promise<void>) => {
        await next();
        if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return;
        const m = EMBED_PAGE_RE.exec(c.req.path);
        const token = m?.[1];
        if (!token) return;
        let decodedToken: string;
        try {
          decodedToken = decodeURIComponent(token);
        } catch {
          return;
        }
        const channel = await repo.embedChannels
          .findEmbedChannelByPublicToken(context.db, decodedToken)
          .catch(() => null);
        if (!channel?.enabled) return;
        c.res.headers.set('Content-Security-Policy', buildEmbedCspHeader(channel.allowedOrigins));
        c.res.headers.delete('X-Frame-Options');
      },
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
      async (c: HttpContext, next: () => Promise<void>) =>
        c.req.path.startsWith('/api/embed/') || c.req.path.startsWith('/api/im/callback/') ? next() : corsMw(c, next),
      compress(),
    ],
    close: async () => {
      closed = true;
    },
  };
}
