import { sha256Hex } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { errorText } from '@agentport/shared';

import * as K from './connector-kit.js';

const [DAV, OC] = ['DAV:', 'http://owncloud.org/ns'];
const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">' +
  '<d:prop><d:resourcetype/><d:getetag/><d:getlastmodified/><d:getcontentlength/><d:getcontenttype/><oc:id/></d:prop></d:propfind>';

type Ns = ReadonlyMap<string, string>;
type XmlEl = { uri: string | undefined; local: string; value: unknown; ns: Ns };
const xmlText = (v: unknown) =>
  typeof v === 'string' ? v : isRecord(v) && typeof v['#text'] === 'string' ? v['#text'] : undefined;

function childrenOf(value: unknown, parent: Ns): XmlEl[] {
  if (!isRecord(value)) return [];
  const out: XmlEl[] = [];
  for (const [key, raw] of Object.entries(value)) {
    if (key.startsWith('@') || key.startsWith('?') || key === '#text') continue;
    const c = key.indexOf(':');
    const [prefix, local] = c < 0 ? ['', key] : [key.slice(0, c), key.slice(c + 1)];
    for (const item of Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]) {
      let ns: Ns = parent;
      if (isRecord(item)) {
        let scoped: Map<string, string> | undefined;
        for (const [k, v] of Object.entries(item))
          if (k === '@xmlns' || k.startsWith('@xmlns:'))
            (scoped ??= new Map(parent)).set(k === '@xmlns' ? '' : k.slice(7), xmlText(v) ?? '');
        if (scoped) ns = scoped;
      }
      out.push({ uri: ns.get(prefix), local, value: item, ns });
    }
  }
  return out;
}

const findEl = (els: XmlEl[], uri: string, local: string) => els.find((e) => e.uri === uri && e.local === local);
const propVal = (els: XmlEl[], uri: string, local: string) => xmlText(findEl(els, uri, local)?.value)?.trim();

function parseResponse(el: XmlEl) {
  const kids = childrenOf(el.value, el.ns);
  const href = xmlText(findEl(kids, DAV, 'href')?.value);
  if (!href) throw new Error('nextcloud DAV response has no href');
  let [collection, rtSeen, ok] = [false, false, false];
  let [etag, modified, contentType, id]: Array<string | undefined> = [undefined, undefined, undefined, undefined];
  let [size, failed]: [number | undefined, Error | undefined] = [undefined, undefined];

  for (const ps of kids) {
    if (ps.uri !== DAV || ps.local !== 'propstat') continue;
    const parts = childrenOf(ps.value, ps.ns);
    const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(xmlText(findEl(parts, DAV, 'status')?.value)?.trim() ?? '');
    const [code, prop] = [m ? Number(m[1]) : undefined, findEl(parts, DAV, 'prop')];
    if (code === 200) {
      ok = true;
      if (!prop) continue;
      const props = childrenOf(prop.value, prop.ns);
      const rt = findEl(props, DAV, 'resourcetype');
      if (rt)
        [rtSeen, collection] = [
          true,
          childrenOf(rt.value, rt.ns).some((e) => e.uri === DAV && e.local === 'collection'),
        ];
      const p = (u: string, l: string) => propVal(props, u, l);
      etag = p(DAV, 'getetag') || etag;
      const len = p(DAV, 'getcontentlength');
      if (len && /^\d+$/.test(len)) size = Number(len);
      modified = p(DAV, 'getlastmodified') || modified;
      contentType = p(DAV, 'getcontenttype') || contentType;
      id = p(OC, 'id') || id;
    } else if (code === 404) {
      const req =
        prop &&
        childrenOf(prop.value, prop.ns).find(
          (p) => (p.uri === DAV && p.local === 'resourcetype') || (p.uri === OC && p.local === 'id'),
        );
      if (req) failed ??= new Error(`nextcloud DAV response marks required ${req.local} as unavailable`);
    } else failed ??= new Error(`nextcloud DAV propstat failed with HTTP ${code ?? 'unknown'}`);
  }
  if (!ok) throw new Error('nextcloud DAV response has no successful propstat');
  if (failed) throw failed;
  if (!rtSeen) throw new Error('nextcloud DAV response is missing resourcetype');
  if (!id) throw new Error('nextcloud DAV response is missing oc:id');
  if (modified !== undefined && !Number.isFinite(Date.parse(modified)))
    throw new Error('nextcloud DAV response has an invalid getlastmodified date');
  return { href, collection, id, etag, size, modified, contentType };
}

type DavEntry = ReturnType<typeof parseResponse>;
type DavResult = { ok: true; entry: DavEntry } | { ok: false; href?: string; error: unknown };

