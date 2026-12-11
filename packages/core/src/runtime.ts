import { join } from 'node:path';

import {
  type PublicRunQuestion,
  RUN_STREAM_MAXLEN,
  type RunErrorKind,
  type RunStep,
  STREAM_TTL_SECONDS,
} from '@agentport/shared';
import * as Bun from 'bun';

import { isRecord } from './record.js';

export const sha256Hex = (data: Uint8Array | string): string =>
  new Bun.CryptoHasher('sha256').update(data).digest('hex');

export const hashMcpToken = (token: string): string => new Bun.CryptoHasher('sha256').update(token).digest('base64url');

export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
          )
        : v;
  return JSON.stringify(norm(JSON.parse(JSON.stringify(value) ?? 'null')));
}

const zhSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
export function segmentForSearch(text: string): string {
  const words: string[] = [];
  for (const s of zhSegmenter.segment(text)) if (s.isWordLike) words.push(s.segment);
  return words.join(' ');
}

export function installProcessGuards(logger: { error: (obj: unknown, msg?: string) => void }): void {
  let exiting = false;
  const fatal = (kind: string, err: unknown): void => {
    logger.error({ err, kind }, 'fatal process error, exiting');
    if (exiting) return;
    exiting = true;
    setTimeout(() => process.exit(1), 100).unref();
  };
  process.on('unhandledRejection', (reason) => fatal('unhandledRejection', reason));
  process.on('uncaughtException', (err) => fatal('uncaughtException', err));
}

export async function appendStreamEvent(
  redis: {
    send(command: string, args: string[]): Promise<unknown>;
    expire(key: string, seconds: number): Promise<unknown>;
  },
  key: string,
  event: unknown,
  opts?: { refreshTtl?: boolean; maxLen?: number },
): Promise<void> {
  const maxLen = opts?.maxLen ?? RUN_STREAM_MAXLEN;
  const xadd = redis.send('XADD', [key, 'MAXLEN', '~', String(maxLen), '*', 'payload', JSON.stringify(event)]);
  if (opts?.refreshTtl === false) {
    await xadd;
    return;
  }
  await Promise.all([xadd, redis.expire(key, STREAM_TTL_SECONDS)]);
}

export const ANTHROPIC_DEFAULT_BASE_URL = 'https://api.anthropic.com';
export const envProviderDestination = (baseUrl?: string) => ({
  id: 'env' as const,
  baseUrl: baseUrl || ANTHROPIC_DEFAULT_BASE_URL,
});
export const providerRouteDestination = (provider: { id: string; baseUrl: string }): string =>
  `provider:${provider.id}:${sha256Hex(provider.baseUrl).slice(0, 16)}`;
export const providerRouteMatches = (destination: string, provider: { id: string; baseUrl: string }): boolean =>
  destination === providerRouteDestination(provider);

export class DbError {
  readonly _tag = 'DbError';
  constructor(
    readonly message: string,
    readonly cause?: unknown,
  ) {}
}

export class RunFailure {
  readonly _tag = 'RunFailure';
  constructor(
    readonly reason: RunErrorKind,
    readonly message: string,
    readonly cause?: unknown,
  ) {}
}

export const isRetryableFailure = (failure: RunFailure): boolean => failure.reason === 'infra';

export interface ConcurrencyLimit {
  <T>(fn: () => Promise<T>): Promise<T>;
  readonly pendingCount: number;
}

export function createConcurrencyLimit(concurrency: number): ConcurrencyLimit {
  if (!(Number.isInteger(concurrency) || concurrency === Number.POSITIVE_INFINITY) || concurrency < 1) {
    throw new RangeError(`Expected concurrency to be >= 1, got ${concurrency}`);
  }
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active -= 1;
    const start = queue.shift();
    if (start) {
      active += 1;
      start();
    }
  };
  const run = <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const start = () => {
        Promise.resolve()
          .then(fn)
          .then(
            (value) => {
              next();
              resolve(value);
            },
            (err) => {
              next();
              reject(err);
            },
          );
      };
      if (active < concurrency) {
        active += 1;
        start();
      } else {
        queue.push(start);
      }
    });
  return Object.defineProperty(run, 'pendingCount', {
    get: () => queue.length,
    enumerable: true,
  }) as ConcurrencyLimit;
}

