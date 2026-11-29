import { isIP } from 'node:net';
import { readCappedBytes, readCappedText } from '@agentport/core';
import { isLoopbackAddress, isPrivateAddress } from '@agentport/core/net-guard';
import { errorText } from '@agentport/shared';
import TurndownService from 'turndown';
import { z } from 'zod';
import type { Config } from '../config.js';
import { trimSlash } from './source-paths.js';

export type SourceFailure = {
  externalId: string;
  title: string;
  code: string;
  message: string;
  retryable: boolean;
};
export type SourceUrlOptions = {
  allowLoopback?: boolean;
  trustedHosts?: readonly string[];
  nodeEnv?: Config['NODE_ENV'];
};
export type FetchOptions = SourceUrlOptions & {
  method?: 'GET' | 'POST' | 'PROPFIND';
  body?: string;
  headers?: Record<string, string>;
  authOrigin?: string;
  authFailure?: 'source' | 'item';
  signal?: AbortSignal;
};
export type SourceConfig = {
  type:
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
  url: string;
  credentials: Record<string, string>;
  settings: Record<string, unknown>;
  trustedHosts?: readonly string[];
  allowLoopback?: boolean;
  nodeEnv?: Config['NODE_ENV'];
};
export type SourceItem = {
  externalId: string;
  title: string;
  path: string;
  sourceUrl: string;
  content: string;
  bytes?: Uint8Array;
  mimeType: string;
  revision?: string;
  deleted?: boolean;
  completeness?: 'full' | 'summary';
};
export type SourceSnapshot = {
  items: SourceItem[];
  failures?: SourceFailure[];
  cursor: Record<string, unknown>;
  complete: boolean;
};

export const optString = z.string().optional();
export const optBool = z.boolean().optional();

const TEXT_MIME_BY_EXTENSION: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.mdx': 'text/markdown',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
};
export const BINARY_MIME_BY_EXTENSION: Record<string, string> & {
  '.docx': string;
  '.xlsx': string;
} = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.rtf': 'application/rtf',
  '.epub': 'application/epub+zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
export const MIME_BY_EXTENSION: Record<string, string> = {
  ...TEXT_MIME_BY_EXTENSION,
  '.rst': 'text/plain',
  '.adoc': 'text/plain',
};
export const MIME_ALIASES: Record<string, string> = {
  'text/x-markdown': 'text/markdown',
  'application/md': 'text/markdown',
  'application/markdown': 'text/markdown',
  'image/jpg': 'image/jpeg',
};
const EXTENSION_BY_MIME: Record<string, string> = {};
for (const [ext, mime] of Object.entries({
  ...TEXT_MIME_BY_EXTENSION,
  ...BINARY_MIME_BY_EXTENSION,
})) {
  if (!['.markdown', '.mdx', '.htm', '.yml', '.jpeg'].includes(ext))
    EXTENSION_BY_MIME[mime] ??= ext.slice(1);
}

export const extensionWithDot = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
};
export const extensionName = (value: string) => extensionWithDot(value).slice(1);
export const declaredMime = (contentType: string | null | undefined) => {
  const mime = contentType?.split(';')[0]?.trim().toLowerCase();
  return mime && mime !== 'application/octet-stream' ? mime : undefined;
};
export const mimeForExtension = (ext: string) =>
  BINARY_MIME_BY_EXTENSION[ext] ?? MIME_BY_EXTENSION[ext];
export const extensionForMime = (mime: string | undefined, options?: { dot?: boolean }) => {
  const ext = mime ? EXTENSION_BY_MIME[mime] : undefined;
  return ext ? (options?.dot ? `.${ext}` : ext) : undefined;
};
export const mimeOf = (name: string, declared: string | undefined) => {
  const ext = extensionWithDot(name);
  const byExt = BINARY_MIME_BY_EXTENSION[ext] ?? TEXT_MIME_BY_EXTENSION[ext];
  if (byExt) return byExt;
  const mime = declaredMime(declared);
  return extensionForMime(mime) ? mime : undefined;
};
export const textContentType = (value: string | null) => {
  if (!value) return false;
  const mime = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml')
  );
};

export const sourceCursorSchema = z.object({ version: z.literal(1), initial: z.boolean() });
export const parseInitialCursor = (cursor: Record<string, unknown> | undefined) =>
  cursor === undefined || Object.keys(cursor).length === 0
    ? undefined
    : sourceCursorSchema.parse(cursor);
