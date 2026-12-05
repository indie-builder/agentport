import { isIP } from 'node:net';
import { readCappedBytes, readCappedText } from '@agentport/core';
import { isLoopbackAddress, isPrivateAddress } from '@agentport/core/net-guard';
import { isRecord } from '@agentport/core/record';
import { errorText } from '@agentport/shared';
import TurndownService from 'turndown';
import type { Config } from '../config.js';
import { trimSlash, uniquePath } from './source-paths.js';

export type ConnectorNetwork = {
  trustedHosts?: readonly string[];
  allowLoopback?: boolean;
  nodeEnv?: Config['NODE_ENV'];
};

export type SourceType =
  | 'rss'
  | 'gitlab'
  | 'github'
  | 'feishu'
  | 'notion'
  | 'confluence'
  | 'yuque'
  | 'dingtalk'
  | 'ima'
  | 'seafile'
  | 'nextcloud';

export type SourceConfig = ConnectorNetwork & {
  type: SourceType;
  url: string;
  credentials: Record<string, string>;
  settings: Record<string, unknown>;
};

export interface SourceItem {
  sourceId: string;
  sourceUrl: string | null;
  sourcePath: string | null;
  title: string;
  mimeType: string;
  revision: string;
  content: Buffer | { markdown: string };
  deleted?: boolean;
  completeness?: 'full' | 'summary';
  rangeId?: string;
  failure?: { code: string; message: string; retryable: boolean };
}

export type SourceSnapshot = {
  items: SourceItem[];
  cursor: Record<string, unknown>;
  complete: boolean;
};
type RangeArg = {
  id?: string;
  kind: string;
  externalId: string;
  ref: string | null;
  paths: string[];
};

export interface KnowledgeConnector {
  sync(input: {
    connectionId: string;
    config: Record<string, unknown>;
    secrets: Record<string, string>;
    ranges: RangeArg[];
    cursor: Record<string, unknown>;
    signal: AbortSignal;
    network?: ConnectorNetwork;
    onCheckpoint(cursor: Record<string, unknown>, cp: { complete: boolean }): Promise<void>;
  }): AsyncIterable<SourceItem>;
  probe?(input: {
    config: Record<string, unknown>;
    secrets: Record<string, string>;
    range: Omit<RangeArg, 'id'>;
    signal: AbortSignal;
    network?: ConnectorNetwork;
  }): Promise<void>;
}

export class KnowledgeCancelled extends Error {
  constructor() {
    super('cancelled');
  }
}
export class SourceAuthError extends Error {
  override name = 'SourceAuthError';
}
export class SourceItemError extends Error {
  override name = 'ItemError';
  constructor(
    msg: string,
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(msg);
  }
}
export class SourceTruncatedError extends Error {
  override name = 'SourceTruncatedError';
}

export const enc = encodeURIComponent;
export const qs = (params: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') p.set(k, String(v));
  return p.toString();
};
export const itemErr = (msg: string, code: string, retryable = false) =>
  new SourceItemError(msg, code, retryable);
export const rethrowAuth = (err: unknown) => {
  if (err instanceof SourceAuthError) throw err;
};
export const isAbort = (err: unknown, signal?: AbortSignal) =>
  signal?.aborted === true || (err instanceof Error && err.name === 'AbortError');
export const signalOpt = (signal?: AbortSignal): { signal?: AbortSignal } =>
  signal ? { signal } : {};
export const netOpts = (c: {
  allowLoopback?: boolean | undefined;
  trustedHosts?: readonly string[] | undefined;
  nodeEnv?: Config['NODE_ENV'] | undefined;
}): ConnectorNetwork => ({
  ...(c.allowLoopback === true ? { allowLoopback: true } : {}),
  ...(c.trustedHosts?.length ? { trustedHosts: c.trustedHosts } : {}),
  ...(c.nodeEnv !== undefined ? { nodeEnv: c.nodeEnv } : {}),
});

