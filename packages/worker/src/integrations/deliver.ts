import { appendStreamEvent, decryptSecrets, isAppError, readCappedText, signWebhookPayload } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { type Database, repo } from '@agentport/db';
import {
  type LiveWebhookEvent,
  parseRetryAfterMs,
  WEBHOOK_LIVE_STREAM_MAXLEN,
  WEBHOOK_SIGNATURE_HEADER,
  webhookLiveStreamKey,
} from '@agentport/shared';
import { RedisClient } from 'bun';

import { startIntervalTicker } from '../interval-ticker.js';

const [TICK_MS, BATCH_SIZE, TIMEOUT_MS, MAX_BODY, AUTO_DISABLE] = [1_000, 20, 10_000, 1024, 20];
const RETRY_DELAYS_SECONDS = [10, 60, 300, 1800, 7200, 21600] as const;
const RETRY_AFTER_BOUNDS = { minMs: 1_000, maxMs: 21_600_000 };
const GONE_DISABLE_REASON = '目标端点返回 HTTP 410 Gone，已自动停用';

type DeliveryDeps = {
  db: Database;
  logger: Logger;
  secretKey: string;
  nodeEnv: string | undefined;
  allowlist: string;
  redisUrl?: string;
};

function nextRetry(attempts: number, retryAfterHeader: string | null = null): Date | null {
  const baseSec = RETRY_DELAYS_SECONDS[attempts - 1];
  if (baseSec === undefined) return null;
  const ms = parseRetryAfterMs(retryAfterHeader, RETRY_AFTER_BOUNDS);
  if (ms !== undefined) return new Date(Date.now() + ms);
  return new Date(Date.now() + Math.round(baseSec * 1000 * (1 + (Math.random() * 2 - 1) * 0.15)));
}

