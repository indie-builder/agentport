import { createConcurrencyLimit, readCappedBytes, readCappedText } from '@agentport/core';
import { assertServerEndpoint, isLoopbackAddress } from '@agentport/core/net-guard';
import { isRecord } from '@agentport/core/record';
import { errorText } from '@agentport/shared';
import TurndownService from 'turndown';

import type { Config } from '../config.js';

export type ConnectorNetwork = {
  trustedHosts?: readonly string[];
  allowLoopback?: boolean;
  nodeEnv?: Config['NODE_ENV'];
};
const _SOURCE_TYPES = [
  'rss',
  'gitlab',
  'github',
  'feishu',
  'notion',
  'confluence',
  'yuque',
  'dingtalk',
  'ima',
  'seafile',
  'nextcloud',
  'wecom_drive',
] as const;
export type SourceType = (typeof _SOURCE_TYPES)[number];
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
export type SourceSnapshot = { items: SourceItem[]; cursor: Record<string, unknown>; complete: boolean };
export type FetchOptions = ConnectorNetwork & {
  method?: 'GET' | 'POST' | 'PROPFIND';
  body?: string;
  headers?: Record<string, string>;
  authOrigin?: string;
  authFailure?: 'source' | 'item';
  signal?: AbortSignal;
};
export type ReadCtx = { config: SourceConfig; signal: AbortSignal | undefined; col: SourceCollector };

export class KnowledgeCancelled extends Error {
  constructor() {
    super('cancelled');
  }
}
export class SourceAuthError extends Error {
  override name = 'SourceAuthError';
}
export class SourceTruncatedError extends Error {
  override name = 'SourceTruncatedError';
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

export const enc = encodeURIComponent;
export const trimSlash = (v: string) => v.replace(/\/+$/, '');
export const normMd = (s: string) => s.replace(/\n{3,}/g, '\n\n').trim();
export const basicAuth = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`, 'utf8').toString('base64')}`;
export const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
export const itemErr = (msg: string, code: string, retryable = false) => new SourceItemError(msg, code, retryable);
export const rethrowAuth = (err: unknown) => {
  if (err instanceof SourceAuthError) throw err;
};
export const isAbort = (err: unknown, s?: AbortSignal) =>
  s?.aborted === true || (err instanceof Error && err.name === 'AbortError');
export const signalOpt = (signal?: AbortSignal): { signal?: AbortSignal } => (signal ? { signal } : {});
export const netOpts = (c: {
  allowLoopback?: boolean | undefined;
  trustedHosts?: readonly string[] | undefined;
  nodeEnv?: Config['NODE_ENV'] | undefined;
}): ConnectorNetwork => ({
  ...(c.allowLoopback === true ? { allowLoopback: true } : {}),
  ...(c.trustedHosts?.length ? { trustedHosts: c.trustedHosts } : {}),
  ...(c.nodeEnv !== undefined ? { nodeEnv: c.nodeEnv } : {}),
});
export const once = () => {
  const s = new Set<string>();
  return (k: string) => (s.has(k) ? false : (s.add(k), true));
};
export const qs = (params: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') p.set(k, String(v));
  return p.toString();
};
export function uniquePath(path: string, used: Set<string>, token: string): string {
  const d = path.lastIndexOf('.');
  const out = used.has(path) ? (d > 0 ? `${path.slice(0, d)} [${token}]${path.slice(d)}` : `${path} [${token}]`) : path;
  used.add(out);
  return out;
}
export const isSafeSegment = (s: string, rejectEncoded = false) =>
  s !== '' && s !== '.' && s !== '..' && !/[/\\\0]/.test(s) && (!rejectEncoded || !/%2f|%5c/i.test(s));
export const assertCanonicalSegments = (segs: readonly string[], msg: string) => {
  for (const s of segs) if (!isSafeSegment(s, true)) throw new Error(msg);
};
export const sanitizeSegment = (value: string, fallback: string) => {
  const s = value
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim()
    .replace(/^\.+/, '');
  return s.slice(0, 120).trim() || fallback;
};
export function wrapMd(t: string, code: boolean, bold: boolean, italic: boolean, strike: boolean) {
  let r = code ? `\`${t}\`` : t;
  if (bold) r = `**${r}**`;
  if (italic) r = `*${r}*`;
  return strike ? `~~${r}~~` : r;
}

export const rec = (v: unknown) => (isRecord(v) ? v : undefined);
export const badSchema = (l: string): never => {
  throw new Error(`${l} response does not match the expected schema`);
};
export const asObj = (v: unknown, l: string) => (isRecord(v) ? v : badSchema(l));
export const asArr = (v: unknown, l: string) => (Array.isArray(v) ? v : badSchema(l));
export const str = (v: unknown) => (typeof v === 'string' ? v : '');
export const optStr = (v: unknown) => (typeof v === 'string' ? v : undefined);
export const reqStr = (v: unknown, l: string) => (typeof v === 'string' ? v : badSchema(l));
export const optNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
export const reqNum = (v: unknown, l: string) => (typeof v === 'number' && Number.isFinite(v) ? v : badSchema(l));
export const optBool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
export const reqBool = (v: unknown, l: string) => (typeof v === 'boolean' ? v : badSchema(l));
export const idStr = (v: unknown) =>
  typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
export const reqId = (v: unknown, l: string) => idStr(v) || badSchema(l);
export const reqVal = (v: unknown, msg: string) => {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t) throw new Error(msg);
  return t;
};
export const oneOf = <T extends string>(v: unknown, vals: readonly T[], msg: string): T => {
  if (typeof v === 'string' && (vals as readonly string[]).includes(v)) return v as T;
  throw new Error(msg);
};
export const strRec = (v: unknown) =>
  isRecord(v)
    ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'))
    : {};
