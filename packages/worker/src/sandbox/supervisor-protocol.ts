import {
  type ChatEvent,
  CONFIG_CONTAINER_DIR,
  createNdjsonReader,
  type ExecutionSettlement,
  errorText,
  INPUTS_CONTAINER_DIR,
  MEMORY_CONTAINER_DIR,
  type MemoryPolicy,
  memoryWritable,
  OUTPUTS_CONTAINER_DIR,
  type ResolvedRuntimeEnvironment,
  redactSecrets,
  type SandboxInputCommand,
  type SandboxTaskInput,
  SUBAGENT_MEMORY_CONTAINER_DIR,
  SUPERVISOR_CANCEL_GRACE_MS,
  SUPERVISOR_INPUT_MAX_BYTES,
  type SupervisorInputFrame,
  type SupervisorOutput,
  supervisorOutputSchema,
  USER_CONTAINER_DIR,
} from '@agentport/shared';
import type { Logger } from 'pino';
import { readChunks, type Sandbox, SandboxCleanupError, type SandboxProvider } from './provider.js';

export type RuntimeEnvironmentResolver = (
  environmentId: string | null,
  versionId?: string | null,
) => Promise<ResolvedRuntimeEnvironment>;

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
  done: Promise<ExecutionSettlement>;
  send(command: SandboxInputCommand): boolean;
  cancel(): Promise<ExecutionSettlement>;
}

export interface SessionSandboxLease {
  sandboxId: string;
  runtimeEnvironment: ResolvedRuntimeEnvironment;
  start(input: {
    runId: string;
    task: SandboxTaskInput;
    env: Record<string, string>;
    onEvent(event: ChatEvent): void;
    onStderr(text: string): void;
  }): Promise<SandboxExecution>;
  release(input: { reuse: boolean }): Promise<void>;
}

export interface SessionSandboxesOptions {
  provider: SandboxProvider;
  idleTimeoutMs: number;
  maxActive: number;
  logger: Logger;
  resolveRuntimeEnvironment: RuntimeEnvironmentResolver;
}

export const CANCEL_GRACE_MS = SUPERVISOR_CANCEL_GRACE_MS + 2_000;

export const abortError = () =>
  Object.assign(new Error('session sandbox acquire aborted'), { name: 'AbortError' });
export const toError = (err: unknown): Error =>
  err instanceof Error ? err : new Error(String(err));
export const cleanupFailure = (sandboxId: string, reason: string, cause: unknown) =>
  new SandboxCleanupError(
    sandboxId,
    `session sandbox ${sandboxId} cleanup failed after ${reason}: ${errorText(cause)}`,
    cause,
  );
export const unconfirmed = (error: string): ExecutionSettlement => ({
  state: 'unconfirmed',
  error,
});

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export interface ActiveExecution {
  runId: string;
  started: Deferred<void>;
  startedAcked: boolean;
  done: Deferred<ExecutionSettlement>;
  settlement: ExecutionSettlement | null;
  cancelling: Promise<ExecutionSettlement> | null;
  onEvent(event: ChatEvent): void;
  onStderr(text: string): void;
}

export interface SessionEntry {
  conversationId: string;
  agentId: string;
  spec: SessionSandboxSpec;
  sandbox: Sandbox | null;
  runtimeEnvironment: ResolvedRuntimeEnvironment | null;
  currentRunId: string | null;
  leaseHeld: boolean;
  acquirePending: boolean;
  alive: boolean;
  broken: Error | null;
  destroying: Promise<void> | null;
  idleTimer: NodeJS.Timeout | null;
  active: ActiveExecution | null;
  ready: boolean;
  readyWaiter: { resolve(): void; reject(error: unknown): void } | null;
  lastUsedSeq: number;
}

