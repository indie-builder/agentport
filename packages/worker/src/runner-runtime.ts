import { appendStreamEvent, RunFailure } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import {
  type ChannelEvent,
  type ChatEvent,
  channelStreamKey,
  errorText,
  type NativeQuestion,
  publicRunQuestion,
  RUN_CANCEL_PAYLOAD,
  RUN_PERSISTED_MAX_BYTES,
  RUN_PERSISTED_MAX_EVENTS,
  RUN_TRANSIENT_MAX_BYTES,
  RUN_TRANSIENT_MAX_EVENTS,
  type RunQuestion,
  redactChatEvent,
  redactSecrets,
  runCancelKey,
  runStreamKey,
  type SandboxInputCommand,
  SUPERVISOR_INPUT_MAX_BYTES,
  type TerminalRunStatus,
} from '@agentport/shared';
import { RedisClient } from 'bun';
import { Effect, type Scope } from 'effect';
import type { Logger } from 'pino';

let redisUrl = 'redis://localhost:6379';
let serviceLogger: Logger | undefined;
let publisher: RedisClient | undefined;
let cancelSubscriber: RedisClient | undefined;
const cancelHandlers = new Map<string, Set<(message: string, channel: string) => void>>();
const POLL_MS = 500;
export const PERSIST_OVERFLOW_MESSAGE = '完整输出超过保存上限，已保存部分结果';
export const STDERR_KEEP_CHARS = 16 * 1024;
const PERSISTABLE_TYPES = new Set<ChatEvent['type']>([
  'assistant_text',
  'tool_start',
  'tool_input',
  'tool_result',
  'session_forked',
]);

export function configureRunnerClient(url: string, logger?: Logger): void {
  redisUrl = url;
  if (logger !== undefined) serviceLogger = logger;
}

function getPublisher(logger: Logger): RedisClient {
  if (!publisher) {
    publisher = new RedisClient(redisUrl);
    publisher.onclose = (err) => (serviceLogger ?? logger).warn({ err }, 'redis error');
  }
  return publisher;
}

function attachResubscribe(
  redis: RedisClient,
  entries: () => Iterable<[string, Iterable<(message: string, channel: string) => void>]>,
  lookup: () => RedisClient,
  onError: (err: unknown) => void,
  skipInitialConnect = true,
): void {
  let connected = !skipInitialConnect;
  redis.onconnect = () => {
    if (!connected) {
      connected = true;
      return;
    }
    for (const [channel, handlers] of entries()) {
      for (const handler of handlers) {
        void redis
          .subscribe(channel, handler)
          .then(async () => {
            if (await lookup().exists(channel)) handler(RUN_CANCEL_PAYLOAD, channel);
          })
          .catch(onError);
      }
    }
  };
}

function getCancelSubscriber(logger: Logger): RedisClient {
  if (!cancelSubscriber) {
    cancelSubscriber = new RedisClient(redisUrl);
    cancelSubscriber.onclose = (err) => (serviceLogger ?? logger).warn({ err }, 'redis error');
    attachResubscribe(
      cancelSubscriber,
      () => cancelHandlers,
      () => getPublisher(logger),
      (err) => (serviceLogger ?? logger).warn({ err }, 'cancel resubscribe failed'),
    );
  }
  return cancelSubscriber;
}

export const publishRun = (runId: string, event: ChatEvent, logger: Logger) =>
  appendStreamEvent(getPublisher(logger), runStreamKey(runId), event);
export const clearRunCancel = async (runId: string, logger: Logger) =>
  void (await getPublisher(logger).send('DEL', [runCancelKey(runId)]));

export async function publishChannelEventSafely(
  channelId: string,
  event: ChannelEvent,
  logger: Logger,
  context: Record<string, unknown> = {},
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('channel event publish timed out')), 2_000);
      timer.unref();
    });
    await Promise.race([
      appendStreamEvent(getPublisher(logger), channelStreamKey(channelId), event),
      timeout,
    ]);
  } catch (err) {
    logger.warn({ err, channelId, ...context }, 'channel event publish failed');
  } finally {
    clearTimeout(timer);
  }
}

