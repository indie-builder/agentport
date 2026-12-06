import { appendStreamEvent, isRetryableFailure, RunFailure } from '@agentport/core';
import * as S from '@agentport/shared';
import { RedisClient } from 'bun';
import { Deferred, Effect, Exit } from 'effect';
import type { Logger } from 'pino';

import { SandboxCleanupError } from './sandbox/docker.js';
import type {
  SandboxExecution,
  SessionSandboxes,
  SessionSandboxLease,
  SessionSandboxSpec,
} from './sandbox/sessions.js';

interface SandboxRunInput {
  runId: string;
  timeoutMs: number;
  task: S.SandboxTaskInput;
  lease: SessionSandboxLease;
  env: Record<string, string>;
  signal?: AbortSignal;
  cancel?: RunCancelHandle;
  logger: Logger;
  questions?: {
    request(
      e: { requestId: string; toolUseId: string; questions: S.NativeQuestion[] },
      expiresAt: Date,
    ): Promise<S.RunQuestion>;
    list(): Promise<S.RunQuestion[]>;
    close(reason: string, requestId?: string): Promise<S.RunQuestion[]>;
    expireStale?(): Promise<void>;
  };
  instructions?: {
    list(): Promise<Array<{ id: string; body: string }>>;
    markDelivered(id: string): Promise<void>;
  };
}

export interface SandboxRunOutcome {
  status: S.TerminalRunStatus;
  sandboxId: string;
  settlement: S.ExecutionSettlement;
  leaseReleased?: true;
  costUsd?: number;
  turns?: number;
  sessionId?: string;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
  failure?: RunFailure;
  cleanupError?: string;
  events: S.ChatEvent[];
}

export const isRetryable = (o: SandboxRunOutcome) =>
  o.settlement.state === 'stopped' && !o.cleanupError && Boolean(o.failure && isRetryableFailure(o.failure));

const OVERFLOW_MSG = '完整输出超过保存上限，已保存部分结果';
const STDERR_KEEP = 16 * 1024;
const POLL_MS = 500;
const ACQUIRE_MS = 30_000;
const PERSISTABLE = new Set(['assistant_text', 'tool_start', 'tool_input', 'tool_result', 'session_forked']);
const infraErr = (e: unknown) => new RunFailure('infra', S.errorText(e));

function createStreamBlockIds(): (e: S.ChatEvent) => S.ChatEvent {
  const [open, last] = [new Map<string, string>(), new Map<string, string>()];
  let n = 0;
  const next = () => `b${n++}`;
  return (e) => {
    const p = 'parentToolUseId' in e && typeof e.parentToolUseId === 'string' ? e.parentToolUseId : '';
    if (e.type === 'assistant_block_start') {
      const id = next();
      open.set(`${p}:${e.blockIndex}`, id);
      last.set(`${p}:${e.blockIndex}`, id);
      return { ...e, streamBlockId: id };
    }
    if (e.type === 'assistant_block_stop') {
      const id = open.get(`${p}:${e.blockIndex}`);
      open.delete(`${p}:${e.blockIndex}`);
      return id ? { ...e, streamBlockId: id } : e;
    }
    if (e.type !== 'text_delta' && e.type !== 'assistant_text') return e;
    const k = e.blockIndex === undefined ? `legacy:${p}` : `${p}:${e.blockIndex}`;
    const map = e.blockIndex === undefined ? open : last;
    const id = open.get(k) ?? last.get(k) ?? next();
    if (e.type === 'assistant_text') map.delete(k);
    else map.set(k, id);
    return { ...e, streamBlockId: id };
  };
}

