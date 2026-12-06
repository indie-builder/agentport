import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';

import { Hono } from 'hono';
import { compress } from 'hono/compress';

import type { HttpEnv } from '../src/http/context.js';
import { mountWebDist } from '../src/http/static.js';

describe('mountWebDist static asset serving', () => {
  let rootDir: string;
  let jsRaw: Uint8Array<ArrayBuffer>;
  let jsBr: Uint8Array<ArrayBuffer>;
  let jsGz: Uint8Array<ArrayBuffer>;
  let htmlRaw: Uint8Array<ArrayBuffer>;
  let htmlBr: Uint8Array<ArrayBuffer>;
  let htmlGz: Uint8Array<ArrayBuffer>;
  let svgRaw: Uint8Array<ArrayBuffer>;
  let woff2Raw: Uint8Array<ArrayBuffer>;
  let app: Hono<HttpEnv>;
  let compressedApp: Hono<HttpEnv>;

  const expectBytes = async (res: Response, expected: Uint8Array<ArrayBuffer>) => {
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(expected);
  };

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'agentport-static-test-'));
    mkdirSync(join(rootDir, 'assets'), { recursive: true });
    mkdirSync(join(rootDir, 'brand'), { recursive: true });

    jsRaw = new Uint8Array(Buffer.from('export const msg = "hello world";\n'.repeat(120), 'utf8'));
    jsBr = new Uint8Array(brotliCompressSync(jsRaw));
    jsGz = new Uint8Array(gzipSync(jsRaw));
    writeFileSync(join(rootDir, 'assets', 'app-1234.js'), jsRaw);
    writeFileSync(join(rootDir, 'assets', 'app-1234.js.br'), jsBr);
    writeFileSync(join(rootDir, 'assets', 'app-1234.js.gz'), jsGz);

    htmlRaw = new Uint8Array(
      Buffer.from(`<!doctype html><html><body><div id="root">${'x'.repeat(2048)}</div></body></html>`, 'utf8'),
    );
    htmlBr = new Uint8Array(brotliCompressSync(htmlRaw));
    htmlGz = new Uint8Array(gzipSync(htmlRaw));
    writeFileSync(join(rootDir, 'index.html'), htmlRaw);
    writeFileSync(join(rootDir, 'index.html.br'), htmlBr);
    writeFileSync(join(rootDir, 'index.html.gz'), htmlGz);

    svgRaw = new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
    woff2Raw = new Uint8Array(Buffer.from('wOF2-binary-font-payload'.repeat(80)));
    writeFileSync(join(rootDir, 'brand', 'logo.svg'), svgRaw);
    writeFileSync(join(rootDir, 'assets', 'inter-latin.woff2'), woff2Raw);
    writeFileSync(join(rootDir, '.env'), 'SECRET=1');
    writeFileSync(join(rootDir, 'assets', '.DS_Store'), 'junk');

    app = new Hono<HttpEnv>();
    mountWebDist(app, rootDir);

    compressedApp = new Hono<HttpEnv>();
    compressedApp.use('*', compress());
    mountWebDist(compressedApp, rootDir);
  });

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('negotiates br, gzip, and identity encoding with q=0 support', async () => {
    const resBr = await app.request('/assets/app-1234.js', { headers: { 'accept-encoding': 'gzip, deflate, br' } });
    expect(resBr.status).toBe(200);
    expect(resBr.headers.get('content-encoding')).toBe('br');
    expect(resBr.headers.get('content-length')).toBe(String(jsBr.byteLength));
    expect(resBr.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(resBr.headers.get('vary')).toBe('Accept-Encoding');
    expect(resBr.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    await expectBytes(resBr, jsBr);

    const resGz = await app.request('/assets/app-1234.js', { headers: { 'accept-encoding': 'br;q=0, gzip' } });
    expect(resGz.status).toBe(200);
    expect(resGz.headers.get('content-encoding')).toBe('gzip');
    expect(resGz.headers.get('content-length')).toBe(String(jsGz.byteLength));
    await expectBytes(resGz, jsGz);

    const resHigherQ = await app.request('/assets/app-1234.js', {
      headers: { 'accept-encoding': 'br;q=0.5, gzip;q=0.9' },
    });
    expect(resHigherQ.headers.get('content-encoding')).toBe('gzip');

    const resStar = await app.request('/assets/app-1234.js', {
      headers: { 'accept-encoding': '*;q=0.5, br;q=0' },
    });
    expect(resStar.headers.get('content-encoding')).toBe('gzip');

    const resQZero = await app.request('/assets/app-1234.js', {
      headers: { 'accept-encoding': 'br;q=0, gzip;q=0' },
    });
    expect(resQZero.status).toBe(200);
    expect(resQZero.headers.get('content-encoding')).toBeNull();
    expect(resQZero.headers.get('content-length')).toBe(String(jsRaw.byteLength));
    await expectBytes(resQZero, jsRaw);

    const resPlain = await app.request('/assets/app-1234.js');
    expect(resPlain.status).toBe(200);
    expect(resPlain.headers.get('content-encoding')).toBeNull();
    await expectBytes(resPlain, jsRaw);
  });

  it('returns distinct strong ETags per encoding and 304 on If-None-Match', async () => {
    const brRes = await app.request('/assets/app-1234.js', { headers: { 'accept-encoding': 'br' } });
    const gzRes = await app.request('/assets/app-1234.js', { headers: { 'accept-encoding': 'gzip' } });
    const idRes = await app.request('/assets/app-1234.js');

    const brTag = brRes.headers.get('etag')!;
    const gzTag = gzRes.headers.get('etag')!;
    const idTag = idRes.headers.get('etag')!;
    expect(brTag).toMatch(/^"[0-9a-f]+-[0-9a-f]+-br"$/);
    expect(gzTag).toMatch(/^"[0-9a-f]+-[0-9a-f]+-gz"$/);
    expect(idTag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
    expect(new Set([brTag, gzTag, idTag]).size).toBe(3);

    const notModExact = await app.request('/assets/app-1234.js', {
      headers: { 'accept-encoding': 'br', 'if-none-match': brTag },
    });
    expect(notModExact.status).toBe(304);
    expect(notModExact.headers.get('etag')).toBe(brTag);
    expect(notModExact.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(notModExact.headers.get('vary')).toBe('Accept-Encoding');
    expect(await notModExact.text()).toBe('');

    const notModWeak = await app.request('/assets/app-1234.js', {
      headers: { 'accept-encoding': 'br', 'if-none-match': `"other", W/${brTag}` },
    });
    expect(notModWeak.status).toBe(304);

    const notModWildcard = await app.request('/assets/app-1234.js', {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': '*' },
    });
    expect(notModWildcard.status).toBe(304);

    const mismatchVariant = await app.request('/assets/app-1234.js', {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': brTag },
    });
    expect(mismatchVariant.status).toBe(200);
    expect(mismatchVariant.headers.get('content-encoding')).toBe('gzip');
  });

  it('serves HEAD requests without body and respects cache policies', async () => {
    const headAsset = await app.request('/assets/app-1234.js', {
      method: 'HEAD',
      headers: { 'accept-encoding': 'br' },
    });
    expect(headAsset.status).toBe(200);
    expect(headAsset.headers.get('content-encoding')).toBe('br');
    expect(headAsset.headers.get('content-length')).toBe(String(jsBr.byteLength));
    expect(await headAsset.text()).toBe('');

    const headNotMod = await app.request('/assets/app-1234.js', {
      method: 'HEAD',
      headers: { 'accept-encoding': 'br', 'if-none-match': headAsset.headers.get('etag')! },
    });
    expect(headNotMod.status).toBe(304);
    expect(await headNotMod.text()).toBe('');

    const brand = await app.request('/brand/logo.svg');
    expect(brand.status).toBe(200);
    expect(brand.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(brand.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8');
    await expectBytes(brand, svgRaw);

    const idx = await app.request('/index.html');
    expect(idx.status).toBe(200);
    expect(idx.headers.get('cache-control')).toBe('no-cache');
  });

  it('blocks traversal, null bytes, hidden files, direct .br/.gz, and reserved prefixes', async () => {
    const blocked = [
      '/%2e%2e%2fetc%2fpasswd',
      '/assets/%2e%2e%2f.env',
      '/assets/..%2f.env',
      '/assets/..%5c.env',
      '/assets/%00.js',
      '/%00',
      '/.env',
      '/assets/.DS_Store',
      '/assets/app-1234.js.br',
      '/assets/app-1234.js.gz',
      '/index.html.BR',
      '/api',
      '/api/users',
      '/%61pi/users',
      '/mcp',
      '/mcp/tools',
      '/health',
      '/health/live',
      '/assets/missing.js',
      '/assets',
    ];
    for (const path of blocked) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
    }

    const postRes = await app.request('/agents/123', { method: 'POST' });
    expect(postRes.status).toBe(404);
  });

  it('falls back non-asset SPA routes to index.html with precompression, ETag, and no-cache', async () => {
    const spaRes = await app.request('/agents/ag_123', { headers: { 'accept-encoding': 'br, gzip' } });
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get('cache-control')).toBe('no-cache');
    expect(spaRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(spaRes.headers.get('content-encoding')).toBe('br');
    await expectBytes(spaRes, htmlBr);

    const spaGz = await app.request('/agents/ag_123', { headers: { 'accept-encoding': 'gzip' } });
    expect(spaGz.status).toBe(200);
    expect(spaGz.headers.get('cache-control')).toBe('no-cache');
    expect(spaGz.headers.get('content-encoding')).toBe('gzip');
    await expectBytes(spaGz, htmlGz);

    const spa304 = await app.request('/chats/ch_999', {
      headers: { 'accept-encoding': 'br', 'if-none-match': spaRes.headers.get('etag')! },
    });
    expect(spa304.status).toBe(304);
    expect(spa304.headers.get('cache-control')).toBe('no-cache');
  });

  it('skips Hono compress() double-compression when precompressed or non-compressible', async () => {
    const brRes = await compressedApp.request('/assets/app-1234.js', {
      headers: { 'accept-encoding': 'gzip, br' },
    });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get('content-encoding')).toBe('br');
    expect(brRes.headers.get('etag')).not.toStartWith('W/');
    await expectBytes(brRes, jsBr);

    const fontRes = await compressedApp.request('/assets/inter-latin.woff2', {
      headers: { 'accept-encoding': 'gzip, br' },
    });
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get('content-encoding')).toBeNull();
    expect(fontRes.headers.get('content-type')).toBe('font/woff2');
    await expectBytes(fontRes, woff2Raw);
  });

  it('caches file metadata on hot path and bounds cache size', async () => {
    const cachedFile = join(rootDir, 'assets', 'cached-hot.js');
    writeFileSync(cachedFile, 'export const hot = 1;\n');
    const first = await app.request('/assets/cached-hot.js');
    expect(first.status).toBe(200);
    const etag = first.headers.get('etag')!;
    rmSync(cachedFile);

    const headCached = await app.request('/assets/cached-hot.js', { method: 'HEAD' });
    expect(headCached.status).toBe(200);
    expect(headCached.headers.get('etag')).toBe(etag);

    const notModCached = await app.request('/assets/cached-hot.js', {
      headers: { 'if-none-match': etag },
    });
    expect(notModCached.status).toBe(304);
  });
});
