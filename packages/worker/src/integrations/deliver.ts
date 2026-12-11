import { decryptSecrets, isAppError, signWebhookPayload } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { type Database, repo } from '@agentport/db';
import { type LiveWebhookEvent, WEBHOOK_SIGNATURE_HEADER } from '@agentport/shared';
import { RedisClient } from 'bun';

import { startIntervalTicker } from '../interval-ticker.js';

const [TICK_MS, BATCH_SIZE, TIMEOUT_MS, MAX_RESPONSE_BODY_CHARS] = [1_000, 20, 10_000, 1024];
const RETRY_DELAYS_SECONDS = [10, 60, 300, 1800, 7200, 21600] as const;
const [MIN_RETRY_AFTER_MS, MAX_RETRY_AFTER_MS, RETRY_JITTER_RATIO] = [1_000, 21_600_000, 0.15];
const AUTO_DISABLE_THRESHOLD = 20;
const GONE_DISABLE_REASON = '目标端点返回 HTTP 410 Gone，已自动停用';

interface DeliveryDeps {
  db: Database;
  logger: Logger;
  secretKey: string;
  nodeEnv: string | undefined;
  allowlist: string;
  redisUrl?: string;
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  let rawMs: number;
  if (/^\d+$/.test(trimmed)) {
    rawMs = Number(trimmed) * 1000;
  } else {
    const dateMs = Date.parse(trimmed);
    if (!Number.isFinite(dateMs)) return null;
    rawMs = dateMs - Date.now();
  }
  return Math.min(Math.max(rawMs, MIN_RETRY_AFTER_MS), MAX_RETRY_AFTER_MS);
}

function nextRetry(attempts: number, retryAfterHeader: string | null = null): Date | null {
  const baseSec = RETRY_DELAYS_SECONDS[attempts - 1];
  if (baseSec === undefined) return null;
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  if (retryAfterMs !== null) return new Date(Date.now() + retryAfterMs);
  const jitter = 1 + (Math.random() * 2 - 1) * RETRY_JITTER_RATIO;
  return new Date(Date.now() + Math.round(baseSec * 1000 * jitter));
}

async function readResponseSnippet(res: Response): Promise<string | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < MAX_RESPONSE_BODY_CHARS) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch {
    // Keep any response text already decoded before the stream aborted or closed.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text ? text.slice(0, MAX_RESPONSE_BODY_CHARS) : null;
}

