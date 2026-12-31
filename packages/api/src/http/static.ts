import { join, resolve, sep } from 'node:path';

import type { Hono } from 'hono';
import { parseAccept } from 'hono/utils/accept';
import { getMimeType } from 'hono/utils/mime';

import type { HttpEnv } from './context.js';

const MAX_CACHE_ENTRIES = 2048;
const RESERVED_PREFIX_RE = /^\/(?:api|mcp|health)(?:\/|$)/;
const CC = {
  immutable: 'public, max-age=31536000, immutable',
  noCache: 'no-cache',
  short: 'public, max-age=3600',
};

type EncodedVariant = { filePath: string; size: number; etag: string };
type FileMeta = {
  filePath: string;
  size: number;
  contentType: string;
  etag: string;
  zst?: EncodedVariant;
  br?: EncodedVariant;
  gz?: EncodedVariant;
};

function resolveSafeRelPath(rawUrl: string): string | null {
  const start = rawUrl.startsWith('/') ? 0 : rawUrl.indexOf('/', rawUrl.indexOf('://') + 3);
  const rawPath = start < 0 ? '/' : rawUrl.slice(start).split(/[?#]/, 1)[0] || '/';
  if (rawPath.includes('\0') || /%00/i.test(rawPath)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('..')) return null;
  const segments = decoded.split('/');
  if (segments.some((seg) => seg.startsWith('.'))) return null;
  const parts = segments.filter(Boolean);
  const normalized = `/${parts.join('/')}`;
  if (RESERVED_PREFIX_RE.test(normalized) || /\.(?:zst|br|gz)$/i.test(normalized)) return null;
  return parts.join('/');
}

function negotiateEncoding(
  accept: string | undefined,
  hasZst: boolean,
  hasBr: boolean,
  hasGz: boolean,
): 'zstd' | 'br' | 'gzip' | null {
  if (!accept || (!hasZst && !hasBr && !hasGz)) return null;
  const q: Record<string, number | undefined> = {};
  for (const a of parseAccept(accept)) q[a.type.toLowerCase()] ??= a.q;
  const star = q['*'] ?? 0;
  const zst = hasZst ? (q.zstd ?? star) : 0;
  const br = hasBr ? (q.br ?? star) : 0;
  const gz = hasGz ? (q.gzip ?? star) : 0;
  const best = Math.max(zst, br, gz);
  if (best <= 0) return null;
  if (zst === best) return 'zstd';
  return br === best ? 'br' : 'gzip';
}

const matchesIfNoneMatch = (header: string | undefined, etag: string) =>
  !!header &&
  header.split(',').some((p) => {
    const t = p.trim();
    return t === '*' || (t.startsWith('W/') ? t.slice(2) : t) === etag;
  });

async function loadFileMeta(filePath: string): Promise<FileMeta | null> {
  const st = await Bun.file(filePath)
    .stat()
    .catch(() => null);
  if (!st?.isFile()) return null;
  const [zstSt, brSt, gzSt] = await Promise.all([
    Bun.file(`${filePath}.zst`)
      .stat()
      .catch(() => null),
    Bun.file(`${filePath}.br`)
      .stat()
      .catch(() => null),
    Bun.file(`${filePath}.gz`)
      .stat()
      .catch(() => null),
  ]);
  const tagBase = `${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}`;
  return {
    filePath,
    size: st.size,
    contentType: getMimeType(filePath) ?? 'application/octet-stream',
    etag: `"${tagBase}"`,
    ...(zstSt?.isFile() ? { zst: { filePath: `${filePath}.zst`, size: zstSt.size, etag: `"${tagBase}-zst"` } } : {}),
    ...(brSt?.isFile() ? { br: { filePath: `${filePath}.br`, size: brSt.size, etag: `"${tagBase}-br"` } } : {}),
    ...(gzSt?.isFile() ? { gz: { filePath: `${filePath}.gz`, size: gzSt.size, etag: `"${tagBase}-gz"` } } : {}),
  };
}

export function mountWebDist(app: Hono<HttpEnv>, webDist: string): void {
  const root = resolve(webDist);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  const indexPath = join(root, 'index.html');
  const cache = new Map<string, FileMeta | null>();

  async function getMeta(key: string, filePath: string): Promise<FileMeta | null> {
    if (cache.has(key)) {
      const hit = cache.get(key) ?? null;
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const loaded = await loadFileMeta(filePath);
    if (!cache.has(key) && cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, loaded);
    return loaded;
  }

  app.get('*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();
    const relPath = resolveSafeRelPath(c.req.raw.url);
    if (relPath === null) return c.notFound();

    let servedRelPath = relPath || 'index.html';
    let meta: FileMeta | null;
    if (relPath === '') {
      meta = await getMeta('index.html', indexPath);
    } else {
      const resolved = resolve(root, relPath);
      if (!resolved.startsWith(rootPrefix)) return c.notFound();
      meta = await getMeta(relPath, resolved);
      if (!meta) {
        if (relPath === 'assets' || relPath.startsWith('assets/')) return c.notFound();
        meta = await getMeta('index.html', indexPath);
        servedRelPath = 'index.html';
      }
    }
    if (!meta) return c.notFound();

    const cacheControl =
      servedRelPath === 'index.html' ? CC.noCache : servedRelPath.startsWith('assets/') ? CC.immutable : CC.short;
    const encoding = negotiateEncoding(c.req.header('accept-encoding'), !!meta.zst, !!meta.br, !!meta.gz);
    const variant =
      encoding === 'zstd' ? meta.zst : encoding === 'br' ? meta.br : encoding === 'gzip' ? meta.gz : undefined;
    const target = variant ?? meta;

    if (matchesIfNoneMatch(c.req.header('if-none-match'), target.etag)) {
      return new Response(null, {
        status: 304,
        headers: { 'cache-control': cacheControl, etag: target.etag, vary: 'Accept-Encoding' },
      });
    }
    const headers: Record<string, string> = {
      'content-type': meta.contentType,
      'content-length': String(target.size),
      'cache-control': cacheControl,
      etag: target.etag,
      vary: 'Accept-Encoding',
      ...(encoding && variant ? { 'content-encoding': encoding } : {}),
    };
    return new Response(c.req.method === 'HEAD' ? null : Bun.file(target.filePath), { status: 200, headers });
  });
}
