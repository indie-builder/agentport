import { RunFailure } from '@agentport/core';
import { errorText, type ResolvedRuntimeEnvironment } from '@agentport/shared';
import type { Logger } from 'pino';
import type { Sandbox, SandboxProvider } from './provider.js';
import {
  awaitRecoveryAndCheckAbort,
  clearIdle,
  leaseFor,
  reclaimForCreate,
  type SessionLeaseHost,
  scheduleIdle,
  waitReady,
} from './session-lease.js';
import {
  abortError,
  attachSupervisorIo,
  cleanupFailure,
  memoryMountFor,
  mountsFor,
  type RuntimeEnvironmentResolver,
  type SandboxExecution,
  type SessionEntry,
  type SessionSandboxesOptions,
  type SessionSandboxLease,
  type SessionSandboxSpec,
  sessionPhase,
  settleExecution,
  specMatches,
  toError,
  unconfirmed,
} from './supervisor-protocol.js';

export {
  memoryMountFor,
  type RuntimeEnvironmentResolver,
  type SandboxExecution,
  type SessionSandboxLease,
  type SessionSandboxSpec,
};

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

  private leaseHost(): SessionLeaseHost {
    return {
      logger: this.logger,
      closedSignal: this.closed.signal,
      idleTimeoutMs: this.idleTimeoutMs,
      maxActive: this.maxActive,
      entries: this.entries,
      nextUseSeq: () => ++this.useSeq,
      isCurrentEntry: (entry) => this.entries.get(entry.conversationId) === entry,
      removeEntry: (entry) => this.removeEntry(entry),
      destroyEntry: (entry) => this.destroyEntry(entry),
    };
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
      const heldByOtherRun =
        entry.currentRunId !== null &&
        entry.currentRunId !== expectedRunId &&
        (entry.leaseHeld || entry.acquirePending || entry.active !== null);
      if (heldByOtherRun) {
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
      if (entry.active !== null || entry.acquirePending) {
        throw new Error(`session sandbox busy: ${conversationId}`);
      }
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
    if (failures.length > 0) {
      throw new AggregateError(failures, `session sandbox close failed: ${conversationId}`);
    }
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
    if (existing.active !== null || existing.acquirePending) {
      throw new Error(`session sandbox busy: ${spec.conversationId}`);
    }
    const host = this.leaseHost();
    if (existing.broken !== null) {
      await awaitRecoveryAndCheckAbort(
        host,
        existing,
        runId,
        signal,
        'broken retry',
        () => this.destroyEntry(existing),
        true,
      );
      return this.createEntry(spec, signal, runId, existing);
    }
    if (existing.destroying !== null) {
      const pendingDestroy = existing.destroying;
      await awaitRecoveryAndCheckAbort(
        host,
        existing,
        runId,
        signal,
        'in-flight destroy',
        () => pendingDestroy,
        false,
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
          scheduleIdle(host, existing);
          throw abortError();
        }
        return leaseFor(host, existing);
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
    if (current !== undefined && current !== replacing) {
      throw new Error(`session sandbox busy: ${spec.conversationId}`);
    }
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

    const host = this.leaseHost();
    await reclaimForCreate(host, entry);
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
        const reason = err instanceof RunFailure ? err.message : errorText(err);
        throw cleanupFailure(sandbox.id, `ready failure (${reason})`, cleanupErr);
      });
      throw err;
    }
    return leaseFor(host, entry);
  }

  private destroyEntry(entry: SessionEntry): Promise<void> {
    if (entry.destroying !== null) return entry.destroying;
    clearIdle(entry);
    entry.leaseHeld = true;
    const destroying = this.performDestroy(entry);
    entry.destroying = destroying;
    void destroying.then(
      () => {
        entry.destroying = null;
      },
      () => {
        entry.destroying = null;
      },
    );
    return destroying;
  }

  private async performDestroy(entry: SessionEntry): Promise<void> {
    if (entry.active !== null) {
      settleExecution(
        entry,
        entry.active,
        unconfirmed('session sandbox was destroyed before the run settled'),
      );
    }
    const sandbox = entry.sandbox;
    if (sandbox !== null) {
      try {
        await this.provider.destroy(sandbox);
      } catch (err) {
        const error = toError(err);
        entry.broken = error;
        this.logger.error(
          {
            err,
            conversationId: entry.conversationId,
            phase: sessionPhase(entry),
            sandboxId: sandbox.id,
          },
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
    if (this.entries.get(entry.conversationId) === entry) {
      this.entries.delete(entry.conversationId);
    }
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
    this.logger.warn({ conversationId: entry.conversationId, phase: sessionPhase(entry) }, message);
    if (!entry.leaseHeld) {
      void this.destroyEntry(entry).catch((err: unknown) => {
        this.logger.warn(
          {
            err,
            conversationId: entry.conversationId,
            phase: sessionPhase(entry),
            sandboxId: entry.sandbox?.id,
          },
          'session sandbox exit cleanup failed',
        );
      });
    }
  }

  private async finishClose(): Promise<void> {
    for (const entry of this.entries.values()) clearIdle(entry);
    await Promise.allSettled([...this.pending]);

    const entries = [...this.entries.values()];
    const ids = entries.map((entry) => entry.sandbox?.id ?? entry.conversationId);
    const results = await Promise.allSettled(
      entries.map(async (entry) => {
        if (entry.active !== null) {
          settleExecution(entry, entry.active, unconfirmed('worker is shutting down'));
        }
        await this.destroyEntry(entry);
      }),
    );
    const failures = results.flatMap((result, index) =>
      result.status === 'rejected'
        ? [
            new Error(`session sandbox cleanup failed: ${ids[index] ?? 'unknown'}`, {
              cause: result.reason,
            }),
          ]
        : [],
    );
    if (failures.length > 0) {
      throw new AggregateError(failures, `session sandbox cleanup failed: ${ids.join(', ')}`);
    }
  }
}