function createQuestionRuntime(
  runId: string,
  cb: SandboxRunInput['questions'],
  logger: Logger,
  record: (e: S.ChatEvent) => void,
  abort: (msg: string) => void,
) {
  const [pending, sent] = [new Map<string, S.RunQuestion>(), new Set<string>()];
  let [chain, polling] = [Promise.resolve(), undefined as Promise<void> | undefined];
  let [stopped, saw] = [false, false];
  let failure: string | undefined;
  let write: ((cmd: S.SandboxInputCommand) => void) | undefined;
  let expiresAt: Date | undefined;

  const emit = (q: S.RunQuestion) => record({ type: 'question_updated', question: S.publicRunQuestion(q) });
  const fail = (err: unknown, msg: string) => {
    const d = S.errorText(err);
    failure ??= d;
    logger.error({ err, runId }, msg);
    return d;
  };
  const reply = (requestId: string, answers?: Record<string, string>) =>
    write?.({
      type: 'question_response',
      requestId,
      response: answers ? { answers } : { decline: true },
    });
  const enqueue = (op: () => Promise<void>) => {
    chain = chain.then(op).catch((err) => void fail(err, 'question operation failed'));
  };
  const poll = () => {
    if (polling || stopped) return;
    polling = (async () => {
      try {
        while (!stopped && pending.size > 0) {
          await Bun.sleep(POLL_MS);
          if (stopped || !pending.size || !cb) break;
          await cb.expireStale?.().catch((err) => logger.warn({ err }, 'question expire sweep failed'));
          let items: S.RunQuestion[];
          try {
            items = await cb.list();
          } catch (err) {
            stopped = true;
            for (const id of pending.keys()) {
              if (!sent.has(id)) {
                sent.add(id);
                reply(id);
              }
            }
            pending.clear();
            abort(fail(err, 'failed to poll questions'));
            break;
          }
          for (const q of items) {
            if (!pending.has(q.requestId) || q.status === 'pending' || sent.has(q.requestId)) continue;
            sent.add(q.requestId);
            pending.delete(q.requestId);
            reply(q.requestId, q.status === 'answered' && q.answers !== null ? q.answers : undefined);
          }
        }
      } finally {
        polling = undefined;
      }
    })();
  };

  return {
    handle(e: S.ChatEvent) {
      if (e.type === 'question_requested') {
        if (stopped) return true;
        saw = true;
        enqueue(async () => {
          if (!cb || !expiresAt) {
            fail(
              new Error(cb ? 'question runtime is not attached' : 'question store is not configured'),
              'question store unavailable',
            );
            return reply(e.requestId);
          }
          try {
            const q = await cb.request(e, expiresAt);
            pending.set(q.requestId, q);
            emit(q);
            poll();
          } catch (err) {
            fail(err, 'failed to persist a question');
            reply(e.requestId);
          }
        });
        return true;
      }
      if (e.type !== 'question_closed') return false;
      enqueue(async () => {
        if (!cb) return;
        try {
          for (const q of await cb.close('closed', e.requestId)) emit(q);
          pending.delete(e.requestId);
        } catch (err) {
          fail(err, 'failed to close a question');
        }
      });
      return true;
    },
    attach(w: (cmd: S.SandboxInputCommand) => void, deadline: Date) {
      [write, expiresAt] = [w, deadline];
    },
    async settle(reason: string) {
      if (!saw) return;
      stopped = true;
      await chain;
      if (polling) await polling;
      if (!cb) return;
      try {
        for (const q of await cb.close(reason)) emit(q);
        for (const q of await cb.list()) emit(q);
      } catch (err) {
        fail(err, 'failed to settle pending questions');
      }
    },
    error: () => failure,
  };
}

