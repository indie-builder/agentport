import { stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import type { Hono } from 'hono';
import { parseAccept } from 'hono/utils/accept';
import { getMimeType } from 'hono/utils/mime';

import type { HttpEnv } from './context.js';

const MAX_CACHE_ENTRIES = 2048;
const RESERVED_PREFIX_RE = /^\/(?:api|mcp|health)(?:\/|$)/;
const CC_IMMUTABLE = 'public, max-age=31536000, immutable';
const CC_NO_CACHE = 'no-cache';
const CC_SHORT = 'public, max-age=3600';

type EncodedVariant = { filePath: string; size: number; etag: string };
type FileMeta = {
  filePath: string;
  size: number;
  contentType: string;
  etag: string;
  br?: EncodedVariant | undefined;
  gz?: EncodedVariant | undefined;
};

function extractRawPathname(rawUrl: string): string {
  const pathStart = rawUrl.startsWith('/') ? 0 : rawUrl.indexOf('/', rawUrl.indexOf('://') + 3);
  if (pathStart < 0) return '/';
  let end = rawUrl.length;
  const q = rawUrl.indexOf('?', pathStart);
  if (q >= 0 && q < end) end = q;
  const h = rawUrl.indexOf('#', pathStart);
  if (h >= 0 && h < end) end = h;
  return rawUrl.slice(pathStart, end) || '/';
}

function resolveSafeRelPath(rawUrl: string): string | null {
  const rawPath = extractRawPathname(rawUrl);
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
  if (RESERVED_PREFIX_RE.test(normalized)) return null;
  const lower = normalized.toLowerCase();
  if (lower.endsWith('.br') || lower.endsWith('.gz')) return null;
  return parts.join('/');
}

function negotiateEncoding(acceptEncoding: string | undefined, hasBr: boolean, hasGz: boolean): 'br' | 'gzip' | null {
  if (!acceptEncoding || (!hasBr && !hasGz)) return null;
  if (!acceptEncoding.includes(';') && !acceptEncoding.includes('*')) {
    let hasGzip = false;
    for (const part of acceptEncoding.split(',')) {
      const enc = part.trim().toLowerCase();
      if (enc === 'br' && hasBr) return 'br';
      if (enc === 'gzip' && hasGz) hasGzip = true;
    }
    return hasGzip ? 'gzip' : null;
  }
  const accepts = parseAccept(acceptEncoding);
  let brQ: number | undefined;
  let gzQ: number | undefined;
  let starQ: number | undefined;
  for (const a of accepts) {
    const t = a.type.toLowerCase();
    if (t === 'br') brQ ??= a.q;
    else if (t === 'gzip') gzQ ??= a.q;
    else if (t === '*') starQ ??= a.q;
  }
  const effBr = hasBr ? (brQ ?? starQ ?? 0) : 0;
  const effGz = hasGz ? (gzQ ?? starQ ?? 0) : 0;
  if (effBr <= 0 && effGz <= 0) return null;
  return effBr >= effGz ? 'br' : 'gzip';
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  for (const rawPart of trimmed.split(',')) {
    const part = rawPart.trim();
    if (part === '*') return true;
    const candidate = part.startsWith('W/') ? part.slice(2) : part;
    if (candidate === etag) return true;
  }
  return false;
}

async function loadFileMeta(filePath: string): Promise<FileMeta | null> {
  const st = await stat(filePath).catch(() => null);
  if (!st?.isFile()) return null;
  const brPath = `${filePath}.br`;
  const gzPath = `${filePath}.gz`;
  const [brSt, gzSt] = await Promise.all([stat(brPath).catch(() => null), stat(gzPath).catch(() => null)]);
  const tagBase = `${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}`;
  return {
    filePath,
    size: st.size,
    contentType: getMimeType(filePath) ?? 'application/octet-stream',
    etag: `"${tagBase}"`,
    ...(brSt?.isFile() ? { br: { filePath: brPath, size: brSt.size, etag: `"${tagBase}-br"` } } : {}),
    ...(gzSt?.isFile() ? { gz: { filePath: gzPath, size: gzSt.size, etag: `"${tagBase}-gz"` } } : {}),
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
    let meta: FileMeta | null = null;
    if (relPath === '') {
      meta = await getMeta('index.html', indexPath);
    } else {
      const resolved = resolve(root, relPath);
      if (!resolved.startsWith(rootPrefix)) return c.notFound();
      const isAsset = relPath === 'assets' || relPath.startsWith('assets/');
      meta = await getMeta(relPath, resolved);
      if (!meta) {
        if (isAsset) return c.notFound();
        meta = await getMeta('index.html', indexPath);
        servedRelPath = 'index.html';
      }
    }
    if (!meta) return c.notFound();

    const cacheControl =
      servedRelPath === 'index.html' ? CC_NO_CACHE : servedRelPath.startsWith('assets/') ? CC_IMMUTABLE : CC_SHORT;
    const encoding = negotiateEncoding(c.req.header('accept-encoding'), meta.br !== undefined, meta.gz !== undefined);
    const variant = encoding === 'br' ? meta.br : encoding === 'gzip' ? meta.gz : undefined;
    const target = variant ?? { filePath: meta.filePath, size: meta.size, etag: meta.etag };

    if (matchesIfNoneMatch(c.req.header('if-none-match'), target.etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          'cache-control': cacheControl,
          etag: target.etag,
          vary: 'Accept-Encoding',
        },
      });
    }

    const headers: Record<string, string> = {
      'content-type': meta.contentType,
      'content-length': String(target.size),
      'cache-control': cacheControl,
      etag: target.etag,
      vary: 'Accept-Encoding',
    };
    if (encoding && variant) headers['content-encoding'] = encoding;
    return new Response(c.req.method === 'HEAD' ? null : Bun.file(target.filePath), { status: 200, headers });
  });
}