export const strArr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
export function reqObj<const R extends string>(raw: unknown, l: string, req: readonly R[]) {
  const o = asObj(raw, l);
  for (const k of req) reqStr(o[k], l);
  return o as Record<string, unknown> & Record<R, string>;
}
export function assertApiCode(
  code: number,
  msg: string | undefined,
  l: string,
  vendor: string,
  auth: ReadonlySet<number>,
  redact = false,
) {
  if (code === 0) return;
  const raw = `${vendor} ${l} error: code=${code}${msg !== undefined ? ` msg=${msg}` : ''}`;
  const text = redact ? redactUrls(raw) : raw;
  throw auth.has(code) ? new SourceAuthError(text) : new Error(text);
}

const pairs = (raw: string): Record<string, string> =>
  Object.fromEntries(raw.split(',').map((p) => p.split('=') as [string, string]));
const TEXT_MIME = pairs(
  '.md=text/markdown,.markdown=text/markdown,.mdx=text/markdown,.txt=text/plain,.html=text/html,.htm=text/html,.csv=text/csv,.json=application/json,.xml=application/xml,.yaml=application/yaml,.yml=application/yaml',
);
export const BIN_MIME = pairs(
  '.pdf=application/pdf,.doc=application/msword,.docx=application/vnd.openxmlformats-officedocument.wordprocessingml.document,.ppt=application/vnd.ms-powerpoint,.pptx=application/vnd.openxmlformats-officedocument.presentationml.presentation,.xls=application/vnd.ms-excel,.xlsx=application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.odt=application/vnd.oasis.opendocument.text,.ods=application/vnd.oasis.opendocument.spreadsheet,.odp=application/vnd.oasis.opendocument.presentation,.rtf=application/rtf,.epub=application/epub+zip,.png=image/png,.jpg=image/jpeg,.jpeg=image/jpeg,.gif=image/gif,.webp=image/webp',
);
export const REPO_TEXT_MIME: Record<string, string> = { ...TEXT_MIME, '.rst': 'text/plain', '.adoc': 'text/plain' };
const EXT_BY_MIME: Record<string, string> = {
  ...Object.fromEntries(
    '.pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.odt,.ods,.odp,.rtf,.epub,.png,.jpg,.gif,.webp,.txt,.html,.csv,.md,.json,.xml,.yaml'
      .split(',')
      .flatMap((e) => {
        const m = BIN_MIME[e] ?? REPO_TEXT_MIME[e];
        return m ? [[m, e.slice(1)]] : [];
      }),
  ),
  ...pairs('text/x-markdown=md,application/md=md,application/markdown=md,image/jpg=jpg'),
};