function createInstructionRuntime(runId: string, cb: SandboxRunInput['instructions'], logger: Logger) {
  const sent = new Set<string>();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let write: ((cmd: S.SandboxInputCommand) => boolean) | undefined;

  const schedule = () => {
    if (stopped || timer || !cb) return;
    timer = setTimeout(async () => {
      timer = undefined;
      if (stopped) return;
      const items = await cb.list().catch((err) => {
        logger.warn({ err, runId }, 'instruction poll failed');
        return null;
      });
      for (const item of items ?? []) {
        if (stopped || sent.has(item.id)) continue;
        let ok = false;
        try {
          ok = write?.({ type: 'user_message', text: item.body, uuid: crypto.randomUUID() }) ?? false;
        } catch (err) {
          logger.warn({ err, runId, instructionId: item.id }, 'instruction send failed');
          continue;
        }
        if (!ok) {
          logger.warn({ runId, instructionId: item.id }, 'instruction not delivered: session is not accepting input');
          continue;
        }
        sent.add(item.id);
        await cb
          .markDelivered(item.id)
          .catch((err) => logger.warn({ err, runId, instructionId: item.id }, 'instruction delivery mark failed'));
      }
      schedule();
    }, POLL_MS);
    timer.unref();
  };
  return {
    attach(w: (cmd: S.SandboxInputCommand) => boolean) {
      write = w;
      schedule();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}

let redisUrl = 'redis://localhost:6379';
let serviceLogger: Logger | undefined;
let publisher: RedisClient | undefined;
let cancelSub: RedisClient | undefined;
const cancelHandlers = new Map<string, Set<(msg: string, ch: string) => void>>();

export function configureRunnerClient(url: string, logger?: Logger) {
  redisUrl = url;
  if (logger) serviceLogger = logger;
}

const getPub = (logger: Logger) => {
  if (!publisher) {
    publisher = new RedisClient(redisUrl);
    publisher.onclose = (err) => (serviceLogger ?? logger).warn({ err }, 'redis error');
  }
  return publisher;
};

function getCancelSub(logger: Logger) {
  if (cancelSub) return cancelSub;
  const sub = new RedisClient(redisUrl);
  cancelSub = sub;
  sub.onclose = (err) => (serviceLogger ?? logger).warn({ err }, 'redis error');
  let connected = false;
  sub.onconnect = () => {
    if (!connected) {
      connected = true;
      return;
    }
    for (const [ch, set] of cancelHandlers) {
      for (const fn of set) {
        void sub
          .subscribe(ch, fn)
          .then(async () => {
            if (await getPub(logger).exists(ch)) fn(S.RUN_CANCEL_PAYLOAD, ch);
          })
          .catch((err) => (serviceLogger ?? logger).warn({ err }, 'cancel resubscribe failed'));
      }
    }
  };
  return sub;
}

const RUN_STREAM_TTL_INTERVAL = 64;
const RUN_STREAM_COUNT_MAX = 4096;
const ALWAYS_REFRESH_EVENTS = new Set<S.ChatEvent['type']>([
  'run_started',
  'run_finished',
  'replay_truncated',
  'run_unavailable',
  'error',
  'run_warning',
]);
const runStreamCounts = new Map<string, number>();

function shouldRefreshRunStreamTtl(runId: string, event: S.ChatEvent): boolean {
  const count = runStreamCounts.get(runId) ?? 0;
  if (event.type === 'run_finished') {
    runStreamCounts.delete(runId);
    return true;
  }
  if (!runStreamCounts.has(runId) && runStreamCounts.size >= RUN_STREAM_COUNT_MAX) {
    const oldest = runStreamCounts.keys().next().value;
    if (oldest !== undefined) runStreamCounts.delete(oldest);
  }
  runStreamCounts.set(runId, count + 1);
  return count === 0 || count % RUN_STREAM_TTL_INTERVAL === 0 || ALWAYS_REFRESH_EVENTS.has(event.type);
}

export const publishRun = (runId: string, event: S.ChatEvent, logger: Logger, opts?: { refreshTtl?: boolean }) =>
  appendStreamEvent(getPub(logger), S.runStreamKey(runId), event, {
    refreshTtl: opts?.refreshTtl ?? shouldRefreshRunStreamTtl(runId, event),
  });
export const clearRunCancel = async (runId: string, logger: Logger) => {
  await getPub(logger).send('DEL', [S.runCancelKey(runId)]);
};

export async function publishChannelEventSafely(
  channelId: string,
  event: S.ChannelEvent,
  logger: Logger,
  context: Record<string, unknown> = {},
) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error('channel event publish timed out')), 2_000);
      timer.unref();
    });
    await Promise.race([appendStreamEvent(getPub(logger), S.channelStreamKey(channelId), event), timeout]);
  } catch (err) {
    logger.warn({ err, channelId, ...context }, 'channel event publish failed');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function closeRunnerClient() {
  const clients = [publisher, cancelSub];
  publisher = cancelSub = undefined;
  cancelHandlers.clear();
  runStreamCounts.clear();
  for (const c of clients) {
    if (!c) continue;
    c.onclose = () => undefined;
    c.close();
  }
}

export interface RunCancelHandle {
  readonly ready: Promise<void>;
  readonly isCancelled: boolean;
  onCancel(fn: () => void): () => void;
  close(): void;
}

export function openRunCancel(runId: string, logger: Logger, signal?: AbortSignal): RunCancelHandle {
  const [redis, ch, listeners] = [getCancelSub(logger), S.runCancelKey(runId), new Set<() => void>()];
  let [cancelled, closed] = [Boolean(signal?.aborted), false];
  const trigger = () => {
    if (cancelled || closed) return;
    cancelled = true;
    const cbs = Array.from(listeners);
    listeners.clear();
    for (const fn of cbs) fn();
  };
  const subFn = (_m: string, got: string) => {
    if (got === ch) trigger();
  };
  const set = cancelHandlers.get(ch) ?? new Set();
  set.add(subFn);
  cancelHandlers.set(ch, set);
  signal?.addEventListener('abort', trigger, { once: true });

  const ready = (async () => {
    await redis.subscribe(ch, subFn);
    if (!closed && (await getPub(logger).exists(ch))) trigger();
  })();
  ready.catch(() => undefined);

  return {
    ready,
    get isCancelled() {
      return cancelled || Boolean(signal?.aborted);
    },
    onCancel(fn: () => void) {
      if (cancelled || signal?.aborted) {
        cancelled = true;
        fn();
        return () => undefined;
      }
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      const s = cancelHandlers.get(ch);
      s?.delete(subFn);
      if (s?.size === 0) cancelHandlers.delete(ch);
      signal?.removeEventListener('abort', trigger);
      void Promise.resolve()
        .then(() => redis.unsubscribe(ch, subFn))
        .catch((err) => logger.warn({ err, runId }, 'cancel unsubscribe failed'));
    },
  };
}

function watchRunCancel(
  runId: string,
  logger: Logger,
  onCancel: () => void,
  signal?: AbortSignal,
  external?: RunCancelHandle,
) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const handle = external ?? openRunCancel(runId, logger, signal);
      const unsub = handle.onCancel(onCancel);
      if (external && signal) {
        signal.addEventListener('abort', onCancel, { once: true });
        if (signal.aborted) onCancel();
      }
      return { handle, unsub };
    }),
    ({ handle, unsub }) =>
      Effect.sync(() => {
        unsub();
        if (external && signal) signal.removeEventListener('abort', onCancel);
        if (!external) handle.close();
      }),
  ).pipe(Effect.map(({ handle }) => handle));
}

