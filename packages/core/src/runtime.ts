import { join } from 'node:path';

import * as S from '@agentport/shared';
import * as Bun from 'bun';
import { LRUCache } from 'lru-cache';

export { LRUCache };

import { isRecord } from './record.js';

export const sha256Hex = (data: Uint8Array | string) => new Bun.CryptoHasher('sha256').update(data).digest('hex');
export const hashMcpToken = (token: string) => new Bun.CryptoHasher('sha256').update(token).digest('base64url');
export function canonicalJson(value: unknown): string {
  const serialize = (input: unknown, key = ''): string | undefined => {
    let v = input;
    if (v !== null && typeof v === 'object' && 'toJSON' in v && typeof v.toJSON === 'function')
      v = (v as { toJSON: (k: string) => unknown }).toJSON(key);
    if (v === null) return 'null';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
    if (typeof v === 'string') return JSON.stringify(v);
    if (typeof v !== 'object') return undefined;
    if (v instanceof Number || v instanceof String || v instanceof Boolean) return JSON.stringify(v);
    if (Array.isArray(v)) {
      const items = v.map((item, idx) => serialize(item, String(idx)) ?? 'null');
      return `[${items.join(',')}]`;
    }
    const entries: string[] = [];
    const rec = v as Record<string, unknown>;
    for (const k of Object.keys(rec).sort()) {
      const rendered = serialize(rec[k], k);
      if (rendered !== undefined) entries.push(`${JSON.stringify(k)}:${rendered}`);
    }
    return `{${entries.join(',')}}`;
  };
  return serialize(value) ?? 'null';
}
const zhSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
export const segmentForSearch = (text: string) =>
  [...zhSegmenter.segment(text)]
    .filter((s) => s.isWordLike)
    .map((s) => s.segment)
    .join(' ');

export function installProcessGuards(logger: { error: (obj: unknown, msg?: string) => void }): void {
  let exiting = false;
  for (const kind of ['unhandledRejection', 'uncaughtException'] as const) {
    process.on(kind, (err) => {
      logger.error({ err, kind }, 'fatal process error, exiting');
      if (!exiting) {
        exiting = true;
        setTimeout(() => process.exit(1), 100).unref();
      }
    });
  }
}
export async function appendStreamEvent(
  redis: {
    send(command: string, args: string[]): Promise<unknown>;
    expire(key: string, seconds: number): Promise<unknown>;
  },
  key: string,
  event: unknown,
  opts?: { refreshTtl?: boolean; maxLen?: number; serialized?: string },
): Promise<void> {
  const payload = opts?.serialized ?? JSON.stringify(event);
  const args = [key, 'MAXLEN', '~', String(opts?.maxLen ?? S.RUN_STREAM_MAXLEN), '*', 'payload', payload];
  const xadd = redis.send('XADD', args);
  await (opts?.refreshTtl === false ? xadd : Promise.all([xadd, redis.expire(key, S.STREAM_TTL_SECONDS)]));
}

export const ANTHROPIC_DEFAULT_BASE_URL = 'https://api.anthropic.com';
export const envProviderDestination = (baseUrl?: string) => ({
  id: 'env' as const,
  baseUrl: baseUrl || ANTHROPIC_DEFAULT_BASE_URL,
});
export const providerRouteDestination = (p: { id: string; baseUrl: string }) =>
  `provider:${p.id}:${sha256Hex(p.baseUrl).slice(0, 16)}`;
export const providerRouteMatches = (destination: string, p: { id: string; baseUrl: string }) =>
  destination === providerRouteDestination(p);

export class DbError extends Error {
  readonly _tag = 'DbError';
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'DbError';
  }
}
export class RunFailure extends Error {
  readonly _tag = 'RunFailure';
  constructor(
    readonly reason: S.RunErrorKind,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'RunFailure';
  }
}
export const isRetryableFailure = (failure: RunFailure) => failure.reason === 'infra';

