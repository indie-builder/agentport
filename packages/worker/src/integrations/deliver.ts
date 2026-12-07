import { decryptSecrets, isAppError } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { type Database, repo } from '@agentport/db';

import { startIntervalTicker } from '../interval-ticker.js';

const [TICK_MS, BATCH_SIZE, MAX_ATTEMPTS, TIMEOUT_MS, MAX_BACKOFF_MS] = [1_000, 20, 5, 10_000, 300_000];
interface DeliveryDeps {
  db: Database;
  logger: Logger;
  secretKey: string;
  nodeEnv: string | undefined;
  allowlist: string;
}

const nextRetry = (attempts: number) =>
  attempts < MAX_ATTEMPTS ? new Date(Date.now() + Math.min(2 ** attempts * 1_000, MAX_BACKOFF_MS)) : null;

async function deliverOne(
  deps: DeliveryDeps,
  row: Awaited<ReturnType<typeof repo.security.claimWebhookDeliveries>>[number],
) {
  const fail = (err: string, retryAt: Date | null = null) =>
    repo.security.failWebhookDelivery(deps.db, row.id, row.attempts, err, retryAt);
  if (!row.enabled) {
    await fail('endpoint disabled');
    return;
  }
  if (row.url === null) {
    await fail('endpoint url missing');
    return;
  }
  try {
    await assertServerEndpoint(row.url, {
      nodeEnv: deps.nodeEnv,
      allowlist: deps.allowlist,
      allowDevLocal: false,
    });
  } catch (err) {
    const retryable = isAppError(err) && err.retryable;
    await fail(
      retryable ? 'endpoint url resolution failed' : 'endpoint url rejected',
      retryable ? nextRetry(row.attempts) : null,
    );
    return;
  }
  let secret = '';
  try {
    secret = (await decryptSecrets(row.secretEncrypted, deps.secretKey)).secret ?? '';
  } catch {}
  if (!secret) {
    await fail('secret unavailable');
    return;
  }

  const ts = Date.now();
  let error: string;
  try {
    const sig = new Bun.CryptoHasher('sha256', secret).update(`${ts}.${row.payload}`).digest('hex');
    const res = await fetch(row.url, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        'X-Agentport-Event': row.eventType,
        'X-Agentport-Delivery': row.id,
        'X-Agentport-Timestamp': String(ts),
        'X-Agentport-Signature': `sha256=${sig}`,
      },
      body: row.payload,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) {
      await repo.security.completeWebhookDelivery(deps.db, row.id, row.attempts);
      return;
    }
    error = `HTTP ${res.status}`;
  } catch (err) {
    error = err instanceof Error ? err.name : 'network error';
  }
  deps.logger.warn({ deliveryId: row.id, eventType: row.eventType, error }, 'webhook delivery failed');
  await fail(error, nextRetry(row.attempts));
}

export const startWebhookDeliveryReconciler = (deps: DeliveryDeps) =>
  startIntervalTicker(async () => {
    try {
      const rows = await repo.security.claimWebhookDeliveries(deps.db, BATCH_SIZE);
      await Promise.all(
        rows.map((row) =>
          deliverOne(deps, row).catch((err: unknown) =>
            deps.logger.warn({ err, deliveryId: row.id, eventType: row.eventType }, 'webhook delivery errored'),
          ),
        ),
      );
    } catch (err) {
      deps.logger.warn({ err }, 'webhook delivery tick failed');
    }
  }, TICK_MS);