export function acquireSessionSandbox(
  runId: string,
  manager: Pick<SessionSandboxes, 'acquire'>,
  spec: SessionSandboxSpec,
  signal: AbortSignal,
  logger: Logger,
  externalCancel?: RunCancelHandle,
): Promise<SessionSandboxLease> {
  const msgOf = (t: boolean) =>
    t ? `sandbox acquire timed out after ${ACQUIRE_MS}ms` : 'cancelled during sandbox acquire';
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const cancelled = yield* Deferred.make<void>();
        const aborter = new AbortController();
        const onCancel = () => {
          Deferred.doneUnsafe(cancelled, Exit.succeed(undefined));
          aborter.abort();
        };
        const handle = yield* watchRunCancel(runId, logger, onCancel, signal, externalCancel);
        const isC = () => Deferred.isDoneUnsafe(cancelled) || signal.aborted || handle.isCancelled;
        const deadline = Date.now() + ACQUIRE_MS;
        const prep = yield* Effect.result(
          Effect.raceAllFirst([
            Effect.gen(function* () {
              yield* Effect.tryPromise({ try: () => handle.ready, catch: infraErr });
              return isC() ? 'cancelled' : 'prepared';
            }),
            Deferred.await(cancelled).pipe(Effect.map(() => 'cancelled' as const)),
            Effect.sleep(ACQUIRE_MS).pipe(Effect.map(() => 'timeout' as const)),
          ]),
        );
        if (prep._tag === 'Failure') return yield* Effect.fail(prep.failure);
        if (prep.success !== 'prepared') {
          const isT = prep.success === 'timeout';
          return yield* Effect.fail(new RunFailure(isT ? 'infra' : 'cancelled', msgOf(isT)));
        }
        return yield* Effect.tryPromise({
          try: async () => {
            let timedOut = false;
            const timer = setTimeout(
              () => {
                timedOut = true;
                aborter.abort();
              },
              Math.max(0, deadline - Date.now()),
            );
            try {
              let lease: SessionSandboxLease;
              try {
                lease = await manager.acquire(spec, aborter.signal, runId);
              } catch (err) {
                const c = isC();
                if (err instanceof RunFailure && !timedOut && !c) throw err;
                throw new RunFailure(
                  !timedOut && c ? 'cancelled' : 'infra',
                  timedOut || c ? msgOf(timedOut) : S.errorText(err),
                  err,
                );
              }
              if (!timedOut && !isC()) return lease;
              const [reason, m] = [timedOut ? ('infra' as const) : ('cancelled' as const), msgOf(timedOut)];
              await lease.release({ reuse: false }).catch((ce) => {
                const cause = ce instanceof SandboxCleanupError ? ce : new SandboxCleanupError(lease.sandboxId, m, ce);
                throw new RunFailure(reason, m, cause);
              });
              throw new RunFailure(reason, m);
            } finally {
              clearTimeout(timer);
            }
          },
          catch: (e) => (e instanceof RunFailure ? e : new RunFailure('infra', S.errorText(e), e)),
        });
      }),
    ),
  );
}

