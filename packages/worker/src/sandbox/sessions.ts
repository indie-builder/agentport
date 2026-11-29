import { RunFailure } from '@agentport/core';
import {
  type ChatEvent,
  type ExecutionSettlement,
  errorText,
  type ResolvedRuntimeEnvironment,
  type SandboxTaskInput,
} from '@agentport/shared';
import type { Logger } from 'pino';
import type { Sandbox, SandboxProvider } from './provider.js';
import {
  type ActiveExecution,
  abortError,
  attachSupervisorIo,
  CANCEL_GRACE_MS,
  cleanupFailure,
  deferred,
  entryLog,
  memoryMountFor,
  mountsFor,
  type RuntimeEnvironmentResolver,
  type SandboxExecution,
  type SessionEntry,
  type SessionSandboxesOptions,
  type SessionSandboxLease,
  type SessionSandboxSpec,
  settleExecution,
  specMatches,
  toError,
  unconfirmed,
  writeSupervisorFrame,
} from './supervisor-protocol.js';

export {
  memoryMountFor,
  type RuntimeEnvironmentResolver,
  type SandboxExecution,
  type SessionSandboxLease,
  type SessionSandboxSpec,
};

const IDLE_DESTROY_RETRY_MS = 30_000;

function clearIdle(entry: SessionEntry): void {
  if (entry.idleTimer === null) return;
  clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
}

function waitReady(entry: SessionEntry, signal: AbortSignal): Promise<void> {
  if (entry.ready) return Promise.resolve();
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      if (entry.readyWaiter === waiter) entry.readyWaiter = null;
      reject(abortError());
    };
    const waiter = {
      resolve: () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      reject: (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.readyWaiter = waiter;
  });
}

export class SessionSandboxes {
  private readonly provider: SandboxProvider;
  private readonly idleTimeoutMs: number;
  private readonly maxActive: number;
  private readonly logger: Logger;
  private readonly resolveRuntimeEnvironment: RuntimeEnvironmentResolver;
  private readonly entries = new Map<string, SessionEntry>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly closed = new AbortController();
  private useSeq = 0;
  private closePromise: Promise<void> | null = null;

  constructor(options: SessionSandboxesOptions) {
    this.provider = options.provider;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.maxActive = options.maxActive;
    this.logger = options.logger;
    this.resolveRuntimeEnvironment = options.resolveRuntimeEnvironment;
  }

  acquire(
    spec: SessionSandboxSpec,
    signal: AbortSignal,
    runId: string,
  ): Promise<SessionSandboxLease> {
    const acquiring = this.doAcquire(spec, signal, runId);
    this.pending.add(acquiring);
    void acquiring.then(
      () => this.pending.delete(acquiring),
      () => this.pending.delete(acquiring),
    );
    return acquiring;
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closed.abort();
    this.closePromise = this.finishClose();
    return this.closePromise;
  }

  async cleanup(conversationId: string, sandboxId: string, expectedRunId: string): Promise<void> {
    const entry = this.entries.get(conversationId);
    if (entry !== undefined && entry.sandbox?.id === sandboxId) {
      if (
        entry.currentRunId !== null &&
        entry.currentRunId !== expectedRunId &&
        (entry.leaseHeld || entry.acquirePending || entry.active !== null)
      ) {
        throw new Error(
          `session sandbox ${sandboxId} is held by run ${entry.currentRunId}, not ${expectedRunId}`,
        );
      }
      await this.destroyEntry(entry);
      return;
    }
    await this.provider.destroyById(sandboxId);
  }