export const reviewAnchorMissingMessage = (anchor: 'from' | 'through'): string =>
  anchor === 'from' ? '审核起点消息不在会话中' : '审核终点消息不在会话中';

export function selectReviewWindow<T extends { id: string; role: string; text: string }>(
  messages: T[],
  anchors: { fromMessageId?: string | undefined; throughMessageId?: string | undefined },
):
  | { kind: 'ok'; from: number; through: number; messages: T[] }
  | { kind: 'missing'; anchor: 'from' | 'through'; messageId: string } {
  let from = 0;
  let through = messages.length;
  if (anchors.fromMessageId !== undefined) {
    const idx = messages.findIndex((m) => m.id === anchors.fromMessageId);
    if (idx < 0) return { kind: 'missing', anchor: 'from', messageId: anchors.fromMessageId };
    from = idx;
  }
  if (anchors.throughMessageId !== undefined) {
    const idx = messages.findIndex((m) => m.id === anchors.throughMessageId);
    if (idx < 0) return { kind: 'missing', anchor: 'through', messageId: anchors.throughMessageId };
    through = idx + 1;
  }
  return {
    kind: 'ok',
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
  const exceeded = (): never => {
    if (options.onExceeded) return options.onExceeded();
    throw new Error(`${label} response exceeds ${limit} bytes`);
  };
  if (options.checkContentLength !== false && options.truncate !== true) {
    if (Number(response.headers.get('content-length') ?? '0') > limit) {
      await response.body?.cancel();
      return exceeded();
    }
  }
  if (!response.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    if (total + chunk.byteLength > limit) {
      if (options.truncate === true) {
        if (limit - total > 0) chunks.push(chunk.subarray(0, limit - total));
        options.onTruncated?.();
        break;
      }
      return exceeded();
    }
    total += chunk.byteLength;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readCappedText(
  response: Pick<Response, 'headers' | 'body'>,
  limit: number,
  label: string,
  options: CapOptions = {},
): Promise<string> {
  return UTF8_DECODER.decode(await readCappedBytes(response, limit, label, options));
}

const SECRETS_IV_LEN = 12;
const SECRETS_TAG_LEN = 16;
const SECRETS_KEY_CACHE_MAX = 16;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const SECRETS_INFO = UTF8_ENCODER.encode('agentport:secrets:v1');
const secretsKeyCache = new Map<string, Promise<CryptoKey>>();

function deriveSecretsKey(keyB64url: string): Promise<CryptoKey> {
  const hit = secretsKeyCache.get(keyB64url);
  if (hit !== undefined) {
    secretsKeyCache.delete(keyB64url);
    secretsKeyCache.set(keyB64url, hit);
    return hit;
  }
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
    if (secretsKeyCache.get(keyB64url) === pending) secretsKeyCache.delete(keyB64url);
    throw err;
  });
  if (secretsKeyCache.size >= SECRETS_KEY_CACHE_MAX) {
    const oldest = secretsKeyCache.keys().next().value;
    if (oldest !== undefined) secretsKeyCache.delete(oldest);
  }
  secretsKeyCache.set(keyB64url, pending);
  return pending;
}

export async function encryptSecrets(obj: Record<string, string>, keyB64url: string): Promise<string> {
  const key = await deriveSecretsKey(keyB64url);
  const iv = crypto.getRandomValues(new Uint8Array(SECRETS_IV_LEN));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, UTF8_ENCODER.encode(JSON.stringify(obj))),
  );
  const split = encrypted.length - SECRETS_TAG_LEN;
  const out = new Uint8Array(SECRETS_IV_LEN + encrypted.length);
  out.set(iv, 0);
  out.set(encrypted.subarray(split), SECRETS_IV_LEN);
  out.set(encrypted.subarray(0, split), SECRETS_IV_LEN + SECRETS_TAG_LEN);
  return Buffer.from(out).toString('base64url');
}