export async function sleepAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await Bun.sleep(ms);
    return;
  }
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      Bun.sleep(ms),
      new Promise<never>((_, rej) => {
        onAbort = () => rej(signal.reason ?? new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export const badSchema = (l: string): never => {
  throw new Error(`${l} response does not match the expected schema`);
};
export const asObj = (v: unknown, l: string) => (isRecord(v) ? v : badSchema(l));
export const asArr = (v: unknown, l: string) => (Array.isArray(v) ? v : badSchema(l));
export const str = (v: unknown) => (typeof v === 'string' ? v : '');
export const optStr = (v: unknown) => (typeof v === 'string' ? v : undefined);
export const reqStr = (v: unknown, l: string) => (typeof v === 'string' ? v : badSchema(l));
export const optNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
export const reqNum = (v: unknown, l: string) =>
  typeof v === 'number' && Number.isFinite(v) ? v : badSchema(l);
export const optBool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
export const reqBool = (v: unknown, l: string) => (typeof v === 'boolean' ? v : badSchema(l));
export const idStr = (v: unknown) =>
  typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
export const reqVal = (v: unknown, msg: string) => {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t) throw new Error(msg);
  return t;
};
export const strRec = (v: unknown) => {
  const out: Record<string, string> = {};
  if (isRecord(v))
    for (const [k, val] of Object.entries(v)) if (typeof val === 'string') out[k] = val;
  return out;
};
export const strArr = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

const pairs = (raw: string): Record<string, string> =>
  Object.fromEntries(raw.split(',').map((p) => p.split('=') as [string, string]));
const TEXT_MIME = pairs(
  '.md=text/markdown,.markdown=text/markdown,.mdx=text/markdown,.txt=text/plain,.html=text/html,.htm=text/html,.csv=text/csv,.json=application/json,.xml=application/xml,.yaml=application/yaml,.yml=application/yaml',
);
export const BIN_MIME = pairs(
  '.pdf=application/pdf,.doc=application/msword,.docx=application/vnd.openxmlformats-officedocument.wordprocessingml.document,.ppt=application/vnd.ms-powerpoint,.pptx=application/vnd.openxmlformats-officedocument.presentationml.presentation,.xls=application/vnd.ms-excel,.xlsx=application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.odt=application/vnd.oasis.opendocument.text,.ods=application/vnd.oasis.opendocument.spreadsheet,.odp=application/vnd.oasis.opendocument.presentation,.rtf=application/rtf,.epub=application/epub+zip,.png=image/png,.jpg=image/jpeg,.jpeg=image/jpeg,.gif=image/gif,.webp=image/webp',
);
export const REPO_TEXT_MIME: Record<string, string> = {
  ...TEXT_MIME,
  '.rst': 'text/plain',
  '.adoc': 'text/plain',
};
export const MIME_ALIASES = pairs(
  'text/x-markdown=text/markdown,application/md=text/markdown,application/markdown=text/markdown,image/jpg=image/jpeg',
);
const EXT_BY_MIME: Record<string, string> = {};
for (const e of '.pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.odt,.ods,.odp,.rtf,.epub,.png,.jpg,.gif,.webp,.txt,.html,.csv,.md,.json,.xml,.yaml'.split(
  ',',
)) {
  const m = BIN_MIME[e] ?? REPO_TEXT_MIME[e];
  if (m) EXT_BY_MIME[m] = e.slice(1);
}

export const extDot = (n: string) => {
  const i = n.lastIndexOf('.');
  return i < 0 ? '' : n.slice(i).toLowerCase();
};
export const extName = (n: string) => extDot(n).slice(1);
export const declaredMime = (ct: string | null | undefined) => {
  const m = ct?.split(';')[0]?.trim().toLowerCase();
  return m && m !== 'application/octet-stream' ? m : undefined;
};
export const mimeForExt = (ext: string) => BIN_MIME[ext] ?? REPO_TEXT_MIME[ext];
export const extForMime = (mime: string | undefined, dot = false) => {
  const e = mime ? EXT_BY_MIME[mime] : undefined;
  return e ? (dot ? `.${e}` : e) : undefined;
};
export const mimeOf = (name: string, declared?: string) => {
  const e = extDot(name);
  const byExt = BIN_MIME[e] ?? TEXT_MIME[e];
  if (byExt) return byExt;
  const m = declaredMime(declared);
  return extForMime(m) ? m : undefined;
};
export const textContentType = (v: string | null) => {
  const m = v?.split(';')[0]?.trim().toLowerCase() ?? '';
  return m.startsWith('text/') || /^application\/(json|xml)$|\+(json|xml)$/.test(m);
};
export const encodeSegments = (v: string) => v.split('/').map(enc).join('/');
export const titleWithExt = (n: string, ext: string) =>
  extName(n) === ext.toLowerCase() ? n : `${n}.${ext}`;

const MAX_BYTES = 10 * 1024 * 1024;
const FORBIDDEN_HDRS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'proxy-authorization',
]);
const HOP_HDRS = new Set([...FORBIDDEN_HDRS, 'proxy-authenticate', 'te', 'trailer', 'keep-alive']);