  async closeIdle(conversationId: string, sandboxIds: readonly string[]): Promise<void> {
    const ids = [...new Set(sandboxIds)];
    const attempted = new Set<string>();
    const failures: unknown[] = [];
    const entry = this.entries.get(conversationId);
    if (entry !== undefined) {
      if (entry.active !== null || entry.acquirePending)
        throw new Error(`session sandbox busy: ${conversationId}`);
      if (entry.destroying !== null) {
        if (entry.sandbox?.id !== undefined) attempted.add(entry.sandbox.id);
        await entry.destroying.catch((err) => failures.push(err));
      } else if (entry.leaseHeld && entry.broken === null) {
        throw new Error(`session sandbox busy: ${conversationId}`);
      } else if (entry.sandbox !== null && (ids.length === 0 || ids.includes(entry.sandbox.id))) {
        attempted.add(entry.sandbox.id);
        await this.destroyEntry(entry).catch((err) => failures.push(err));
      }
    }
    for (const id of ids) {
      if (attempted.has(id)) continue;
      attempted.add(id);
      await this.provider.destroyById(id).catch((err) => failures.push(err));
    }
    if (failures.length > 0)
      throw new AggregateError(failures, `session sandbox close failed: ${conversationId}`);
  }

  private scheduleTimer(entry: SessionEntry, delayMs: number, check: () => boolean): void {
    const timer = setTimeout(() => {
      entry.idleTimer = null;
      if (!check()) return;
      void this.destroyEntry(entry).catch(() => {
        if (
          !this.closed.signal.aborted &&
          this.entries.get(entry.conversationId) === entry &&
          entry.alive
        ) {
          this.scheduleTimer(
            entry,
            IDLE_DESTROY_RETRY_MS,
            () => !this.closed.signal.aborted && this.entries.get(entry.conversationId) === entry,
          );
        }
      });
    }, delayMs);
    timer.unref();
    entry.idleTimer = timer;
  }

  private scheduleIdle(entry: SessionEntry): void {
    if (entry.idleTimer !== null || entry.leaseHeld || this.closed.signal.aborted) return;
    entry.lastUsedSeq = ++this.useSeq;
    this.scheduleTimer(
      entry,
      this.idleTimeoutMs,
      () => !entry.leaseHeld && !this.closed.signal.aborted,
    );
  }

  private async awaitRecoveryAndCheckAbort(
    entry: SessionEntry,
    runId: string,
    signal: AbortSignal,
    reason: string,
    operation: () => Promise<void>,
    setLeaseHeld: boolean,
  ): Promise<void> {
    if (setLeaseHeld) entry.leaseHeld = true;
    entry.acquirePending = true;
    entry.currentRunId = runId;
    const sandboxId = entry.sandbox?.id;
    try {
      await operation();
    } catch (err) {
      throw sandboxId === undefined ? err : cleanupFailure(sandboxId, reason, err);
    } finally {
      entry.acquirePending = false;
    }
    if (this.closed.signal.aborted || signal.aborted) {
      this.removeEntry(entry);
      throw abortError();
    }
  }

  private leaseFor(entry: SessionEntry): SessionSandboxLease {
    const state: { released: boolean; releasing: Promise<void> | null } = {
      released: false,
      releasing: null,
    };
    const runtimeEnvironment = entry.runtimeEnvironment;
    if (runtimeEnvironment === null)
      throw new Error(`session sandbox has no runtime environment: ${entry.conversationId}`);
    return {
      sandboxId: entry.sandbox?.id ?? '',
      runtimeEnvironment,
      start: (input) => this.startExecution(entry, state, input),
      release: (input) => {
        state.released = true;
        state.releasing ??= this.releaseLease(entry, input.reuse);
        return state.releasing;
      },
    };
  }