export async function closeRunnerClient(): Promise<void> {
  const closing = [publisher, cancelSubscriber] as const;
  publisher = undefined;
  cancelSubscriber = undefined;
  cancelHandlers.clear();
  for (const client of closing) {
    if (!client) continue;
    client.onclose = () => undefined;
    client.close();
  }
}

export function subscribeCancel(
  runId: string,
  logger: Logger,
  onCancel: () => void,
  signal?: AbortSignal,
): Effect.Effect<void, RunFailure, Scope.Scope> {
  return Effect.gen(function* () {
    const redis = getCancelSubscriber(logger);
    const channel = runCancelKey(runId);
    const handler = (_message: string, received: string) => {
      if (received === channel) onCancel();
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const handlers = cancelHandlers.get(channel) ?? new Set();
        handlers.add(handler);
        cancelHandlers.set(channel, handlers);
        signal?.addEventListener('abort', onCancel, { once: true });
        if (signal?.aborted) onCancel();
      }),
      () =>
        Effect.sync(() => {
          const handlers = cancelHandlers.get(channel);
          handlers?.delete(handler);
          if (handlers?.size === 0) cancelHandlers.delete(channel);
          signal?.removeEventListener('abort', onCancel);
          void Promise.resolve()
            .then(() => redis.unsubscribe(channel, handler))
            .catch((err: unknown) => logger.warn({ err, runId }, 'cancel unsubscribe failed'));
        }),
    );
    const infraTry = <T>(tryFn: () => Promise<T>) =>
      Effect.tryPromise({ try: tryFn, catch: (err) => new RunFailure('infra', errorText(err)) });
    yield* infraTry(() => redis.subscribe(channel, handler));
    if (yield* infraTry(() => getPublisher(logger).exists(channel))) onCancel();
  });
}

export async function watchRunCancel(
  targetRedisUrl: string,
  runId: string,
  onCancel: () => void,
  logger?: Logger,
): Promise<() => Promise<void>> {
  const redis = new RedisClient(targetRedisUrl);
  const lookup = new RedisClient(targetRedisUrl);
  redis.onclose = () => undefined;
  lookup.onclose = () => undefined;
  try {
    await redis.connect();
    const channel = runCancelKey(runId);
    const listener = () => onCancel();
    attachResubscribe(
      redis,
      () => [[channel, [listener]]],
      () => lookup,
      (err) => {
        if (logger !== undefined)
          logEvent(logger, 'queue error', { queue: 'memory-review-cancel' }, 'error', { err });
      },
      false,
    );
    await redis.subscribe(channel, listener);
    if (await lookup.exists(channel)) onCancel();
    return async () => {
      redis.onconnect = () => undefined;
      redis.close();
      lookup.close();
    };
  } catch (err) {
    redis.close();
    lookup.close();
    throw err;
  }
}

function createStreamBlockIds(): (event: ChatEvent) => ChatEvent {
  const open = new Map<string, string>();
  const lastOpen = new Map<string, string>();
  let issued = 0;
  const next = () => `b${issued++}`;
  const slot = (parent: string | undefined, blockIndex: number) => `${parent ?? ''}:${blockIndex}`;
  return (event) => {
    const parent =
      'parentToolUseId' in event && typeof event.parentToolUseId === 'string'
        ? event.parentToolUseId
        : undefined;
    if (event.type === 'assistant_block_start') {
      const id = next();
      const key = slot(parent, event.blockIndex);
      open.set(key, id);
      lastOpen.set(key, id);
      return { ...event, streamBlockId: id };
    }
    if (event.type === 'assistant_block_stop') {
      const key = slot(parent, event.blockIndex);
      const id = open.get(key);
      if (id !== undefined) open.delete(key);
      return { ...event, ...(id === undefined ? {} : { streamBlockId: id }) };
    }
    if (event.type === 'text_delta' || event.type === 'assistant_text') {
      const map = event.blockIndex === undefined ? open : lastOpen;
      const key =
        event.blockIndex === undefined ? `legacy:${parent ?? ''}` : slot(parent, event.blockIndex);
      const id =
        (event.blockIndex !== undefined ? open.get(key) : undefined) ?? map.get(key) ?? next();
      if (event.type === 'assistant_text') map.delete(key);
      else map.set(key, id);
      return { ...event, streamBlockId: id };
    }
    return event;
  };
}

