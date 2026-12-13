import { appendStreamEvent, isRetryableFailure, RunFailure } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import type { Database } from '@agentport/db';
import * as S from '@agentport/shared';
import { RedisClient } from 'bun';

import { createInstructionRuntime, createQuestionRuntime, createStreamBlockIds } from './runner-runtimes.js';
import { SandboxCleanupError } from './sandbox/docker.js';
import type {
  SandboxExecution,
  SessionSandboxes,
  SessionSandboxLease,
  SessionSandboxSpec,
} from './sandbox/sessions.js';

const EVENT_COMPACT_CHUNK_BYTES = 64 * 1024;
const EVENT_TEXT_ENCODER = new TextEncoder();
const EVENT_TEXT_DECODER = new TextDecoder();

/**
 * 紧凑运行期持久化事件缓冲：
 * - 按 toolUseId 原地去重 question_updated、跳过空白 assistant_text，不滞留无落库价值的条目；
 * - 单批超过 64 KiB 时立即以原生 Zstd 压缩为堆外紧凑 Uint8Array 块并释放 JS 对象，大幅压低长 run 堆峰值；
 * - 落库时通过 drain() 逐块解压并即时丢弃已消费块，确保单次遍历即可完成消息与 OpenUI 持久化。
 */
export class PersistedEventBuffer {
  private readonly chunks: Uint8Array[] = [];
  private readonly pending: S.ChatEvent[] = [];
  private readonly questions = new Map<string, S.PublicRunQuestion>();
  private pendingBytes = 0;
  private compressedBytesTotal = 0;
  private _hasToolActivity = false;
  private _forkedSessionId: string | undefined;

  get hasToolActivity(): boolean {
    return this._hasToolActivity;
  }
  get forkedSessionId(): string | undefined {
    return this._forkedSessionId;
  }
  get chunkCount(): number {
    return this.chunks.length;
  }
  get compressedBytes(): number {
    return this.compressedBytesTotal;
  }

  push(event: S.ChatEvent, approxBytes: number): void {
    if (event.type === 'question_updated') {
      this.questions.set(event.question.toolUseId, event.question);
      return;
    }
    if (event.type === 'session_forked') {
      this._forkedSessionId ??= event.sessionId;
      return;
    }
    if (event.type === 'assistant_text' && event.text.trim().length === 0) return;
    if (event.type === 'tool_start' || event.type === 'tool_result') this._hasToolActivity = true;
    this.pending.push(event);
    this.pendingBytes += approxBytes;
    if (this.pendingBytes >= EVENT_COMPACT_CHUNK_BYTES) this.compactPending();
  }

  private compactPending(): void {
    if (this.pending.length === 0) return;
    const ndjson = this.pending.map((e) => JSON.stringify(e)).join('\n');
    this.pending.length = 0;
    this.pendingBytes = 0;
    const compressed = Bun.zstdCompressSync(EVENT_TEXT_ENCODER.encode(ndjson), { level: 1 });
    this.chunks.push(compressed);
    this.compressedBytesTotal += compressed.byteLength;
  }

  *drain(): Generator<S.ChatEvent> {
    while (this.chunks.length > 0) {
      const chunk = this.chunks.shift();
      if (!chunk) break;
      this.compressedBytesTotal = Math.max(0, this.compressedBytesTotal - chunk.byteLength);
      const raw = EVENT_TEXT_DECODER.decode(Bun.zstdDecompressSync(chunk));
      for (const line of raw.split('\n')) {
        if (line) yield JSON.parse(line) as S.ChatEvent;
      }
    }
    for (const ev of this.pending.splice(0)) yield ev;
    this.pendingBytes = 0;
    for (const question of this.questions.values()) yield { type: 'question_updated', question };
    this.questions.clear();
    if (this._forkedSessionId !== undefined) {
      const sid = this._forkedSessionId;
      this._forkedSessionId = undefined;
      yield { type: 'session_forked', sessionId: sid };
    }
  }

  clear(): void {
    this.chunks.length = 0;
    this.pending.length = 0;
    this.questions.clear();
    this.pendingBytes = 0;
    this.compressedBytesTotal = 0;
  }
}

export function takeOutcomeEvents(outcome: SandboxRunOutcome): Iterable<S.ChatEvent> {
  if (outcome.eventBuffer) return outcome.eventBuffer.drain();
  const list = outcome.events.splice(0);
  return list;
}

