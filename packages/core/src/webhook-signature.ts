import { timingSafeEqual } from 'node:crypto';

import { DEFAULT_WEBHOOK_TOLERANCE_SECONDS, parseWebhookSignatureHeader } from '@agentport/shared';
import * as Bun from 'bun';

export { DEFAULT_WEBHOOK_TOLERANCE_SECONDS, parseWebhookSignatureHeader };

const hmacHex = (secret: string, ts: number, body: string) =>
  new Bun.CryptoHasher('sha256', secret).update(`${ts}.${body}`).digest('hex');

export function signWebhookPayload(secrets: readonly string[], timestampSec: number, rawBody: string): string {
  const sigs = secrets.filter(Boolean).map((s) => `v1=${hmacHex(s, timestampSec, rawBody)}`);
  if (sigs.length === 0) throw new Error('At least one non-empty webhook secret is required');
  return `t=${timestampSec},${sigs.join(',')}`;
}

export function verifyWebhookSignature(
  secrets: readonly string[],
  header: string | undefined,
  rawBody: string,
  options?: { toleranceSeconds?: number; nowSeconds?: number },
): boolean {
  const parsed = parseWebhookSignatureHeader(header);
  if (!parsed) return false;
  const now = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - parsed.timestamp) > (options?.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS)) return false;
  const actuals = parsed.signatures.map((s) => Buffer.from(s, 'utf8'));
  return secrets.some((secret) => {
    if (!secret) return false;
    const expected = Buffer.from(hmacHex(secret, parsed.timestamp, rawBody), 'utf8');
    return actuals.some((a) => a.length === expected.length && timingSafeEqual(expected, a));
  });
}