export function parseCursor<T>(
  type: string,
  schema: z.ZodType<T>,
  cursor: Record<string, unknown> | undefined,
): T | undefined {
  if (cursor === undefined || Object.keys(cursor).length === 0) return undefined;
  const parsed = schema.safeParse(cursor);
  if (!parsed.success)
    throw new Error(`invalid ${type} cursor; start from a cursor returned by readSource`);
  return parsed.data;
}
export const snapshotOf = (
  items: SourceItem[],
  failures: SourceFailure[],
  previous: ReturnType<typeof parseInitialCursor>,
): SourceSnapshot => ({
  items,
  ...(failures.length > 0 ? { failures } : {}),
  cursor: { version: 1, initial: previous === undefined },
  complete: failures.length === 0,
});

export const isAbort = (err: unknown, signal: AbortSignal | undefined) =>
  signal?.aborted === true || (err instanceof Error && err.name === 'AbortError');
export const textOf = (value: unknown) => (typeof value === 'string' ? value : '');
export const signalOption = (signal: AbortSignal | undefined): { signal?: AbortSignal } =>
  signal === undefined ? {} : { signal };
export const encodePathSegments = (value: string) =>
  value.split('/').map(encodeURIComponent).join('/');
export const titleWithExtension = (name: string, ext: string) =>
  extensionName(name) === ext.toLowerCase() ? name : `${name}.${ext}`;
export const isSafeSegment = (segment: string, rejectEncodedSlash = false) =>
  segment !== '' &&
  segment !== '.' &&
  segment !== '..' &&
  !segment.includes('/') &&
  !segment.includes('\\') &&
  !segment.includes('\0') &&
  (!rejectEncodedSlash || !/%2f|%5c/i.test(segment));
export function requireNonEmpty(value: string | undefined, message: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) throw new Error(message);
  return trimmed;
}

const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const ERROR_BODY_TIMEOUT_MS = 2_000;
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'proxy-authorization',
]);
const HOP_BY_HOP_HEADERS = new Set([
  ...FORBIDDEN_REQUEST_HEADERS,
  'proxy-authenticate',
  'te',
  'trailer',
  'keep-alive',
]);

export class SourceAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceAuthError';
  }
}
class SourceItemError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ItemError';
  }
}
export class SourceTruncatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceTruncatedError';
  }
}

export const rethrowAuth = (err: unknown): void => {
  if (err instanceof SourceAuthError) throw err;
};
export const errItem = (message: string, code: string, retryable = false) =>
  new SourceItemError(message, code, retryable);
export const failureOf = (
  externalId: string,
  title: string,
  err: unknown,
  retryable = true,
): SourceFailure => {
  if (err instanceof SourceItemError) {
    return {
      externalId,
      title,
      code: err.code,
      message: errorText(err).slice(0, 500),
      retryable: err.retryable,
    };
  }
  const truncated = err instanceof SourceTruncatedError;
  return {
    externalId,
    title,
    code: truncated ? 'truncated' : retryable ? 'fetch_failed' : 'unsupported_type',
    message: errorText(err).slice(0, 500),
    retryable: truncated ? false : retryable,
  };
};

export const sourceNetworkOptions = (config: {
  allowLoopback?: boolean | undefined;
  trustedHosts?: readonly string[] | undefined;
  nodeEnv?: Config['NODE_ENV'] | undefined;
}): Pick<SourceUrlOptions, 'allowLoopback' | 'trustedHosts' | 'nodeEnv'> => ({
  ...(config.allowLoopback === true ? { allowLoopback: true } : {}),
  ...(config.trustedHosts?.length ? { trustedHosts: config.trustedHosts } : {}),
  ...(config.nodeEnv === undefined ? {} : { nodeEnv: config.nodeEnv }),
});