function sessionPhase(entry: SessionEntry) {
  if (entry.destroying !== null) return 'destroying';
  if (entry.broken !== null) return 'broken';
  if (!entry.alive) return 'destroyed';
  if (entry.active !== null) return 'running';
  if (entry.sandbox !== null)
    return entry.ready ? (entry.leaseHeld ? 'leased' : 'ready-idle') : 'starting';
  return 'creating';
}

export const entryLog = (entry: SessionEntry, extra?: Record<string, unknown>) => ({
  conversationId: entry.conversationId,
  phase: sessionPhase(entry),
  ...extra,
});

export const memoryMountFor = (
  policy: MemoryPolicy,
  memoryDir: string,
): Pick<SessionSandboxSpec, 'memoryDir' | 'memoryWritable'> =>
  policy.enabled ? { memoryDir, memoryWritable: memoryWritable(policy) } : {};

export function mountsFor(
  spec: SessionSandboxSpec,
): NonNullable<Parameters<SandboxProvider['create']>[0]['extraMounts']> {
  return [
    { hostPath: spec.outputsDir, containerPath: OUTPUTS_CONTAINER_DIR },
    { hostPath: spec.inputsDir, containerPath: INPUTS_CONTAINER_DIR, readonly: true },
    ...(spec.memoryDir === undefined
      ? []
      : [
          {
            hostPath: spec.memoryDir,
            containerPath: MEMORY_CONTAINER_DIR,
            readonly: spec.memoryWritable !== true,
          },
        ]),
    { hostPath: spec.sessionsDir, containerPath: CONFIG_CONTAINER_DIR },
    ...(spec.personalDir === undefined
      ? []
      : [{ hostPath: spec.personalDir, containerPath: USER_CONTAINER_DIR, readonly: true }]),
    ...(spec.subAgentMemoryDirs ?? []).map((dir) => ({
      hostPath: dir.memoryDir,
      containerPath: `${SUBAGENT_MEMORY_CONTAINER_DIR}/${dir.slug}`,
      readonly: spec.memoryWritable !== true,
    })),
  ];
}

export function specMatches(current: SessionSandboxSpec, next: SessionSandboxSpec): boolean {
  const cm = mountsFor(current);
  const nm = mountsFor(next);
  return (
    current.runtimeEnvironmentId === next.runtimeEnvironmentId &&
    current.runtimeEnvironmentVersionId === next.runtimeEnvironmentVersionId &&
    current.workspaceDir === next.workspaceDir &&
    cm.length === nm.length &&
    cm.every(
      (m, i) =>
        m.hostPath === nm[i]?.hostPath &&
        m.containerPath === nm[i]?.containerPath &&
        m.readonly === nm[i]?.readonly,
    )
  );
}

export function settleExecution(
  entry: SessionEntry,
  execution: ActiveExecution,
  settlement: ExecutionSettlement,
): void {
  if (execution.settlement !== null) return;
  execution.settlement = settlement;
  if (!execution.startedAcked) {
    execution.startedAcked = true;
    execution.started.reject(
      new Error(
        settlement.state === 'unconfirmed'
          ? settlement.error
          : 'session supervisor settled before acknowledging the start frame',
      ),
    );
  }
  if (entry.active === execution) entry.active = null;
  execution.done.resolve(settlement);
}

export function writeSupervisorFrame(
  entry: SessionEntry,
  frame: SupervisorInputFrame,
  logger: Logger,
): boolean {
  const child = entry.sandbox?.child;
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) {
    logger.warn(entryLog(entry), 'session supervisor stdin is not writable');
    return false;
  }
  const written = child.stdin.write(`${JSON.stringify(frame)}\n`);
  if (!written) return false;
  if (written instanceof Promise) {
    void written.catch((err: unknown) =>
      logger.warn(entryLog(entry, { err }), 'session supervisor stdin error'),
    );
  }
  return true;
}

const activeFor = (entry: SessionEntry, runId: string) =>
  entry.active?.runId === runId ? entry.active : null;

