export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
export type ParsedWebhookSignature = { timestamp: number; signatures: string[] };
export type AbortSignalLike = {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
};
declare const DOMException: new (message?: string, name?: string) => Error;
declare function setTimeout(cb: () => void, ms: number): unknown;
declare function clearTimeout(id: unknown): void;

export function parseWebhookSignatureHeader(header: string | undefined): ParsedWebhookSignature | null {
  if (!header) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
      timestamp = Number(value);
    } else if (key === 'v1' && /^[a-f0-9]{64}$/i.test(value)) signatures.push(value.toLowerCase());
  }
  return timestamp === null || signatures.length === 0 ? null : { timestamp, signatures };
}

export function parseRetryAfterMs(
  header: string | null | undefined,
  bounds?: { minMs?: number; maxMs?: number },
): number | undefined {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  const rawMs = /^\d+$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - Date.now();
  if (!Number.isFinite(rawMs)) return undefined;
  const clamped = Math.max(bounds?.minMs ?? 0, rawMs);
  return bounds?.maxMs !== undefined ? Math.min(clamped, bounds.maxMs) : clamped;
}

export async function sleepAborted(ms: number, signal?: AbortSignalLike): Promise<void> {
  const err = () => (signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
  if (signal?.aborted) throw err();
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(err());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function parseDispositionFilename(header: string | null | undefined): string | null {
  if (!header) return null;
  const utf8 = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header)?.[1]?.trim();
  if (utf8) {
    try {
      return decodeURIComponent(utf8);
    } catch {
      return utf8;
    }
  }
  return /filename\s*=\s*"([^"]+)"/i.exec(header)?.[1] ?? (/filename\s*=\s*([^;]+)/i.exec(header)?.[1]?.trim() || null);
}