export async function validateSourceUrl(raw: string, options: SourceUrlOptions = {}): Promise<URL> {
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
    options.allowLoopback &&
    (options.nodeEnv === 'development' || options.nodeEnv === 'test') &&
    isLoopbackAddress(host)
  )
    return url;
  if (options.trustedHosts?.includes(url.port ? `${url.hostname}:${url.port}` : url.hostname))
    return url;
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = (await Bun.dns.lookup(host, { backend: 'system' })).map((entry) => entry.address);
    } catch {
      throw new Error(`cannot resolve source host: ${host}`);
    }
  }
  if (
    addresses.length === 0 ||
    addresses.some((a) => isPrivateAddress(a, options.nodeEnv === 'development'))
  ) {
    throw new Error(`source host resolves to a private address: ${host}`);
  }
  return url;
}

export async function validateSiteUrl(raw: string, network: SourceUrlOptions, label: string) {
  const site = new URL(await validateSourceUrl(raw, network));
  if (site.search || site.hash)
    throw new Error(`${label} base URL must not contain a query or fragment`);
  return { site, base: `${site.origin}${trimSlash(site.pathname)}` };
}

function safeDownloadHeaders(raw: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    const key = name.trim().toLowerCase();
    if (!key || HOP_BY_HOP_HEADERS.has(key) || /[\r\n]/.test(name) || /[\r\n]/.test(value))
      continue;
    headers[key] = value;
  }
  return headers;
}

export const redactUrls = (message: string) =>
  message.replace(/https?:\/\/[^\s"'<>]+/g, (raw) => {
    try {
      const url = new URL(raw);
      return `${url.origin}${url.pathname}`;
    } catch {
      return 'download URL';
    }
  });

export async function fetchChecked(raw: string, options: FetchOptions): Promise<Response> {
  if (options.headers) {
    for (const [name, value] of Object.entries(options.headers)) {
      if (FORBIDDEN_REQUEST_HEADERS.has(name.toLowerCase()))
        throw new Error(`request header ${name} is not allowed`);
      if (/[\r\n]/.test(name) || /[\r\n]/.test(value))
        throw new Error('request headers must not contain CR/LF');
    }
  }
  let current = new URL(raw);
  const sourceLabel = `${current.origin}${current.pathname}`;
  let authTainted = false;
  const timeout = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(TIMEOUT_MS)])
    : AbortSignal.timeout(TIMEOUT_MS);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await validateSourceUrl(current.href, sourceNetworkOptions(options));
    if (options.authOrigin !== undefined && current.origin !== options.authOrigin)
      authTainted = true;
    const sendAuth =
      options.authOrigin !== undefined && !authTainted && current.origin === options.authOrigin;
    const method = sendAuth ? (options.method ?? 'GET') : 'GET';
    const bodyAbort = new AbortController();
    const response = await fetch(current.href, {
      method,
      redirect: 'manual',
      signal: AbortSignal.any([timeout, bodyAbort.signal]),
      ...(sendAuth && method !== 'GET' ? { body: options.body ?? '' } : {}),
      headers: { 'user-agent': 'agentport-source/1.0', ...(sendAuth ? options.headers : {}) },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error(`redirect without location from ${sourceLabel}`);
      current = new URL(location, current);
      continue;
    }
    if (!response.ok) {
      let body = '';
      let bodyUnavailable = false;
      if (response.status === 403) {
        const stop = setTimeout(() => bodyAbort.abort(), ERROR_BODY_TIMEOUT_MS);
        try {
          body = await readCapped(response, 'error response');
        } catch (error) {
          if (options.signal?.aborted) throw options.signal.reason ?? error;
          bodyUnavailable = true;
        } finally {
          clearTimeout(stop);
        }
      } else {
        await response.body?.cancel();
      }
      const retryAfter = response.headers.get('retry-after');
      // GitHub 限流与权限不足同为 403：只有限流信号存在时才算可重试的普通错误，次级限流只能靠 body 识别。
      const rateLimited =
        response.status === 403 &&
        (response.headers.get('x-ratelimit-remaining') === '0' ||
          retryAfter !== null ||
          /secondary rate limit|abuse detection/i.test(body));
      const message = `HTTP ${response.status} from ${current.origin}${current.pathname}${rateLimited && retryAfter ? ` (retry after ${retryAfter}s)` : ''}`;
      if (
        (response.status === 401 ||
          (response.status === 403 && !rateLimited && !bodyUnavailable)) &&
        options.authFailure !== 'item'
      ) {
        throw new SourceAuthError(message);
      }
      throw new Error(message);
    }
    return response;
  }
  throw new Error(`too many redirects from ${sourceLabel}`);
}

