import type { Logger } from '@agentport/core/logger';
import * as S from '@agentport/shared';

import { waitClose } from '../queue-worker.js';
import { publishSharedChannel, subscribeSharedChannel } from '../redis-pubsub.js';
import type { SessionSandboxes } from './sessions.js';

export interface SessionCleanupChannel {
  close(timeoutMs?: number): Promise<void>;
}

export async function startSessionCleanupChannel(opts: {
  redisUrl: string;
  logger: Logger;
  sessions: Pick<SessionSandboxes, 'closeIdle'>;
  requestChannel?: string;
}): Promise<SessionCleanupChannel> {
  const { redisUrl, logger, sessions, requestChannel: reqCh = S.SESSION_CLEANUP_REQUEST_CHANNEL } = opts;
  let closed = false;
  const inFlight = new Set<Promise<void>>();
  const handle = async ({ requestId, deadline, targets }: S.SessionCleanupRequest) => {
    const errors: string[] = [];
    if (Date.now() >= deadline) errors.push('request expired before the worker started');
    else
      for (const t of targets) {
        if (Date.now() >= deadline) {
          errors.push('request expired during cleanup');
          break;
        }
        await sessions
          .closeIdle(t.conversationId, t.sandboxIds)
          .catch((err) => errors.push(S.redactSecrets(S.errorText(err))));
      }
    const body: S.SessionCleanupAck = errors.length
      ? { requestId, ok: false, error: errors.join('; ') }
      : { requestId, ok: true };
    await publishSharedChannel(S.sessionCleanupAckChannel(requestId), JSON.stringify(body), logger, redisUrl).catch(
      (err) => logger.warn({ err, requestId }, 'session cleanup ack publish failed'),
    );
  };
  const listener = (payload: string, ch: string) => {
    if (ch !== reqCh || closed) return;
    const req = S.parseJsonAs(payload, S.sessionCleanupRequestSchema);
    if (!req)
      return logger.warn({ payload: S.redactSecrets(payload.slice(0, 500)) }, 'invalid session cleanup request');
    const task = handle(req);
    inFlight.add(task);
    void task
      .catch((err) => logger.warn({ err, requestId: req.requestId }, 'session cleanup request failed'))
      .finally(() => inFlight.delete(task));
  };
  const sub = subscribeSharedChannel(reqCh, listener, { logger, redisUrl });
  await sub.ready.catch(async (err) => {
    await sub.close();
    throw err;
  });
  return {
    async close(timeoutMs = S.SESSION_CLEANUP_TIMEOUT_MS) {
      if (closed) return;
      closed = true;
      const drain = sub.close().then(() => Promise.allSettled(inFlight));
      if (!(await waitClose(drain, timeoutMs))) throw new Error(`session cleanup drain exceeded ${timeoutMs}ms`);
    },
  };
}

export async function closeSessionRuntime(
  channel: SessionCleanupChannel,
  sessions: Pick<SessionSandboxes, 'close'>,
  provider: { destroyAll: () => Promise<void> },
  timeoutMs: number,
) {
  const fails: unknown[] = [];
  const closing = channel.close(timeoutMs).catch((err) => void fails.push(err));
  if (!(await waitClose(closing, timeoutMs)))
    fails.push(new Error(`session cleanup channel did not drain within ${timeoutMs}ms`));
  await sessions.close().catch((err) => fails.push(err));
  await provider.destroyAll().catch((err) => fails.push(err));
  if (fails.length === 1) throw fails[0];
  if (fails.length > 1) throw new AggregateError(fails, 'session runtime shutdown failed');
}