function makeSandboxEffect(
  input: SandboxRunInput,
  st: {
    events: S.ChatEvent[];
    qRt?: ReturnType<typeof createQuestionRuntime>;
    pOver: boolean;
  },
) {
  return Effect.gen(function* () {
    const { logger, runId, lease } = input;
    let reported: Partial<Extract<S.ChatEvent, { type: 'run_finished' }>> = {};
    const stderr = { text: '', dropped: 0 };
    const b = { tEvents: 0, tBytes: 0, tOver: false, pBytes: 0 };
    const assignId = createStreamBlockIds();

    const publish = (e: S.ChatEvent) =>
      void publishRun(runId, e, logger).catch((err) => logger.warn({ err, runId }, 'publish failed'));
    const excerpt = (max: number) => {
      const body = S.redactSecrets(stderr.text.slice(-max).trim());
      return !body ? '' : stderr.dropped > 0 || stderr.text.length > max ? `[…stderr truncated]\n${body}` : body;
    };
    const acceptPersisted = (e: S.ChatEvent) => {
      if (st.pOver) return;
      const bytes = Buffer.byteLength(JSON.stringify(e));
      if (st.events.length >= S.RUN_PERSISTED_MAX_EVENTS || b.pBytes + bytes > S.RUN_PERSISTED_MAX_BYTES) {
        st.pOver = true;
        logger.warn(
          { runId, events: st.events.length, persistedBytes: b.pBytes },
          'sandbox persisted event stream overflowed',
        );
        st.events.push({ type: 'error', message: OVERFLOW_MSG });
        return publish({ type: 'replay_truncated', reason: 'budget' });
      }
      b.pBytes += bytes;
      st.events.push(e);
      publish(e);
    };

    const qFailed = yield* Deferred.make<string>();
    const qRt = createQuestionRuntime(runId, input.questions, logger, acceptPersisted, (m) =>
      Deferred.doneUnsafe(qFailed, Exit.succeed(m)),
    );
    st.qRt = qRt;
    const iRt = createInstructionRuntime(runId, input.instructions, logger);
    yield* Effect.addFinalizer(() => Effect.sync(() => iRt.stop()));

    const onEvent = (parsed: S.ChatEvent) => {
      if (Buffer.byteLength(JSON.stringify(parsed)) > S.SUPERVISOR_INPUT_MAX_BYTES) {
        return logger.warn({ runId }, 'sandbox event line exceeded the 8MiB cap, dropped');
      }
      const event = assignId(parsed);
      if (qRt.handle(event)) return;
      const pub = S.redactChatEvent(event);
      if (pub.type === 'run_finished') {
        iRt.stop();
        reported = pub;
        return;
      }
      if (PERSISTABLE.has(pub.type)) return acceptPersisted(pub);
      if (b.tOver) return;
      const bytes = Buffer.byteLength(JSON.stringify(pub));
      if (b.tEvents >= S.RUN_TRANSIENT_MAX_EVENTS || b.tBytes + bytes > S.RUN_TRANSIENT_MAX_BYTES) {
        b.tOver = true;
        logger.warn({ runId, events: b.tEvents, eventBytes: b.tBytes }, 'sandbox event stream overflowed');
        return publish({ type: 'replay_truncated', reason: 'budget' });
      }
      b.tEvents += 1;
      b.tBytes += bytes;
      publish(pub);
    };
    const onStderr = (t: string) => {
      stderr.text += t;
      const ex = stderr.text.length - STDERR_KEEP;
      if (ex > 0) {
        stderr.dropped += ex;
        stderr.text = stderr.text.slice(ex);
      }
      logger.debug({ runId, sandbox: lease.sandboxId }, S.redactSecrets(t));
    };
    const budget = () => ({
      ...(reported.costUsd === undefined ? {} : { costUsd: reported.costUsd }),
      ...(reported.turns === undefined ? {} : { turns: reported.turns }),
      ...(reported.sessionId === undefined ? {} : { sessionId: reported.sessionId }),
      ...(reported.inputTokens === undefined ? {} : { inputTokens: reported.inputTokens }),
      ...(reported.outputTokens === undefined ? {} : { outputTokens: reported.outputTokens }),
    });

    const cancelled = yield* Deferred.make<void>();
    const onCancelled = () => Deferred.doneUnsafe(cancelled, Exit.succeed(undefined));
    const handle = yield* watchRunCancel(runId, logger, onCancelled, input.signal, input.cancel);
    let execution: SandboxExecution | undefined;
    let startRequested = false;
    qRt.attach((cmd) => execution?.send(cmd), new Date(Date.now() + input.timeoutMs));

    const startLease = () => {
      startRequested = true;
      return lease.start({ runId, task: input.task, env: input.env, onEvent, onStderr });
    };
    const starting = yield* Effect.result(
      Effect.raceAllFirst([
        Effect.gen(function* () {
          yield* Effect.tryPromise({ try: () => handle.ready, catch: infraErr });
          if (Deferred.isDoneUnsafe(cancelled) || input.signal?.aborted || handle.isCancelled) {
            return { kind: 'cancelled' as const };
          }
          const exec = yield* Effect.tryPromise({ try: startLease, catch: infraErr });
          return { kind: 'started' as const, execution: exec };
        }),
        Deferred.await(cancelled).pipe(Effect.map(() => ({ kind: 'cancelled' as const }))),
        Effect.sleep(ACQUIRE_MS).pipe(Effect.map(() => ({ kind: 'startup_timeout' as const }))),
      ]),
    );
    if (starting._tag === 'Failure') {
      const msg = starting.failure.message;
      return {
        ...budget(),
        status: 'failed' as const,
        sandboxId: lease.sandboxId,
        settlement: { state: 'unconfirmed' as const, error: msg },
        error: msg,
        failure: starting.failure,
        events: st.events,
      };
    }
    if (starting.success.kind !== 'started') {
      const isC = starting.success.kind === 'cancelled';
      const error = isC ? 'cancelled before runner start ACK' : 'runner start ACK timed out';
      const settlement: S.ExecutionSettlement = startRequested
        ? { state: 'unconfirmed', error }
        : { state: 'stopped', code: 0, signal: null };
      return {
        ...budget(),
        status: isC ? ('cancelled' as const) : ('failed' as const),
        sandboxId: lease.sandboxId,
        settlement,
        events: st.events,
        failure: new RunFailure(isC ? 'cancelled' : 'infra', error),
        ...(isC ? {} : { error }),
      };
    }

    const active = starting.success.execution;
    execution = active;
    qRt.attach((cmd) => execution?.send(cmd), new Date(Date.now() + input.timeoutMs));
    iRt.attach((cmd) => execution?.send(cmd) ?? false);

    const waitDone = () =>
      active.done.catch((e): S.ExecutionSettlement => ({ state: 'unconfirmed', error: S.errorText(e) }));
    const res = yield* Effect.raceAll([
      Effect.promise(waitDone).pipe(Effect.map((settlement) => ({ kind: 'done' as const, settlement }))),
      Deferred.await(cancelled).pipe(Effect.map(() => ({ kind: 'cancelled' as const }))),
      Effect.sleep(input.timeoutMs).pipe(Effect.map(() => ({ kind: 'timeout' as const }))),
      Deferred.await(qFailed).pipe(Effect.map((message) => ({ kind: 'question_failed' as const, message }))),
    ]);
    const cancelRun = async (): Promise<S.ExecutionSettlement> => {
      try {
        const c = await active.cancel();
        return c.state !== 'stopped' ? c : await active.done;
      } catch (e) {
        return { state: 'unconfirmed', error: S.errorText(e) };
      }
    };
    const settlement = res.kind === 'done' ? res.settlement : yield* Effect.promise(cancelRun);
    const base = { sandboxId: lease.sandboxId, settlement, events: st.events, ...budget() };
    const failWith = (
      status: S.TerminalRunStatus,
      reason: RunFailure['reason'],
      error?: string,
    ): SandboxRunOutcome => ({
      ...base,
      status,
      ...(error === undefined ? {} : { error }),
      failure: new RunFailure(reason, error ?? status),
    });

    if (res.kind === 'cancelled') return failWith('cancelled', 'cancelled');
    if (res.kind === 'timeout') return failWith('timeout', 'timeout', `sandbox timed out after ${input.timeoutMs}ms`);
    if (res.kind === 'question_failed') return failWith('failed', 'infra', `问题状态读取失败：${res.message}`);
    if (settlement.state === 'stopped' && (settlement.code !== 0 || settlement.signal !== null)) {
      const m = `sandbox runner exited abnormally (code ${settlement.code}, signal ${settlement.signal})`;
      return failWith('failed', 'sandbox', m);
    }
    if (reported.status === undefined) {
      const d =
        settlement.state === 'unconfirmed'
          ? settlement.error
          : `sandbox exited without run_finished (code ${settlement.code})`;
      const s = excerpt(2_000);
      return failWith('failed', 'sandbox', s ? `${d}: ${s}` : d);
    }
    if (reported.status !== 'succeeded') {
      const s = excerpt(STDERR_KEEP);
      if (s)
        logger.warn(
          { runId, sandbox: lease.sandboxId, status: reported.status, stderr: s },
          'sandbox stderr on failed run',
        );
    }
    const pFail = st.pOver && reported.status === 'succeeded' ? new RunFailure('agent', OVERFLOW_MSG) : undefined;
    const failure =
      pFail ??
      (reported.status !== 'succeeded'
        ? new RunFailure(reported.failureKind ?? 'agent', reported.error ?? 'agent failed')
        : undefined);
    const error = pFail ? pFail.message : reported.error;
    return {
      ...base,
      status: pFail ? 'failed' : reported.status,
      ...(error === undefined ? {} : { error }),
      ...(failure === undefined ? {} : { failure }),
    };
  });
}

