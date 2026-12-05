import * as S from '@agentport/shared';
import { RedisClient } from 'bun';
import type { Logger } from 'pino';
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
  const { logger } = opts;
  const reqCh = opts.requestChannel ?? S.SESSION_CLEANUP_REQUEST_CHANNEL;
  const [sub, pub] = [new RedisClient(opts.redisUrl), new RedisClient(opts.redisUrl)];
  let [releasing, closed, connected] = [false, false, false];
  sub.onclose = (err) => !releasing && logger.warn({ err }, 'session cleanup subscriber error');
  pub.onclose = (err) => !releasing && logger.warn({ err }, 'session cleanup publisher error');

  const inFlight = new Set<Promise<void>>();
  const ack = (requestId: string, body: S.SessionCleanupAck) =>
    pub
      .publish(S.sessionCleanupAckChannel(requestId), JSON.stringify(body))
      .catch((err) => logger.warn({ err, requestId }, 'session cleanup ack publish failed'));

  async function handle(req: S.SessionCleanupRequest) {
    if (Date.now() >= req.deadline) {
      return void (await ack(req.requestId, {
        requestId: req.requestId,
        ok: false,
        error: 'request expired before the worker started',
      }));
    }
    const errors: string[] = [];
    for (const t of req.targets) {
      if (Date.now() >= req.deadline) {
        errors.push('request expired during cleanup');
        break;
      }
      await opts.sessions
        .closeIdle(t.conversationId, t.sandboxIds)
        .catch((err) => errors.push(S.redactSecrets(S.errorText(err))));
    }
    await ack(
      req.requestId,
      errors.length
        ? { requestId: req.requestId, ok: false, error: errors.join('; ') }
        : { requestId: req.requestId, ok: true },
    );
  }

  const listener = (payload: string, ch: string) => {
    if (ch !== reqCh || closed) return;
    let raw: unknown;
    try {
      raw = JSON.parse(payload);
    } catch {
      return void logger.warn(
        { payload: S.redactSecrets(payload.slice(0, 500)) },
        'session cleanup request was not JSON',
      );
    }
    const parsed = S.sessionCleanupRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return void logger.warn(
        { issues: parsed.error.issues.length, payload: S.redactSecrets(payload.slice(0, 500)) },
        'session cleanup request failed schema validation',
      );
    }
    const task = handle(parsed.data);
    inFlight.add(task);
    void task
      .catch((err) =>
        logger.warn({ err, requestId: parsed.data.requestId }, 'session cleanup request failed'),
      )
      .finally(() => inFlight.delete(task));
  };

  sub.onconnect = () => {
    if (!connected) {
      connected = true;
      return;
    }
    if (!closed)
      void sub
        .subscribe(reqCh, listener)
        .catch((err) => logger.warn({ err }, 'session cleanup resubscribe failed'));
  };
  try {
    await sub.subscribe(reqCh, listener);
  } catch (err) {
    releasing = true;
    sub.close();
    pub.close();
    throw err;
  }

  return {
    async close(timeoutMs = S.SESSION_CLEANUP_TIMEOUT_MS) {
      if (closed) return;
      closed = true;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          sub
            .unsubscribe(reqCh, listener)
            .catch(() => undefined)
            .then(() => Promise.allSettled([...inFlight])),
          new Promise<never>((_, rej) => {
            timer = setTimeout(
              () => rej(new Error(`session cleanup drain exceeded ${timeoutMs}ms`)),
              timeoutMs,
            );
            timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        releasing = true;
        sub.close();
        pub.close();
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
  try {
    await sessions.close();
  } catch (err) {
    fails.push(err);
  } finally {
    await provider.destroyAll().catch((err) => fails.push(err));
  }
  if (fails.length === 1) throw fails[0];
  if (fails.length > 1) throw new AggregateError(fails, 'session runtime shutdown failed');
}