  private async startExecution(
    entry: SessionEntry,
    leaseState: { released: boolean },
    input: {
      runId: string;
      task: SandboxTaskInput;
      env: Record<string, string>;
      onEvent(e: ChatEvent): void;
      onStderr(t: string): void;
    },
  ): Promise<SandboxExecution> {
    if (leaseState.released) throw new Error('session sandbox lease already released');
    if (this.closed.signal.aborted) throw abortError();
    if (entry.active !== null) throw new Error(`session sandbox busy: ${entry.conversationId}`);
    if (!entry.alive) throw new Error(`session supervisor is not running: ${entry.conversationId}`);
    if (
      entry.sandbox === null ||
      entry.sandbox.child.exitCode !== null ||
      entry.sandbox.child.signalCode !== null
    ) {
      throw new Error(`session supervisor is not writable: ${entry.conversationId}`);
    }
    const execution: ActiveExecution = {
      runId: input.runId,
      started: deferred<void>(),
      startedAcked: false,
      done: deferred<ExecutionSettlement>(),
      settlement: null,
      cancelling: null,
      onEvent: input.onEvent,
      onStderr: input.onStderr,
    };
    entry.active = execution;
    writeSupervisorFrame(
      entry,
      { type: 'start', runId: input.runId, task: input.task, env: input.env },
      this.logger,
    );
    await execution.started.promise;
    return {
      done: execution.done.promise,
      send: (command) =>
        entry.active === execution
          ? writeSupervisorFrame(
              entry,
              { type: 'input', runId: execution.runId, command },
              this.logger,
            )
          : false,
      cancel: () => {
        execution.cancelling ??= (async () => {
          if (execution.settlement !== null) return execution.settlement;
          if (entry.active !== execution) return execution.done.promise;
          writeSupervisorFrame(entry, { type: 'cancel', runId: execution.runId }, this.logger);
          if (execution.settlement !== null) return execution.settlement;
          const timer = setTimeout(
            () =>
              settleExecution(
                entry,
                execution,
                unconfirmed(`cancel was not confirmed within ${CANCEL_GRACE_MS}ms`),
              ),
            CANCEL_GRACE_MS,
          );
          timer.unref();
          const settlement = await execution.done.promise;
          clearTimeout(timer);
          return settlement;
        })();
        return execution.cancelling;
      },
    };
  }

  private async releaseLease(entry: SessionEntry, reuse: boolean): Promise<void> {
    if (entry.destroying !== null) return void (await entry.destroying);
    const hadActive = entry.active !== null;
    if (entry.active !== null)
      settleExecution(entry, entry.active, unconfirmed('lease released before the run settled'));
    if (this.entries.get(entry.conversationId) !== entry) return;
    if (
      !hadActive &&
      reuse &&
      !this.closed.signal.aborted &&
      entry.broken === null &&
      entry.alive &&
      entry.sandbox !== null
    ) {
      entry.leaseHeld = false;
      entry.currentRunId = null;
      this.scheduleIdle(entry);
      return;
    }
    await this.destroyEntry(entry);
  }

  private async doAcquire(
    spec: SessionSandboxSpec,
    signal: AbortSignal,
    runId: string,
  ): Promise<SessionSandboxLease> {
    if (this.closed.signal.aborted || signal.aborted) throw abortError();
    const existing = this.entries.get(spec.conversationId);
    if (existing === undefined) return this.createEntry(spec, signal, runId);
    if (existing.agentId !== spec.agentId) {
      throw new Error(
        `conversation ${spec.conversationId} belongs to agent ${existing.agentId}, not ${spec.agentId}`,
      );
    }
    if (existing.active !== null || existing.acquirePending)
      throw new Error(`session sandbox busy: ${spec.conversationId}`);
    if (existing.broken !== null || existing.destroying !== null) {
      const destroying = existing.destroying;
      await this.awaitRecoveryAndCheckAbort(
        existing,
        runId,
        signal,
        destroying ? 'in-flight destroy' : 'broken retry',
        destroying ? () => destroying : () => this.destroyEntry(existing),
        destroying === null,
      );
      return this.createEntry(spec, signal, runId, existing);
    }
    if (existing.leaseHeld) throw new Error(`session sandbox busy: ${spec.conversationId}`);
    clearIdle(existing);
    existing.leaseHeld = true;
    existing.acquirePending = true;
    existing.currentRunId = runId;
    try {
      if (existing.alive && specMatches(existing.spec, spec)) {
        if (this.closed.signal.aborted || signal.aborted) {
          existing.leaseHeld = false;
          existing.currentRunId = null;
          this.scheduleIdle(existing);
          throw abortError();
        }
        return this.leaseFor(existing);
      }
      if (existing.sandbox !== null) {
        const sandboxId = existing.sandbox.id;
        await this.destroyEntry(existing).catch((err) => {
          throw cleanupFailure(sandboxId, 'replacement', err);
        });
      } else {
        this.removeEntry(existing);
      }
      if (this.closed.signal.aborted || signal.aborted) {
        this.removeEntry(existing);
        throw abortError();
      }
    } finally {
      existing.acquirePending = false;
    }
    return this.createEntry(spec, signal, runId, existing);
  }