export const extDot = (n: string) => (n.lastIndexOf('.') < 0 ? '' : n.slice(n.lastIndexOf('.')).toLowerCase());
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
  const byExt = BIN_MIME[extDot(name)] ?? TEXT_MIME[extDot(name)];
  if (byExt) return byExt;
  const m = declaredMime(declared);
  return extForMime(m) ? m : undefined;
};
export const textContentType = (v: string | null) => {
  const m = v?.split(';')[0]?.trim().toLowerCase() ?? '';
  return m.startsWith('text/') || /^application\/(json|xml)$|\+(json|xml)$/.test(m);
};
export const encodeSegments = (v: string) => v.split('/').map(enc).join('/');
export const titleWithExt = (n: string, ext: string) => (extName(n) === ext.toLowerCase() ? n : `${n}.${ext}`);
export const ensureFileExt = (name: string, mime: string | undefined, fb = '') => {
  if (extDot(name)) return name;
  const e = extForMime(mime);
  return e ? `${name}.${e}` : fb ? `${name}${fb}` : name;
};
export const checkBytes = (bytes: Uint8Array, label: string, expected?: number) => {
  if (!bytes.length) throw itemErr(`${label} downloaded 0 bytes`, 'fetch_failed', true);
  if (expected !== undefined && bytes.length !== expected)
    throw itemErr(`${label} size mismatch: listed ${expected}, downloaded ${bytes.length}`, 'fetch_failed', true);
};

const MAX_BYTES = 10 * 1024 * 1024;
const FORBIDDEN_HDRS = new Set(
  'host,content-length,transfer-encoding,connection,upgrade,proxy-authorization'.split(','),
);
const HOP_HDRS = new Set([...FORBIDDEN_HDRS, ...'proxy-authenticate,te,trailer,keep-alive'.split(',')]);

export async function validateSourceUrl(raw: string, opts: ConnectorNetwork = {}): Promise<URL> {
  let url: URL | undefined;
  try {
    url = new URL(raw);
  } catch {}
  const hosts = [...(opts.trustedHosts ?? [])];
  const dev = opts.nodeEnv === 'development' || opts.nodeEnv === 'test';
  if (url && opts.allowLoopback && dev && isLoopbackAddress(url.hostname)) hosts.push(url.hostname);
  await assertServerEndpoint(raw, {
    nodeEnv: opts.nodeEnv ?? 'production',
    allowlist: hosts.join(','),
    allowDevLocal: false,
  });
  return url ?? new URL(raw);
}

export async function validateSiteUrl(raw: string, net: ConnectorNetwork, label: string) {
  const site = new URL(await validateSourceUrl(raw, net));
  if (site.search || site.hash) throw new Error(`${label} must not contain a query or fragment`);
  return { site, base: `${site.origin}${trimSlash(site.pathname)}` };
}

export function checkOriginCtx(link: string, base: URL, label: string, mkErr = (m: string) => new Error(m)): URL {
  const url = new URL(link, base);
  if (url.origin !== base.origin) throw mkErr(`${label} left the expected origin`);
  if (url.username || url.password) throw mkErr(`${label} contains credentials`);
  const pre = trimSlash(base.pathname);
  if (pre && url.pathname !== pre && !url.pathname.startsWith(`${pre}/`))
    throw mkErr(`${label} left the expected context path`);
  return url;
}

const redactUrls = (msg: string) =>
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
    if (/[\r\n]/.test(k) || /[\r\n]/.test(v)) throw new Error('request headers must not contain CR/LF');
  }
  let cur = new URL(raw);
  let tainted = false;
  const label = `${cur.origin}${cur.pathname}`;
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
      let [body, unavailable] = ['', false];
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
      const limited =
        res.status === 403 &&
        (res.headers.get('x-ratelimit-remaining') === '0' ||
          ra !== null ||
          /secondary rate limit|abuse detection/i.test(body));
      const msg = `HTTP ${res.status} from ${cur.origin}${cur.pathname}${limited && ra ? ` (retry after ${ra}s)` : ''}`;
      if ((res.status === 401 || (res.status === 403 && !limited && !unavailable)) && opts.authFailure !== 'item')
        throw new SourceAuthError(msg);
      throw new Error(msg);
    }
    return res;
  }
  throw new Error(`too many redirects from ${label}`);
}