export function releaseOutcomeEvents(outcome: SandboxRunOutcome): void {
  outcome.eventBuffer?.clear();
  outcome.events.length = 0;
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
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  ttftMs?: number;
  durationApiMs?: number;
  terminalReason?: string;
  startupFailureReason?: string;
  error?: string;
  failure?: RunFailure;
  cleanupError?: string;
  hasToolActivity?: boolean;
  forkedSessionId?: string;
  eventBuffer?: PersistedEventBuffer;
  events: S.ChatEvent[];
}
export interface RunCancelHandle {
  readonly ready: Promise<void>;
  readonly isCancelled: boolean;
  onCancel(fn: () => void): () => void;
  close(): void;
}

export const isRetryable = (o: SandboxRunOutcome) =>
  o.settlement.state === 'stopped' && !o.cleanupError && Boolean(o.failure && isRetryableFailure(o.failure));
export const defined = <T extends Record<string, unknown>>(obj: T) =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

export async function releaseLeaseNoReuse(
  lease: SessionSandboxLease,
  target: SandboxRunOutcome,
  logger: Logger,
  logErr: boolean,
  runId?: string,
) {
  try {
    await lease.release({ reuse: false });
    target.settlement = { state: 'stopped', code: null, signal: null };
  } catch (err) {
    target.cleanupError = S.errorText(err);
    target.settlement = { state: 'unconfirmed', error: target.cleanupError };
    if (logErr) {
      if (runId) logger.warn({ err, runId, sandbox: lease.sandboxId }, 'sandbox cleanup failed');
      else logger.error({ err }, 'sandbox cleanup failed');
    }
    if (runId && target.failure) target.failure = new RunFailure(target.failure.reason, target.failure.message, err);
  }
}

const [OVERFLOW_MSG, STDERR_KEEP, ACQUIRE_MS] = ['完整输出超过保存上限，已保存部分结果', 16 * 1024, 30_000];
const PERSISTABLE = new Set('assistant_text tool_start tool_input tool_result session_forked'.split(' '));
const ALWAYS_REFRESH = new Set(
  'run_started run_finished replay_truncated run_unavailable error run_warning'.split(' '),
);
const infraErr = (e: unknown) => new RunFailure('infra', S.errorText(e));
const unconfirmed = (e: unknown): S.ExecutionSettlement => ({ state: 'unconfirmed', error: S.errorText(e) });

let redisUrl = 'redis://localhost:6379';
let [serviceLogger, publisher, cancelSub]: [Logger?, RedisClient?, RedisClient?] = [];
let createRedisClient: ((url: string) => RedisClient) | undefined;
type WakeChannelEntry = {
  listeners: Set<() => void>;
  onMsg: (msg: string, ch: string) => void;
  ready: Promise<void>;
  subscribed: () => boolean;
};
const [cancelHandlers, wakeHandlers, runStreamCounts] = [
  new Map<string, Set<(msg: string, ch: string) => void>>(),
  new Map<string, WakeChannelEntry>(),
  new Map<string, number>(),
];

export function configureRunnerClient(url: string, logger?: Logger, createClient?: (url: string) => RedisClient) {
  redisUrl = url;
  if (logger) serviceLogger = logger;
  if (createClient !== undefined) createRedisClient = createClient;
}
const openRedis = (logger: Logger) => {
  const c = createRedisClient ? createRedisClient(redisUrl) : new RedisClient(redisUrl);
  c.onclose = (err) => (serviceLogger ?? logger).warn({ err }, 'redis error');
  return c;
};
const getPub = (logger: Logger) => (publisher ??= openRedis(logger));

function getCancelSub(logger: Logger) {
  if (cancelSub) return cancelSub;
  const sub = (cancelSub = openRedis(logger));
  let connected = false;
  sub.onconnect = () => {
    if (!connected) return void (connected = true);
    const onErr = (err: unknown) => (serviceLogger ?? logger).warn({ err }, 'cancel resubscribe failed');
    for (const [ch, set] of cancelHandlers) {
      for (const fn of set) {
        const check = async () => {
          if (await getPub(logger).exists(ch)) fn(S.RUN_CANCEL_PAYLOAD, ch);
        };
        void sub.subscribe(ch, fn).then(check).catch(onErr);
      }
    }
    const onWakeErr = (err: unknown) => (serviceLogger ?? logger).warn({ err }, 'wake resubscribe failed');
    for (const [ch, entry] of wakeHandlers) {
      void sub.subscribe(ch, entry.onMsg).then(() => {
        for (const fn of entry.listeners) fn();
      }, onWakeErr);
    }
  };
  return sub;
}

