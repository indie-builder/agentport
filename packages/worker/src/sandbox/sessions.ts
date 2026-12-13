import { RunFailure } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import * as S from '@agentport/shared';

import { readChunks, type Sandbox, SandboxCleanupError, type SandboxProvider } from './docker.js';

export type RuntimeEnvironmentResolver = (
  environmentId: string | null,
  versionId?: string | null,
) => Promise<S.ResolvedRuntimeEnvironment>;
export interface SessionSandboxSpec {
  agentId: string;
  conversationId: string;
  runtimeEnvironmentId: string | null;
  runtimeEnvironmentVersionId?: string | null;
  workspaceDir: string;
  outputsDir: string;
  inputsDir: string;
  memoryDir?: string;
  memoryWritable?: boolean;
  sessionsDir: string;
  personalDir?: string;
  subAgentMemoryDirs?: Array<{ slug: string; memoryDir: string }>;
}
export interface SandboxExecution {
  done: Promise<S.ExecutionSettlement>;
  send(command: S.SandboxInputCommand): boolean;
  cancel(): Promise<S.ExecutionSettlement>;
}
export interface SessionSandboxLease {
  sandboxId: string;
  sessionToken: string;
  runtimeEnvironment: S.ResolvedRuntimeEnvironment;
  start(input: {
    runId: string;
    task: S.SandboxTaskInput;
    env: Record<string, string>;
    onEvent(event: S.ChatEvent): void;
    onStderr(text: string): void;
  }): Promise<SandboxExecution>;
  release(input: { reuse: boolean }): Promise<void>;
}

const CANCEL_GRACE_MS = S.SUPERVISOR_CANCEL_GRACE_MS + 2_000;
const IDLE_RETRY_MS = 30_000;
const MAX_DESTROY_RETRIES = 3;
const CAPACITY_WAIT_MS = 25_000;
const DEFAULT_WARM_RUNNER_TTL_MS = 15_000;
const DEFAULT_MAX_WARM_SHELLS = 2;
const abortErr = () => Object.assign(new Error('session sandbox acquire aborted'), { name: 'AbortError' });
const unconfirmed = (error: string): S.ExecutionSettlement => ({ state: 'unconfirmed', error });
const cleanupFail = (id: string, why: string, cause: unknown) =>
  new SandboxCleanupError(id, `session sandbox ${id} cleanup failed after ${why}: ${S.errorText(cause)}`, cause);
const track = <T>(set: Set<Promise<unknown>>, p: Promise<T>): Promise<T> => {
  set.add(p);
  const done = () => void set.delete(p);
  void p.then(done, done);
  return p;
};

const makeExec = (i: Parameters<SessionSandboxLease['start']>[0]) => {
  const done = Promise.withResolvers<S.ExecutionSettlement>();
  return {
    runId: i.runId,
    started: Promise.withResolvers<void>() as PromiseWithResolvers<void> | null,
    done: done.promise,
    resolveDone: done.resolve as ((s: S.ExecutionSettlement) => void) | null,
    cancelling: null as Promise<S.ExecutionSettlement> | null,
    onEvent: (event: S.ChatEvent) => i.onEvent(event),
    onStderr: (text: string) => i.onStderr(text),
  };
};
type ActiveExecution = ReturnType<typeof makeExec>;

const makeEntry = (spec: SessionSandboxSpec, runId: string | null) => {
  const readyWait = Promise.withResolvers<void>();
  void readyWait.promise.catch(() => undefined);
  return {
    conversationId: spec.conversationId,
    sessionToken: `stok_${crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true })}`,
    spec,
    sandbox: null as Sandbox | null,
    runtimeEnvironment: null as S.ResolvedRuntimeEnvironment | null,
    currentRunId: runId,
    leaseHeld: true,
    slotHeld: false,
    alive: true,
    broken: null as Error | null,
    destroying: null as Promise<void> | null,
    prewarming: null as Promise<void> | null,
    idleTimer: null as NodeJS.Timeout | null,
    active: null as ActiveExecution | null,
    readyWait: readyWait as PromiseWithResolvers<void> | null,
    lastUsedSeq: 0,
  };
};
type SessionEntry = ReturnType<typeof makeEntry>;

