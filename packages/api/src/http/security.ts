import { AppError } from '@agentport/core';
import { repo } from '@agentport/db';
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

const MIN_COMPRESS_BYTES = 1024;
const MAX_COMPRESS_BYTES = 10 * 1024 * 1024;
const NON_COMPRESSIBLE_MEDIA_RE =
  /^(?:image|video|audio|font)\/|^application\/(?:zip|octet-stream|pdf|gzip|x-gzip|zstd|x-tar|wasm)$/;
const BUFFERED_TEXT_MEDIA_RE =
  /^(?:application\/(?:json|problem\+json|javascript)|text\/(?:plain|html|css)|image\/svg\+xml)$/;
const NO_TRANSFORM_RE = /(?:^|,)\s*no-transform\s*(?:,|$)/i;

function pickEncoding(acceptEncoding: string | undefined): 'zstd' | 'gzip' | null {
  if (!acceptEncoding) return null;
  let zstdQ: number | undefined;
  let gzipQ: number | undefined;
  let starQ: number | undefined;
  for (const part of acceptEncoding.split(',')) {
    const [rawName, ...params] = part.split(';');
    const name = rawName?.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*(.+)$/i.exec(p.trim());
      if (m?.[1] !== undefined) {
        const parsed = Number(m[1]);
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
      }
    }
    if (name === 'zstd') zstdQ = q;
    else if (name === 'gzip') gzipQ = q;
    else if (name === '*') starQ = q;
  }
  if ((zstdQ ?? starQ ?? 0) > 0) return 'zstd';
  if ((gzipQ ?? starQ ?? 0) > 0) return 'gzip';
  return null;
}

async function readBoundedOrStream(body: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    chunks.push(value);
    total += value.byteLength;
    if (total > maxBytes) {
      let idx = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (idx < chunks.length) {
            const chunk = chunks[idx++];
            if (idx === chunks.length) chunks.length = 0;
            if (chunk) controller.enqueue(chunk);
            return;
          }
          for (;;) {
            const next = await reader.read();
            if (next.done) {
              controller.close();
              return;
            }
            if (next.value && next.value.byteLength > 0) {
              controller.enqueue(next.value);
              return;
            }
          }
        },
        cancel(reason) {
          chunks.length = 0;
          return reader.cancel(reason);
        },
      });
      return { stream };
    }
  }
  const raw = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    raw.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { raw };
}

async function compressMiddleware(c: HttpContext, next: () => Promise<void>): Promise<void> {
  await next();
  const res = c.res;
  if (
    c.req.method === 'HEAD' ||
    res.status < 200 ||
    res.status === 204 ||
    res.status === 206 ||
    res.status === 304 ||
    res.body === null ||
    res.headers.has('content-range')
  )
    return;
  const encoding = pickEncoding(c.req.header('accept-encoding'));
  if (!encoding) return;
  if (res.headers.has('content-encoding') || NO_TRANSFORM_RE.test(res.headers.get('cache-control') ?? '')) return;
  const mediaType = (res.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (
    !mediaType ||
    mediaType === 'text/event-stream' ||
    (mediaType !== 'image/svg+xml' && NON_COMPRESSIBLE_MEDIA_RE.test(mediaType))
  )
    return;
  const clRaw = res.headers.get('content-length')?.trim() ?? '';
  const cl = /^\d+$/.test(clRaw) ? Number(clRaw) : null;
  if (cl !== null) {
    if (cl < MIN_COMPRESS_BYTES || cl > MAX_COMPRESS_BYTES) return;
  } else if (
    (res.headers.get('content-disposition') ?? '').toLowerCase().includes('attachment') ||
    !BUFFERED_TEXT_MEDIA_RE.test(mediaType)
  )
    return;
  const headers = new Headers(res.headers);
  const loaded = await readBoundedOrStream(res.body, MAX_COMPRESS_BYTES);
  if ('stream' in loaded) {
    c.res = new Response(loaded.stream, { status: res.status, statusText: res.statusText, headers });
    return;
  }
  const { raw } = loaded;
  if (raw.byteLength < MIN_COMPRESS_BYTES || raw.byteLength > MAX_COMPRESS_BYTES) {
    c.res = new Response(raw, { status: res.status, statusText: res.statusText, headers });
    return;
  }
  const compressed = encoding === 'zstd' ? Bun.zstdCompressSync(raw) : Bun.gzipSync(raw);
  if (compressed.byteLength >= raw.byteLength) {
    c.res = new Response(raw, { status: res.status, statusText: res.statusText, headers });
    return;
  }
  // Mutate headers after assigning c.res because Hono 5's `set res()` copies old headers onto the replacement.
  c.res = new Response(compressed, { status: res.status, statusText: res.statusText, headers });
  c.res.headers.set('Content-Encoding', encoding);
  c.res.headers.set('Content-Length', String(compressed.byteLength));
  const vary = c.res.headers.get('vary');
  if (!vary) c.res.headers.set('Vary', 'Accept-Encoding');
  else if (!vary.split(',').some((v) => v.trim().toLowerCase() === 'accept-encoding' || v.trim() === '*'))
    c.res.headers.set('Vary', `${vary}, Accept-Encoding`);
  const etag = c.res.headers.get('etag');
  if (etag && !etag.startsWith('W/')) c.res.headers.set('ETag', `W/${etag}`);
}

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
      compressMiddleware,
    ],
    close: async () => {
      closed = true;
    },
  };
}