  private async createEntry(
    spec: SessionSandboxSpec,
    signal: AbortSignal,
    runId: string,
    replacing?: SessionEntry,
  ): Promise<SessionSandboxLease> {
    const current = this.entries.get(spec.conversationId);
    if (current !== undefined && current !== replacing)
      throw new Error(`session sandbox busy: ${spec.conversationId}`);
    const entry: SessionEntry = {
      conversationId: spec.conversationId,
      agentId: spec.agentId,
      spec,
      sandbox: null,
      runtimeEnvironment: null,
      currentRunId: runId,
      leaseHeld: true,
      acquirePending: false,
      alive: true,
      broken: null,
      destroying: null,
      idleTimer: null,
      active: null,
      ready: false,
      readyWaiter: null,
      lastUsedSeq: 0,
    };
    this.entries.set(spec.conversationId, entry);
    const createSignal = AbortSignal.any([signal, this.closed.signal]);
    let runtimeEnvironment: ResolvedRuntimeEnvironment;
    try {
      runtimeEnvironment = await this.resolveRuntimeEnvironment(
        spec.runtimeEnvironmentId,
        spec.runtimeEnvironmentVersionId,
      );
      if (createSignal.aborted) throw abortError();
    } catch (err) {
      this.removeEntry(entry);
      throw err;
    }
    entry.runtimeEnvironment = runtimeEnvironment;

    const live = [...this.entries.values()].filter(
      (item) => item !== entry && item.sandbox !== null,
    );
    if (live.length >= this.maxActive) {
      const victim = live
        .filter(
          (i) =>
            i.sandbox !== null &&
            i.alive &&
            !i.leaseHeld &&
            !i.acquirePending &&
            i.active === null &&
            i.destroying === null &&
            i.broken === null &&
            !this.closed.signal.aborted,
        )
        .sort((a, b) => a.lastUsedSeq - b.lastUsedSeq)[0];
      if (victim === undefined) {
        this.logger.warn(
          entryLog(entry, { active: live.length + 1, maxActive: this.maxActive }),
          'session sandbox active limit exceeded, creating anyway',
        );
      } else {
        await this.destroyEntry(victim).catch((err) =>
          this.logger.warn(
            entryLog(victim, { err, sandboxId: victim.sandbox?.id }),
            'session sandbox reclaim failed',
          ),
        );
      }
    }
    if (createSignal.aborted) {
      this.removeEntry(entry);
      throw abortError();
    }

    let sandbox: Sandbox;
    try {
      sandbox = await this.provider.create({
        image: runtimeEnvironment.imageId,
        workspaceDir: spec.workspaceDir,
        env: {},
        name: `pace-session-${crypto.getRandomValues(new Uint8Array(6)).toHex()}`,
        entrypoint: 'bun',
        command: ['dist/session-supervisor.js'],
        init: true,
        extraMounts: mountsFor(spec),
        signal: createSignal,
      });
    } catch (err) {
      this.removeEntry(entry);
      throw err;
    }
    entry.sandbox = sandbox;
    attachSupervisorIo(entry, this.logger, (e, msg, code) => this.handleExit(e, msg, code));
    if (createSignal.aborted) {
      await this.destroyEntry(entry).catch((err) => {
        throw cleanupFailure(sandbox.id, 'acquire abort', err);
      });
      throw abortError();
    }
    try {
      await waitReady(entry, createSignal);
    } catch (err) {
      await this.destroyEntry(entry).catch((cleanupErr) => {
        throw cleanupFailure(
          sandbox.id,
          `ready failure (${err instanceof RunFailure ? err.message : errorText(err)})`,
          cleanupErr,
        );
      });
      throw err;
    }
    return this.leaseFor(entry);
  }