export const readCapped = (r: Response, l: string) => readCappedText(r, MAX_BYTES, l);
export const readBytesCapped = (r: Response, l: string) => readCappedBytes(r, MAX_BYTES, l);
export const jsonRes = async (r: Response, l: string): Promise<unknown> => {
  try {
    return JSON.parse(await readCapped(r, l));
  } catch {
    throw new Error(`${l} returned invalid JSON`);
  }
};
const fetchJson = async <T>(u: string, parse: (r: unknown) => T, o: FetchOptions, l: string) =>
  parse(await jsonRes(await fetchChecked(u, o), l));

export const postJson = (
  url: string,
  body: unknown,
  net: ConnectorNetwork,
  signal: AbortSignal | undefined,
  label: string,
) => createClient(url, {}, net, signal).post(url, body, label);

export async function fetchDownload(
  config: SourceConfig,
  url: string,
  rawHeaders: Record<string, string>,
  signal: AbortSignal | undefined,
  label: string,
) {
  const headers = Object.fromEntries(
    Object.entries(rawHeaders).flatMap(([n, v]) => {
      const k = n.trim().toLowerCase();
      return k && !HOP_HDRS.has(k) && !/[\r\n]/.test(n) && !/[\r\n]/.test(v) ? [[k, v]] : [];
    }),
  );
  try {
    const net = netOpts(config);
    const target = await validateSourceUrl(url, net);
    const res = await fetchChecked(target.href, {
      headers,
      authOrigin: target.origin,
      authFailure: 'item',
      ...net,
      ...signalOpt(signal),
    });
    return { bytes: await readBytesCapped(res, label), contentType: res.headers.get('content-type') };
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
  const obj = (p: string, l: string, x?: Partial<FetchOptions>) => fetchJson(u(p), (r) => asObj(r, l), o(x), l);
  return {
    raw: (p: string, x?: Partial<FetchOptions>) => fetchChecked(u(p), o(x)),
    text: async (p: string, l: string, x?: Partial<FetchOptions>) => readCapped(await fetchChecked(u(p), o(x)), l),
    bytes: async (p: string, l: string, x?: Partial<FetchOptions>) =>
      readBytesCapped(await fetchChecked(u(p), o(x)), l),
    json: <T>(p: string, fn: (r: unknown) => T, l: string, x?: Partial<FetchOptions>) => fetchJson(u(p), fn, o(x), l),
    obj,
    arr: (p: string, l: string, x?: Partial<FetchOptions>) => fetchJson(u(p), (r) => asArr(r, l), o(x), l),
    post: (p: string, body: unknown, l: string, x?: Partial<FetchOptions>) =>
      obj(p, l, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { ...headers, 'content-type': 'application/json; charset=utf-8' },
        ...x,
      }),
  };
}

export async function authClient(
  rawUrl: string,
  headers: Record<string, string>,
  config: SourceConfig,
  signal?: AbortSignal,
) {
  const base = trimSlash(rawUrl);
  const net = netOpts(config);
  await validateSourceUrl(base, net);
  return { base, net, http: createClient(base, headers, net, signal) };
}

type Widen<C> = C extends string ? string : number;
export async function paginate<T, C extends string | number = string>(
  label: string,
  initial: C,
  page: (
    cursor: Widen<C>,
    count: number,
  ) => Promise<{ items: readonly T[]; next?: Widen<C> | undefined; hasMore?: boolean }>,
  opts?: { cursorName?: string; maxPages?: number; firstOnly?: boolean; rejectEmpty?: string },
): Promise<T[]> {
  let cur = initial as Widen<C>;
  const max = opts?.maxPages ?? 1000;
  const cname = opts?.cursorName ?? 'cursor';
  const items: T[] = [];
  const seen = new Set<Widen<C>>(cur === '' ? [] : [cur]);
  for (let p = 0; p < max; p += 1) {
    const res = await page(cur, items.length);
    const more = res.hasMore ?? (res.next !== undefined && res.next !== '');
    if (opts?.rejectEmpty && !res.items.length && more) throw new Error(opts.rejectEmpty);
    items.push(...res.items);
    if (opts?.firstOnly || !more) return items;
    if (res.next === undefined || res.next === '') throw new Error(`${label} set hasMore without a ${cname}`);
    if (seen.has(res.next)) throw new Error(`${label} repeated ${cname} ${String(res.next)}`);
    seen.add((cur = res.next));
  }
  throw new SourceTruncatedError(`${label} exceeded ${max} pages`);
}