export function createConcurrencyLimit(concurrency: number): {
  <T>(fn: () => Promise<T>): Promise<T>;
  readonly pendingCount: number;
} {
  if (!(Number.isInteger(concurrency) || concurrency === Number.POSITIVE_INFINITY) || concurrency < 1) {
    throw new RangeError(`Expected concurrency to be >= 1, got ${concurrency}`);
  }
  let active = 0;
  const queue: Array<() => void> = [];
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active < concurrency) active += 1;
    else await new Promise<void>((r) => queue.push(r));
    try {
      return await fn();
    } finally {
      const wake = queue.shift();
      if (wake) wake();
      else active -= 1;
    }
  };
  return Object.defineProperty(run, 'pendingCount', { get: () => queue.length, enumerable: true }) as {
    <T>(fn: () => Promise<T>): Promise<T>;
    readonly pendingCount: number;
  };
}

export const reviewAnchorMissingMessage = (anchor: 'from' | 'through') =>
  anchor === 'from' ? '审核起点消息不在会话中' : '审核终点消息不在会话中';
export function selectReviewWindow<T extends { id: string; role: string; text: string }>(
  messages: T[],
  anchors: { fromMessageId?: string | undefined; throughMessageId?: string | undefined },
) {
  const idx = (id: string | undefined, fallback: number) =>
    id === undefined ? fallback : messages.findIndex((m) => m.id === id);
  const [from, tIdx] = [idx(anchors.fromMessageId, 0), idx(anchors.throughMessageId, messages.length - 1)];
  if (from < 0 && anchors.fromMessageId !== undefined)
    return { kind: 'missing' as const, anchor: 'from' as const, messageId: anchors.fromMessageId };
  if (tIdx < 0 && anchors.throughMessageId !== undefined)
    return { kind: 'missing' as const, anchor: 'through' as const, messageId: anchors.throughMessageId };
  const through = tIdx + 1;
  return {
    kind: 'ok' as const,
    from,
    through,
    messages: messages
      .slice(from, through)
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text !== ''),
  };
}

type CapOptions = {
  onExceeded?: () => never;
  checkContentLength?: boolean;
  truncate?: boolean;
  onTruncated?: () => void;
};
export async function readCappedBytes(
  response: Pick<Response, 'headers' | 'body'>,
  limit: number,
  label: string,
  options: CapOptions = {},
): Promise<Buffer> {
  function exceeded(): never {
    if (options.onExceeded) return options.onExceeded();
    throw new Error(`${label} response exceeds ${limit} bytes`);
  }
  if (
    options.checkContentLength !== false &&
    options.truncate !== true &&
    Number(response.headers.get('content-length') ?? '0') > limit
  ) {
    await response.body?.cancel();
    exceeded();
  }
  if (!response.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    if (total + chunk.byteLength > limit) {
      if (options.truncate !== true) exceeded();
      if (limit - total > 0) chunks.push(chunk.subarray(0, limit - total));
      options.onTruncated?.();
      break;
    }
    total += chunk.byteLength;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export const readCappedText = async (
  response: Pick<Response, 'headers' | 'body'>,
  limit: number,
  label: string,
  options: CapOptions = {},
) => UTF8_DECODER.decode(await readCappedBytes(response, limit, label, options));

const [IV_LEN, TAG_LEN] = [12, 16];
const [UTF8_ENCODER, UTF8_DECODER] = [new TextEncoder(), new TextDecoder()];
const SECRETS_INFO = UTF8_ENCODER.encode('agentport:secrets:v1');
const secretsKeyCache = new LRUCache<string, Promise<CryptoKey>>({ max: 16 });
function deriveSecretsKey(keyB64url: string): Promise<CryptoKey> {
  const hit = secretsKeyCache.get(keyB64url);
  if (hit) return hit;
  const pending = (async () => {
    const base = await crypto.subtle.importKey('raw', UTF8_ENCODER.encode(keyB64url), 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: SECRETS_INFO },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  })().catch((err) => {
    if (secretsKeyCache.peek(keyB64url) === pending) secretsKeyCache.delete(keyB64url);
    throw err;
  });
  secretsKeyCache.set(keyB64url, pending);
  return pending;
}
export async function encryptSecrets(obj: Record<string, string>, keyB64url: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const enc = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, tagLength: 128 },
      await deriveSecretsKey(keyB64url),
      UTF8_ENCODER.encode(JSON.stringify(obj)),
    ),
  );
  const split = enc.length - TAG_LEN;
  return Buffer.concat([iv, enc.subarray(split), enc.subarray(0, split)]).toString('base64url');
}
export async function decryptSecrets(payload: string, keyB64url: string): Promise<Record<string, string>> {
  const buf = Buffer.from(payload, 'base64url');
  if (buf.length <= IV_LEN + TAG_LEN) throw new Error('secrets payload too short');
  const data = Buffer.concat([buf.subarray(IV_LEN + TAG_LEN), buf.subarray(IV_LEN, IV_LEN + TAG_LEN)]);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: buf.subarray(0, IV_LEN), tagLength: 128 },
    await deriveSecretsKey(keyB64url),
    data,
  );
  const parsed: unknown = JSON.parse(UTF8_DECODER.decode(plain));
  if (!isRecord(parsed)) throw new Error('secrets payload is not an object');
  return Object.fromEntries(
    Object.entries(parsed).map(([k, v]) => {
      if (typeof v !== 'string') throw new Error(`secret ${k} is not a string`);
      return [k, v];
    }),
  );
}