export type FetchOptions = ConnectorNetwork & {
  method?: 'GET' | 'POST' | 'PROPFIND';
  body?: string;
  headers?: Record<string, string>;
  authOrigin?: string;
  authFailure?: 'source' | 'item';
  signal?: AbortSignal;
};

export async function validateSourceUrl(raw: string, opts: ConnectorNetwork = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid source URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`source URL must use http or https: ${raw}`);
  if (url.username || url.password)
    throw new Error('source URL must not contain credentials; put them in credentials');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (
    opts.allowLoopback &&
    (opts.nodeEnv === 'development' || opts.nodeEnv === 'test') &&
    isLoopbackAddress(host)
  )
    return url;
  if (opts.trustedHosts?.includes(url.port ? `${url.hostname}:${url.port}` : url.hostname))
    return url;
  let addrs: string[];
  if (isIP(host)) addrs = [host];
  else {
    try {
      addrs = (await Bun.dns.lookup(host, { backend: 'system' })).map((e) => e.address);
    } catch {
      throw new Error(`cannot resolve source host: ${host}`);
    }
  }
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a, opts.nodeEnv === 'development')))
    throw new Error(`source host resolves to a private address: ${host}`);
  return url;
}

export async function validateSiteUrl(raw: string, net: ConnectorNetwork, label: string) {
  const site = new URL(await validateSourceUrl(raw, net));
  if (site.search || site.hash) throw new Error(`${label} must not contain a query or fragment`);
  return { site, base: `${site.origin}${trimSlash(site.pathname)}` };
}

export const redactUrls = (msg: string) =>
  msg.replace(/https?:\/\/[^\s"'<>]+/g, (raw) => {
    try {
      const u = new URL(raw);
      return `${u.origin}${u.pathname}`;
    } catch {
      return 'download URL';
    }
  });

export async function fetchChecked(raw: string, opts: FetchOptions): Promise<Response> {
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    if (FORBIDDEN_HDRS.has(k.toLowerCase())) throw new Error(`request header ${k} is not allowed`);
    if (/[\r\n]/.test(k) || /[\r\n]/.test(v))
      throw new Error('request headers must not contain CR/LF');
  }
  let cur = new URL(raw);
  const label = `${cur.origin}${cur.pathname}`;
  let tainted = false;
  const timeout = opts.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(20_000)])
    : AbortSignal.timeout(20_000);

  for (let hop = 0; hop <= 5; hop += 1) {
    await validateSourceUrl(cur.href, netOpts(opts));
    if (opts.authOrigin !== undefined && cur.origin !== opts.authOrigin) tainted = true;
    const sendAuth = opts.authOrigin !== undefined && !tainted && cur.origin === opts.authOrigin;
    const method = sendAuth ? (opts.method ?? 'GET') : 'GET';
    const bodyAbort = new AbortController();
    const res = await fetch(cur.href, {
      method,
      redirect: 'manual',
      signal: AbortSignal.any([timeout, bodyAbort.signal]),
      ...(sendAuth && method !== 'GET' ? { body: opts.body ?? '' } : {}),
      headers: { 'user-agent': 'agentport-source/1.0', ...(sendAuth ? opts.headers : {}) },
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      await res.body?.cancel();
      if (!loc) throw new Error(`redirect without location from ${label}`);
      cur = new URL(loc, cur);
      continue;
    }
    if (!res.ok) {
      let body = '';
      let unavailable = false;
      if (res.status === 403) {
        const stop = setTimeout(() => bodyAbort.abort(), 2_000);
        try {
          body = await readCapped(res, 'error response');
        } catch (err) {
          if (opts.signal?.aborted) throw opts.signal.reason ?? err;
          unavailable = true;
        } finally {
          clearTimeout(stop);
        }
      } else await res.body?.cancel();
      const ra = res.headers.get('retry-after');
      const rl = res.headers.get('x-ratelimit-remaining') === '0' || ra !== null;
      const limited =
        res.status === 403 && (rl || /secondary rate limit|abuse detection/i.test(body));
      const msg = `HTTP ${res.status} from ${cur.origin}${cur.pathname}${limited && ra ? ` (retry after ${ra}s)` : ''}`;
      if (
        (res.status === 401 || (res.status === 403 && !limited && !unavailable)) &&
        opts.authFailure !== 'item'
      )
        throw new SourceAuthError(msg);
      throw new Error(msg);
    }
    return res;
  }
  throw new Error(`too many redirects from ${label}`);
}

export const readCapped = (r: Response, l: string) => readCappedText(r, MAX_BYTES, l);
export const readBytesCapped = (r: Response, l: string) => readCappedBytes(r, MAX_BYTES, l);
const fetchText = async (u: string, o: FetchOptions, l: string) =>
  readCapped(await fetchChecked(u, o), l);