  private destroyEntry(entry: SessionEntry): Promise<void> {
    if (entry.destroying !== null) return entry.destroying;
    clearIdle(entry);
    entry.leaseHeld = true;
    const destroying = this.performDestroy(entry);
    entry.destroying = destroying;
    void destroying.then(
      () => (entry.destroying = null),
      () => (entry.destroying = null),
    );
    return destroying;
  }

  private async performDestroy(entry: SessionEntry): Promise<void> {
    if (entry.active !== null)
      settleExecution(
        entry,
        entry.active,
        unconfirmed('session sandbox was destroyed before the run settled'),
      );
    const sandbox = entry.sandbox;
    if (sandbox !== null) {
      try {
        await this.provider.destroy(sandbox);
      } catch (err) {
        const error = toError(err);
        entry.broken = error;
        this.logger.error(
          entryLog(entry, { err, sandboxId: sandbox.id }),
          'session sandbox cleanup failed',
        );
        throw error;
      }
    }
    entry.alive = false;
    entry.sandbox = null;
    if (!entry.acquirePending) this.removeEntry(entry);
  }

  private removeEntry(entry: SessionEntry): void {
    if (this.entries.get(entry.conversationId) === entry) this.entries.delete(entry.conversationId);
  }

  private handleExit(entry: SessionEntry, message: string, exitCode: number | null = null): void {
    if (entry.destroying !== null) return;
    entry.alive = false;
    const waiter = entry.readyWaiter;
    entry.readyWaiter = null;
    if (waiter !== null) {
      waiter.reject(
        exitCode === 127
          ? new RunFailure(
              'sandbox',
              `运行环境「${entry.runtimeEnvironment?.environmentName ?? '未知'}」的线上镜像已过期（缺少 bun 或与当前沙盒协议不兼容），平台正在自动重建或请在「运维 → 运行环境」中重建上线`,
            )
          : new Error(message),
      );
    }
    if (entry.active !== null) settleExecution(entry, entry.active, unconfirmed(message));
    this.logger.warn(entryLog(entry), message);
    if (!entry.leaseHeld) {
      void this.destroyEntry(entry).catch((err: unknown) =>
        this.logger.warn(
          entryLog(entry, { err, sandboxId: entry.sandbox?.id }),
          'session sandbox exit cleanup failed',
        ),
      );
    }
  }

  private async finishClose(): Promise<void> {
    for (const entry of this.entries.values()) clearIdle(entry);
    await Promise.allSettled([...this.pending]);
    const entries = [...this.entries.values()];
    const ids = entries.map((e) => e.sandbox?.id ?? e.conversationId);
    const results = await Promise.allSettled(
      entries.map(async (entry) => {
        if (entry.active !== null)
          settleExecution(entry, entry.active, unconfirmed('worker is shutting down'));
        await this.destroyEntry(entry);
      }),
    );
    const failures = results.flatMap((r, i) =>
      r.status === 'rejected'
        ? [new Error(`session sandbox cleanup failed: ${ids[i] ?? 'unknown'}`, { cause: r.reason })]
        : [],
    );
    if (failures.length > 0)
      throw new AggregateError(failures, `session sandbox cleanup failed: ${ids.join(', ')}`);
  }
}