async function deliverOne(
  deps: DeliveryDeps,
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
    const res = await repo.security.failWebhookDelivery(deps.db, row.id, row.attempts, err, retryAt, {
      ...meta,
      autoDisableThreshold: AUTO_DISABLE_THRESHOLD,
    });
    if (res.autoDisabled && res.ownerBusinessId) {
      const endpointName = res.endpointName ?? row.endpointName;
      await repo.notifications
        .createNotification(deps.db, {
          businessId: res.ownerBusinessId,
          kind: 'ops_alert',
          title: `Webhook 端点「${endpointName}」已自动停用`,
          body: meta?.forceDisableReason
            ? `投递给「${endpointName}」时收到 HTTP 410 Gone，端点已自动停用，请检查配置后重新启用。`
            : `Webhook 端点「${endpointName}」因连续投递失败已自动停用，请检查目标地址与日志后重新启用。`,
          link: '/integrations?tab=webhooks',
          sourceId: `webhook-disabled:${res.endpointId ?? row.endpointId}:${row.id}`,
        })
        .catch((notifyErr: unknown) =>
          deps.logger.warn({ err: notifyErr, endpointId: row.endpointId }, 'webhook auto-disable notification failed'),
        );
    }
  };
  if (!row.enabled) {
    await fail('endpoint disabled', null, { countAsFailure: false });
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
  const secrets: string[] = [];
  try {
    const primary = (await decryptSecrets(row.secretEncrypted, deps.secretKey)).secret;
    if (primary) secrets.push(primary);
  } catch (err) {
    deps.logger.warn({ err, deliveryId: row.id }, 'webhook secret decrypt failed');
  }
  if (secrets.length === 0) {
    await fail('secret unavailable');
    return;
  }
  if (
    row.previousSecretEncrypted &&
    row.previousSecretExpiresAt &&
    row.previousSecretExpiresAt.getTime() > Date.now()
  ) {
    try {
      const prev = (await decryptSecrets(row.previousSecretEncrypted, deps.secretKey)).secret;
      if (prev) secrets.push(prev);
    } catch (err) {
      deps.logger.warn({ err, deliveryId: row.id }, 'previous webhook secret decrypt failed');
    }
  }

  const tsSec = Math.floor(Date.now() / 1000);
  if (row.attempts === 1) {
    try {
      const pub = getLivePublisher();
      if (pub) {
        const liveEvent: LiveWebhookEvent = {
          eventId: row.eventId || row.id,
          endpointId: row.endpointId,
          eventType: row.eventType,
          payload: row.payload,
          timestamp: tsSec,
        };
        await pub.publish(`webhook:live:${row.ownerBusinessId}`, JSON.stringify(liveEvent));
      }
    } catch (err) {
      deps.logger.warn({ err, deliveryId: row.id, eventType: row.eventType }, 'webhook live publish failed');
    }
  }

  const sigHeader = signWebhookPayload(secrets, tsSec, row.payload);
  const startedAt = performance.now();
  let error: string;
  let retryAt: Date | null;
  let httpStatus: number | null = null;
  let latencyMs: number | null = null;
  let responseBody: string | null = null;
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
        [WEBHOOK_SIGNATURE_HEADER]: sigHeader,
      },
      body: row.payload,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    latencyMs = Math.round(performance.now() - startedAt);
    httpStatus = res.status;
    responseBody = await readResponseSnippet(res);
    if (res.ok) {
      await repo.security.completeWebhookDelivery(deps.db, row.id, row.attempts, {
        httpStatus,
        latencyMs,
        responseBody,
      });
      return;
    }
    error = `HTTP ${res.status}`;
    if (res.status === 410) {
      retryAt = null;
      forceDisableReason = GONE_DISABLE_REASON;
    } else if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      retryAt = null;
    } else if (res.status >= 500 || res.status === 408 || res.status === 429) {
      retryAt = nextRetry(row.attempts, res.headers.get('retry-after'));
    } else {
      retryAt = null;
    }
  } catch (err) {
    latencyMs = Math.round(performance.now() - startedAt);
    error = err instanceof Error ? err.name : 'network error';
    retryAt = nextRetry(row.attempts);
  }
  deps.logger.warn({ deliveryId: row.id, eventType: row.eventType, httpStatus, error }, 'webhook delivery failed');
  await fail(error, retryAt, {
    httpStatus,
    latencyMs,
    responseBody,
    ...(forceDisableReason ? { forceDisableReason } : {}),
  });
}

export const startWebhookDeliveryReconciler = (deps: DeliveryDeps) => {
  let livePub: RedisClient | undefined;
  const getLivePublisher = (): RedisClient | undefined => {
    if (!deps.redisUrl) return undefined;
    if (!livePub) {
      livePub = new RedisClient(deps.redisUrl);
      livePub.onclose = (err) => {
        if (err) deps.logger.warn({ err }, 'webhook live redis error');
      };
    }
    return livePub;
  };

  const stopTicker = startIntervalTicker(async () => {
    try {
      const rows = await repo.security.claimWebhookDeliveries(deps.db, BATCH_SIZE);
      await Promise.all(
        rows.map((row) =>
          deliverOne(deps, row, getLivePublisher).catch((err: unknown) =>
            deps.logger.warn({ err, deliveryId: row.id, eventType: row.eventType }, 'webhook delivery errored'),
          ),
        ),
      );
    } catch (err) {
      deps.logger.warn({ err }, 'webhook delivery tick failed');
    }
  }, TICK_MS);

  return async () => {
    await stopTicker();
    if (livePub) {
      livePub.onclose = () => undefined;
      livePub.close();
      livePub = undefined;
    }
  };
};