const fetchBytes = async (u: string, o: FetchOptions, l: string) =>
  readBytesCapped(await fetchChecked(u, o), l);
export function parseJsonRaw(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}
const fetchJson = async <T>(
  u: string,
  parse: (r: unknown) => T,
  o: FetchOptions,
  l: string,
): Promise<T> => parse(parseJsonRaw(await fetchText(u, o, l), l));

export const postJson = (
  url: string,
  body: unknown,
  net: ConnectorNetwork,
  signal: AbortSignal | undefined,
  label: string,
) =>
  fetchJson(
    url,
    (r) => asObj(r, label),
    {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json; charset=utf-8' },
      authOrigin: new URL(url).origin,
      ...net,
      ...signalOpt(signal),
    },
    label,
  );

export async function fetchDownload(
  config: SourceConfig,
  url: string,
  rawHeaders: Record<string, string>,
  signal: AbortSignal | undefined,
  label: string,
) {
  const headers: Record<string, string> = {};
  for (const [n, v] of Object.entries(rawHeaders)) {
    const k = n.trim().toLowerCase();
    if (k && !HOP_HDRS.has(k) && !/[\r\n]/.test(n) && !/[\r\n]/.test(v)) headers[k] = v;
  }
  try {
    const target = await validateSourceUrl(url, netOpts(config));
    const opts: FetchOptions = {
      headers,
      authOrigin: target.origin,
      authFailure: 'item',
      ...netOpts(config),
      ...signalOpt(signal),
    };
    const res = await fetchChecked(target.href, opts);
    return {
      bytes: await readBytesCapped(res, label),
      contentType: res.headers.get('content-type'),
    };
  } catch (err) {
    if (err instanceof SourceAuthError || isAbort(err, signal)) throw err;
    throw new Error(redactUrls(errorText(err)));
  }
}

export function createClient(
  base: string,
  headers: Record<string, string>,
  net: ConnectorNetwork,
  signal?: AbortSignal,
) {
  const origin = new URL(base).origin;
  const u = (p: string) => (p.startsWith('http') ? p : `${base}${p}`);
  const o = (x?: Partial<FetchOptions>): FetchOptions => ({
    headers,
    authOrigin: origin,
    ...net,
    ...signalOpt(signal),
    ...x,
  });
  return {
    raw: (p: string, x?: Partial<FetchOptions>) => fetchChecked(u(p), o(x)),
    text: (p: string, l: string, x?: Partial<FetchOptions>) => fetchText(u(p), o(x), l),
    bytes: (p: string, l: string, x?: Partial<FetchOptions>) => fetchBytes(u(p), o(x), l),
    json: <T>(p: string, fn: (r: unknown) => T, l: string, x?: Partial<FetchOptions>) =>
      fetchJson(u(p), fn, o(x), l),
    obj: (p: string, l: string, x?: Partial<FetchOptions>) =>
      fetchJson(u(p), (r) => asObj(r, l), o(x), l),
    arr: (p: string, l: string, x?: Partial<FetchOptions>) =>
      fetchJson(u(p), (r) => asArr(r, l), o(x), l),
  };
}

export function parseCursor(cursor: Record<string, unknown> | undefined, type?: string) {
  if (!cursor || !Object.keys(cursor).length) return undefined;
  if (cursor.version !== 1 || typeof cursor.initial !== 'boolean')
    throw new Error(
      type
        ? `invalid ${type} cursor; start from a cursor returned by readSource`
        : 'invalid cursor',
    );
  return { version: 1 as const, initial: cursor.initial };
}

export async function paginate<T, C extends string | number = string>(opts: {
  label: string;
  initial: C;
  cursorName?: string;
  maxPages?: number;
  page: (
    cursor: C,
    collected: readonly T[],
  ) => Promise<{ items: readonly T[]; next?: C; hasMore?: boolean }>;
}): Promise<T[]> {
  const [max, cname] = [opts.maxPages ?? 1000, opts.cursorName ?? 'cursor'];
  const items: T[] = [];
  const seen = new Set<C>(opts.initial === '' ? [] : [opts.initial]);
  let cur = opts.initial;
  for (let p = 0; p < max; p += 1) {
    const res = await opts.page(cur, items);
    items.push(...res.items);
    if (res.hasMore === false) return items;
    if (res.next === undefined || res.next === '') {
      if (res.hasMore === true) throw new Error(`${opts.label} set hasMore without a ${cname}`);
      return items;
    }
    if (seen.has(res.next)) throw new Error(`${opts.label} repeated ${cname} ${String(res.next)}`);
    seen.add(res.next);
    cur = res.next;
  }
  throw new SourceTruncatedError(`${opts.label} exceeded ${max} pages`);
}

