import type { Logger } from '@agentport/core/logger';
import * as S from '@agentport/shared';
import { RedisClient } from 'bun';

import { waitClose } from '../queue-worker.js';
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
  const [sub, pub] = [new RedisClient(redisUrl), new RedisClient(redisUrl)];
  let [releasing, closed, connected] = [false, false, false];
  const closeClients = () => {
    releasing = true;
    sub.close();
    pub.close();
  };
  sub.onclose = (err) => !releasing && logger.warn({ err }, 'session cleanup subscriber error');
  pub.onclose = (err) => !releasing && logger.warn({ err }, 'session cleanup publisher error');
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
    await pub
      .publish(S.sessionCleanupAckChannel(requestId), JSON.stringify(body))
      .catch((err) => logger.warn({ err, requestId }, 'session cleanup ack publish failed'));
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
  sub.onconnect = () => {
    if (!connected) connected = true;
    else if (!closed)
      void sub.subscribe(reqCh, listener).catch((err) => logger.warn({ err }, 'session cleanup resubscribe failed'));
  };
  await sub.subscribe(reqCh, listener).catch((err) => {
    closeClients();
    throw err;
  });
  return {
    async close(timeoutMs = S.SESSION_CLEANUP_TIMEOUT_MS) {
      if (closed) return;
      closed = true;
      try {
        const drain = sub
          .unsubscribe(reqCh, listener)
          .catch(() => undefined)
          .then(() => Promise.allSettled(inFlight));
        if (!(await waitClose(drain, timeoutMs))) throw new Error(`session cleanup drain exceeded ${timeoutMs}ms`);
      } finally {
        closeClients();
      }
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
