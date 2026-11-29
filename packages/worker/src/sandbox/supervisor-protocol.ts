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
import { readChunks } from './docker-cli.js';
import type { Sandbox, SandboxProvider } from './provider.js';
import { SandboxCleanupError } from './provider.js';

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

export function abortError(): Error {
  const error = new Error('session sandbox acquire aborted');
  error.name = 'AbortError';
  return error;
}

export function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export function cleanupFailure(
  sandboxId: string,
  reason: string,
  cause: unknown,
): SandboxCleanupError {
  return new SandboxCleanupError(
    sandboxId,
    `session sandbox ${sandboxId} cleanup failed after ${reason}: ${errorText(cause)}`,
    cause,
  );
}

export function unconfirmed(error: string): ExecutionSettlement {
  return { state: 'unconfirmed', error };
}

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

export interface ReadyWaiter {
  resolve(): void;
  reject(error: unknown): void;
}

export interface LeaseState {
  released: boolean;
  releasing: Promise<void> | null;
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
  readyWaiter: ReadyWaiter | null;
  lastUsedSeq: number;
}

type SessionPhase =
  | 'creating'
  | 'starting'
  | 'ready-idle'
  | 'leased'
  | 'running'
  | 'destroying'
  | 'broken'
  | 'destroyed';

export function sessionPhase(entry: SessionEntry): SessionPhase {
  if (entry.destroying !== null) return 'destroying';
  if (entry.broken !== null) return 'broken';
  if (entry.alive === false) return 'destroyed';
  if (entry.active !== null) return 'running';
  if (entry.sandbox !== null && entry.ready === true) {
    return entry.leaseHeld ? 'leased' : 'ready-idle';
  }
  if (entry.sandbox !== null && entry.ready === false) return 'starting';
  return 'creating';
}

export function memoryMountFor(
  policy: MemoryPolicy,
  memoryDir: string,
): Pick<SessionSandboxSpec, 'memoryDir' | 'memoryWritable'> {
  if (!policy.enabled) return {};
  return { memoryDir, memoryWritable: memoryWritable(policy) };
}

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
  const currentMounts = mountsFor(current);
  const nextMounts = mountsFor(next);
  return (
    current.runtimeEnvironmentId === next.runtimeEnvironmentId &&
    current.runtimeEnvironmentVersionId === next.runtimeEnvironmentVersionId &&
    current.workspaceDir === next.workspaceDir &&
    currentMounts.length === nextMounts.length &&
    currentMounts.every((mount, index) => {
      const other = nextMounts[index];
      return (
        mount.hostPath === other?.hostPath &&
        mount.containerPath === other.containerPath &&
        mount.readonly === other.readonly
      );
    })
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
    logger.warn(
      { conversationId: entry.conversationId, phase: sessionPhase(entry) },
      'session supervisor stdin is not writable',
    );
    return false;
  }
  const written = child.stdin.write(`${JSON.stringify(frame)}\n`);
  if (!written) return false;
  if (written instanceof Promise) {
    void written.catch((err: unknown) => {
      logger.warn(
        { err, conversationId: entry.conversationId, phase: sessionPhase(entry) },
        'session supervisor stdin error',
      );
    });
  }
  return true;
}

const activeFor = (entry: SessionEntry, runId: string): ActiveExecution | null =>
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
  event: (entry, output) => {
    activeFor(entry, output.runId)?.onEvent(output.event);
  },
  stderr: (entry, output, logger) => {
    const active = activeFor(entry, output.runId);
    if (active === null) {
      logger.debug(
        { conversationId: entry.conversationId, runId: output.runId },
        redactSecrets(output.text),
      );
      return;
    }
    active.onStderr(output.text);
  },
  settled: (entry, output, logger) => {
    const active = activeFor(entry, output.runId);
    if (active === null) return;
    if (output.stopped) {
      if (output.error !== undefined) {
        logger.warn(
          {
            conversationId: entry.conversationId,
            phase: sessionPhase(entry),
            runId: output.runId,
            error: output.error,
          },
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
        {
          conversationId: entry.conversationId,
          phase: sessionPhase(entry),
          runId: output.runId,
          code: output.code,
          message: output.message,
        },
        'session supervisor rejected a command',
      );
      return;
    }
    const error = Object.assign(new Error(output.message), { code: output.code });
    active.startedAcked = true;
    active.started.reject(error);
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
          {
            conversationId: entry.conversationId,
            phase: sessionPhase(entry),
            line: redactSecrets(line.slice(0, 500)),
          },
          'session supervisor emitted non-JSON line',
        );
        return;
      }
      const parsed = supervisorOutputSchema.safeParse(raw);
      if (!parsed.success) {
        logger.warn(
          {
            conversationId: entry.conversationId,
            phase: sessionPhase(entry),
            line: redactSecrets(line.slice(0, 500)),
          },
          'session supervisor emitted non-contract frame',
        );
        return;
      }
      const handler = SUPERVISOR_HANDLERS[parsed.data.type] as (
        e: SessionEntry,
        out: SupervisorOutput,
        log: Logger,
      ) => void;
      handler(entry, parsed.data, logger);
    },
    onOversize: () => {
      logger.warn(
        { conversationId: entry.conversationId, phase: sessionPhase(entry) },
        'session supervisor line exceeded the 8MiB cap, dropped',
      );
    },
  });

  const stdoutDone = readChunks(child.stdout, (text) => reader.push(text)).catch((err) => {
    onExit(entry, `session supervisor error: ${errorText(err)}`);
  });
  const stderrDone = readChunks(child.stderr, (text) => {
    const active = entry.active;
    if (active !== null) active.onStderr(text);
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