function shouldRefreshTtl(runId: string, event: S.ChatEvent): boolean {
  const count = runStreamCounts.get(runId) ?? 0;
  if (event.type === 'run_finished') return runStreamCounts.delete(runId) || true;
  if (!runStreamCounts.has(runId) && runStreamCounts.size >= 4096) {
    const oldest = runStreamCounts.keys().next().value;
    if (oldest !== undefined) runStreamCounts.delete(oldest);
  }
  runStreamCounts.set(runId, count + 1);
  return count === 0 || count % 64 === 0 || ALWAYS_REFRESH.has(event.type);
}

async function raceTimeout<T>(branches: readonly Promise<T>[], ms: number, onTimeout: () => T, unref = false) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const to = new Promise<T>((r) => {
      timer = setTimeout(() => r(onTimeout()), ms);
      if (unref) timer.unref();
    });
    return await Promise.race([...branches, to]);
  } finally {
    clearTimeout(timer);
  }
}

export const publishRun = (
  runId: string,
  event: S.ChatEvent,
  logger: Logger,
  opts?: { refreshTtl?: boolean; serialized?: string },
) =>
  appendStreamEvent(getPub(logger), S.runStreamKey(runId), event, {
    refreshTtl: opts?.refreshTtl ?? shouldRefreshTtl(runId, event),
    ...(opts?.serialized !== undefined ? { serialized: opts.serialized } : {}),
  });
export const clearRunCancel = async (runId: string, logger: Logger) => {
  await getPub(logger).send('DEL', [S.runCancelKey(runId)]);
};
export async function publishChannelEventSafely(
  chId: string,
  event: S.ChannelEvent,
  logger: Logger,
  ctx: Record<string, unknown> = {},
) {
  try {
    const pub = appendStreamEvent(getPub(logger), S.channelStreamKey(chId), event).then(() => false);
    if (await raceTimeout([pub], 2_000, () => true, true)) throw new Error('channel event publish timed out');
  } catch (err) {
    logger.warn({ err, channelId: chId, ...ctx }, 'channel event publish failed');
  }
}
export async function closeRunnerClient() {
  const clients = [publisher, cancelSub];
  publisher = cancelSub = undefined;
  createRedisClient = undefined;
  cancelHandlers.clear();
  wakeHandlers.clear();
  runStreamCounts.clear();
  for (const c of clients) {
    if (!c) continue;
    c.onclose = () => undefined;
    c.close();
  }
}

export function openRunWake(runId: string, onWake: () => void, logger: Logger) {
  const [redis, ch] = [getCancelSub(logger), S.runWakeKey(runId)];
  let entry = wakeHandlers.get(ch);
  if (!entry) {
    const listeners = new Set<() => void>();
    const onMsg = () => {
      for (const fn of listeners) fn();
    };
    let subscribed = false;
    const cur: WakeChannelEntry = { listeners, onMsg, ready: Promise.resolve(), subscribed: () => subscribed };
    cur.ready = redis.subscribe(ch, onMsg).then(
      () => {
        subscribed = true;
      },
      (err) => {
        if (wakeHandlers.get(ch) === cur) wakeHandlers.delete(ch);
        logger.warn({ err, runId }, 'run wake subscribe failed');
      },
    );
    wakeHandlers.set(ch, (entry = cur));
  }
  entry.listeners.add(onWake);
  let closed = false;
  return {
    ready: entry.ready,
    close() {
      if (closed) return;
      closed = true;
      if (wakeHandlers.get(ch) !== entry) return;
      entry.listeners.delete(onWake);
      if (entry.listeners.size === 0) {
        wakeHandlers.delete(ch);
        void entry.ready
          .catch(() => undefined)
          .then(() => (entry.subscribed() && cancelSub === redis ? redis.unsubscribe(ch, entry.onMsg) : undefined))
          .catch((err) => logger.warn({ err, runId }, 'run wake unsubscribe failed'));
      }
    },
  };
}

