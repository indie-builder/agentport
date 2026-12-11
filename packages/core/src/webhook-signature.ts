import { timingSafeEqual } from 'node:crypto';

import * as Bun from 'bun';

export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

const SIGNATURE_HEX_RE = /^[a-f0-9]{64}$/i;
const TIMESTAMP_RE = /^\d+$/;

const computeWebhookHmacHex = (secret: string, timestampSec: number, rawBody: string): string =>
  new Bun.CryptoHasher('sha256', secret).update(`${timestampSec}.${rawBody}`).digest('hex');

export function signWebhookPayload(secrets: readonly string[], timestampSec: number, rawBody: string): string {
  const sigs = secrets
    .filter((secret) => secret.length > 0)
    .map((secret) => `v1=${computeWebhookHmacHex(secret, timestampSec, rawBody)}`);
  if (sigs.length === 0) throw new Error('At least one non-empty webhook secret is required');
  return `t=${timestampSec},${sigs.join(',')}`;
}

export function parseWebhookSignatureHeader(
  header: string | undefined,
): { timestamp: number; signatures: string[] } | null {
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

export function verifyWebhookSignature(
  secrets: readonly string[],
  header: string | undefined,
  rawBody: string,
  options?: { toleranceSeconds?: number; nowSeconds?: number },
): boolean {
  const parsed = parseWebhookSignatureHeader(header);
  if (!parsed) return false;
  const toleranceSeconds = options?.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) return false;

  const signatureBuffers = parsed.signatures.map((sig) => Buffer.from(sig, 'utf8'));
  for (const secret of secrets) {
    if (!secret) continue;
    const expected = Buffer.from(computeWebhookHmacHex(secret, parsed.timestamp, rawBody), 'utf8');
    if (signatureBuffers.some((actual) => actual.length === expected.length && timingSafeEqual(expected, actual))) {
      return true;
    }
  }
  return false;
}