export class SourceCollector {
  readonly items: SourceItem[] = [];
  readonly usedPaths = new Set<string>();
  complete = true;
  constructor(
    private readonly cid: string,
    private readonly rangeId?: string,
  ) {}

  uniquePath = (p: string, tok: string) => uniquePath(p, this.usedPaths, tok);
  path = (pre: string[], name: string, tok: string) =>
    this.uniquePath([...pre, name].join('/'), tok);

  private add(id: string, title: string, patch: Partial<SourceItem>): void {
    const sourceId = `${this.cid}:${id}`;
    if (!patch.failure && sourceId.length > 500) {
      this.failRaw(
        id,
        title,
        'invalid_response',
        '来源条目标识超过 500 字符，无法生成可移植的来源 ID',
      );
      return;
    }
    const base: SourceItem = {
      sourceId,
      sourceUrl: null,
      sourcePath: null,
      title,
      mimeType: 'application/octet-stream',
      revision: id,
      content: { markdown: '' },
      ...(this.rangeId ? { rangeId: this.rangeId } : {}),
      ...patch,
    };
    this.items.push(base);
  }

  md(
    id: string,
    title: string,
    p: string,
    body: string,
    opt: { url?: string; rev?: string; comp?: 'full' | 'summary'; mime?: string } = {},
  ) {
    this.add(id, title, {
      sourceUrl: opt.url || null,
      sourcePath: p || null,
      mimeType: opt.mime ?? 'text/markdown',
      content: { markdown: body },
      ...(opt.rev ? { revision: opt.rev } : {}),
      ...(opt.comp ? { completeness: opt.comp } : {}),
    });
  }
  bin(
    id: string,
    title: string,
    p: string,
    bytes: Uint8Array,
    mime: string,
    opt: { url?: string; rev?: string } = {},
  ) {
    this.add(id, title, {
      sourceUrl: opt.url || null,
      sourcePath: p || null,
      mimeType: mime,
      content: Buffer.from(bytes),
      ...(opt.rev ? { revision: opt.rev } : {}),
    });
  }
  failRaw(id: string, title: string, code: string, msg: string, retryable = false): void {
    this.complete = false;
    this.add(id, title, { failure: { code, message: msg.slice(0, 500), retryable } });
  }
  fail(id: string, title: string, err: unknown, retryable = true): void {
    if (err instanceof SourceItemError) {
      this.failRaw(id, title, err.code, errorText(err), err.retryable);
      return;
    }
    const trunc = err instanceof SourceTruncatedError;
    const code = trunc ? 'truncated' : retryable ? 'fetch_failed' : 'unsupported_type';
    this.failRaw(id, title, code, errorText(err), trunc ? false : retryable);
  }
  async guard<T>(
    id: string,
    title: string,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await fn();
    } catch (err) {
      rethrowAuth(err);
      if (isAbort(err, signal)) throw err;
      this.fail(id, title, err);
      return undefined;
    }
  }
  snapshot(
    prev: { version: 1; initial: boolean } | undefined,
    extra?: Record<string, unknown>,
    forceComplete?: boolean,
  ): SourceSnapshot {
    return {
      items: this.items,
      cursor: { version: 1, initial: prev === undefined, ...extra },
      complete: forceComplete ?? this.complete,
    };
  }
}

export type ReadCtx = {
  config: SourceConfig;
  cursor: Record<string, unknown> | undefined;
  signal: AbortSignal | undefined;
  col: SourceCollector;
};

export function renderMarkdownTable(
  rows: string[][],
  cellFn: (c: string) => string = (c) =>
    c
      .trim()
      .replace(/\s*\n\s*/g, ' ')
      .replace(/\|/g, '\\|'),
): string {
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  if (!width) return '';
  const line = (cs: string[]) => `| ${cs.join(' | ')} |`;
  const [first = [], ...rest] = rows;
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => cellFn(r[i] ?? ''));
  return [
    line(pad(first)),
    line(Array.from({ length: width }, () => '---')),
    ...rest.map((r) => line(pad(r))),
  ].join('\n');
}

export function createTurndown(removeTags: string[]): TurndownService {
  const s = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    strongDelimiter: '**',
  });
  s.remove(removeTags as Parameters<TurndownService['remove']>[0]);
  return s;
}