export function openRunCancel(runId: string, logger: Logger, signal?: AbortSignal): RunCancelHandle {
  const [redis, ch, ac] = [getCancelSub(logger), S.runCancelKey(runId), new AbortController()];
  let [closed, subscribed] = [false, false];
  const trigger = () => {
    if (!closed) ac.abort();
  };
  if (signal?.aborted) ac.abort();
  else signal?.addEventListener('abort', trigger, { once: true });
  const subFn = (_m: string, got: string) => {
    if (got === ch) trigger();
  };
  cancelHandlers.set(ch, (cancelHandlers.get(ch) ?? new Set()).add(subFn));
  const ready = (async () => {
    await redis.subscribe(ch, subFn);
    subscribed = true;
    if (!closed && (await getPub(logger).exists(ch))) trigger();
  })();
  ready.catch(() => undefined);
  return {
    ready,
    get isCancelled() {
      return ac.signal.aborted || Boolean(signal?.aborted);
    },
    onCancel(fn) {
      if (ac.signal.aborted || signal?.aborted) {
        trigger();
        fn();
        return () => undefined;
      }
      ac.signal.addEventListener('abort', fn, { once: true });
      return () => ac.signal.removeEventListener('abort', fn);
    },
    close() {
      if (closed) return;
      closed = true;
      const s = cancelHandlers.get(ch);
      s?.delete(subFn);
      if (s?.size === 0) cancelHandlers.delete(ch);
      signal?.removeEventListener('abort', trigger);
      void ready
        .catch(() => undefined)
        .then(() => (subscribed && cancelSub === redis ? redis.unsubscribe(ch, subFn) : undefined))
        .catch((err) => logger.warn({ err, runId }, 'cancel unsubscribe failed'));
    },
  };
}

export async function acquireSessionSandbox(
  runId: string,
  mgr: Pick<SessionSandboxes, 'acquire'>,
  spec: SessionSandboxSpec,
  cancel: RunCancelHandle,
) {
  const failAcq = (t: boolean, cause?: unknown) =>
    new RunFailure(
      t ? 'infra' : 'cancelled',
      t ? `sandbox acquire timed out after ${ACQUIRE_MS}ms` : 'cancelled during sandbox acquire',
      cause,
    );
  const aborter = new AbortController();
  let timedOut = false;
  const unsub = cancel.onCancel(() => aborter.abort());
  const timer = setTimeout(() => {
    timedOut = true;
    aborter.abort();
  }, ACQUIRE_MS);
  const aborted = new Promise<void>((r) =>
    aborter.signal.aborted ? r() : aborter.signal.addEventListener('abort', () => r(), { once: true }),
  );
  try {
    if (cancel.isCancelled) throw failAcq(false);
    const readyP = cancel.ready.catch((e) => {
      aborter.abort();
      throw infraErr(e);
    });
    void readyP.catch(() => undefined);
    const acqP = mgr.acquire(spec, aborter.signal, runId).catch((err: unknown) => {
      const c = cancel.isCancelled;
      if (err instanceof RunFailure && !timedOut && !c) throw err;
      throw timedOut || c ? failAcq(timedOut, err) : new RunFailure('infra', S.errorText(err), err);
    });
    const [readyRes, acqRes] = await Promise.allSettled([Promise.race([readyP, aborted]), acqP]);
    if (acqRes.status === 'fulfilled') {
      const lease = acqRes.value;
      if (readyRes.status === 'fulfilled' && !timedOut && !cancel.isCancelled) return lease;
      const f = readyRes.status === 'rejected' ? infraErr(readyRes.reason) : failAcq(timedOut);
      await lease.release({ reuse: false }).catch((ce) => {
        const cause = ce instanceof SandboxCleanupError ? ce : new SandboxCleanupError(lease.sandboxId, f.message, ce);
        throw new RunFailure(f.reason, f.message, cause);
      });
      throw f;
    }
    if (readyRes.status === 'rejected' && !timedOut && !cancel.isCancelled) throw readyRes.reason;
    throw acqRes.reason;
  } catch (e) {
    throw e instanceof RunFailure ? e : new RunFailure('infra', S.errorText(e), e);
  } finally {
    clearTimeout(timer);
    unsub();
  }
}