export async function runInSandbox(input: SandboxRunInput): Promise<SandboxRunOutcome> {
  const st: { events: S.ChatEvent[]; qRt?: ReturnType<typeof createQuestionRuntime>; pOver: boolean } = {
    events: [],
    pOver: false,
  };
  let out: SandboxRunOutcome = await Effect.runPromise(Effect.scoped(makeSandboxEffect(input, st)));
  if (st.qRt) {
    await st.qRt.settle(out.status === 'succeeded' ? 'finished' : out.status);
    if (out.status === 'succeeded' && st.pOver) {
      out = {
        ...out,
        status: 'failed',
        error: OVERFLOW_MSG,
        failure: new RunFailure('agent', OVERFLOW_MSG),
      };
    }
    const qErr = st.qRt.error();
    if (qErr) out = { ...out, error: `${out.error ?? out.status}；问题记录失败：${qErr}` };
  }
  if (out.status === 'failed' || out.status === 'timeout' || out.settlement.state !== 'stopped') {
    try {
      await input.lease.release({ reuse: false });
      out = {
        ...out,
        leaseReleased: true,
        settlement: { state: 'stopped', code: null, signal: null },
      };
    } catch (err) {
      const error = S.errorText(err);
      input.logger.warn({ err, runId: input.runId, sandbox: input.lease.sandboxId }, 'sandbox cleanup failed');
      const failure = out.failure ? new RunFailure(out.failure.reason, out.failure.message, err) : undefined;
      out = {
        ...out,
        leaseReleased: true,
        settlement: { state: 'unconfirmed', error },
        cleanupError: error,
        ...(failure ? { failure } : {}),
      };
    }
  }
  return out;
}
