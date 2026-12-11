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
const abortErr = () => Object.assign(new Error('session sandbox acquire aborted'), { name: 'AbortError' });
const unconfirmed = (error: string): S.ExecutionSettlement => ({ state: 'unconfirmed', error });
const cleanupFail = (id: string, why: string, cause: unknown) =>
  new SandboxCleanupError(id, `session sandbox ${id} cleanup failed after ${why}: ${S.errorText(cause)}`, cause);

const makeExec = (i: Parameters<SessionSandboxLease['start']>[0]) => ({
  runId: i.runId,
  started: Promise.withResolvers<void>(),
  startedAcked: false,
  done: Promise.withResolvers<S.ExecutionSettlement>(),
  settlement: null as S.ExecutionSettlement | null,
  cancelling: null as Promise<S.ExecutionSettlement> | null,
  onEvent: (event: S.ChatEvent) => i.onEvent(event),
  onStderr: (text: string) => i.onStderr(text),
});
type ActiveExecution = ReturnType<typeof makeExec>;

const makeEntry = (spec: SessionSandboxSpec, runId: string) => ({
  conversationId: spec.conversationId,
  agentId: spec.agentId,
  sessionToken: `stok_${crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true })}`,
  spec,
  sandbox: null as Sandbox | null,
  runtimeEnvironment: null as S.ResolvedRuntimeEnvironment | null,
  currentRunId: runId as string | null,
  leaseHeld: true,
  acquirePending: false,
  alive: true,
  broken: null as Error | null,
  destroying: null as Promise<void> | null,
  idleTimer: null as NodeJS.Timeout | null,
  active: null as ActiveExecution | null,
  ready: false,
  readyWaiter: null as { resolve(): void; reject(err: unknown): void } | null,
  lastUsedSeq: 0,
});
type SessionEntry = ReturnType<typeof makeEntry>;

const phaseOf = (e: SessionEntry) =>
  e.destroying
    ? 'destroying'
    : e.broken
      ? 'broken'
      : !e.alive
        ? 'destroyed'
        : e.active
          ? 'running'
          : e.sandbox && e.ready
            ? e.leaseHeld
              ? 'leased'
              : 'ready-idle'
            : e.sandbox
              ? 'starting'
              : 'creating';

export const memoryMountFor = (policy: S.MemoryPolicy, memoryDir: string) =>
  policy.enabled ? { memoryDir, memoryWritable: S.memoryWritable(policy) } : {};

const mountsFor = (s: SessionSandboxSpec) => [
  { hostPath: s.outputsDir, containerPath: S.OUTPUTS_CONTAINER_DIR },
  { hostPath: s.inputsDir, containerPath: S.INPUTS_CONTAINER_DIR, readonly: true },
  ...(s.memoryDir
    ? [
        {
          hostPath: s.memoryDir,
          containerPath: S.MEMORY_CONTAINER_DIR,
          readonly: !s.memoryWritable,
        },
      ]
    : []),
  { hostPath: s.sessionsDir, containerPath: S.CONFIG_CONTAINER_DIR },
  ...(s.personalDir ? [{ hostPath: s.personalDir, containerPath: S.USER_CONTAINER_DIR, readonly: true }] : []),
  ...(s.subAgentMemoryDirs ?? []).map((d) => ({
    hostPath: d.memoryDir,
    containerPath: `${S.SUBAGENT_MEMORY_CONTAINER_DIR}/${d.slug}`,
    readonly: !s.memoryWritable,
  })),
];

const specMatches = (a: SessionSandboxSpec, b: SessionSandboxSpec) => {
  const [ma, mb] = [mountsFor(a), mountsFor(b)];
  return (
    a.runtimeEnvironmentId === b.runtimeEnvironmentId &&
    a.runtimeEnvironmentVersionId === b.runtimeEnvironmentVersionId &&
    a.workspaceDir === b.workspaceDir &&
    ma.length === mb.length &&
    ma.every(
      (m, i) =>
        m.hostPath === mb[i]?.hostPath && m.containerPath === mb[i].containerPath && m.readonly === mb[i].readonly,
    )
  );
};