type EmitOpt = {
  url?: string | undefined;
  rev?: string | undefined;
  comp?: 'full' | 'summary' | undefined;
  mime?: string | undefined;
};

const FETCH_CONCURRENCY = 8;
export async function mapConcurrent<T>(
  items: readonly T[],
  fn: (item: T) => Promise<void>,
  signal?: AbortSignal,
  concurrency = FETCH_CONCURRENCY,
): Promise<void> {
  if (!items.length) return;
  const limit = createConcurrencyLimit(concurrency);
  await Promise.all(
    items.map((item) =>
      limit(async () => {
        signal?.throwIfAborted();
        await fn(item);
      }),
    ),
  );
}

export class SourceCollector {
  readonly items: SourceItem[] = [];
  readonly usedPaths = new Set<string>();
  complete = true;
  constructor(
    private readonly cid: string,
    private readonly rangeId?: string,
    private readonly onEmit?: (item: SourceItem) => void,
  ) {}

  uniquePath = (p: string, tok: string) => uniquePath(p, this.usedPaths, tok);
  path = (pre: string[], name: string, tok: string) => this.uniquePath([...pre, name].join('/'), tok);

  private add(id: string, title: string, patch: Partial<SourceItem>): void {
    const sourceId = `${this.cid}:${id}`;
    if (!patch.failure && sourceId.length > 500)
      return this.failRaw(id, title, 'invalid_response', '来源条目标识超过 500 字符，无法生成可移植的来源 ID');
    const base = {
      sourceId,
      sourceUrl: null,
      sourcePath: null,
      title,
      mimeType: 'application/octet-stream',
      revision: id,
      content: { markdown: '' },
    };
    const item: SourceItem = { ...base, ...(this.rangeId ? { rangeId: this.rangeId } : {}), ...patch };
    if (this.onEmit) this.onEmit(item);
    else this.items.push(item);
  }
  private emit(id: string, title: string, p: string, content: SourceItem['content'], mimeType: string, opt: EmitOpt) {
    this.add(id, title, {
      sourceUrl: opt.url || null,
      sourcePath: p || null,
      mimeType,
      content,
      ...(opt.rev ? { revision: opt.rev } : {}),
      ...(opt.comp ? { completeness: opt.comp } : {}),
    });
  }
  md = (id: string, title: string, p: string, body: string, opt: EmitOpt = {}) =>
    this.emit(id, title, p, { markdown: body }, opt.mime ?? 'text/markdown', opt);
  bin = (id: string, title: string, p: string, bytes: Uint8Array, mime: string, opt: EmitOpt = {}) =>
    this.emit(id, title, p, Buffer.from(bytes), mime, opt);
  failRaw(id: string, title: string, code: string, msg: string, retryable = false): void {
    this.complete = false;
    this.add(id, title, { failure: { code, message: msg.slice(0, 500), retryable } });
  }
  unsupported = (id: string, title: string, label = 'file') =>
    this.failRaw(id, title, 'unsupported_type', `unsupported ${label} type ${extDot(title) || '(none)'}`);
  fail(id: string, title: string, err: unknown, retryable = true): void {
    if (err instanceof SourceItemError) return this.failRaw(id, title, err.code, errorText(err), err.retryable);
    const trunc = err instanceof SourceTruncatedError;
    this.failRaw(
      id,
      title,
      trunc ? 'truncated' : retryable ? 'fetch_failed' : 'unsupported_type',
      errorText(err),
      !trunc && retryable,
    );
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

export function renderMarkdownTable(
  rows: string[][],
  cellFn = (c: string) =>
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
  return [line(pad(first)), line(Array.from({ length: width }, () => '---')), ...rest.map((r) => line(pad(r)))].join(
    '\n',
  );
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