export const readCapped = (response: Response, label: string) =>
  readCappedText(response, MAX_RESPONSE_BYTES, label);
export const readBytesCapped = (response: Response, label: string) =>
  readCappedBytes(response, MAX_RESPONSE_BYTES, label);
export const fetchText = async (url: string, options: FetchOptions, label: string) =>
  readCapped(await fetchChecked(url, options), label);
export const fetchBytes = async (url: string, options: FetchOptions, label: string) =>
  readBytesCapped(await fetchChecked(url, options), label);

export function parseJsonResponse<T>(text: string, schema: z.ZodType<T>, label: string): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`${label} response does not match the expected schema`);
  return parsed.data;
}

export const fetchJson = async <T>(
  url: string,
  schema: z.ZodType<T>,
  options: FetchOptions,
  label: string,
): Promise<T> => parseJsonResponse(await fetchText(url, options, label), schema, label);

export async function fetchEnvelopeJson<
  Env extends { code: number; msg?: string | undefined; data?: unknown },
  T,
>(
  url: string,
  envelopeSchema: z.ZodType<Env>,
  dataSchema: z.ZodType<T>,
  options: FetchOptions,
  label: string,
  checkEnvelope: (envelope: Env) => void,
  onSchemaError?: () => Error,
): Promise<T> {
  const envelope = await fetchJson(url, envelopeSchema, options, label);
  checkEnvelope(envelope);
  const parsed = dataSchema.safeParse(envelope.data ?? {});
  if (!parsed.success)
    throw onSchemaError?.() ?? new Error(`${label} response does not match the expected schema`);
  return parsed.data;
}

export function createOriginClient(
  base: string,
  headers: Record<string, string>,
  network: SourceUrlOptions,
  signal: AbortSignal | undefined,
  defaultAuthFailure?: 'source' | 'item',
) {
  const origin = new URL(base).origin;
  const baseHref = base.replace(/\/+$/, '');
  const opts = (overrides?: Partial<FetchOptions>): FetchOptions => ({
    headers: overrides?.headers ? { ...headers, ...overrides.headers } : headers,
    authOrigin: origin,
    ...(defaultAuthFailure ? { authFailure: defaultAuthFailure } : {}),
    ...network,
    ...signalOption(signal),
    ...overrides,
  });
  return {
    base: baseHref,
    origin,
    opts,
    fetch: (path: string, overrides?: Partial<FetchOptions>) =>
      fetchChecked(path.startsWith('http') ? path : `${baseHref}${path}`, opts(overrides)),
    json: <T>(
      path: string,
      schema: z.ZodType<T>,
      label: string,
      overrides?: Partial<FetchOptions>,
    ) =>
      fetchJson(
        path.startsWith('http') ? path : `${baseHref}${path}`,
        schema,
        opts(overrides),
        label,
      ),
  };
}

export async function paginateCursor<T, C extends string | number = string>(options: {
  label: string;
  initialCursor: C;
  maxPages?: number;
  cursorName?: string;
  fetchPage: (
    cursor: C,
    context: { page: number; collected: readonly T[] },
  ) => Promise<{ items: readonly T[]; next?: C | undefined; hasMore?: boolean | undefined }>;
}): Promise<T[]> {
  const maxPages = options.maxPages ?? 1000;
  const cursorName = options.cursorName ?? 'cursor';
  const items: T[] = [];
  const seen = new Set<C>(options.initialCursor === '' ? [] : [options.initialCursor]);
  let cursor = options.initialCursor;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await options.fetchPage(cursor, { page, collected: items });
    items.push(...result.items);
    if (result.hasMore === false) return items;
    const next = result.next;
    if (next === undefined || next === '') {
      if (result.hasMore === true)
        throw new Error(`${options.label} set hasMore without a ${cursorName}`);
      return items;
    }
    if (seen.has(next)) throw new Error(`${options.label} repeated ${cursorName} ${String(next)}`);
    seen.add(next);
    cursor = next;
  }
  throw new SourceTruncatedError(`${options.label} exceeded ${maxPages} pages`);
}

