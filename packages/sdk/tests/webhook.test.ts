import { describe, expect, it } from 'bun:test';

import {
  AgentportClient,
  parseWebhookSignatureHeader,
  signWebhookPayload,
  verifyWebhookSignature,
} from '../src/index.js';

const SECRET_A = 'whsec_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SECRET_B = 'whsec_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const BODY = JSON.stringify({ id: 'evt_1', type: 'run.completed', data: { runId: 'run_1' } });
const NOW = 1_700_000_000;

describe('webhook signing & verification', () => {
  it('signs and verifies a valid single-secret payload', async () => {
    const header = await signWebhookPayload([SECRET_A], NOW, BODY);
    expect(header).toMatch(/^t=1700000000,v1=[a-f0-9]{64}$/);
    expect(await verifyWebhookSignature([SECRET_A], header, BODY, { nowSeconds: NOW })).toBe(true);
    expect(await verifyWebhookSignature([SECRET_A], header, BODY, { nowSeconds: NOW + 300 })).toBe(true);
    expect(await verifyWebhookSignature([SECRET_A], header, BODY, { nowSeconds: NOW - 300 })).toBe(true);
  });

  it('supports multi-v1 key rotation in both signing and verification', async () => {
    const dualHeader = await signWebhookPayload([SECRET_B, SECRET_A], NOW, BODY);
    const parsed = parseWebhookSignatureHeader(dualHeader);
    expect(parsed?.timestamp).toBe(NOW);
    expect(parsed?.signatures).toHaveLength(2);

    expect(await verifyWebhookSignature([SECRET_A], dualHeader, BODY, { nowSeconds: NOW })).toBe(true);
    expect(await verifyWebhookSignature([SECRET_B], dualHeader, BODY, { nowSeconds: NOW })).toBe(true);

    const oldHeader = await signWebhookPayload([SECRET_A], NOW, BODY);
    expect(await verifyWebhookSignature([SECRET_B, SECRET_A], oldHeader, BODY, { nowSeconds: NOW })).toBe(true);
    expect(await verifyWebhookSignature([SECRET_B], oldHeader, BODY, { nowSeconds: NOW })).toBe(false);
  });

  it('rejects expired and future timestamps beyond tolerance', async () => {
    const header = await signWebhookPayload([SECRET_A], NOW, BODY);
    expect(await verifyWebhookSignature([SECRET_A], header, BODY, { nowSeconds: NOW + 301 })).toBe(false);
    expect(await verifyWebhookSignature([SECRET_A], header, BODY, { nowSeconds: NOW - 301 })).toBe(false);
    expect(await verifyWebhookSignature([SECRET_A], header, BODY, { nowSeconds: NOW + 11, toleranceSeconds: 10 })).toBe(
      false,
    );
    expect(await verifyWebhookSignature([SECRET_A], header, BODY, { nowSeconds: NOW + 10, toleranceSeconds: 10 })).toBe(
      true,
    );
  });

  it('rejects tampered payloads, wrong secrets, and missing or malformed headers', async () => {
    const header = await signWebhookPayload([SECRET_A], NOW, BODY);
    expect(await verifyWebhookSignature([SECRET_A], header, `${BODY} `, { nowSeconds: NOW })).toBe(false);
    expect(await verifyWebhookSignature([SECRET_B], header, BODY, { nowSeconds: NOW })).toBe(false);
    expect(await verifyWebhookSignature([], header, BODY, { nowSeconds: NOW })).toBe(false);
    expect(await verifyWebhookSignature([''], header, BODY, { nowSeconds: NOW })).toBe(false);

    for (const bad of [undefined, '', 'v1=abc', `t=${NOW}`, `t=abc,v1=${'a'.repeat(64)}`, `t=${NOW},v1=short`]) {
      expect(await verifyWebhookSignature([SECRET_A], bad, BODY, { nowSeconds: NOW })).toBe(false);
    }
  });

  it('throws when signing without any non-empty secret and exposes helpers on AgentportClient', async () => {
    for (const empty of [[], ['']] as const) {
      let failed = false;
      try {
        await signWebhookPayload(empty, NOW, BODY);
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
    }

    const client = new AgentportClient({ baseUrl: 'https://example.test', apiKey: 'atk_test_123456' });
    const sig = await client.webhooks.signPayload([SECRET_A], NOW, BODY);
    expect(await client.webhooks.verifySignature([SECRET_A], sig, BODY, { nowSeconds: NOW })).toBe(true);
    const upperHexSig = sig.replace(/v1=([a-f0-9]+)/, (_, hex: string) => `v1=${hex.toUpperCase()}`);
    expect(client.webhooks.parseSignatureHeader(upperHexSig)?.signatures[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(client.webhooks.parseSignatureHeader(sig.toUpperCase())).toBeNull();
  });
});
