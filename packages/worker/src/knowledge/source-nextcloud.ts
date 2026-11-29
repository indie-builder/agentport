import { sha256Hex } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { errorText } from '@agentport/shared';
import { z } from 'zod';
import {
  createOriginClient,
  downloadValidatedBinary,
  errItem,
  extensionForMime,
  extensionWithDot,
  failureOf,
  guardSourceItem,
  isSafeSegment,
  mimeOf,
  parseInitialCursor,
  readBytesCapped,
  requireNonEmpty,
  type SourceConfig,
  type SourceFailure,
  type SourceItem,
  type SourceSnapshot,
  snapshotOf,
  sourceNetworkOptions,
  validateSiteUrl,
} from './source-connector-kit.js';
import { assertCanonicalSegments } from './source-paths.js';

const DAV_URI = 'DAV:';
const OC_URI = 'http://owncloud.org/ns';
const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:resourcetype/><d:getetag/><d:getlastmodified/><d:getcontentlength/><d:getcontenttype/><oc:id/></d:prop></d:propfind>';
const settingsSchema = z.object({
  username: z.string().trim().min(1),
  path: z.string().trim().min(1),
});

type NextcloudAuth = Awaited<ReturnType<typeof authenticateNextcloud>>;
type DavEntry = {
  href: string;
  collection: boolean;
  etag?: string;
  size?: number;
  modified?: string;
  contentType?: string;
  id: string;
};
type DavResult = { ok: true; entry: DavEntry } | { ok: false; href?: string; error: unknown };
type Namespaces = ReadonlyMap<string, string>;
type XmlElement = {
  uri: string | undefined;
  local: string;
  value: unknown;
  namespaces: Namespaces;
};

function normalizeDavPath(value: string): string {
  if (!value.startsWith('/'))
    throw new Error(`nextcloud path must be absolute inside the files root: ${value}`);
  if (value === '/') return '';
  const segments = value.replace(/\/+$/, '').slice(1).split('/');
  assertCanonicalSegments(segments, `nextcloud path is not a canonical files-root path: ${value}`);
  return segments.join('/');
}

async function authenticateNextcloud(config: SourceConfig, signal: AbortSignal | undefined) {
  const settings = settingsSchema.parse(config.settings);
  if (!isSafeSegment(settings.username))
    throw new Error(`nextcloud username is not a single path segment: ${settings.username}`);
  const relative = normalizeDavPath(settings.path);
  const { site, base } = await validateSiteUrl(config.url, config, 'nextcloud');
  if (site.pathname.includes('/remote.php'))
    throw new Error('nextcloud base URL must be the instance root, not a DAV URL');
  const token = requireNonEmpty(
    config.credentials.appPassword,
    'nextcloud credentials.appPassword is required',
  );
  const authorization = `Basic ${Buffer.from(`${settings.username}:${token}`, 'utf8').toString('base64')}`;
  const api = createOriginClient(base, { authorization }, sourceNetworkOptions(config), signal);
  return { username: settings.username, relative, base, authorization, api };
}

const davUrl = (auth: NextcloudAuth, relative: string) =>
  `${auth.base}/remote.php/dav/files/${encodeURIComponent(auth.username)}${relative === '' ? '' : `/${relative.split('/').map(encodeURIComponent).join('/')}`}`;

const asArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : value === undefined ? [] : [value];
const xmlText = (value: unknown): string | undefined =>
  typeof value === 'string'
    ? value
    : isRecord(value) && typeof value['#text'] === 'string'
      ? value['#text']
      : undefined;

function statusCode(value: unknown): number | undefined {
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec((xmlText(value) ?? '').trim());
  return match === null ? undefined : Number(match[1]);
}

function scopedNamespaces(record: Record<string, unknown>, parent: Namespaces): Namespaces {
  let scoped: Map<string, string> | undefined;
  for (const [key, value] of Object.entries(record)) {
    if (key !== '@xmlns' && !key.startsWith('@xmlns:')) continue;
    scoped ??= new Map(parent);
    scoped.set(key === '@xmlns' ? '' : key.slice('@xmlns:'.length), xmlText(value) ?? '');
  }
  return scoped ?? parent;
}

function childrenOf(value: unknown, parent: Namespaces): XmlElement[] {
  if (!isRecord(value)) return [];
  const elements: XmlElement[] = [];
  for (const [key, raw] of Object.entries(value)) {
    if (key.startsWith('@') || key.startsWith('?') || key === '#text') continue;
    const colon = key.indexOf(':');
    const prefix = colon < 0 ? '' : key.slice(0, colon);
    const local = colon < 0 ? key : key.slice(colon + 1);
    for (const item of asArray(raw)) {
      elements.push({
        uri: parent.get(prefix),
        local,
        value: item,
        namespaces: isRecord(item) ? scopedNamespaces(item, parent) : parent,
      });
    }
  }
  return elements;
}

