import { DEFAULT_WEBHOOK_TOLERANCE_SECONDS, parseWebhookSignatureHeader } from '@agentport/shared';

export {
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  type ParsedWebhookSignature,
  parseWebhookSignatureHeader,
} from '@agentport/shared';
export type VerifyWebhookSignatureOptions = { toleranceSeconds?: number | undefined; nowSeconds?: number | undefined };

const enc = new TextEncoder();
const MAX_CACHED_KEYS = 256;
const keyCache = new Map<string, Promise<CryptoKey>>();
const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string) =>
  Uint8Array.from({ length: hex.length / 2 }, (_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

function getHmacKey(secret: string): Promise<CryptoKey> {
  const cached = keyCache.get(secret);
  if (cached) {
    keyCache.delete(secret);
    keyCache.set(secret, cached);
    return cached;
  }
  const pending = crypto.subtle
    .importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    .catch((err) => {
      if (keyCache.get(secret) === pending) keyCache.delete(secret);
      throw err;
    });
  if (keyCache.size >= MAX_CACHED_KEYS) {
    const oldest = keyCache.keys().next().value;
    if (oldest !== undefined) keyCache.delete(oldest);
  }
  keyCache.set(secret, pending);
  return pending;
}

async function hmacBytes(secret: string, ts: number, rawBody: string): Promise<Uint8Array> {
  const key = await getHmacKey(secret);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}.${rawBody}`)));
}

export async function signWebhookPayload(secrets: readonly string[], ts: number, rawBody: string): Promise<string> {
  const valid = secrets.filter(Boolean);
  if (!valid.length) throw new Error('At least one non-empty webhook secret is required');
  const sigs = await Promise.all(valid.map(async (s) => `v1=${toHex(await hmacBytes(s, ts, rawBody))}`));
  return `t=${ts},${sigs.join(',')}`;
}

export async function verifyWebhookSignature(
  secrets: readonly string[],
  header: string | undefined,
  rawBody: string,
  options?: VerifyWebhookSignatureOptions,
): Promise<boolean> {
  const parsed = parseWebhookSignatureHeader(header);
  if (!parsed) return false;
  const now = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - parsed.timestamp) > (options?.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS)) return false;
  const actuals = parsed.signatures.map(fromHex);
  for (const secret of secrets) {
    if (!secret) continue;
    const expected = await hmacBytes(secret, parsed.timestamp, rawBody);
    if (actuals.some((actual) => constantTimeEqual(expected, actual))) return true;
  }
  return false;
}