const isBusy = (e: SessionEntry) => Boolean(e.active || (e.leaseHeld && !e.broken && !e.destroying));
const writableChild = (e: SessionEntry) => {
  const c = e.sandbox?.child;
  return c && c.exitCode === null && c.signalCode === null ? c : null;
};
const phaseOf = (e: SessionEntry) => {
  if (e.destroying) return 'destroying';
  if (e.broken) return 'broken';
  if (!e.alive) return 'destroyed';
  if (e.active) return 'running';
  return !e.sandbox ? 'creating' : e.readyWait ? 'starting' : e.leaseHeld ? 'leased' : 'ready-idle';
};

export const memoryMountFor = (policy: S.MemoryPolicy, memoryDir: string) =>
  policy.enabled ? { memoryDir, memoryWritable: S.memoryWritable(policy) } : {};

const mountsFor = (s: SessionSandboxSpec) => [
  { hostPath: s.outputsDir, containerPath: S.OUTPUTS_CONTAINER_DIR },
  { hostPath: s.inputsDir, containerPath: S.INPUTS_CONTAINER_DIR, readonly: true },
  ...(s.memoryDir
    ? [{ hostPath: s.memoryDir, containerPath: S.MEMORY_CONTAINER_DIR, readonly: !s.memoryWritable }]
    : []),
  { hostPath: s.sessionsDir, containerPath: S.CONFIG_CONTAINER_DIR },
  ...(s.personalDir ? [{ hostPath: s.personalDir, containerPath: S.USER_CONTAINER_DIR, readonly: true }] : []),
  ...(s.subAgentMemoryDirs ?? []).map((d) => ({
    hostPath: d.memoryDir,
    containerPath: `${S.SUBAGENT_MEMORY_CONTAINER_DIR}/${d.slug}`,
    readonly: !s.memoryWritable,
  })),
];
const specKey = (s: SessionSandboxSpec) =>
  JSON.stringify({ e: s.runtimeEnvironmentId, v: s.runtimeEnvironmentVersionId, w: s.workspaceDir, m: mountsFor(s) });