export class SessionSandboxes {
  private readonly entries = new Map<string, SessionEntry>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly backgroundDestroys = new Set<Promise<void>>();
  private readonly closed = new AbortController();
  private useSeq = 0;
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly opts: {
      provider: SandboxProvider;
      idleTimeoutMs: number;
      maxActive: number;
      logger: Logger;
      resolveRuntimeEnvironment: RuntimeEnvironmentResolver;
      onSessionDestroy?: (sessionToken: string) => void;
    },
  ) {}

  private warn(e: SessionEntry, msg: string, extra?: Record<string, unknown>) {
    this.opts.logger.warn({ conversationId: e.conversationId, phase: phaseOf(e), ...extra }, msg);
  }
  private clearIdle(e: SessionEntry) {
    if (e.idleTimer) clearTimeout(e.idleTimer);
    e.idleTimer = null;
  }
  private drop(e: SessionEntry) {
    if (this.entries.get(e.conversationId) === e) this.entries.delete(e.conversationId);
  }

  acquire(spec: SessionSandboxSpec, signal: AbortSignal, runId: string): Promise<SessionSandboxLease> {
    const p = this.doAcquire(spec, signal, runId);
    this.pending.add(p);
    const done = () => {
      this.pending.delete(p);
    };
    void p.then(done, done);
    return p;
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      this.closed.abort();
      this.closePromise = this.finishClose();
    }
    return this.closePromise;
  }

  async cleanup(conversationId: string, sandboxId: string, expectedRunId: string): Promise<void> {
    const e = this.entries.get(conversationId);
    if (e && e.sandbox?.id === sandboxId) {
      if (e.currentRunId && e.currentRunId !== expectedRunId && (e.leaseHeld || e.acquirePending || e.active)) {
        throw new Error(`session sandbox ${sandboxId} is held by run ${e.currentRunId}, not ${expectedRunId}`);
      }
      return this.destroyEntry(e);
    }
    await this.opts.provider.destroyById(sandboxId);
  }

  async closeIdle(conversationId: string, sandboxIds: readonly string[]): Promise<void> {
    const [ids, attempted, failures] = [[...new Set(sandboxIds)], new Set<string>(), [] as unknown[]];
    const e = this.entries.get(conversationId);
    if (e) {
      if (e.active || e.acquirePending || (e.leaseHeld && !e.broken && !e.destroying)) {
        throw new Error(`session sandbox busy: ${conversationId}`);
      }
      if (e.destroying) {
        if (e.sandbox?.id) attempted.add(e.sandbox.id);
        await e.destroying.catch((err) => failures.push(err));
      } else if (e.sandbox && (!ids.length || ids.includes(e.sandbox.id))) {
        attempted.add(e.sandbox.id);
        await this.destroyEntry(e).catch((err) => failures.push(err));
      }
    }
    for (const id of ids) {
      if (attempted.has(id)) continue;
      attempted.add(id);
      await this.opts.provider.destroyById(id).catch((err) => failures.push(err));
    }
    if (failures.length) throw new AggregateError(failures, `session sandbox close failed: ${conversationId}`);
  }

  private async doAcquire(spec: SessionSandboxSpec, signal: AbortSignal, runId: string): Promise<SessionSandboxLease> {
    if (this.closed.signal.aborted || signal.aborted) throw abortErr();
    const e = this.entries.get(spec.conversationId);
    if (!e) return this.createEntry(spec, signal, runId);
    if (e.agentId !== spec.agentId) {
      throw new Error(`conversation ${spec.conversationId} belongs to agent ${e.agentId}, not ${spec.agentId}`);
    }
    if (e.active || e.acquirePending || (e.leaseHeld && !e.broken && !e.destroying)) {
      throw new Error(`session sandbox busy: ${spec.conversationId}`);
    }
    const tearDown = async (why: string, op: () => Promise<void>) => {
      const id = e.sandbox?.id;
      try {
        await op();
      } catch (err) {
        throw id ? cleanupFail(id, why, err) : err;
      } finally {
        e.acquirePending = false;
      }
      if (this.closed.signal.aborted || signal.aborted) {
        this.drop(e);
        throw abortErr();
      }
      return this.createEntry(spec, signal, runId, e);
    };
    if (e.broken || e.destroying) {
      if (e.broken) e.leaseHeld = true;
      e.acquirePending = true;
      e.currentRunId = runId;
      const op = e.broken ? () => this.destroyEntry(e) : () => e.destroying ?? Promise.resolve();
      return tearDown(e.broken ? 'broken retry' : 'in-flight destroy', op);
    }
    this.clearIdle(e);
    e.leaseHeld = true;
    e.acquirePending = true;
    e.currentRunId = runId;
    if (e.alive && specMatches(e.spec, spec)) {
      e.acquirePending = false;
      if (this.closed.signal.aborted || signal.aborted) {
        e.leaseHeld = false;
        e.currentRunId = null;
        this.scheduleDestroy(e, this.opts.idleTimeoutMs, true);
        throw abortErr();
      }
      return this.leaseFor(e);
    }
    return tearDown('replacement', async () => (e.sandbox ? this.destroyEntry(e) : this.drop(e)));
  }

  private async createEntry(spec: SessionSandboxSpec, signal: AbortSignal, runId: string, replacing?: SessionEntry) {
    const cur = this.entries.get(spec.conversationId);
    if (cur && cur !== replacing) throw new Error(`session sandbox busy: ${spec.conversationId}`);
    const e = makeEntry(spec, runId);
    this.entries.set(spec.conversationId, e);
    const sig = AbortSignal.any([signal, this.closed.signal]);
    try {
      e.runtimeEnvironment = await this.opts.resolveRuntimeEnvironment(
        spec.runtimeEnvironmentId,
        spec.runtimeEnvironmentVersionId,
      );
      if (sig.aborted) throw abortErr();
      this.reclaimForCreate(e);
      if (sig.aborted) throw abortErr();
      e.sandbox = await this.opts.provider.create({
        image: e.runtimeEnvironment.imageId,
        workspaceDir: spec.workspaceDir,
        env: {},
        name: `pace-session-${crypto.getRandomValues(new Uint8Array(6)).toHex()}`,
        entrypoint: 'bun',
        command: ['dist/session-supervisor.js'],
        init: true,
        extraMounts: mountsFor(spec),
        signal: sig,
      });
    } catch (err) {
      this.drop(e);
      throw err;
    }

    const sandboxId = e.sandbox.id;
    this.attach(e);
    const abortOrFail = async (why: string, err: unknown) => {
      await this.destroyEntry(e).catch((ce) => {
        throw cleanupFail(sandboxId, why, ce);
      });
      throw err;
    };
    if (sig.aborted) await abortOrFail('acquire abort', abortErr());
    try {
      await this.waitReady(e, sig);
    } catch (err) {
      await abortOrFail(`ready failure (${err instanceof RunFailure ? err.message : S.errorText(err)})`, err);
    }
    return this.leaseFor(e);
  }

  private waitReady(e: SessionEntry, sig: AbortSignal): Promise<void> {
    if (e.ready) return Promise.resolve();
    if (sig.aborted) return Promise.reject(abortErr());
    const d = Promise.withResolvers<void>();
    const onAbort = () => {
      if (e.readyWaiter === w) e.readyWaiter = null;
      d.reject(abortErr());
    };
    const w = {
      resolve: () => {
        sig.removeEventListener('abort', onAbort);
        d.resolve();
      },
      reject: (err: unknown) => {
        sig.removeEventListener('abort', onAbort);
        d.reject(err);
      },
    };
    sig.addEventListener('abort', onAbort, { once: true });
    e.readyWaiter = w;
    return d.promise;
  }

  private leaseFor(e: SessionEntry): SessionSandboxLease {
    const st = { released: false, releasing: null as Promise<void> | null };
    if (!e.runtimeEnvironment) throw new Error(`session sandbox has no runtime environment: ${e.conversationId}`);
    return {
      sandboxId: e.sandbox?.id ?? '',
      sessionToken: e.sessionToken,
      runtimeEnvironment: e.runtimeEnvironment,
      start: (input) => this.start(e, st, input),
      release: ({ reuse }) => {
        st.released = true;
        st.releasing ??= this.release(e, reuse);
        return st.releasing;
      },
    };
  }

  private async start(e: SessionEntry, st: { released: boolean }, input: Parameters<SessionSandboxLease['start']>[0]) {
    if (st.released) throw new Error('session sandbox lease already released');
    if (this.closed.signal.aborted) throw abortErr();
    if (e.active) throw new Error(`session sandbox busy: ${e.conversationId}`);
    if (!e.alive) throw new Error(`session supervisor is not running: ${e.conversationId}`);
    if (!e.sandbox || e.sandbox.child.exitCode !== null || e.sandbox.child.signalCode !== null) {
      throw new Error(`session supervisor is not writable: ${e.conversationId}`);
    }
    const exec = makeExec(input);
    e.active = exec;
    this.write(e, { type: 'start', runId: input.runId, task: input.task, env: input.env });
    await exec.started.promise;
    return {
      done: exec.done.promise,
      send: (command: S.SandboxInputCommand) =>
        e.active === exec && this.write(e, { type: 'input', runId: exec.runId, command }),
      cancel: () => {
        exec.cancelling ??= this.doCancel(e, exec);
        return exec.cancelling;
      },
    };
  }

  private async doCancel(e: SessionEntry, exec: ActiveExecution): Promise<S.ExecutionSettlement> {
    if (exec.settlement) return exec.settlement;
    if (e.active !== exec) return exec.done.promise;
    this.write(e, { type: 'cancel', runId: exec.runId });
    if (exec.settlement) return exec.settlement;
    const msg = `cancel was not confirmed within ${CANCEL_GRACE_MS}ms`;
    const timer = setTimeout(() => this.settle(e, exec, unconfirmed(msg)), CANCEL_GRACE_MS);
    timer.unref();
    const s = await exec.done.promise;
    clearTimeout(timer);
    return s;
  }

  private async release(e: SessionEntry, reuse: boolean) {
    if (e.destroying) return e.destroying;
    const hadActive = e.active !== null;
    if (e.active) this.settle(e, e.active, unconfirmed('lease released before the run settled'));
    if (this.entries.get(e.conversationId) !== e) return;
    if (!hadActive && reuse && !this.closed.signal.aborted && !e.broken && e.alive && e.sandbox) {
      e.leaseHeld = false;
      e.currentRunId = null;
      return this.scheduleDestroy(e, this.opts.idleTimeoutMs, true);
    }
    await this.destroyEntry(e);
  }

  private scheduleDestroy(e: SessionEntry, ms: number, isIdle: boolean) {
    if (this.closed.signal.aborted) return;
    if (isIdle) {
      if (e.idleTimer || e.leaseHeld) return;
      e.lastUsedSeq = ++this.useSeq;
    } else if (this.entries.get(e.conversationId) !== e || !e.alive) return;
    const timer = setTimeout(() => {
      e.idleTimer = null;
      if (this.closed.signal.aborted || (isIdle ? e.leaseHeld : this.entries.get(e.conversationId) !== e)) return;
      void this.destroyEntry(e).catch(() => this.scheduleDestroy(e, IDLE_RETRY_MS, false));
    }, ms);
    timer.unref();
    e.idleTimer = timer;
  }

  private reclaimForCreate(e: SessionEntry) {
    const live = [...this.entries.values()].filter((i) => i !== e && i.sandbox !== null && !i.destroying);
    if (live.length < this.opts.maxActive) return;
    const victim = live
      .filter(
        (i) =>
          i.sandbox &&
          i.alive &&
          !i.leaseHeld &&
          !i.acquirePending &&
          !i.active &&
          !i.destroying &&
          !i.broken &&
          !this.closed.signal.aborted,
      )
      .sort((a, b) => a.lastUsedSeq - b.lastUsedSeq)[0];
    if (!victim) {
      return this.warn(e, 'session sandbox active limit exceeded, creating anyway', {
        active: live.length + 1,
        maxActive: this.opts.maxActive,
      });
    }
    this.clearIdle(victim);
    const bg = this.destroyEntry(victim)
      .catch((err) => this.warn(victim, 'session sandbox reclaim failed', { err, sandboxId: victim.sandbox?.id }))
      .finally(() => {
        this.backgroundDestroys.delete(bg);
      });
    this.backgroundDestroys.add(bg);
  }

  private destroyEntry(e: SessionEntry): Promise<void> {
    if (e.destroying) return e.destroying;
    this.clearIdle(e);
    e.leaseHeld = true;
    const p = this.performDestroy(e);
    e.destroying = p;
    const clear = () => {
      e.destroying = null;
    };
    void p.then(clear, clear);
    return p;
  }

  private async performDestroy(e: SessionEntry) {
    this.opts.onSessionDestroy?.(e.sessionToken);
    if (e.active) this.settle(e, e.active, unconfirmed('session sandbox was destroyed before the run settled'));
    if (e.sandbox) {
      try {
        await this.opts.provider.destroy(e.sandbox);
      } catch (err) {
        e.broken = err instanceof Error ? err : new Error(String(err));
        const meta = {
          conversationId: e.conversationId,
          phase: phaseOf(e),
          err,
          sandboxId: e.sandbox.id,
        };
        this.opts.logger.error(meta, 'session sandbox cleanup failed');
        throw e.broken;
      }
    }
    e.alive = false;
    e.sandbox = null;
    if (!e.acquirePending) this.drop(e);
  }

  private attach(e: SessionEntry) {
    const child = e.sandbox?.child;
    if (!child) return;
    const reader = S.createNdjsonReader({
      maxBytes: S.SUPERVISOR_INPUT_MAX_BYTES,
      onLine: (line) => this.onLine(e, line),
      onOversize: () => this.warn(e, 'session supervisor line exceeded the 8MiB cap, dropped'),
    });
    const outDone = readChunks(child.stdout, (c) => reader.push(c)).catch((err) =>
      this.handleExit(e, `session supervisor error: ${S.errorText(err)}`),
    );
    const errDone = readChunks(child.stderr, (t) =>
      e.active
        ? e.active.onStderr(t)
        : this.opts.logger.debug({ conversationId: e.conversationId }, S.redactSecrets(t)),
    ).catch(() => undefined);
    void Promise.all([outDone, errDone, child.exited]).then(([, , exitCode]) => {
      const code = child.signalCode === null ? exitCode : null;
      const sig = child.signalCode === null ? '' : ` (${child.signalCode})`;
      this.handleExit(e, `session supervisor exited with code ${String(code)}${sig}`, code);
    });
  }

  private onLine(e: SessionEntry, line: string) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return this.warn(e, 'session supervisor emitted non-JSON line', {
        line: S.redactSecrets(line.slice(0, 500)),
      });
    }
    const parsed = S.supervisorOutputSchema.safeParse(raw);
    if (!parsed.success) {
      return this.warn(e, 'session supervisor emitted non-contract frame', {
        line: S.redactSecrets(line.slice(0, 500)),
      });
    }
    this.dispatch(e, parsed.data);
  }

  private dispatch(e: SessionEntry, out: S.SupervisorOutput) {
    if (out.type === 'ready') {
      e.ready = true;
      const w = e.readyWaiter;
      e.readyWaiter = null;
      w?.resolve();
      return;
    }
    const active = e.active?.runId === out.runId ? e.active : null;
    if (out.type === 'stderr') {
      if (active) active.onStderr(out.text);
      else this.opts.logger.debug({ conversationId: e.conversationId, runId: out.runId }, S.redactSecrets(out.text));
      return;
    }
    if (!active) return;
    if (out.type === 'started') {
      if (!active.startedAcked) {
        active.startedAcked = true;
        active.started.resolve();
      }
    } else if (out.type === 'event') active.onEvent(out.event);
    else if (out.type === 'settled') {
      if (out.stopped && out.error !== undefined) {
        this.warn(e, 'session supervisor stopped the run with an error', {
          runId: out.runId,
          error: out.error,
        });
      }
      const s = out.stopped
        ? ({ state: 'stopped', code: out.code, signal: out.signal } as const)
        : unconfirmed(out.error ?? 'session supervisor could not confirm the run process stopped');
      this.settle(e, active, s);
    } else if (out.type === 'rejected') {
      if (active.startedAcked) {
        return this.warn(e, 'session supervisor rejected a command', {
          runId: out.runId,
          code: out.code,
          message: out.message,
        });
      }
      active.startedAcked = true;
      active.started.reject(Object.assign(new Error(out.message), { code: out.code }));
      this.settle(e, active, unconfirmed(out.message));
    }
  }

  private settle(e: SessionEntry, exec: ActiveExecution, settlement: S.ExecutionSettlement) {
    if (exec.settlement) return;
    exec.settlement = settlement;
    if (!exec.startedAcked) {
      exec.startedAcked = true;
      const msg =
        settlement.state === 'unconfirmed'
          ? settlement.error
          : 'session supervisor settled before acknowledging the start frame';
      exec.started.reject(new Error(msg));
    }
    if (e.active === exec) e.active = null;
    exec.done.resolve(settlement);
  }

  private handleExit(e: SessionEntry, message: string, exitCode: number | null = null) {
    if (e.destroying) return;
    e.alive = false;
    const w = e.readyWaiter;
    e.readyWaiter = null;
    const staleMsg = `运行环境「${e.runtimeEnvironment?.environmentName ?? '未知'}」的线上镜像已过期（缺少 bun 或与当前沙盒协议不兼容），平台正在自动重建或请在「运维 → 运行环境」中重建上线`;
    w?.reject(exitCode === 127 ? new RunFailure('sandbox', staleMsg) : new Error(message));
    if (e.active) this.settle(e, e.active, unconfirmed(message));
    this.warn(e, message);
    if (!e.leaseHeld) {
      void this.destroyEntry(e).catch((err) =>
        this.warn(e, 'session sandbox exit cleanup failed', { err, sandboxId: e.sandbox?.id }),
      );
    }
  }

  private write(e: SessionEntry, frame: S.SupervisorInputFrame): boolean {
    const child = e.sandbox?.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.warn(e, 'session supervisor stdin is not writable');
      return false;
    }
    const w = child.stdin.write(`${JSON.stringify(frame)}\n`);
    if (!w) return false;
    if (w instanceof Promise) void w.catch((err) => this.warn(e, 'session supervisor stdin error', { err }));
    return true;
  }

  private async finishClose() {
    for (const e of this.entries.values()) this.clearIdle(e);
    await Promise.allSettled(this.pending);
    const entries = [...this.entries.values()];
    const ids = entries.map((e) => e.sandbox?.id ?? e.conversationId);
    const res = await Promise.allSettled([
      ...entries.map(async (e) => {
        if (e.active) this.settle(e, e.active, unconfirmed('worker is shutting down'));
        await this.destroyEntry(e);
      }),
      ...this.backgroundDestroys,
    ]);
    const fails = res
      .slice(0, entries.length)
      .flatMap((r, i) =>
        r.status === 'rejected'
          ? [new Error(`session sandbox cleanup failed: ${ids[i] ?? 'unknown'}`, { cause: r.reason })]
          : [],
      );
    if (fails.length) throw new AggregateError(fails, `session sandbox cleanup failed: ${ids.join(', ')}`);
  }
}