export interface StderrTap {
  text: string;
  dropped: number;
}

export function appendStderr(tap: StderrTap, chunk: string): void {
  tap.text += chunk;
  const excess = tap.text.length - STDERR_KEEP_CHARS;
  if (excess > 0) {
    tap.dropped += excess;
    tap.text = tap.text.slice(excess);
  }
}

export function stderrExcerpt(tap: StderrTap, max: number): string {
  const body = redactSecrets(tap.text.slice(-max).trim());
  if (!body) return '';
  return tap.dropped > 0 || tap.text.length > max ? `[…stderr truncated]\n${body}` : body;
}

function createBudgetTracker(
  maxEvents: number,
  maxBytes: number,
  onOverflow: (count: number, bytes: number) => void,
) {
  let count = 0;
  let bytes = 0;
  let overflowed = false;
  return {
    isOverflowed: () => overflowed,
    tryAccept: (event: ChatEvent): boolean => {
      if (overflowed) return false;
      const eventBytes = Buffer.byteLength(JSON.stringify(event));
      if (count >= maxEvents || bytes + eventBytes > maxBytes) {
        overflowed = true;
        onOverflow(count, bytes);
        return false;
      }
      count += 1;
      bytes += eventBytes;
      return true;
    },
  };
}

export function createRunnerEventRecorder(input: {
  runId: string;
  logger: Logger;
  publish: (event: ChatEvent) => void;
  handleQuestion: (event: ChatEvent) => boolean;
  onFinished: () => void;
}) {
  const events: ChatEvent[] = [];
  const reported: {
    status?: TerminalRunStatus | undefined;
    costUsd?: number | undefined;
    turns?: number | undefined;
    error?: string | undefined;
    failureKind?: RunFailure['reason'] | undefined;
    sessionId?: string | undefined;
    inputTokens?: number | undefined;
    outputTokens?: number | undefined;
  } = {};
  const assignStreamBlockId = createStreamBlockIds();
  const makeBudget = (
    maxEvents: number,
    maxBytes: number,
    metric: 'persistedBytes' | 'eventBytes',
    msg: string,
    onFirstOverflow?: () => void,
  ) =>
    createBudgetTracker(maxEvents, maxBytes, (count, bytes) => {
      input.logger.warn({ runId: input.runId, events: count, [metric]: bytes }, msg);
      onFirstOverflow?.();
      input.publish({ type: 'replay_truncated', reason: 'budget' });
    });
  const persisted = makeBudget(
    RUN_PERSISTED_MAX_EVENTS,
    RUN_PERSISTED_MAX_BYTES,
    'persistedBytes',
    'sandbox persisted event stream overflowed',
    () => events.push({ type: 'error', message: PERSIST_OVERFLOW_MESSAGE }),
  );
  const transient = makeBudget(
    RUN_TRANSIENT_MAX_EVENTS,
    RUN_TRANSIENT_MAX_BYTES,
    'eventBytes',
    'sandbox event stream overflowed',
  );
  const acceptPersisted = (publicEvent: ChatEvent): void => {
    if (!persisted.tryAccept(publicEvent)) return;
    events.push(publicEvent);
    input.publish(publicEvent);
  };
  return {
    events,
    reported,
    acceptPersisted,
    onEvent: (parsed: ChatEvent): void => {
      if (Buffer.byteLength(JSON.stringify(parsed)) > SUPERVISOR_INPUT_MAX_BYTES) {
        input.logger.warn(
          { runId: input.runId },
          'sandbox event line exceeded the 8MiB cap, dropped',
        );
        return;
      }
      const event = assignStreamBlockId(parsed);
      if (input.handleQuestion(event)) return;
      const publicEvent = redactChatEvent(event);
      if (publicEvent.type === 'run_finished') {
        input.onFinished();
        Object.assign(reported, {
          status: publicEvent.status,
          costUsd: publicEvent.costUsd,
          turns: publicEvent.turns,
          error: publicEvent.error,
          failureKind: publicEvent.failureKind,
          sessionId: publicEvent.sessionId,
          inputTokens: publicEvent.inputTokens,
          outputTokens: publicEvent.outputTokens,
        });
        return;
      }
      if (PERSISTABLE_TYPES.has(publicEvent.type)) acceptPersisted(publicEvent);
      else if (transient.tryAccept(publicEvent)) input.publish(publicEvent);
    },
    persistOverflowed: persisted.isOverflowed,
    metadata: () => ({
      ...(reported.costUsd === undefined ? {} : { costUsd: reported.costUsd }),
      ...(reported.turns === undefined ? {} : { turns: reported.turns }),
      ...(reported.sessionId === undefined ? {} : { sessionId: reported.sessionId }),
      ...(reported.inputTokens === undefined ? {} : { inputTokens: reported.inputTokens }),
      ...(reported.outputTokens === undefined ? {} : { outputTokens: reported.outputTokens }),
    }),
  };
}