export const paginateHasMore = <T>(options: {
  label: string;
  cursorName?: string;
  firstPageOnly?: boolean;
  allowEmptyWithMore?: boolean;
  emptyWithMoreError?: () => Error;
  fetchPage: (
    cursor: string,
    context: { page: number; collected: readonly T[] },
  ) => Promise<{ items: readonly T[]; hasMore: boolean; next?: string | undefined }>;
}) =>
  paginateCursor<T>({
    label: options.label,
    cursorName: options.cursorName ?? 'cursor',
    initialCursor: '',
    fetchPage: async (cursor, context) => {
      const page = await options.fetchPage(cursor, context);
      if (!options.allowEmptyWithMore && page.items.length === 0 && page.hasMore) {
        throw (
          options.emptyWithMoreError?.() ??
          new Error(`${options.label} returned an empty page while more pages remained`)
        );
      }
      if (options.firstPageOnly || !page.hasMore) return { items: page.items, hasMore: false };
      const next = page.next?.trim() ?? '';
      return { items: page.items, ...(next ? { next } : {}), hasMore: true };
    },
  });

export async function guardSourceItem<T>(
  failures: SourceFailure[],
  externalId: string,
  title: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
  retryable = true,
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    rethrowAuth(err);
    if (isAbort(err, signal)) throw err;
    failures.push(failureOf(externalId, title, err, retryable));
    return undefined;
  }
}

export async function fetchDownload(
  config: SourceConfig,
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  label: string,
): Promise<{ bytes: Buffer; contentType: string | null }> {
  try {
    const target = await validateSourceUrl(url, sourceNetworkOptions(config));
    const response = await fetchChecked(target.href, {
      headers: safeDownloadHeaders(headers),
      authOrigin: target.origin,
      authFailure: 'item',
      ...sourceNetworkOptions(config),
      ...signalOption(signal),
    });
    return {
      bytes: await readBytesCapped(response, label),
      contentType: response.headers.get('content-type'),
    };
  } catch (err) {
    if (err instanceof SourceAuthError || isAbort(err, signal)) throw err;
    throw new Error(redactUrls(errorText(err)));
  }
}

export async function downloadValidatedBinary(options: {
  url: string;
  fetchOptions: FetchOptions;
  label: string;
  emptyError?: Error;
  expectedSize?: number | undefined;
  sizeMismatchError?: (actual: number, expected: number) => Error;
  inspectResponse?: (response: Response) => Promise<void> | void;
}): Promise<{ bytes: Buffer; contentType: string | null; response: Response }> {
  const response = await fetchChecked(options.url, options.fetchOptions);
  const contentType = response.headers.get('content-type');
  const bytes = await readBytesCapped(response, options.label);
  await options.inspectResponse?.(response);
  if (options.emptyError && bytes.length === 0) throw options.emptyError;
  if (options.expectedSize !== undefined && bytes.length !== options.expectedSize) {
    throw (
      options.sizeMismatchError?.(bytes.length, options.expectedSize) ??
      new SourceItemError(
        `${options.label} downloaded ${bytes.length} bytes, expected ${options.expectedSize}`,
        'fetch_failed',
        true,
      )
    );
  }
  return { bytes, contentType, response };
}

export function renderMarkdownTable(
  rows: readonly (readonly string[])[],
  options?: { escapeCells?: boolean },
): string {
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (columns === 0) return '';
  const fmtCell = (v: string) =>
    options?.escapeCells ? v.replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|') : v;
  const fmtRow = (row: readonly string[]) =>
    `| ${Array.from({ length: columns }, (_, i) => fmtCell(row[i] ?? '')).join(' | ')} |`;
  return [
    fmtRow(rows[0] ?? []),
    fmtRow(Array.from({ length: columns }, () => '---')),
    ...rows.slice(1).map(fmtRow),
  ].join('\n');
}

export function wrapInlineStyle(
  text: string,
  style: {
    code?: boolean | undefined;
    bold?: boolean | undefined;
    italic?: boolean | undefined;
    strike?: boolean | undefined;
  },
): string {
  let result = text;
  if (style.code) result = `\`${result}\``;
  if (style.bold) result = `**${result}**`;
  if (style.italic) result = `*${result}*`;
  if (style.strike) result = `~~${result}~~`;
  return result;
}

export function createHtmlToMarkdown(): (input: string) => string {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    strongDelimiter: '**',
  });
  turndown.remove(['script', 'style', 'noscript', 'iframe', 'form']);
  return (input: string) =>
    turndown
      .turndown(input)
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
}