const findElement = (elements: XmlElement[], uri: string, local: string) =>
  elements.find((element) => element.uri === uri && element.local === local);

function parseResponse(element: XmlElement): DavEntry {
  const children = childrenOf(element.value, element.namespaces);
  const href = xmlText(findElement(children, DAV_URI, 'href')?.value);
  if (!href) throw new Error('nextcloud DAV response has no href');
  let collection = false;
  let resourceTypeSeen = false;
  let etag: string | undefined;
  let size: number | undefined;
  let modified: string | undefined;
  let contentType: string | undefined;
  let id: string | undefined;
  let ok = false;
  let failed: Error | undefined;

  for (const propstat of children) {
    if (propstat.uri !== DAV_URI || propstat.local !== 'propstat') continue;
    const parts = childrenOf(propstat.value, propstat.namespaces);
    const code = statusCode(findElement(parts, DAV_URI, 'status')?.value);
    const prop = findElement(parts, DAV_URI, 'prop');
    if (code === 200) {
      ok = true;
      if (!prop) continue;
      const props = childrenOf(prop.value, prop.namespaces);
      const val = (uri: string, local: string) =>
        xmlText(findElement(props, uri, local)?.value)?.trim();
      const resourceType = findElement(props, DAV_URI, 'resourcetype');
      if (resourceType) {
        resourceTypeSeen = true;
        collection = childrenOf(resourceType.value, resourceType.namespaces).some(
          (child) => child.uri === DAV_URI && child.local === 'collection',
        );
      }
      etag = val(DAV_URI, 'getetag') || etag;
      const length = val(DAV_URI, 'getcontentlength');
      if (length !== undefined && /^\d+$/.test(length)) size = Number(length);
      modified = val(DAV_URI, 'getlastmodified') || modified;
      contentType = val(DAV_URI, 'getcontenttype') || contentType;
      id = val(OC_URI, 'id') || id;
      continue;
    }
    if (code === 404) {
      const required = prop
        ? childrenOf(prop.value, prop.namespaces).find(
            (p) =>
              (p.uri === DAV_URI && p.local === 'resourcetype') ||
              (p.uri === OC_URI && p.local === 'id'),
          )
        : undefined;
      if (required)
        failed ??= new Error(
          `nextcloud DAV response marks required ${required.local} as unavailable`,
        );
      continue;
    }
    // 207 only means the container worked: a failed propstat cannot be offset by another 200 propstat.
    failed ??= new Error(`nextcloud DAV propstat failed with HTTP ${code ?? 'unknown'}`);
  }
  if (!ok) throw new Error('nextcloud DAV response has no successful propstat');
  if (failed) throw failed;
  if (!resourceTypeSeen) throw new Error('nextcloud DAV response is missing resourcetype');
  if (!id) throw new Error('nextcloud DAV response is missing oc:id');
  if (modified !== undefined && !Number.isFinite(Date.parse(modified))) {
    throw new Error('nextcloud DAV response has an invalid getlastmodified date');
  }
  return {
    href,
    collection,
    id,
    ...(etag === undefined ? {} : { etag }),
    ...(size === undefined ? {} : { size }),
    ...(modified === undefined ? {} : { modified }),
    ...(contentType === undefined ? {} : { contentType }),
  };
}

function parseMultistatus(raw: string): DavResult[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(raw))
    throw new Error('nextcloud DAV response must not contain a DTD or entity declaration');
  let document: unknown;
  try {
    document = Bun.XML.parse(raw);
  } catch (error) {
    throw new Error(`invalid nextcloud DAV XML: ${errorText(error)}`);
  }
  const topLevel = childrenOf(document, new Map());
  const multistatus = findElement(topLevel, DAV_URI, 'multistatus');
  if (!multistatus) {
    throw new Error(
      topLevel.some((element) => element.uri === DAV_URI)
        ? 'nextcloud DAV response is not a multistatus document'
        : 'nextcloud DAV response is not in the DAV namespace',
    );
  }
  const responses = childrenOf(multistatus.value, multistatus.namespaces).filter(
    (element) => element.uri === DAV_URI && element.local === 'response',
  );
  if (responses.length === 0)
    throw new Error('nextcloud DAV response is not a multistatus document');
  return responses.map((response): DavResult => {
    const href = xmlText(
      findElement(childrenOf(response.value, response.namespaces), DAV_URI, 'href')?.value,
    );
    try {
      return { ok: true, entry: parseResponse(response) };
    } catch (error) {
      return { ok: false, ...(href === undefined ? {} : { href }), error };
    }
  });
}