export class SessionSandboxes {
  private readonly entries = new Map<string, SessionEntry>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly backgroundDestroys = new Set<Promise<unknown>>();
  private readonly retryTimers = new Set<NodeJS.Timeout>();
  private readonly slotWaiters = new Set<() => void>();
  private readonly closed = new AbortController();
  private usedSlots = 0;
  private useSeq = 0;
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly opts: {
      provider: SandboxProvider;
      idleTimeoutMs: number;
      warmRunnerTtlMs?: number;
      maxWarmShells?: number;
      maxActive: number;
      capacityWaitMs?: number;
      destroyRetryMs?: number;
      logger: Logger;
      resolveRuntimeEnvironment: RuntimeEnvironmentResolver;
      onSessionDestroy?: (sessionToken: string) => void;
    },
  ) {}

  private warn(e: SessionEntry, msg: string, extra?: Record<string, unknown>) {
    this.opts.logger.warn({ conversationId: e.conversationId, phase: phaseOf(e), ...extra }, msg);
  }
  private clearIdle(e: SessionEntry) {
    if (!e.idleTimer) return;
    clearTimeout(e.idleTimer);
    this.retryTimers.delete(e.idleTimer);
    e.idleTimer = null;
  }
  private drop(e: SessionEntry) {
    this.clearIdle(e);
    if (this.entries.get(e.conversationId) === e) this.entries.delete(e.conversationId);
  }

  hasSession(conversationId: string): boolean {
    const e = this.entries.get(conversationId);
    return Boolean(e && e.alive && !e.broken && !e.destroying);
  }
  canPrewarm(): boolean {
    const maxWarm = this.opts.maxWarmShells ?? DEFAULT_MAX_WARM_SHELLS;
    return !this.closed.signal.aborted && maxWarm > 0 && this.usedSlots < this.opts.maxActive;
  }
  prewarm(spec: SessionSandboxSpec, signal: AbortSignal, holdMs: number): Promise<boolean> {
    return track(this.pending, this.doPrewarm(spec, signal, holdMs));
  }
  acquire(spec: SessionSandboxSpec, signal: AbortSignal, runId: string): Promise<SessionSandboxLease> {
    return track(this.pending, this.doAcquire(spec, signal, runId));
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed.abort();
    return (this.closePromise = this.finishClose());
  }
  async cleanup(conversationId: string, sandboxId: string, expectedRunId: string): Promise<void> {
    const e = this.entries.get(conversationId);
    if (e?.sandbox?.id !== sandboxId) return this.opts.provider.destroyById(sandboxId);
    if (e.currentRunId && e.currentRunId !== expectedRunId && (e.leaseHeld || e.active))
      throw new Error(`session sandbox ${sandboxId} is held by run ${e.currentRunId}, not ${expectedRunId}`);
    return this.destroyEntry(e);
  }
  async closeIdle(conversationId: string, sandboxIds: readonly string[]): Promise<void> {
    const [ids, attempted, failures] = [[...new Set(sandboxIds)], new Set<string>(), [] as unknown[]];
    const e = this.entries.get(conversationId);
    if (e) {
      if (isBusy(e)) throw new Error(`session sandbox busy: ${conversationId}`);
      const sid = e.sandbox?.id;
      const op = e.destroying ?? (sid && (!ids.length || ids.includes(sid)) ? this.destroyEntry(e) : null);
      if (op) {
        if (sid) attempted.add(sid);
        await op.catch((err) => failures.push(err));
      }
    }
    for (const id of ids)
      if (!attempted.has(id)) await this.opts.provider.destroyById(id).catch((err) => failures.push(err));
    if (failures.length) throw new AggregateError(failures, `session sandbox close failed: ${conversationId}`);
  }

  private async doPrewarm(spec: SessionSandboxSpec, signal: AbortSignal, holdMs: number): Promise<boolean> {
    const sig = AbortSignal.any([signal, this.closed.signal]);
    if (sig.aborted || !this.canPrewarm() || this.entries.has(spec.conversationId)) return false;
    const prewarmDone = Promise.withResolvers<void>();
    let entry: SessionEntry | undefined;
    try {
      entry = await this.createEntryRaw(spec, sig, null, prewarmDone.promise);
      await this.releaseEntry(entry, true, holdMs);
      return true;
    } catch (err) {
      if (!sig.aborted) {
        this.opts.logger.debug({ err, conversationId: spec.conversationId }, 'session sandbox prewarm skipped');
      }
      return false;
    } finally {
      if (entry) entry.prewarming = null;
      prewarmDone.resolve();
    }
  }

  private async doAcquire(spec: SessionSandboxSpec, signal: AbortSignal, runId: string): Promise<SessionSandboxLease> {
    const sig = AbortSignal.any([signal, this.closed.signal]);
    if (sig.aborted) throw abortErr();
    let e = this.entries.get(spec.conversationId);
    if (e?.prewarming) {
      const aborted = Promise.withResolvers<never>();
      const onAbort = () => aborted.reject(abortErr());
      sig.addEventListener('abort', onAbort, { once: true });
      await Promise.race([e.prewarming, aborted.promise]).finally(() => sig.removeEventListener('abort', onAbort));
      if (sig.aborted) throw abortErr();
      e = this.entries.get(spec.conversationId);
    }
    if (!e) return this.createEntry(spec, sig, runId);
    if (e.spec.agentId !== spec.agentId)
      throw new Error(`conversation ${spec.conversationId} belongs to agent ${e.spec.agentId}, not ${spec.agentId}`);
    if (isBusy(e)) throw new Error(`session sandbox busy: ${spec.conversationId}`);
    if (!e.broken && !e.destroying && e.alive && specKey(e.spec) === specKey(spec)) {
      this.clearIdle(e);
      e.leaseHeld = true;
      e.currentRunId = runId;
      return this.leaseFor(e);
    }
    const [id, why] = [e.sandbox?.id, e.broken ? 'broken retry' : e.destroying ? 'in-flight destroy' : 'replacement'];
    this.drop(e);
    if (e.destroying || e.broken || e.sandbox || e.slotHeld) {
      const op = e.destroying ?? this.destroyEntry(e);
      void track(
        this.backgroundDestroys,
        op.catch((err) => {
          this.warn(e, 'detached session sandbox destroy failed', { err, why, sandboxId: id });
          this.scheduleDestroyRetry(e, `detached ${why}`);
        }),
      );
    }
    return this.createEntry(spec, sig, runId);
  }

  private async createEntry(spec: SessionSandboxSpec, sig: AbortSignal, runId: string) {
    const e = await this.createEntryRaw(spec, sig, runId, null);
    return this.leaseFor(e);
  }

  private async createEntryRaw(
    spec: SessionSandboxSpec,
    sig: AbortSignal,
    runId: string | null,
    prewarming: Promise<void> | null,
  ): Promise<SessionEntry> {
    const cur = this.entries.get(spec.conversationId);
    if (cur) throw new Error(`session sandbox busy: ${spec.conversationId}`);
    const e = makeEntry(spec, runId);
    e.prewarming = prewarming;
    this.entries.set(spec.conversationId, e);
    let sandboxId: string | null = null;
    try {
      e.runtimeEnvironment = await this.opts.resolveRuntimeEnvironment(
        spec.runtimeEnvironmentId,
        spec.runtimeEnvironmentVersionId,
      );
      if (sig.aborted) throw abortErr();
      await this.reserveSlot(e, sig);
      const warmRunnerTtlMs = this.opts.warmRunnerTtlMs ?? DEFAULT_WARM_RUNNER_TTL_MS;
      e.sandbox = await this.opts.provider.create({
        image: e.runtimeEnvironment.imageId,
        workspaceDir: spec.workspaceDir,
        env: { AGENTPORT_WARM_RUNNER_TTL_MS: String(warmRunnerTtlMs) },
        name: `pace-session-${crypto.getRandomValues(new Uint8Array(6)).toHex()}`,
        entrypoint: 'bun',
        command: ['dist/session-supervisor.js'],
        init: true,
        extraMounts: mountsFor(spec),
        signal: sig,
      });
      sandboxId = e.sandbox.id;
      this.attach(e);
      if (sig.aborted) throw abortErr();
      if (e.readyWait) {
        const aborted = Promise.withResolvers<never>();
        const onAbort = () => aborted.reject(abortErr());
        sig.addEventListener('abort', onAbort, { once: true });
        await Promise.race([e.readyWait.promise, aborted.promise]).finally(() =>
          sig.removeEventListener('abort', onAbort),
        );
      }
    } catch (err) {
      if (!sandboxId) {
        this.releaseSlot(e);
        this.drop(e);
      } else {
        const sid = sandboxId;
        const why = sig.aborted
          ? 'acquire abort'
          : `ready failure (${err instanceof RunFailure ? err.message : S.errorText(err)})`;
        await this.destroyEntry(e).catch((ce) => {
          throw cleanupFail(sid, why, ce);
        });
      }
      throw err;
    }
    return e;
  }

  private leaseFor(e: SessionEntry): SessionSandboxLease {
    if (!e.runtimeEnvironment) throw new Error(`session sandbox has no runtime environment: ${e.conversationId}`);
    let released = false;
    let releasing: Promise<void> | null = null;
    return {
      sandboxId: e.sandbox?.id ?? '',
      sessionToken: e.sessionToken,
      runtimeEnvironment: e.runtimeEnvironment,
      start: (input) => this.startExec(e, released, input),
      release: ({ reuse }) => {
        released = true;
        return (releasing ??= this.releaseEntry(e, reuse));
      },
    };
  }

  private async startExec(e: SessionEntry, released: boolean, input: Parameters<SessionSandboxLease['start']>[0]) {
    if (released) throw new Error('session sandbox lease already released');
    if (this.closed.signal.aborted) throw abortErr();
    if (e.active) throw new Error(`session sandbox busy: ${e.conversationId}`);
    if (!e.alive) throw new Error(`session supervisor is not running: ${e.conversationId}`);
    if (!writableChild(e)) throw new Error(`session supervisor is not writable: ${e.conversationId}`);
    const exec = makeExec(input);
    const started = exec.started?.promise;
    e.active = exec;
    if (!this.write(e, { type: 'start', runId: input.runId, task: input.task, env: input.env })) {
      const err = new Error(`session supervisor stdin write failed: ${e.conversationId}`);
      this.settle(e, exec, unconfirmed(err.message), err);
      await started;
    }
    await started;
    return {
      done: exec.done,
      send: (command: S.SandboxInputCommand) =>
        e.active === exec && this.write(e, { type: 'input', runId: exec.runId, command }),
      cancel: () => (exec.cancelling ??= this.cancelExec(e, exec)),
    };
  }

  private cancelExec(e: SessionEntry, exec: ActiveExecution): Promise<S.ExecutionSettlement> {
    if (!exec.resolveDone || e.active !== exec) return exec.done;
    if (!this.write(e, { type: 'cancel', runId: exec.runId })) {
      this.settle(e, exec, unconfirmed('failed to write cancel frame to session supervisor'));
      return exec.done;
    }
    const timer = setTimeout(
      () => this.settle(e, exec, unconfirmed(`cancel was not confirmed within ${CANCEL_GRACE_MS}ms`)),
      CANCEL_GRACE_MS,
    );
    timer.unref();
    return exec.done.finally(() => clearTimeout(timer));
  }

  private async releaseEntry(e: SessionEntry, reuse: boolean, idleTimeoutMsOverride?: number) {
    if (e.destroying) return e.destroying;
    const hadActive = e.active !== null;
    if (e.active) this.settle(e, e.active, unconfirmed('lease released before the run settled'));
    if (this.entries.get(e.conversationId) !== e) return;
    const maxWarmShells = this.opts.maxWarmShells ?? DEFAULT_MAX_WARM_SHELLS;
    if (!hadActive && reuse && maxWarmShells > 0 && !this.closed.signal.aborted && !e.broken && e.alive && e.sandbox) {
      e.leaseHeld = false;
      e.currentRunId = null;
      this.scheduleIdleDestroy(e, idleTimeoutMsOverride);
      this.trimWarmShells(maxWarmShells);
      this.notifySlotWaiters();
      return;
    }
    try {
      await this.destroyEntry(e);
    } catch (err) {
      this.scheduleDestroyRetry(e, 'release');
      throw err;
    }
  }

  private trimWarmShells(limit: number) {
    const idle = [...this.entries.values()]
      .filter((i) => i.slotHeld && i.alive && !isBusy(i) && !i.broken && !i.destroying)
      .sort((a, b) => a.lastUsedSeq - b.lastUsedSeq);
    const excess = idle.length - limit;
    if (excess <= 0) return;
    for (const victim of idle.slice(0, excess)) {
      this.clearIdle(victim);
      void track(
        this.backgroundDestroys,
        this.destroyEntry(victim).catch((err) => {
          this.warn(victim, 'session sandbox warm shell trim failed', { err, sandboxId: victim.sandbox?.id });
          this.scheduleDestroyRetry(victim, 'warm-trim');
        }),
      );
    }
  }

  private scheduleIdleDestroy(e: SessionEntry, idleTimeoutMsOverride?: number) {
    if (this.closed.signal.aborted || e.idleTimer || e.leaseHeld) return;
    e.lastUsedSeq = ++this.useSeq;
    const timer = setTimeout(() => {
      e.idleTimer = null;
      if (this.closed.signal.aborted || e.leaseHeld || this.entries.get(e.conversationId) !== e) return;
      void track(
        this.backgroundDestroys,
        this.destroyEntry(e).catch(() => this.scheduleDestroyRetry(e, 'idle')),
      );
    }, idleTimeoutMsOverride ?? this.opts.idleTimeoutMs);
    timer.unref();
    e.idleTimer = timer;
  }

  private scheduleDestroyRetry(e: SessionEntry, why: string, retriesLeft = MAX_DESTROY_RETRIES) {
    if (this.closed.signal.aborted || (!e.sandbox && !e.slotHeld) || e.destroying || e.idleTimer) return;
    if (retriesLeft <= 0) {
      this.opts.logger.error(
        { conversationId: e.conversationId, phase: phaseOf(e), sandboxId: e.sandbox?.id, why },
        'session sandbox destroy retries exhausted; releasing concurrency slot',
      );
      this.releaseSlot(e);
      if (this.entries.get(e.conversationId) === e && !e.active) this.drop(e);
      return;
    }
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      e.idleTimer = null;
      if (this.closed.signal.aborted || (!e.sandbox && !e.slotHeld) || e.destroying) return;
      void track(
        this.backgroundDestroys,
        this.destroyEntry(e).catch((err) => {
          this.warn(e, 'session sandbox destroy retry failed', {
            err,
            why,
            sandboxId: e.sandbox?.id,
            retriesLeft: retriesLeft - 1,
          });
          this.scheduleDestroyRetry(e, why, retriesLeft - 1);
        }),
      );
    }, this.opts.destroyRetryMs ?? IDLE_RETRY_MS);
    timer.unref();
    this.retryTimers.add(timer);
    e.idleTimer = timer;
  }

  private notifySlotWaiters() {
    for (const wake of this.slotWaiters) wake();
  }
  private releaseSlot(e: SessionEntry) {
    if (!e.slotHeld) return;
    e.slotHeld = false;
    this.usedSlots = Math.max(0, this.usedSlots - 1);
    this.notifySlotWaiters();
  }
  private waitForSlotChange(sig: AbortSignal, ms: number): Promise<void> {
    if (sig.aborted) return Promise.reject(abortErr());
    const p = Promise.withResolvers<void>();
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sig.removeEventListener('abort', onAbort);
      this.slotWaiters.delete(wake);
      if (err) p.reject(err);
      else p.resolve();
    };
    const wake = () => finish();
    const onAbort = () => finish(abortErr());
    const timer = setTimeout(() => finish(), ms);
    timer.unref();
    this.slotWaiters.add(wake);
    sig.addEventListener('abort', onAbort, { once: true });
    return p.promise;
  }
  private async reserveSlot(e: SessionEntry, sig: AbortSignal) {
    const waitMs = this.opts.capacityWaitMs ?? CAPACITY_WAIT_MS;
    const deadline = Date.now() + waitMs;
    while (this.usedSlots >= this.opts.maxActive) {
      if (sig.aborted) throw abortErr();
      const victim = [...this.entries.values()]
        .filter((i) => i !== e && i.slotHeld && i.alive && !isBusy(i) && !i.broken && !i.destroying)
        .sort((a, b) => a.lastUsedSeq - b.lastUsedSeq)[0];
      if (victim) {
        this.clearIdle(victim);
        await this.destroyEntry(victim).catch((err) => {
          this.warn(victim, 'session sandbox reclaim failed', { err, sandboxId: victim.sandbox?.id });
          this.scheduleDestroyRetry(victim, 'reclaim');
        });
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.warn(e, 'session sandbox active limit reached, rejecting acquire', {
          active: this.usedSlots,
          maxActive: this.opts.maxActive,
          waitedMs: waitMs,
        });
        throw new RunFailure('infra', `沙盒并发已达上限（${this.opts.maxActive}），等待 ${waitMs}ms 后仍无可用槽位`);
      }
      await this.waitForSlotChange(sig, remaining);
    }
    if (sig.aborted) throw abortErr();
    e.slotHeld = true;
    this.usedSlots += 1;
  }

  private destroyEntry(e: SessionEntry): Promise<void> {
    if (e.destroying) return e.destroying;
    this.clearIdle(e);
    e.leaseHeld = true;
    const p: Promise<void> = (async () => {
      this.opts.onSessionDestroy?.(e.sessionToken);
      if (e.active) this.settle(e, e.active, unconfirmed('session sandbox was destroyed before the run settled'));
      if (e.sandbox) {
        const sid = e.sandbox.id;
        await this.opts.provider.destroy(e.sandbox).catch((err) => {
          e.broken = err instanceof Error ? err : new Error(String(err));
          this.opts.logger.error(
            { conversationId: e.conversationId, phase: phaseOf(e), err, sandboxId: sid },
            'session sandbox cleanup failed',
          );
          throw e.broken;
        });
      }
      e.alive = false;
      e.sandbox = null;
      this.releaseSlot(e);
      this.drop(e);
    })().finally(() => {
      if (e.destroying === p) e.destroying = null;
    });
    e.destroying = p;
    return p;
  }

  private attach(e: SessionEntry) {
    const child = e.sandbox?.child;
    if (!child) return;
    const reader = S.createNdjsonReader({
      maxBytes: S.SUPERVISOR_INPUT_MAX_BYTES,
      onLine: (line) => {
        const out = S.parseJsonAs(line, S.supervisorOutputSchema);
        if (!out)
          return this.warn(e, 'session supervisor emitted invalid frame', {
            line: S.redactSecrets(line.slice(0, 500)),
          });
        this.dispatch(e, out);
      },
      onOversize: () => this.warn(e, 'session supervisor line exceeded the 8MiB cap, dropped'),
    });
    void Promise.all([
      readChunks(child.stdout, (c) => reader.push(c)).catch((err) =>
        this.handleExit(e, `session supervisor error: ${S.errorText(err)}`),
      ),
      readChunks(child.stderr, (t) =>
        e.active
          ? e.active.onStderr(t)
          : this.opts.logger.debug({ conversationId: e.conversationId }, S.redactSecrets(t)),
      ).catch(() => undefined),
      child.exited,
    ]).then(([, , exitCode]) => {
      const code = child.signalCode === null ? exitCode : null;
      this.handleExit(
        e,
        `session supervisor exited with code ${String(code)}${child.signalCode ? ` (${child.signalCode})` : ''}`,
        code,
      );
    });
  }

  private dispatch(e: SessionEntry, out: S.SupervisorOutput) {
    if (out.type === 'ready') {
      e.readyWait?.resolve();
      e.readyWait = null;
      return;
    }
    const active = e.active?.runId === out.runId ? e.active : null;
    if (out.type === 'stderr')
      return active
        ? active.onStderr(out.text)
        : this.opts.logger.debug({ conversationId: e.conversationId, runId: out.runId }, S.redactSecrets(out.text));
    if (!active) return;
    if (out.type === 'started') {
      active.started?.resolve();
      active.started = null;
    } else if (out.type === 'event') active.onEvent(out.event);
    else if (out.type === 'settled') {
      if (out.stopped && out.error !== undefined)
        this.warn(e, 'session supervisor stopped the run with an error', { runId: out.runId, error: out.error });
      this.settle(
        e,
        active,
        out.stopped
          ? { state: 'stopped', code: out.code, signal: out.signal }
          : unconfirmed(out.error ?? 'session supervisor could not confirm the run process stopped'),
      );
    } else if (!active.started) {
      this.warn(e, 'session supervisor rejected a command', { runId: out.runId, code: out.code, message: out.message });
    } else {
      this.settle(e, active, unconfirmed(out.message), Object.assign(new Error(out.message), { code: out.code }));
    }
  }

  private settle(e: SessionEntry, exec: ActiveExecution, settlement: S.ExecutionSettlement, startErr?: Error) {
    if (!exec.resolveDone) return;
    const resolveDone = exec.resolveDone;
    exec.resolveDone = null;
    if (exec.started) {
      const msg =
        settlement.state === 'unconfirmed'
          ? settlement.error
          : 'session supervisor settled before acknowledging the start frame';
      exec.started.reject(startErr ?? new Error(msg));
      exec.started = null;
    }
    if (e.active === exec) e.active = null;
    resolveDone(settlement);
  }

  private handleExit(e: SessionEntry, message: string, exitCode: number | null = null) {
    if (e.destroying) return;
    e.alive = false;
    if (e.readyWait) {
      const stale = `运行环境「${e.runtimeEnvironment?.environmentName ?? '未知'}」的线上镜像已过期（缺少 bun 或与当前沙盒协议不兼容），平台正在自动重建或请在「运维 → 运行环境」中重建上线`;
      e.readyWait.reject(exitCode === 127 ? new RunFailure('sandbox', stale) : new Error(message));
      e.readyWait = null;
    }
    if (e.active) this.settle(e, e.active, unconfirmed(message));
    this.warn(e, message);
    if (!e.leaseHeld)
      void track(
        this.backgroundDestroys,
        this.destroyEntry(e).catch((err) => {
          this.warn(e, 'session sandbox exit cleanup failed', { err, sandboxId: e.sandbox?.id });
          this.scheduleDestroyRetry(e, 'exit cleanup');
        }),
      );
  }

  private write(e: SessionEntry, frame: S.SupervisorInputFrame): boolean {
    const child = writableChild(e);
    if (!child) {
      this.warn(e, 'session supervisor stdin is not writable');
      return false;
    }
    try {
      const w = child.stdin.write(`${JSON.stringify(frame)}\n`);
      if (w instanceof Promise) void w.catch((err) => this.warn(e, 'session supervisor stdin error', { err }));
      return typeof w === 'number' ? w > 0 : Boolean(w);
    } catch (err) {
      this.warn(e, 'session supervisor stdin write failed', { err });
      return false;
    }
  }

  private async finishClose() {
    for (const e of this.entries.values()) this.clearIdle(e);
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
    await Promise.allSettled(this.pending);
    const entries = [...this.entries.values()];
    const ids = entries.map((e) => e.sandbox?.id ?? e.conversationId);
    const fails: Error[] = [];
    await Promise.allSettled([
      ...entries.map((e, i) => {
        if (e.active) this.settle(e, e.active, unconfirmed('worker is shutting down'));
        return this.destroyEntry(e).catch(
          (cause) => void fails.push(new Error(`session sandbox cleanup failed: ${ids[i] ?? 'unknown'}`, { cause })),
        );
      }),
      ...this.backgroundDestroys,
    ]);
    if (fails.length) throw new AggregateError(fails, `session sandbox cleanup failed: ${ids.join(', ')}`);
  }
}