function parseMultistatus(raw: string): DavResult[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(raw))
    throw new Error('nextcloud DAV response must not contain a DTD or entity declaration');
  let doc: unknown;
  try {
    doc = Bun.XML.parse(raw);
  } catch (err) {
    throw new Error(`invalid nextcloud DAV XML: ${errorText(err)}`);
  }
  const top = childrenOf(doc, new Map());
  const ms = findEl(top, DAV, 'multistatus');
  if (!ms)
    throw new Error(
      top.some((e) => e.uri === DAV)
        ? 'nextcloud DAV response is not a multistatus document'
        : 'nextcloud DAV response is not in the DAV namespace',
    );
  const responses = childrenOf(ms.value, ms.ns).filter((e) => e.uri === DAV && e.local === 'response');
  if (!responses.length) throw new Error('nextcloud DAV response is not a multistatus document');
  return responses.map((res): DavResult => {
    const href = xmlText(findEl(childrenOf(res.value, res.ns), DAV, 'href')?.value);
    try {
      return { ok: true, entry: parseResponse(res) };
    } catch (error) {
      return { ok: false, ...(href !== undefined ? { href } : {}), error };
    }
  });
}

async function authenticate(config: K.SourceConfig, signal?: AbortSignal) {
  const username = K.reqVal(config.settings.username, 'nextcloud username is required');
  if (!K.isSafeSegment(username)) throw new Error(`nextcloud username is not a single path segment: ${username}`);
  const rawPath = K.reqVal(config.settings.path, 'nextcloud path is required');
  if (!rawPath.startsWith('/')) throw new Error(`nextcloud path must be absolute inside the files root: ${rawPath}`);
  let relative = '';
  if (rawPath !== '/') {
    const segs = K.trimSlash(rawPath).slice(1).split('/');
    K.assertCanonicalSegments(segs, `nextcloud path is not a canonical files-root path: ${rawPath}`);
    relative = segs.join('/');
  }
  const net = K.netOpts(config);
  const { site, base } = await K.validateSiteUrl(config.url, net, 'nextcloud base URL');
  if (site.pathname.includes('/remote.php'))
    throw new Error('nextcloud base URL must be the instance root, not a DAV URL');
  const authHdr = K.basicAuth(
    username,
    K.reqVal(config.credentials.appPassword, 'nextcloud credentials.appPassword is required'),
  );
  const davRoot = `${base}/remote.php/dav/files/${K.enc(username)}`;
  const davBase = new URL(davRoot);
  return {
    relative,
    authHdr,
    davRoot,
    davBase,
    davRootPath: davBase.pathname.replace(/\/*$/, '/'),
    http: K.createClient(base, { authorization: authHdr }, net, signal),
  };
}
type Auth = Awaited<ReturnType<typeof authenticate>>;

const davUrl = (a: Auth, rel: string) => `${a.davRoot}${rel ? `/${K.encodeSegments(rel)}` : ''}`;

async function propfind(a: Auth, rel: string, depth: '0' | '1', itemFailure = false) {
  const res = await a.http.raw(davUrl(a, rel), {
    method: 'PROPFIND',
    body: PROPFIND_BODY,
    headers: { authorization: a.authHdr, depth, 'content-type': 'text/xml; charset=utf-8', accept: 'application/xml' },
    authFailure: itemFailure ? 'item' : 'source',
  });
  return parseMultistatus((await K.readBytesCapped(res, 'nextcloud propfind')).toString('utf8'));
}

function relFromHref(href: string, a: Auth, reqUrl: string, current: string) {
  if (/%2f|%5c/i.test(href)) throw new Error('nextcloud DAV href contains an encoded slash');
  const url = K.checkOriginCtx(new URL(href, reqUrl).href, a.davBase, 'nextcloud DAV href');
  const decoded: string[] = [];
  for (const seg of url.pathname.slice(a.davRootPath.length).split('/').filter(Boolean)) {
    let val: string;
    try {
      val = decodeURIComponent(seg);
    } catch {
      throw new Error('nextcloud DAV href has an invalid percent-encoding');
    }
    if (!K.isSafeSegment(val)) throw new Error('nextcloud DAV href has an unsafe path segment');
    decoded.push(val);
  }
  const rel = decoded.join('/');
  if (rel !== current) {
    const pre = current ? `${current}/` : '';
    if (!rel.startsWith(pre) || rel.slice(pre.length).includes('/'))
      throw new Error('nextcloud DAV response contains an entry outside the requested directory');
  }
  return rel;
}

function requireSelf(results: DavResult[], a: Auth, current: string): DavEntry {
  const reqUrl = davUrl(a, current);
  for (const r of results) if (r.ok && relFromHref(r.entry.href, a, reqUrl, current) === current) return r.entry;
  const failed = results.find((r) => !r.ok);
  if (failed && !failed.ok) throw failed.error;
  throw new Error('nextcloud DAV response does not include the requested directory itself');
}

const stripWeak = (e: string) => e.trim().replace(/^W\//i, '');
const strongEtag = (e: string | undefined) => {
  const v = e?.trim();
  return !v || /^W\//i.test(v) ? undefined : v;
};

async function revalidate(a: Auth, rel: string, listed: DavEntry) {
  const self = requireSelf(await propfind(a, rel, '0', true), a, rel);
  if (self.id !== listed.id) throw K.itemErr('nextcloud file changed identity during download', 'fetch_failed', true);
  if (listed.etag !== undefined && self.etag !== undefined) {
    if (stripWeak(listed.etag) !== stripWeak(self.etag))
      throw K.itemErr('nextcloud file changed during download', 'fetch_failed', true);
    return;
  }
  if (listed.modified && listed.size !== undefined && self.modified && self.size !== undefined) {
    if (listed.size !== self.size || listed.modified !== self.modified)
      throw K.itemErr('nextcloud file fingerprint changed during download', 'fetch_failed', true);
    return;
  }
  throw K.itemErr('nextcloud file has no comparable validator', 'fetch_failed', true);
}

const requireDir = async (a: Auth, rel: string, depth: '0' | '1', msg: string) => {
  const layer = await propfind(a, rel, depth);
  if (!requireSelf(layer, a, rel).collection) throw new Error(msg);
  return layer;
};

export async function readNextcloud({ config, signal, col }: K.ReadCtx): Promise<void> {
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  await requireDir(auth, auth.relative, '0', 'nextcloud range path is not a directory');
  const [seenDir, pathId] = [K.once(), (p: string) => `nextcloud:path:${sha256Hex(p).slice(0, 16)}`];

  const walk = async (rel: string): Promise<void> => {
    if (!seenDir(rel)) return;
    signal?.throwIfAborted();
    const isRoot = rel === auth.relative;
    let results: DavResult[];
    try {
      results = await propfind(auth, rel, '1', !isRoot);
    } catch (err) {
      if (isRoot) throw err;
      signal?.throwIfAborted();
      return col.fail(`nextcloud:dir:${sha256Hex(rel).slice(0, 16)}`, rel, err);
    }
    if (!requireSelf(results, auth, rel).collection) throw new Error('nextcloud directory stopped being a collection');
    const [reqUrl, seen] = [davUrl(auth, rel), K.once()];
    const subdirs: string[] = [];
    const files: Array<{ extId: string; title: string; child: string; mime: string; entry: DavEntry }> = [];
    for (const r of results) {
      signal?.throwIfAborted();
      if (!r.ok) {
        if (r.href === undefined) col.fail(pathId(rel), rel, r.error);
        else {
          const child = relFromHref(r.href, auth, reqUrl, rel);
          if (child === rel) throw r.error;
          col.fail(pathId(child), child, r.error);
        }
        continue;
      }
      const [entry, child] = [r.entry, relFromHref(r.entry.href, auth, reqUrl, rel)];
      if (child === rel) continue;
      if (!seen(child)) {
        col.failRaw(pathId(child), child, 'invalid_response', `duplicate DAV response for ${child}`);
        continue;
      }
      if (entry.collection) {
        subdirs.push(child);
        continue;
      }
      const extId = `nextcloud:file:${entry.id}`;
      if (entry.size === undefined) {
        col.failRaw(extId, child, 'invalid_response', 'nextcloud file response is missing its size');
        continue;
      }
      const baseName = child.slice(child.lastIndexOf('/') + 1);
      const mime = K.mimeOf(baseName, entry.contentType);
      const title = K.ensureFileExt(baseName, mime);
      if (!mime) {
        col.unsupported(extId, title);
        continue;
      }
      files.push({ extId, title, child, mime, entry });
    }
    await K.mapConcurrent(
      files,
      async ({ extId, title, child, mime, entry }) => {
        const ifMatch = strongEtag(entry.etag);
        await col.guard(extId, title, signal, async () => {
          const res = await auth.http.raw(davUrl(auth, child), {
            headers: { authorization: auth.authHdr, ...(ifMatch ? { 'if-match': ifMatch } : {}) },
            authFailure: 'item',
          });
          const bytes = await K.readBytesCapped(res, 'nextcloud file');
          K.checkBytes(bytes, 'nextcloud file', entry.size);
          const resEtag = res.headers.get('etag') ?? undefined;
          if (entry.etag && resEtag && stripWeak(entry.etag) !== stripWeak(resEtag))
            throw K.itemErr('nextcloud download ETag differs from the listing', 'fetch_failed', true);
          const resStrong = strongEtag(resEtag);
          if (!ifMatch || !resStrong || ifMatch !== resStrong) await revalidate(auth, child, entry);
          col.bin(extId, title, child, bytes, mime, {
            rev: entry.etag ?? (entry.modified ? `${entry.modified}:${entry.size}` : undefined),
          });
        });
      },
      signal,
      8,
    );
    for (const sub of subdirs) await walk(sub);
  };
  await walk(auth.relative);
}

export async function probeNextcloud(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  await requireDir(auth, auth.relative, '0', 'nextcloud range path is not a directory');
  const failed = (await requireDir(auth, auth.relative, '1', 'nextcloud directory stopped being a collection')).find(
    (r) => !r.ok,
  );
  if (failed && !failed.ok) throw failed.error;
}
