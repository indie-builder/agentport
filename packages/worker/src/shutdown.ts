import {
  errorText,
  redactSecrets,
  SESSION_CLEANUP_REQUEST_CHANNEL,
  SESSION_CLEANUP_TIMEOUT_MS,
  type SessionCleanupAck,
  type SessionCleanupRequest,
  sessionCleanupAckChannel,
  sessionCleanupRequestSchema,
} from '@agentport/shared';
import { RedisClient } from 'bun';
import type { Logger } from 'pino';
import type { SessionSandboxes } from './sandbox/sessions.js';

function waitClose(closing: Promise<unknown>, ms: number): Promise<boolean> {
  let timer!: ReturnType<typeof setTimeout>;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref();
  });
  return Promise.race([
    closing.then(
      () => true,
      () => true,
    ),
    deadline,
  ]).finally(() => clearTimeout(timer));
}

const SHUTDOWN_WAIT_MS = 10_000;
const CLOSE_WAIT_MS = 5_000;
const DATABASE_WAIT_MS = 2_000;

interface ShutdownStep {
  label: string;
  close: () => Promise<unknown>;
}

export interface ShutdownOptions {
  abort: () => void;
  logError: (label: string, err: unknown) => void;
  workers: ShutdownStep[];
  provider: ShutdownStep;
  steps: ShutdownStep[];
  finalSteps: ShutdownStep[];
  database: ShutdownStep;
  waits?: { shutdownMs: number; closeMs: number; databaseMs: number };
}

export function createShutdownRegistry() {
  const workers: ShutdownStep[] = [];
  const steps: ShutdownStep[] = [];
  const finalSteps: ShutdownStep[] = [];
  return {
    addWorker: (label: string, close: () => Promise<unknown>) => workers.push({ label, close }),
    addStep: (label: string, close: () => Promise<unknown>) => steps.push({ label, close }),
    addFinal: (label: string, close: () => Promise<unknown>) => finalSteps.push({ label, close }),
    build: (rest: Omit<ShutdownOptions, 'workers' | 'steps' | 'finalSteps'>): ShutdownOptions => ({
      ...rest,
      workers,
      steps,
      finalSteps,
    }),
  };
}

export async function runShutdown(options: ShutdownOptions): Promise<number> {
  const waits = options.waits ?? {
    shutdownMs: SHUTDOWN_WAIT_MS,
    closeMs: CLOSE_WAIT_MS,
    databaseMs: DATABASE_WAIT_MS,
  };
  let failed = false;
  const attempt = async (step: ShutdownStep): Promise<boolean> => {
    try {
      await step.close();
      return true;
    } catch (err) {
      failed = true;
      options.logError(step.label, err);
      return false;
    }
  };
  options.abort();
  const runs = Promise.all(options.workers.map(attempt));
  const others = Promise.all(options.steps.map(attempt));
  const runsClosed = await waitClose(runs, waits.shutdownMs);
  const providerClosed = await attempt(options.provider);
  const othersClosed = await waitClose(others, waits.closeMs);
  let finalClosed = true;
  for (const step of options.finalSteps)
    finalClosed = (await waitClose(attempt(step), waits.closeMs)) && finalClosed;
  if (runsClosed && providerClosed && othersClosed && finalClosed)
    await waitClose(attempt(options.database), waits.databaseMs);
  return failed ? 1 : 0;
}

export interface SessionCleanupChannel {
  close(timeoutMs?: number): Promise<void>;
}

