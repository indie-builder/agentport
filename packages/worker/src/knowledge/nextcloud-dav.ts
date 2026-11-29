import { isRecord } from '@agentport/core/record';
import { errorText } from '@agentport/shared';
import { z } from 'zod';
import { requireNonEmpty } from './source-connector-kit.js';
import {
  type FetchOptions,
  fetchChecked,
  readBytesCapped,
  type SourceUrlOptions,
  sourceNetworkOptions,
  validateSourceUrl,
} from './source-http.js';
import { assertCanonicalSegments, trimSlash } from './source-paths.js';
import type { SourceConfig } from './source-types.js';
import { signalOption } from './source-utils.js';

const DAV_URI = 'DAV:';
const OC_URI = 'http://owncloud.org/ns';
const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">' +
  '<d:prop><d:resourcetype/><d:getetag/><d:getlastmodified/>' +
  '<d:getcontentlength/><d:getcontenttype/><oc:id/></d:prop></d:propfind>';

const settingsSchema = z.object({
  username: z.string().trim().min(1),
  path: z.string().trim().min(1),
});

export type NextcloudAuth = {
  username: string;
  relative: string;
  base: string;
  origin: string;
  authorization: string;
  network: Pick<SourceUrlOptions, 'allowLoopback' | 'trustedHosts' | 'nodeEnv'>;
};

export type DavEntry = {
  href: string;
  collection: boolean;
  etag?: string;
  size?: number;
  modified?: string;
  contentType?: string;
  id: string;
};

export type DavResult =
  | { ok: true; entry: DavEntry }
  | { ok: false; href?: string; error: unknown };

function normalizeDavPath(value: string): string {
  if (!value.startsWith('/')) {
    throw new Error(`nextcloud path must be absolute inside the files root: ${value}`);
  }
  if (value === '/') return '';
  const segments = value.replace(/\/+$/, '').slice(1).split('/');
  assertCanonicalSegments(segments, `nextcloud path is not a canonical files-root path: ${value}`);
  return segments.join('/');
}

function safeSegment(segment: string): boolean {
  return (
    segment !== '' &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0')
  );
}

export async function authenticateNextcloud(config: SourceConfig): Promise<NextcloudAuth> {
  const settings = settingsSchema.parse(config.settings);
  if (!safeSegment(settings.username)) {
    throw new Error(`nextcloud username is not a single path segment: ${settings.username}`);
  }
  const relative = normalizeDavPath(settings.path);
  const network = sourceNetworkOptions(config);
  const site = new URL(await validateSourceUrl(config.url, network));
  if (site.search || site.hash) {
    throw new Error('nextcloud base URL must not contain a query or fragment');
  }
  if (site.pathname.includes('/remote.php')) {
    throw new Error('nextcloud base URL must be the instance root, not a DAV URL');
  }
  const token = requireNonEmpty(
    config.credentials.appPassword,
    'nextcloud credentials.appPassword is required',
  );
  const base = `${site.origin}${trimSlash(site.pathname)}`;
  const authorization = `Basic ${Buffer.from(`${settings.username}:${token}`, 'utf8').toString('base64')}`;
  return {
    username: settings.username,
    relative,
    base,
    origin: site.origin,
    authorization,
    network,
  };
}

export function davUrl(auth: NextcloudAuth, relative: string): string {
  const user = encodeURIComponent(auth.username);
  const suffix = relative === '' ? '' : `/${relative.split('/').map(encodeURIComponent).join('/')}`;
  return `${auth.base}/remote.php/dav/files/${user}${suffix}`;
}

const asArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : value === undefined ? [] : [value];

function xmlText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  return isRecord(value) && typeof value['#text'] === 'string' ? value['#text'] : undefined;
}

function statusCode(value: unknown): number | undefined {
  const status = xmlText(value);
  const match = status ? /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(status.trim()) : null;
  return match === null ? undefined : Number(match[1]);
}

type Namespaces = ReadonlyMap<string, string>;
type XmlElement = {
  uri: string | undefined;
  local: string;
  value: unknown;
  namespaces: Namespaces;
};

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
      const namespaces = isRecord(item) ? scopedNamespaces(item, parent) : parent;
      elements.push({ uri: namespaces.get(prefix), local, value: item, namespaces });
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
      const resourceType = findElement(props, DAV_URI, 'resourcetype');
      if (resourceType) {
        resourceTypeSeen = true;
        collection = childrenOf(resourceType.value, resourceType.namespaces).some(
          (child) => child.uri === DAV_URI && child.local === 'collection',
        );
      }
      etag = xmlText(findElement(props, DAV_URI, 'getetag')?.value)?.trim() || etag;
      const length = xmlText(findElement(props, DAV_URI, 'getcontentlength')?.value)?.trim();
      if (length !== undefined && /^\d+$/.test(length)) size = Number(length);
      modified = xmlText(findElement(props, DAV_URI, 'getlastmodified')?.value)?.trim() || modified;
      contentType =
        xmlText(findElement(props, DAV_URI, 'getcontenttype')?.value)?.trim() || contentType;
      id = xmlText(findElement(props, OC_URI, 'id')?.value)?.trim() || id;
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
      if (required) {
        failed ??= new Error(
          `nextcloud DAV response marks required ${required.local} as unavailable`,
        );
      }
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
  if (/<!DOCTYPE|<!ENTITY/i.test(raw)) {
    throw new Error('nextcloud DAV response must not contain a DTD or entity declaration');
  }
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

export async function propfind(
  auth: NextcloudAuth,
  relative: string,
  depth: '0' | '1',
  signal: AbortSignal | undefined,
  itemFailure = false,
): Promise<DavResult[]> {
  const options: FetchOptions = {
    method: 'PROPFIND',
    body: PROPFIND_BODY,
    headers: {
      authorization: auth.authorization,
      depth,
      'content-type': 'text/xml; charset=utf-8',
      accept: 'application/xml',
    },
    authOrigin: auth.origin,
    authFailure: itemFailure ? 'item' : 'source',
    ...auth.network,
    ...signalOption(signal),
  };
  const response = await fetchChecked(davUrl(auth, relative), options);
  return parseMultistatus((await readBytesCapped(response, 'nextcloud propfind')).toString('utf8'));
}

export function relativeFromHref(
  href: string,
  auth: NextcloudAuth,
  request: string,
  current: string,
): string {
  if (/%2f|%5c/i.test(href)) throw new Error('nextcloud DAV href contains an encoded slash');
  const url = new URL(href, request);
  if (url.origin !== auth.origin) throw new Error('nextcloud DAV href left the instance origin');
  if (url.username || url.password) throw new Error('nextcloud DAV href contains credentials');
  const root = new URL(davUrl(auth, '')).pathname.replace(/\/*$/, '/');
  if (!url.pathname.startsWith(root)) {
    throw new Error('nextcloud DAV href left the current user DAV root');
  }
  const decoded: string[] = [];
  for (const segment of url.pathname.slice(root.length).split('/').filter(Boolean)) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      throw new Error('nextcloud DAV href has an invalid percent-encoding');
    }
    if (!safeSegment(value)) throw new Error('nextcloud DAV href has an unsafe path segment');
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

export function requireSelf(results: DavResult[], auth: NextcloudAuth, current: string): DavEntry {
  const request = davUrl(auth, current);
  for (const result of results) {
    if (!result.ok) continue;
    if (relativeFromHref(result.entry.href, auth, request, current) === current)
      return result.entry;
  }
  const failed = results.find((result) => !result.ok);
  if (failed !== undefined && !failed.ok) throw failed.error;
  throw new Error('nextcloud DAV response does not include the requested directory itself');
}
