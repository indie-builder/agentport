import { KnowledgeModelError, KnowledgeParseError } from '@agentport/core';
import { errorText } from '@agentport/shared';

const RETRYABLE_MODEL = new Set(['timeout', 'rate_limit', 'unavailable']);
const RETRYABLE_PARSE = new Set([
  'parser_unavailable',
  'upstream_http',
  'upstream_failure',
  'aborted',
]);
const MODEL_RETRY_ATTEMPTS = 3;
const MODEL_RETRY_BASE_DELAY_MS = 1_000;

export function isRetryableKnowledgeError(err: unknown): boolean {
  if (err instanceof KnowledgeModelError) return RETRYABLE_MODEL.has(err.kind);
  if (err instanceof KnowledgeParseError) return RETRYABLE_PARSE.has(err.code);
  return false;
}

export function describeKnowledgeError(err: unknown): string {
  const kind =
    err instanceof KnowledgeModelError
      ? `${err.kind}: `
      : err instanceof KnowledgeParseError
        ? `parse_${err.code}: `
        : '';
  return `${kind}${errorText(err)}`.slice(0, 500);
}

export class KnowledgeCancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

export class KnowledgeProfileMismatch extends Error {}

export class SourceSnapshotStale extends Error {}

export function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new KnowledgeCancelled();
}

async function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) {
    await Bun.sleep(ms);
    return;
  }
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      Bun.sleep(ms),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function withModelRetry<T>(
  call: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (err) {
      if (attempt + 1 >= MODEL_RETRY_ATTEMPTS || !isRetryableKnowledgeError(err)) throw err;
      await delay(MODEL_RETRY_BASE_DELAY_MS * 2 ** attempt + Math.random() * 100, signal);
    }
  }
}