export async function runInSandbox(input: {
  db: Database;
  run: { id: string; initiatedBy: string | null; channelId: string | null };
  timeoutMs: number;
  task: S.SandboxTaskInput;
  lease: SessionSandboxLease;
  env: Record<string, string>;
  cancel: RunCancelHandle;
  logger: Logger;
}): Promise<SandboxRunOutcome> {
  const { db, run, logger, lease, cancel, timeoutMs } = input;
  const runId = run.id;
  const eventBuffer = new PersistedEventBuffer();
  let reported: Partial<Extract<S.ChatEvent, { type: 'run_finished' }>> = {};
  const stderr = { text: '', dropped: 0 };
  const [pB, tB] = [
    { n: 0, b: 0, over: false },
    { n: 0, b: 0, over: false },
  ];
  const assignId = createStreamBlockIds();
  const publishSerialized = (refreshTtl: boolean, serialized: string) =>
    void appendStreamEvent(getPub(logger), S.runStreamKey(runId), undefined, { refreshTtl, serialized }).catch((err) =>
      logger.warn({ err, runId }, 'publish failed'),
    );
  const publish = (e: S.ChatEvent, serialized?: string) =>
    publishSerialized(shouldRefreshTtl(runId, e), serialized ?? JSON.stringify(e));
  const excerpt = (max: number) => {
    const body = S.redactSecrets(stderr.text.slice(-max).trim());
    return !body ? '' : stderr.dropped > 0 || stderr.text.length > max ? `[…stderr truncated]\n${body}` : body;
  };
  const accept = (persist: boolean, e: S.ChatEvent) => {
    const st = persist ? pB : tB;
    if (st.over) return;
    const [maxE, maxB] = persist
      ? [S.RUN_PERSISTED_MAX_EVENTS, S.RUN_PERSISTED_MAX_BYTES]
      : [S.RUN_TRANSIENT_MAX_EVENTS, S.RUN_TRANSIENT_MAX_BYTES];
    const serialized = JSON.stringify(e);
    const sz = Buffer.byteLength(serialized);
    if (st.n >= maxE || st.b + sz > maxB) {
      st.over = true;
      const msg = persist ? 'sandbox persisted event stream overflowed' : 'sandbox event stream overflowed';
      logger.warn({ runId, events: st.n, [persist ? 'persistedBytes' : 'eventBytes']: st.b }, msg);
      return publish({ type: 'replay_truncated', reason: 'budget' });
    }
    st.n += 1;
    st.b += sz;
    if (persist) eventBuffer.push(e, sz);
    publishSerialized(shouldRefreshTtl(runId, e), serialized);
  };
  const qFailed = Promise.withResolvers<string>();
  const subscribeWake = (fn: () => void) => openRunWake(runId, fn, logger);
  const qRt = createQuestionRuntime(
    db,
    run,
    logger,
    (e) => accept(true, e),
    (m) => qFailed.resolve(m),
    subscribeWake,
  );
  const iRt = createInstructionRuntime(db, runId, run.channelId !== null, logger, subscribeWake);
  const mkOut = (
    status: S.TerminalRunStatus,
    settlement: S.ExecutionSettlement,
    error?: string,
    failure?: RunFailure,
  ): SandboxRunOutcome => {
    const {
      costUsd,
      turns,
      sessionId,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      ttftMs,
      durationApiMs,
      terminalReason,
      startupFailureReason,
    } = reported;
    const opt = defined({
      costUsd,
      turns,
      sessionId,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      ttftMs,
      durationApiMs,
      terminalReason,
      startupFailureReason,
      error,
      failure,
    });
    return {
      sandboxId: lease.sandboxId,
      settlement,
      eventBuffer,
      events: [],
      status,
      ...(eventBuffer.hasToolActivity ? { hasToolActivity: true } : {}),
      ...(eventBuffer.forkedSessionId ? { forkedSessionId: eventBuffer.forkedSessionId } : {}),
      ...opt,
    };
  };
  const onEvent = (parsed: S.ChatEvent) => {
    const event = assignId(parsed);
    if (qRt.handle(event)) return;
    const pub = S.redactChatEvent(event);
    if (pub.type === 'run_finished') {
      iRt.stop();
      reported = pub;
      return;
    }
    accept(PERSISTABLE.has(pub.type), pub);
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
  let unsubCancel = () => {};
  const cancelled = new Promise<'cancelled'>((r) => {
    unsubCancel = cancel.onCancel(() => r('cancelled'));
  });

  const execute = async (): Promise<SandboxRunOutcome> => {
    try {
      let [exec, startRequested, startSettled]: [SandboxExecution | undefined, boolean, boolean] = [
        undefined,
        false,
        false,
      ];
      qRt.attach((cmd) => exec?.send(cmd), new Date(Date.now() + timeoutMs));
      const startRunner = async (): Promise<SandboxExecution | 'cancelled'> => {
        await cancel.ready;
        if (startSettled || cancel.isCancelled) return 'cancelled';
        startRequested = true;
        return lease.start({ runId, task: input.task, env: input.env, onEvent, onStderr });
      };
      type StartRace = SandboxExecution | 'cancelled' | 'timeout';
      let started: StartRace;
      try {
        if (cancel.isCancelled) {
          started = 'cancelled';
        } else {
          const startP = startRunner();
          void startP.catch(() => undefined);
          started = await raceTimeout<StartRace>([startP, cancelled], ACQUIRE_MS, () => 'timeout');
        }
      } catch (err) {
        const f = infraErr(err);
        return mkOut('failed', { state: 'unconfirmed', error: f.message }, f.message, f);
      } finally {
        startSettled = true;
      }
      if (typeof started === 'string') {
        const isC = started === 'cancelled';
        const err = isC ? 'cancelled before runner start ACK' : 'runner start ACK timed out';
        const s: S.ExecutionSettlement = startRequested
          ? { state: 'unconfirmed', error: err }
          : { state: 'stopped', code: 0, signal: null };
        return mkOut(
          isC ? 'cancelled' : 'failed',
          s,
          isC ? undefined : err,
          new RunFailure(isC ? 'cancelled' : 'infra', err),
        );
      }
      const active = (exec = started);
      qRt.attach((cmd) => exec?.send(cmd), new Date(Date.now() + timeoutMs));
      iRt.attach((cmd) => exec?.send(cmd) ?? false);
      type RunRace = S.ExecutionSettlement | 'cancelled' | 'timeout' | { qErr: string };
      const res = await raceTimeout<RunRace>(
        [active.done.catch(unconfirmed), cancelled, qFailed.promise.then((qErr) => ({ qErr }))],
        timeoutMs,
        () => 'timeout',
      );
      const cancelExec = async (): Promise<S.ExecutionSettlement> => {
        try {
          const c = await active.cancel();
          return c.state !== 'stopped' ? c : await active.done;
        } catch (e) {
          return unconfirmed(e);
        }
      };
      const settlement = typeof res === 'object' && 'state' in res ? res : await cancelExec();
      const fail = (status: S.TerminalRunStatus, reason: RunFailure['reason'], error?: string) =>
        mkOut(status, settlement, error, new RunFailure(reason, error ?? status));
      if (res === 'cancelled') return fail('cancelled', 'cancelled');
      if (res === 'timeout') return fail('timeout', 'timeout', `sandbox timed out after ${timeoutMs}ms`);
      if (typeof res === 'object' && 'qErr' in res) return fail('failed', 'infra', `问题状态读取失败：${res.qErr}`);
      if (settlement.state === 'stopped' && (settlement.code !== 0 || settlement.signal !== null))
        return fail(
          'failed',
          'sandbox',
          `sandbox runner exited abnormally (code ${settlement.code}, signal ${settlement.signal})`,
        );
      const rs = reported.status;
      if (rs === undefined) {
        const d =
          settlement.state === 'unconfirmed'
            ? settlement.error
            : `sandbox exited without run_finished (code ${settlement.code})`;
        const s = excerpt(2_000);
        return fail('failed', 'sandbox', s ? `${d}: ${s}` : d);
      }
      if (rs !== 'succeeded') {
        const s = excerpt(STDERR_KEEP);
        if (s) logger.warn({ runId, sandbox: lease.sandboxId, status: rs, stderr: s }, 'sandbox stderr on failed run');
      }
      const pFail = pB.over && rs === 'succeeded' ? new RunFailure('agent', OVERFLOW_MSG) : undefined;
      const failure =
        pFail ??
        (rs !== 'succeeded'
          ? new RunFailure(reported.failureKind ?? 'agent', reported.error ?? 'agent failed')
          : undefined);
      return mkOut(pFail ? 'failed' : rs, settlement, pFail ? pFail.message : reported.error, failure);
    } finally {
      unsubCancel();
      iRt.stop();
    }
  };

  let out = await execute();
  await qRt.settle(out.status === 'succeeded' ? 'finished' : out.status);
  if (eventBuffer.hasToolActivity) out.hasToolActivity = true;
  if (eventBuffer.forkedSessionId) out.forkedSessionId = eventBuffer.forkedSessionId;
  if (out.status === 'succeeded' && pB.over)
    out = { ...out, status: 'failed', error: OVERFLOW_MSG, failure: new RunFailure('agent', OVERFLOW_MSG) };
  const qErr = qRt.error();
  if (qErr) out = { ...out, error: `${out.error ?? out.status}；问题记录失败：${qErr}` };
  if (out.status === 'failed' || out.status === 'timeout' || out.settlement.state !== 'stopped') {
    out.leaseReleased = true;
    await releaseLeaseNoReuse(lease, out, logger, true, runId);
  }
  return out;
}