export interface SandboxQuestionCallbacks {
  request(
    event: { requestId: string; toolUseId: string; questions: NativeQuestion[] },
    expiresAt: Date,
  ): Promise<RunQuestion>;
  list(): Promise<RunQuestion[]>;
  close(reason: string, requestId?: string): Promise<RunQuestion[]>;
  expireStale?(): Promise<void>;
}

export interface SandboxInstructionCallbacks {
  list(): Promise<Array<{ id: string; body: string }>>;
  markDelivered(id: string): Promise<void>;
}

export interface QuestionHandle {
  settle?: (reason: string) => Promise<void>;
  error?: () => string | undefined;
  persistOverflowed?: () => boolean;
}

export function createQuestionRuntime(input: {
  runId: string;
  callbacks: SandboxQuestionCallbacks | undefined;
  logger: Logger;
  record: (event: ChatEvent) => void;
  abort: (message: string) => void;
}) {
  const pending = new Map<string, RunQuestion>();
  const sent = new Set<string>();
  let chain: Promise<void> = Promise.resolve();
  let polling: Promise<void> | undefined;
  let stopped = false;
  let sawQuestions = false;
  let failure: string | undefined;
  let write: ((command: SandboxInputCommand) => void) | undefined;
  let expiresAt: Date | undefined;

  const record = (question: RunQuestion) =>
    input.record({ type: 'question_updated', question: publicRunQuestion(question) });
  const fail = (err: unknown, message: string) => {
    const detail = errorText(err);
    failure ??= detail;
    input.logger.error({ err, runId: input.runId }, message);
    return detail;
  };
  const sendDecline = (requestId: string) =>
    write?.({ type: 'question_response', requestId, response: { decline: true } });
  const startPolling = () => {
    if (polling !== undefined || stopped) return;
    polling = (async () => {
      try {
        while (!stopped && pending.size > 0) {
          await new Promise((r) => setTimeout(r, POLL_MS));
          if (stopped || pending.size === 0 || input.callbacks === undefined) break;
          await input.callbacks
            .expireStale?.()
            .catch((err) => input.logger.warn({ err }, 'question expire sweep failed'));
          let items: RunQuestion[];
          try {
            items = await input.callbacks.list();
          } catch (err) {
            const detail = fail(err, 'failed to poll questions');
            stopped = true;
            for (const requestId of [...pending.keys()]) {
              if (!sent.has(requestId)) {
                sent.add(requestId);
                sendDecline(requestId);
              }
            }
            pending.clear();
            input.abort(detail);
            break;
          }
          for (const q of items) {
            if (!pending.has(q.requestId) || q.status === 'pending' || sent.has(q.requestId))
              continue;
            sent.add(q.requestId);
            pending.delete(q.requestId);
            write?.({
              type: 'question_response',
              requestId: q.requestId,
              response:
                q.status === 'answered' && q.answers !== null
                  ? { answers: q.answers }
                  : { decline: true },
            });
          }
        }
      } finally {
        polling = undefined;
      }
    })();
  };
  const enqueue = (op: () => Promise<void>) => {
    chain = chain.then(op).catch((err: unknown) => void fail(err, 'question operation failed'));
  };
  return {
    handle(event: ChatEvent): boolean {
      if (event.type === 'question_requested') {
        if (stopped) return true;
        sawQuestions = true;
        const { requestId, toolUseId, questions } = event;
        enqueue(async () => {
          if (input.callbacks === undefined) {
            fail(new Error('question store is not configured'), 'question store unavailable');
            sendDecline(requestId);
            return;
          }
          try {
            if (expiresAt === undefined) throw new Error('question runtime is not attached');
            const question = await input.callbacks.request(
              { requestId, toolUseId, questions },
              expiresAt,
            );
            pending.set(question.requestId, question);
            record(question);
            startPolling();
          } catch (err) {
            fail(err, 'failed to persist a question');
            sendDecline(requestId);
          }
        });
        return true;
      }
      if (event.type === 'question_closed') {
        enqueue(async () => {
          if (input.callbacks === undefined) return;
          try {
            for (const question of await input.callbacks.close('closed', event.requestId))
              record(question);
            pending.delete(event.requestId);
          } catch (err) {
            fail(err, 'failed to close a question');
          }
        });
        return true;
      }
      return false;
    },
    attach(writeCommand: (command: SandboxInputCommand) => void, deadline: Date) {
      write = writeCommand;
      expiresAt = deadline;
    },
    async settle(reason: string) {
      if (!sawQuestions) return;
      stopped = true;
      await chain;
      if (polling !== undefined) await polling;
      if (input.callbacks === undefined) return;
      try {
        for (const q of await input.callbacks.close(reason)) record(q);
        for (const q of await input.callbacks.list()) record(q);
      } catch (err) {
        fail(err, 'failed to settle pending questions');
      }
    },
    error: () => failure,
  };
}

