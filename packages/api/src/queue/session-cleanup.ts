import { AppError } from '@agentport/core';
import {
  errorText,
  SESSION_CLEANUP_REQUEST_CHANNEL,
  SESSION_CLEANUP_TIMEOUT_MS,
  type SessionCleanupAck,
  sessionCleanupAckChannel,
  sessionCleanupAckSchema,
  type SessionCleanupTarget,
} from '@agentport/shared';
import { RedisClient } from 'bun';

export interface CloseSessionSandboxesInput {
  targets: readonly SessionCleanupTarget[];
  redisUrl: string;
  timeoutMs?: number;
  requestChannel?: string;
}

const unavailable = (message: string, cause?: unknown) =>
  new AppError('SERVICE_UNAVAILABLE', message, { cause, retryable: true });

export async function closeSessionSandboxes(input: CloseSessionSandboxesInput): Promise<void> {
  const byConv = Map.groupBy(input.targets, (t) => t.conversationId);
  const targets: SessionCleanupTarget[] = [...byConv].map(([conversationId, list]) => ({
    conversationId,
    sandboxIds: [...new Set(list.flatMap((t) => t.sandboxIds))].sort(),
  }));
  if (targets.length === 0) return;

  const timeoutMs = input.timeoutMs ?? SESSION_CLEANUP_TIMEOUT_MS;
  const requestId = crypto.randomUUID();
  const channel = sessionCleanupAckChannel(requestId);
  const subscriber = new RedisClient(input.redisUrl, { autoReconnect: false, connectionTimeout: 2_000 });
  const publisher = new RedisClient(input.redisUrl, { autoReconnect: false, connectionTimeout: 2_000 });

  let timer: NodeJS.Timeout | undefined;
  const exchange = (async () => {
    const { promise: ackPromise, resolve } = Promise.withResolvers<SessionCleanupAck>();
    await subscriber.subscribe(channel, (payload, received) => {
      if (received !== channel) return;
      try {
        const parsed = sessionCleanupAckSchema.safeParse(JSON.parse(payload));
        if (parsed.success && parsed.data.requestId === requestId) resolve(parsed.data);
      } catch {
        return;
      }
    });
    await publisher.publish(
      input.requestChannel ?? SESSION_CLEANUP_REQUEST_CHANNEL,
      JSON.stringify({ requestId, deadline: Date.now() + timeoutMs, targets }),
    );
    const ack = await ackPromise;
    if (!ack.ok) throw unavailable(`会话容器关闭失败：${ack.error}`);
  })();
  exchange.catch(() => undefined);

  try {
    await Promise.race([
      exchange,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(unavailable('等待会话容器关闭确认超时，删除未执行')), timeoutMs).unref();
      }),
    ]);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw unavailable(`无法完成会话容器关闭确认：${errorText(err)}`, err);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    subscriber.close();
    publisher.close();
  }
}
