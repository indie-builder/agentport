import type { ChatEvent, ExecutionSettlement, SandboxTaskInput } from '@agentport/shared';
import type { Logger } from 'pino';
import {
  type ActiveExecution,
  abortError,
  CANCEL_GRACE_MS,
  cleanupFailure,
  deferred,
  type LeaseState,
  type ReadyWaiter,
  type SandboxExecution,
  type SessionEntry,
  type SessionSandboxLease,
  sessionPhase,
  settleExecution,
  unconfirmed,
  writeSupervisorFrame,
} from './supervisor-protocol.js';

const IDLE_DESTROY_RETRY_MS = 30_000;

export interface SessionLeaseHost {
  logger: Logger;
  closedSignal: AbortSignal;
  idleTimeoutMs: number;
  maxActive: number;
  entries: Map<string, SessionEntry>;
  nextUseSeq: () => number;
  isCurrentEntry: (entry: SessionEntry) => boolean;
  removeEntry: (entry: SessionEntry) => void;
  destroyEntry: (entry: SessionEntry) => Promise<void>;
}

export function clearIdle(entry: SessionEntry): void {
  if (entry.idleTimer === null) return;
  clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
}

function scheduleTimer(
  host: SessionLeaseHost,
  entry: SessionEntry,
  delayMs: number,
  check: () => boolean,
): void {
  const timer = setTimeout(() => {
    entry.idleTimer = null;
    if (!check()) return;
    void host.destroyEntry(entry).catch(() => scheduleDestroyRetry(host, entry));
  }, delayMs);
  timer.unref();
  entry.idleTimer = timer;
}

export function scheduleIdle(host: SessionLeaseHost, entry: SessionEntry): void {
  if (entry.idleTimer !== null || entry.leaseHeld || host.closedSignal.aborted) return;
  entry.lastUsedSeq = host.nextUseSeq();
  scheduleTimer(
    host,
    entry,
    host.idleTimeoutMs,
    () => !entry.leaseHeld && !host.closedSignal.aborted,
  );
}

function scheduleDestroyRetry(host: SessionLeaseHost, entry: SessionEntry): void {
  if (host.closedSignal.aborted || !host.isCurrentEntry(entry) || !entry.alive) return;
  scheduleTimer(
    host,
    entry,
    IDLE_DESTROY_RETRY_MS,
    () => !host.closedSignal.aborted && host.isCurrentEntry(entry),
  );
}

export async function reclaimForCreate(host: SessionLeaseHost, entry: SessionEntry): Promise<void> {
  const live = [...host.entries.values()].filter((item) => item !== entry && item.sandbox !== null);
  if (live.length < host.maxActive) return;
  const victim = live
    .filter(
      (item) =>
        item.sandbox !== null &&
        item.alive &&
        !item.leaseHeld &&
        !item.acquirePending &&
        item.active === null &&
        item.destroying === null &&
        item.broken === null &&
        !host.closedSignal.aborted,
    )
    .sort((a, b) => a.lastUsedSeq - b.lastUsedSeq)[0];
  if (victim === undefined) {
    host.logger.warn(
      {
        conversationId: entry.conversationId,
        phase: sessionPhase(entry),
        active: live.length + 1,
        maxActive: host.maxActive,
      },
      'session sandbox active limit exceeded, creating anyway',
    );
    return;
  }
  await host.destroyEntry(victim).catch((err) => {
    host.logger.warn(
      {
        err,
        conversationId: victim.conversationId,
        phase: sessionPhase(victim),
        sandboxId: victim.sandbox?.id,
      },
      'session sandbox reclaim failed',
    );
  });
}

export function waitReady(entry: SessionEntry, signal: AbortSignal): Promise<void> {
  if (entry.ready) return Promise.resolve();
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const waiter: ReadyWaiter = {
      resolve: () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      reject: (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    };
    const onAbort = (): void => {
      if (entry.readyWaiter === waiter) entry.readyWaiter = null;
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.readyWaiter = waiter;
  });
}

export function leaseFor(host: SessionLeaseHost, entry: SessionEntry): SessionSandboxLease {
  const state: LeaseState = { released: false, releasing: null };
  const sandboxId = entry.sandbox?.id ?? '';
  const runtimeEnvironment = entry.runtimeEnvironment;
  if (runtimeEnvironment === null) {
    throw new Error(`session sandbox has no runtime environment: ${entry.conversationId}`);
  }
  return {
    sandboxId,
    runtimeEnvironment,
    start: (input) => startExecution(host, entry, state, input),
    release: (input) => {
      state.released = true;
      state.releasing ??= releaseLease(host, entry, input.reuse);
      return state.releasing;
    },
  };
}

async function startExecution(
  host: SessionLeaseHost,
  entry: SessionEntry,
  leaseState: LeaseState,
  input: {
    runId: string;
    task: SandboxTaskInput;
    env: Record<string, string>;
    onEvent(event: ChatEvent): void;
    onStderr(text: string): void;
  },
): Promise<SandboxExecution> {
  if (leaseState.released) throw new Error('session sandbox lease already released');
  if (host.closedSignal.aborted) throw abortError();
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
    host.logger,
  );
  await execution.started.promise;

  return {
    done: execution.done.promise,
    send: (command) => {
      if (entry.active !== execution) return false;
      return writeSupervisorFrame(
        entry,
        { type: 'input', runId: execution.runId, command },
        host.logger,
      );
    },
    cancel: () => {
      execution.cancelling ??= cancelExecution(host, entry, execution);
      return execution.cancelling;
    },
  };
}

async function cancelExecution(
  host: SessionLeaseHost,
  entry: SessionEntry,
  execution: ActiveExecution,
): Promise<ExecutionSettlement> {
  if (execution.settlement !== null) return execution.settlement;
  if (entry.active !== execution) return execution.done.promise;

  writeSupervisorFrame(entry, { type: 'cancel', runId: execution.runId }, host.logger);
  if (execution.settlement !== null) return execution.settlement;

  const timer = setTimeout(() => {
    settleExecution(
      entry,
      execution,
      unconfirmed(`cancel was not confirmed within ${CANCEL_GRACE_MS}ms`),
    );
  }, CANCEL_GRACE_MS);
  timer.unref();
  const settlement = await execution.done.promise;
  clearTimeout(timer);
  return settlement;
}

async function releaseLease(
  host: SessionLeaseHost,
  entry: SessionEntry,
  reuse: boolean,
): Promise<void> {
  if (entry.destroying !== null) {
    await entry.destroying;
    return;
  }
  const active = entry.active;
  const hadActive = active !== null;
  if (active !== null) {
    settleExecution(entry, active, unconfirmed('lease released before the run settled'));
  }
  if (!host.isCurrentEntry(entry)) return;

  if (
    !hadActive &&
    reuse &&
    !host.closedSignal.aborted &&
    entry.broken === null &&
    entry.alive &&
    entry.sandbox !== null
  ) {
    entry.leaseHeld = false;
    entry.currentRunId = null;
    scheduleIdle(host, entry);
    return;
  }
  await host.destroyEntry(entry);
}

export async function awaitRecoveryAndCheckAbort(
  host: SessionLeaseHost,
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
  if (host.closedSignal.aborted || signal.aborted) {
    host.removeEntry(entry);
    throw abortError();
  }
}
