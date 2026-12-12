import { describe, expect, test } from 'bun:test';

import {
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  parseWebhookSignatureHeader,
  signWebhookPayload,
  verifyWebhookSignature,
} from '../src/webhook-signature.js';

describe('webhook signature', () => {
  test('signs and verifies payload with primary or rotated secret', () => {
    const now = 1_700_000_000;
    const body = JSON.stringify({ event: 'run.completed', runId: 'run_123' });
    const header = signWebhookPayload(['sec_old', 'sec_new'], now, body);

    const parsed = parseWebhookSignatureHeader(header);
    expect(parsed).not.toBeNull();
    expect(parsed?.timestamp).toBe(now);
    expect(parsed?.signatures).toHaveLength(2);

    expect(verifyWebhookSignature(['sec_old'], header, body, { nowSeconds: now + 10 })).toBe(true);
    expect(verifyWebhookSignature(['sec_new'], header, body, { nowSeconds: now + 10 })).toBe(true);
    expect(verifyWebhookSignature(['sec_other'], header, body, { nowSeconds: now + 10 })).toBe(false);
  });

  test('rejects tampered body, expired timestamp, malformed header, or empty secrets', () => {
    const now = 1_700_000_000;
    const body = '{"ok":true}';
    const header = signWebhookPayload(['sec_1'], now, body);

    expect(() => signWebhookPayload([''], now, body)).toThrow();
    expect(verifyWebhookSignature(['sec_1'], header, '{"ok":false}', { nowSeconds: now })).toBe(false);
    expect(
      verifyWebhookSignature(['sec_1'], header, body, {
        nowSeconds: now + DEFAULT_WEBHOOK_TOLERANCE_SECONDS + 1,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(['sec_1'], header, body, {
        nowSeconds: now - 11,
        toleranceSeconds: 10,
      }),
    ).toBe(false);
    expect(verifyWebhookSignature(['sec_1'], undefined, body, { nowSeconds: now })).toBe(false);
    expect(verifyWebhookSignature(['sec_1'], 't=bad,v1=00', body, { nowSeconds: now })).toBe(false);
  });
});