async function propfind(
  auth: NextcloudAuth,
  relative: string,
  depth: '0' | '1',
  itemFailure = false,
): Promise<DavResult[]> {
  const response = await auth.api.fetch(davUrl(auth, relative), {
    method: 'PROPFIND',
    body: PROPFIND_BODY,
    headers: { depth, 'content-type': 'text/xml; charset=utf-8', accept: 'application/xml' },
    authFailure: itemFailure ? 'item' : 'source',
  });
  return parseMultistatus((await readBytesCapped(response, 'nextcloud propfind')).toString('utf8'));
}

function relativeFromHref(
  href: string,
  auth: NextcloudAuth,
  request: string,
  current: string,
): string {
  if (/%2f|%5c/i.test(href)) throw new Error('nextcloud DAV href contains an encoded slash');
  const url = new URL(href, request);
  if (url.origin !== auth.api.origin)
    throw new Error('nextcloud DAV href left the instance origin');
  if (url.username || url.password) throw new Error('nextcloud DAV href contains credentials');
  const root = new URL(davUrl(auth, '')).pathname.replace(/\/*$/, '/');
  if (!url.pathname.startsWith(root))
    throw new Error('nextcloud DAV href left the current user DAV root');
  const decoded: string[] = [];
  for (const segment of url.pathname.slice(root.length).split('/').filter(Boolean)) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      throw new Error('nextcloud DAV href has an invalid percent-encoding');
    }
    if (!isSafeSegment(value)) throw new Error('nextcloud DAV href has an unsafe path segment');
    decoded.push(value);
  }
  const relative = decoded.join('/');
  if (relative !== current) {
    const prefix = current === '' ? '' : `${current}/`;
    if (!relative.startsWith(prefix) || relative.slice(prefix.length).includes('/')) {
      throw new Error('nextcloud DAV response contains an entry outside the requested directory');
    }
  }
  return relative;
}

function requireSelf(results: DavResult[], auth: NextcloudAuth, current: string): DavEntry {
  const request = davUrl(auth, current);
  for (const result of results) {
    if (result.ok && relativeFromHref(result.entry.href, auth, request, current) === current)
      return result.entry;
  }
  const failed = results.find((result) => !result.ok);
  if (failed !== undefined && !failed.ok) throw failed.error;
  throw new Error('nextcloud DAV response does not include the requested directory itself');
}

const stripWeak = (etag: string) => etag.trim().replace(/^W\//i, '');
const strongEtag = (etag: string | undefined): string | undefined => {
  const value = etag?.trim();
  return value === undefined || value === '' || /^W\//i.test(value) ? undefined : value;
};

async function revalidate(auth: NextcloudAuth, relative: string, listed: DavEntry): Promise<void> {
  const self = requireSelf(await propfind(auth, relative, '0', true), auth, relative);
  if (self.id !== listed.id)
    throw errItem('nextcloud file changed identity during download', 'fetch_failed', true);
  if (listed.etag !== undefined && self.etag !== undefined) {
    if (stripWeak(listed.etag) !== stripWeak(self.etag))
      throw errItem('nextcloud file changed during download', 'fetch_failed', true);
    return;
  }
  if (
    listed.modified !== undefined &&
    listed.size !== undefined &&
    self.modified !== undefined &&
    self.size !== undefined
  ) {
    if (listed.size !== self.size || listed.modified !== self.modified) {
      throw errItem('nextcloud file fingerprint changed during download', 'fetch_failed', true);
    }
    return;
  }
  throw errItem('nextcloud file has no comparable validator', 'fetch_failed', true);
}

async function emitFile(
  auth: NextcloudAuth,
  relative: string,
  listed: DavEntry,
  items: SourceItem[],
  failures: SourceFailure[],
  signal: AbortSignal | undefined,
): Promise<void> {
  const externalId = `nextcloud:file:${listed.id}`;
  const name = relative.slice(relative.lastIndexOf('/') + 1);
  const mime = mimeOf(name, listed.contentType);
  const ext = extensionWithDot(name) ? undefined : extensionForMime(mime);
  const title = ext ? `${name}.${ext}` : name;
  if (!mime) {
    failures.push(
      failureOf(
        externalId,
        title,
        errItem(`unsupported file type ${extensionWithDot(title) || '(none)'}`, 'unsupported_type'),
      ),
    );
    return;
  }
  const ifMatch = strongEtag(listed.etag);
  await guardSourceItem(failures, externalId, title, signal, async () => {
    const { bytes, response } = await downloadValidatedBinary({
      url: davUrl(auth, relative),
      fetchOptions: auth.api.opts({
        headers:
          ifMatch === undefined
            ? { authorization: auth.authorization }
            : { authorization: auth.authorization, 'if-match': ifMatch },
        authFailure: 'item',
      }),
      label: 'nextcloud file',
      emptyError: errItem('nextcloud file downloaded 0 bytes', 'fetch_failed', true),
      expectedSize: listed.size,
      sizeMismatchError: (actual, expected) =>
        errItem(
          `nextcloud file size mismatch: listed ${expected}, downloaded ${actual}`,
          'fetch_failed',
          true,
        ),
    });
    const responseEtag = response.headers.get('etag') ?? undefined;
    const responseStrong = strongEtag(responseEtag);
    if (
      listed.etag !== undefined &&
      responseEtag !== undefined &&
      stripWeak(listed.etag) !== stripWeak(responseEtag)
    ) {
      throw errItem('nextcloud download ETag differs from the listing', 'fetch_failed', true);
    }
    if (ifMatch === undefined || responseStrong === undefined || ifMatch !== responseStrong) {
      await revalidate(auth, relative, listed);
    }
    const revision =
      listed.etag ??
      (listed.modified === undefined ? undefined : `${listed.modified}:${listed.size ?? ''}`);
    items.push({
      externalId,
      title,
      path: relative,
      sourceUrl: '',
      content: '',
      bytes,
      mimeType: mime,
      ...(revision === undefined ? {} : { revision }),
    });
  });
}

async function walk(
  auth: NextcloudAuth,
  relative: string,
  items: SourceItem[],
  failures: SourceFailure[],
  visited: Set<string>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (visited.has(relative)) return;
  visited.add(relative);
  signal?.throwIfAborted();
  const isRoot = relative === auth.relative;
  let results: DavResult[];
  try {
    results = await propfind(auth, relative, '1', !isRoot);
  } catch (error) {
    if (isRoot) throw error;
    signal?.throwIfAborted();
    failures.push(failureOf(`nextcloud:dir:${sha256Hex(relative).slice(0, 16)}`, relative, error));
    return;
  }
  if (!requireSelf(results, auth, relative).collection)
    throw new Error('nextcloud directory stopped being a collection');
  const request = davUrl(auth, relative);
  const seenChildren = new Set<string>();
  const pushPathFailure = (path: string, error: unknown) =>
    failures.push(failureOf(`nextcloud:path:${sha256Hex(path).slice(0, 16)}`, path, error));
  for (const result of results) {
    signal?.throwIfAborted();
    if (!result.ok) {
      if (result.href === undefined) {
        pushPathFailure(relative, result.error);
        continue;
      }
      const child = relativeFromHref(result.href, auth, request, relative);
      if (child === relative) throw result.error;
      pushPathFailure(child, result.error);
      continue;
    }
    const entry = result.entry;
    const child = relativeFromHref(entry.href, auth, request, relative);
    if (child === relative) continue;
    if (seenChildren.has(child)) {
      pushPathFailure(child, errItem(`duplicate DAV response for ${child}`, 'invalid_response'));
      continue;
    }
    seenChildren.add(child);
    if (!entry.collection && entry.size === undefined) {
      failures.push(
        failureOf(
          `nextcloud:file:${entry.id}`,
          child,
          errItem('nextcloud file response is missing its size', 'invalid_response'),
        ),
      );
      continue;
    }
    if (entry.collection) await walk(auth, child, items, failures, visited, signal);
    else await emitFile(auth, child, entry, items, failures, signal);
  }
}

export async function readNextcloud(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseInitialCursor(cursor);
  const auth = await authenticateNextcloud(config, signal);
  signal?.throwIfAborted();
  if (!requireSelf(await propfind(auth, auth.relative, '0'), auth, auth.relative).collection) {
    throw new Error('nextcloud range path is not a directory');
  }
  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];
  await walk(auth, auth.relative, items, failures, new Set(), signal);
  return snapshotOf(items, failures, previous);
}

export async function probeNextcloud(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<void> {
  const auth = await authenticateNextcloud(config, signal);
  signal?.throwIfAborted();
  if (!requireSelf(await propfind(auth, auth.relative, '0'), auth, auth.relative).collection) {
    throw new Error('nextcloud range path is not a directory');
  }
  const firstLayer = await propfind(auth, auth.relative, '1');
  if (!requireSelf(firstLayer, auth, auth.relative).collection)
    throw new Error('nextcloud directory stopped being a collection');
  const failed = firstLayer.find((result) => !result.ok);
  if (failed !== undefined && !failed.ok) throw failed.error;
}