export function createInstructionRuntime(input: {
  runId: string;
  callbacks: SandboxInstructionCallbacks | undefined;
  logger: Logger;
}) {
  const sent = new Set<string>();
  let stopped = false;
  let polling = false;
  let timer: NodeJS.Timeout | undefined;
  let write: ((command: SandboxInputCommand) => boolean) | undefined;
  const tick = async () => {
    if (stopped || polling || input.callbacks === undefined) return;
    polling = true;
    try {
      let items: Array<{ id: string; body: string }>;
      try {
        items = await input.callbacks.list();
      } catch (err) {
        input.logger.warn({ err, runId: input.runId }, 'instruction poll failed');
        return;
      }
      for (const item of items) {
        if (stopped) break;
        if (sent.has(item.id)) continue;
        let delivered = false;
        try {
          delivered =
            write?.({ type: 'user_message', text: item.body, uuid: crypto.randomUUID() }) ?? false;
        } catch (err) {
          input.logger.warn(
            { err, runId: input.runId, instructionId: item.id },
            'instruction send failed',
          );
          continue;
        }
        if (!delivered) {
          input.logger.warn(
            { runId: input.runId, instructionId: item.id },
            'instruction not delivered: session is not accepting input',
          );
          continue;
        }
        sent.add(item.id);
        await input.callbacks
          .markDelivered(item.id)
          .catch((err: unknown) =>
            input.logger.warn(
              { err, runId: input.runId, instructionId: item.id },
              'instruction delivery mark failed',
            ),
          );
      }
    } finally {
      polling = false;
    }
  };
  const schedule = () => {
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void tick().finally(schedule);
    }, POLL_MS);
    timer.unref();
  };
  return {
    attach(activeWrite: (command: SandboxInputCommand) => boolean) {
      if (input.callbacks === undefined) return;
      write = activeWrite;
      schedule();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
