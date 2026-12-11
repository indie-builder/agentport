export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

const SIGNATURE_HEX_RE = /^[a-f0-9]{64}$/i;
const TIMESTAMP_RE = /^\d+$/;
const encoder = new TextEncoder();

export interface ParsedWebhookSignature {
  timestamp: number;
  signatures: string[];
}

export interface VerifyWebhookSignatureOptions {
  toleranceSeconds?: number | undefined;
  nowSeconds?: number | undefined;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

async function computeWebhookHmacBytes(secret: string, timestampSec: number, rawBody: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestampSec}.${rawBody}`));
  return new Uint8Array(sig);
}

/**
 * Parses an `Agentport-Signature` header (`t=<sec>,v1=<hex>,...`).
 */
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
      if (!TIMESTAMP_RE.test(value)) return null;
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) return null;
      timestamp = parsed;
    } else if (key === 'v1' && SIGNATURE_HEX_RE.test(value)) {
      signatures.push(value.toLowerCase());
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

/**
 * Signs a webhook payload with one or more non-empty secrets (`t=<sec>,v1=<hex>,...`).
 */
export async function signWebhookPayload(
  secrets: readonly string[],
  timestampSec: number,
  rawBody: string,
): Promise<string> {
  const validSecrets = secrets.filter((secret) => secret.length > 0);
  if (validSecrets.length === 0) {
    throw new Error('At least one non-empty webhook secret is required');
  }
  const sigs = await Promise.all(
    validSecrets.map(
      async (secret) => `v1=${bytesToHex(await computeWebhookHmacBytes(secret, timestampSec, rawBody))}`,
    ),
  );
  return `t=${timestampSec},${sigs.join(',')}`;
}

/**
 * Verifies an `Agentport-Signature` header using constant-time byte comparison and replay window enforcement.
 */
export async function verifyWebhookSignature(
  secrets: readonly string[],
  header: string | undefined,
  rawBody: string,
  options?: VerifyWebhookSignatureOptions,
): Promise<boolean> {
  const parsed = parseWebhookSignatureHeader(header);
  if (!parsed) return false;

  const toleranceSeconds = options?.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) return false;

  const actualBuffers = parsed.signatures.map(hexToBytes);
  for (const secret of secrets) {
    if (!secret) continue;
    const expected = await computeWebhookHmacBytes(secret, parsed.timestamp, rawBody);
    if (actualBuffers.some((actual) => constantTimeEqual(expected, actual))) {
      return true;
    }
  }
  return false;
}