const SUPERVISOR_HANDLERS: {
  [K in SupervisorOutput['type']]: (
    entry: SessionEntry,
    output: Extract<SupervisorOutput, { type: K }>,
    logger: Logger,
  ) => void;
} = {
  ready: (entry) => {
    entry.ready = true;
    const waiter = entry.readyWaiter;
    entry.readyWaiter = null;
    waiter?.resolve();
  },
  started: (entry, output) => {
    const active = activeFor(entry, output.runId);
    if (active === null || active.startedAcked) return;
    active.startedAcked = true;
    active.started.resolve();
  },
  event: (entry, output) => activeFor(entry, output.runId)?.onEvent(output.event),
  stderr: (entry, output, logger) => {
    const active = activeFor(entry, output.runId);
    if (active === null)
      logger.debug(
        { conversationId: entry.conversationId, runId: output.runId },
        redactSecrets(output.text),
      );
    else active.onStderr(output.text);
  },
  settled: (entry, output, logger) => {
    const active = activeFor(entry, output.runId);
    if (active === null) return;
    if (output.stopped) {
      if (output.error !== undefined) {
        logger.warn(
          entryLog(entry, { runId: output.runId, error: output.error }),
          'session supervisor stopped the run with an error',
        );
      }
      settleExecution(entry, active, {
        state: 'stopped',
        code: output.code,
        signal: output.signal,
      });
      return;
    }
    settleExecution(
      entry,
      active,
      unconfirmed(output.error ?? 'session supervisor could not confirm the run process stopped'),
    );
  },
  rejected: (entry, output, logger) => {
    const active = activeFor(entry, output.runId);
    if (active === null) return;
    if (active.startedAcked) {
      logger.warn(
        entryLog(entry, { runId: output.runId, code: output.code, message: output.message }),
        'session supervisor rejected a command',
      );
      return;
    }
    active.startedAcked = true;
    active.started.reject(Object.assign(new Error(output.message), { code: output.code }));
    settleExecution(entry, active, unconfirmed(output.message));
  },
};

export function attachSupervisorIo(
  entry: SessionEntry,
  logger: Logger,
  onExit: (entry: SessionEntry, message: string, exitCode?: number | null) => void,
): void {
  const sandbox = entry.sandbox;
  if (sandbox === null) return;
  const { child } = sandbox;
  const reader = createNdjsonReader({
    maxBytes: SUPERVISOR_INPUT_MAX_BYTES,
    onLine: (line) => {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        logger.warn(
          entryLog(entry, { line: redactSecrets(line.slice(0, 500)) }),
          'session supervisor emitted non-JSON line',
        );
        return;
      }
      const parsed = supervisorOutputSchema.safeParse(raw);
      if (!parsed.success) {
        logger.warn(
          entryLog(entry, { line: redactSecrets(line.slice(0, 500)) }),
          'session supervisor emitted non-contract frame',
        );
        return;
      }
      (
        SUPERVISOR_HANDLERS[parsed.data.type] as (
          e: SessionEntry,
          out: SupervisorOutput,
          log: Logger,
        ) => void
      )(entry, parsed.data, logger);
    },
    onOversize: () =>
      logger.warn(entryLog(entry), 'session supervisor line exceeded the 8MiB cap, dropped'),
  });
  const stdoutDone = readChunks(child.stdout, (text) => reader.push(text)).catch((err) =>
    onExit(entry, `session supervisor error: ${errorText(err)}`),
  );
  const stderrDone = readChunks(child.stderr, (text) => {
    if (entry.active !== null) entry.active.onStderr(text);
    else logger.debug({ conversationId: entry.conversationId }, redactSecrets(text));
  }).catch(() => undefined);
  void Promise.all([stdoutDone, stderrDone, child.exited]).then(([, , exitCode]) => {
    const code = child.signalCode === null ? exitCode : null;
    onExit(
      entry,
      `session supervisor exited with code ${String(code)}${child.signalCode === null ? '' : ` (${child.signalCode})`}`,
      code,
    );
  });
}