async function deliverOne(
  d: DeliveryDeps,
  row: Awaited<ReturnType<typeof repo.security.claimWebhookDeliveries>>[number],
  getLivePublisher: () => RedisClient | undefined,
) {
  const fail = async (
    err: string,
    retryAt: Date | null = null,
    meta?: {
      httpStatus?: number | null;
      latencyMs?: number | null;
      responseBody?: string | null;
      forceDisableReason?: string;
      countAsFailure?: boolean;
    },
  ) => {
    const res = await repo.security.failWebhookDelivery(d.db, row.id, row.attempts, err, retryAt, {
      ...meta,
      autoDisableThreshold: AUTO_DISABLE,
    });
    if (!res.autoDisabled || !res.ownerBusinessId) return;
    const name = res.endpointName ?? row.endpointName;
    await repo.notifications
      .createNotification(d.db, {
        businessId: res.ownerBusinessId,
        kind: 'ops_alert',
        title: `Webhook 端点「${name}」已自动停用`,
        body: meta?.forceDisableReason
          ? `投递给「${name}」时收到 HTTP 410 Gone，端点已自动停用，请检查配置后重新启用。`
          : `Webhook 端点「${name}」因连续投递失败已自动停用，请检查目标地址与日志后重新启用。`,
        link: '/integrations?tab=webhooks',
        sourceId: `webhook-disabled:${res.endpointId ?? row.endpointId}:${row.id}`,
      })
      .catch((e: unknown) =>
        d.logger.warn({ err: e, endpointId: row.endpointId }, 'webhook auto-disable notification failed'),
      );
  };
  if (!row.enabled) return fail('endpoint disabled', null, { countAsFailure: false });
  if (row.url === null) return fail('endpoint url missing');
  try {
    await assertServerEndpoint(row.url, { nodeEnv: d.nodeEnv, allowlist: d.allowlist, allowDevLocal: false });
  } catch (err) {
    const retryable = isAppError(err) && err.retryable;
    return fail(
      retryable ? 'endpoint url resolution failed' : 'endpoint url rejected',
      retryable ? nextRetry(row.attempts) : null,
    );
  }
  const decryptOne = async (enc: string, msg: string) => {
    try {
      return (await decryptSecrets(enc, d.secretKey)).secret;
    } catch (err) {
      d.logger.warn({ err, deliveryId: row.id }, msg);
      return undefined;
    }
  };
  const primary = await decryptOne(row.secretEncrypted, 'webhook secret decrypt failed');
  if (!primary) return fail('secret unavailable');
  const secrets = [primary];
  if (
    row.previousSecretEncrypted &&
    row.previousSecretExpiresAt &&
    row.previousSecretExpiresAt.getTime() > Date.now()
  ) {
    const prev = await decryptOne(row.previousSecretEncrypted, 'previous webhook secret decrypt failed');
    if (prev) secrets.push(prev);
  }

  const tsSec = Math.floor(Date.now() / 1000);
  const pub = row.attempts === 1 ? getLivePublisher() : undefined;
  if (pub) {
    const ev: LiveWebhookEvent = {
      eventId: row.eventId || row.id,
      endpointId: row.endpointId,
      eventType: row.eventType,
      payload: row.payload,
      timestamp: tsSec,
    };
    await appendStreamEvent(pub, webhookLiveStreamKey(row.ownerBusinessId), ev, {
      maxLen: WEBHOOK_LIVE_STREAM_MAXLEN,
    }).catch((err: unknown) =>
      d.logger.warn({ err, deliveryId: row.id, eventType: row.eventType }, 'webhook live publish failed'),
    );
  }

  const startedAt = performance.now();
  let [error, retryAt, httpStatus, latencyMs, responseBody]: [
    string,
    Date | null,
    number | null,
    number | null,
    string | null,
  ] = ['', null, null, null, null];
  let forceDisableReason: string | undefined;
  try {
    const res = await fetch(row.url, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Agentport-Webhooks/1.0',
        'X-Agentport-Event': row.eventType,
        'X-Agentport-Delivery': row.id,
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(secrets, tsSec, row.payload),
      },
      body: row.payload,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    [latencyMs, httpStatus] = [Math.round(performance.now() - startedAt), res.status];
    const raw = await readCappedText(res, MAX_BODY * 4, 'webhook', { truncate: true }).catch(() => '');
    responseBody = raw ? raw.slice(0, MAX_BODY) : null;
    if (res.ok) {
      await repo.security.completeWebhookDelivery(d.db, row.id, row.attempts, { httpStatus, latencyMs, responseBody });
      return;
    }
    error = `HTTP ${res.status}`;
    if (res.status === 410) forceDisableReason = GONE_DISABLE_REASON;
    else if (res.status >= 500 || res.status === 408 || res.status === 429)
      retryAt = nextRetry(row.attempts, res.headers.get('retry-after'));
  } catch (err) {
    latencyMs = Math.round(performance.now() - startedAt);
    error = err instanceof Error ? err.name : 'network error';
    retryAt = nextRetry(row.attempts);
  }
  d.logger.warn({ deliveryId: row.id, eventType: row.eventType, httpStatus, error }, 'webhook delivery failed');
  await fail(error, retryAt, {
    httpStatus,
    latencyMs,
    responseBody,
    ...(forceDisableReason ? { forceDisableReason } : {}),
  });
}

export const startWebhookDeliveryReconciler = (d: DeliveryDeps) => {
  let livePub: RedisClient | undefined;
  const getLivePublisher = () => {
    if (!d.redisUrl) return undefined;
    if (!livePub) {
      livePub = new RedisClient(d.redisUrl);
      livePub.onclose = (err) => {
        if (err) d.logger.warn({ err }, 'webhook live redis error');
      };
    }
    return livePub;
  };
  const stopTicker = startIntervalTicker(async () => {
    try {
      const rows = await repo.security.claimWebhookDeliveries(d.db, BATCH_SIZE);
      await Promise.all(
        rows.map((r) =>
          deliverOne(d, r, getLivePublisher).catch((err: unknown) =>
            d.logger.warn({ err, deliveryId: r.id, eventType: r.eventType }, 'webhook delivery errored'),
          ),
        ),
      );
    } catch (err) {
      d.logger.warn({ err }, 'webhook delivery tick failed');
    }
  }, TICK_MS);

  return async () => {
    await stopTicker();
    if (!livePub) return;
    livePub.onclose = () => undefined;
    livePub.close();
    livePub = undefined;
  };
};