export const sdkSessionsRoot = (d: string, slug: string) => join(d, slug, 'sdk-sessions');
export const sessionSandboxesRoot = (d: string, slug: string) => join(d, slug, 'session-sandboxes');
export const sdkSessionDir = (d: string, slug: string, id: string) => join(d, slug, 'sdk-sessions', id);
export const sessionSandboxDir = (d: string, slug: string, id: string) => join(d, slug, 'session-sandboxes', id);

export function messageText(content: unknown): string | null {
  if (Array.isArray(content)) {
    const parts = (content as unknown[]).flatMap((p) =>
      isRecord(p) && p.type === 'text' && typeof p.text === 'string' ? [p.text] : [],
    );
    return parts.length ? parts.join('\n') : null;
  }
  return isRecord(content) && typeof content.text === 'string' ? content.text : null;
}
export function mergeToolSteps(steps: S.RunStep[]): S.RunStep[] {
  const merged: S.RunStep[] = [];
  const byId = new Map<string, Extract<S.RunStep, { kind: 'tool' }>>();
  for (const step of steps) {
    if (step.kind !== 'tool' || step.toolUseId === null) {
      merged.push(step);
      continue;
    }
    const cur = byId.get(step.toolUseId);
    if (!cur) {
      const copy = { ...step };
      byId.set(step.toolUseId, copy);
      merged.push(copy);
    } else {
      if (step.result !== undefined) cur.result = step.result;
      if (step.content != null) cur.content = step.content;
      if (step.question !== undefined) cur.question = step.question;
    }
  }
  return merged;
}
export function toStep(message: { id?: string; role: string; content: unknown; createdAt: Date }): S.RunStep | null {
  const content = isRecord(message.content) ? message.content : null;
  const [at, text] = [message.createdAt.toISOString(), messageText(message.content)];
  const messageId = message.id === undefined ? {} : { messageId: message.id };
  if (message.role === 'user' && text !== null) return { kind: 'user', at, text, ...messageId };
  if (message.role === 'assistant' && content?.type === 'text' && text !== null)
    return { kind: 'assistant', at, text, ...messageId };
  if (message.role === 'tool' && (content?.type === 'tool_use' || content?.type === 'tool_result')) {
    const isUse = content.type === 'tool_use';
    const rawId = isUse ? content.id : content.toolUseId;
    return {
      kind: 'tool',
      at,
      name: typeof content.name === 'string' ? content.name : null,
      toolUseId: typeof rawId === 'string' ? rawId : null,
      content: isUse ? content.input : null,
      ...(isUse ? {} : { result: content.content }),
      parentToolUseId: typeof content.parentToolUseId === 'string' ? content.parentToolUseId : null,
      ...(isRecord(content.question) ? { question: content.question as S.PublicRunQuestion } : {}),
    };
  }
  return null;
}