export async function decryptSecrets(payload: string, keyB64url: string): Promise<Record<string, string>> {
  const buf = Buffer.from(payload, 'base64url');
  if (buf.length <= SECRETS_IV_LEN + SECRETS_TAG_LEN) throw new Error('secrets payload too short');
  const key = await deriveSecretsKey(keyB64url);
  const ciphertext = buf.subarray(SECRETS_IV_LEN + SECRETS_TAG_LEN);
  const data = new Uint8Array(ciphertext.length + SECRETS_TAG_LEN);
  data.set(ciphertext, 0);
  data.set(buf.subarray(SECRETS_IV_LEN, SECRETS_IV_LEN + SECRETS_TAG_LEN), ciphertext.length);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: buf.subarray(0, SECRETS_IV_LEN), tagLength: 128 },
    key,
    data,
  );
  const parsed: unknown = JSON.parse(UTF8_DECODER.decode(plain));
  if (!isRecord(parsed)) throw new Error('secrets payload is not an object');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string') throw new Error(`secret ${k} is not a string`);
    out[k] = v;
  }
  return out;
}

export const sdkSessionsRoot = (workspacesDir: string, slug: string): string =>
  join(workspacesDir, slug, 'sdk-sessions');
export const sessionSandboxesRoot = (workspacesDir: string, slug: string): string =>
  join(workspacesDir, slug, 'session-sandboxes');
export const sdkSessionDir = (workspacesDir: string, slug: string, conversationId: string): string =>
  join(sdkSessionsRoot(workspacesDir, slug), conversationId);
export const sessionSandboxDir = (workspacesDir: string, slug: string, conversationId: string): string =>
  join(sessionSandboxesRoot(workspacesDir, slug), conversationId);

export function messageText(content: unknown): string | null {
  if (Array.isArray(content)) {
    const parts = (content as unknown[]).flatMap((p) =>
      isRecord(p) && p.type === 'text' && typeof p.text === 'string' ? [p.text] : [],
    );
    return parts.length > 0 ? parts.join('\n') : null;
  }
  return isRecord(content) && typeof content.text === 'string' ? content.text : null;
}

export function mergeToolSteps(steps: RunStep[]): RunStep[] {
  const merged: RunStep[] = [];
  const byId = new Map<string, Extract<RunStep, { kind: 'tool' }>>();
  for (const step of steps) {
    if (step.kind !== 'tool' || step.toolUseId === null) {
      merged.push(step);
      continue;
    }
    const existing = byId.get(step.toolUseId);
    if (!existing) {
      const copy = { ...step };
      byId.set(step.toolUseId, copy);
      merged.push(copy);
    } else {
      if (step.result !== undefined) existing.result = step.result;
      if (step.content !== null && step.content !== undefined) existing.content = step.content;
      if (step.question !== undefined) existing.question = step.question;
    }
  }
  return merged;
}

export function toStep(message: { id?: string; role: string; content: unknown; createdAt: Date }): RunStep | null {
  const content = isRecord(message.content) ? message.content : null;
  const at = message.createdAt.toISOString();
  const text = messageText(message.content);
  const messageId = message.id === undefined ? {} : { messageId: message.id };
  if (message.role === 'user' && text !== null) return { kind: 'user', at, text, ...messageId };
  if (message.role === 'assistant' && content?.type === 'text' && text !== null) {
    return { kind: 'assistant', at, text, ...messageId };
  }
  if (message.role === 'tool' && (content?.type === 'tool_use' || content?.type === 'tool_result')) {
    const question = isRecord(content.question) ? (content.question as PublicRunQuestion) : undefined;
    const isUse = content.type === 'tool_use';
    return {
      kind: 'tool',
      at,
      name: typeof content.name === 'string' ? content.name : null,
      toolUseId:
        typeof (isUse ? content.id : content.toolUseId) === 'string'
          ? ((isUse ? content.id : content.toolUseId) as string)
          : null,
      content: isUse ? content.input : null,
      ...(isUse ? {} : { result: content.content }),
      parentToolUseId: typeof content.parentToolUseId === 'string' ? content.parentToolUseId : null,
      ...(question === undefined ? {} : { question }),
    };
  }
  return null;
}