export async function startSessionCleanupChannel(options: {
  redisUrl: string;
  logger: Logger;
  sessions: Pick<SessionSandboxes, 'closeIdle'>;
  requestChannel?: string;
}): Promise<SessionCleanupChannel> {
  const { logger } = options;
  const requestChannel = options.requestChannel ?? SESSION_CLEANUP_REQUEST_CHANNEL;
  const subscriber = new RedisClient(options.redisUrl);
  const publisher = new RedisClient(options.redisUrl);
  let releasing = false;
  subscriber.onclose = (err) => {
    if (!releasing) logger.warn({ err }, 'session cleanup subscriber error');
  };
  publisher.onclose = (err) => {
    if (!releasing) logger.warn({ err }, 'session cleanup publisher error');
  };
  const inFlight = new Set<Promise<void>>();
  let closed = false;

  const acknowledge = async (requestId: string, ack: SessionCleanupAck) => {
    await publisher
      .publish(sessionCleanupAckChannel(requestId), JSON.stringify(ack))
      .catch((err: unknown) =>
        logger.warn({ err, requestId }, 'session cleanup ack publish failed'),
      );
  };

  async function handle(request: SessionCleanupRequest): Promise<void> {
    if (Date.now() >= request.deadline) {
      await acknowledge(request.requestId, {
        requestId: request.requestId,
        ok: false,
        error: 'request expired before the worker started',
      });
      return;
    }
    const errors: string[] = [];
    for (const target of request.targets) {
      if (Date.now() >= request.deadline) {
        errors.push('request expired during cleanup');
        break;
      }
      try {
        await options.sessions.closeIdle(target.conversationId, target.sandboxIds);
      } catch (err) {
        errors.push(redactSecrets(errorText(err)));
      }
    }
    await acknowledge(
      request.requestId,
      errors.length === 0
        ? { requestId: request.requestId, ok: true }
        : { requestId: request.requestId, ok: false, error: errors.join('; ') },
    );
  }

  const listener = (payload: string, channel: string) => {
    if (channel !== requestChannel || closed) return;
    let raw: unknown;
    try {
      raw = JSON.parse(payload);
    } catch {
      logger.warn(
        { payload: redactSecrets(payload.slice(0, 500)) },
        'session cleanup request was not JSON',
      );
      return;
    }
    const parsed = sessionCleanupRequestSchema.safeParse(raw);
    if (!parsed.success) {
      logger.warn(
        { issues: parsed.error.issues.length, payload: redactSecrets(payload.slice(0, 500)) },
        'session cleanup request failed schema validation',
      );
      return;
    }
    const task = handle(parsed.data);
    inFlight.add(task);
    void task
      .catch((err: unknown) =>
        logger.warn({ err, requestId: parsed.data.requestId }, 'session cleanup request failed'),
      )
      .finally(() => inFlight.delete(task));
  };

  let connected = false;
  subscriber.onconnect = () => {
    if (!connected) {
      connected = true;
      return;
    }
    if (!closed)
      void subscriber
        .subscribe(requestChannel, listener)
        .catch((err: unknown) => logger.warn({ err }, 'session cleanup resubscribe failed'));
  };
  try {
    await subscriber.subscribe(requestChannel, listener);
  } catch (err) {
    releasing = true;
    subscriber.close();
    publisher.close();
    throw err;
  }
  return {
    close: async (timeoutMs = SESSION_CLEANUP_TIMEOUT_MS) => {
      if (closed) return;
      closed = true;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          (async () => {
            await subscriber.unsubscribe(requestChannel, listener).catch(() => undefined);
            await Promise.allSettled([...inFlight]);
          })(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`session cleanup drain exceeded ${timeoutMs}ms`)),
              timeoutMs,
            );
            timer.unref();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        releasing = true;
        subscriber.close();
        publisher.close();
      }
    },
  };
}

export async function closeSessionRuntime(options: {
  channel: SessionCleanupChannel;
  sessions: Pick<SessionSandboxes, 'close'>;
  provider: { destroyAll: () => Promise<void> };
  timeoutMs: number;
}): Promise<void> {
  const failures: unknown[] = [];
  const drained = await waitClose(
    options.channel.close(options.timeoutMs).catch((err: unknown) => void failures.push(err)),
    options.timeoutMs,
  );
  if (!drained)
    failures.push(new Error(`session cleanup channel did not drain within ${options.timeoutMs}ms`));
  try {
    await options.sessions.close();
  } catch (err) {
    failures.push(err);
  } finally {
    await options.provider.destroyAll().catch((err: unknown) => void failures.push(err));
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'session runtime shutdown failed');
}
