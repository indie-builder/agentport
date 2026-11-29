import { resolve } from 'node:path';
import {
  CONFIG_CONTAINER_DIR,
  createNdjsonReader,
  errorText,
  redactSecrets,
  SUPERVISOR_INPUT_MAX_BYTES,
  WORKSPACE_CONTAINER_DIR,
} from '@agentport/shared';

export interface SandboxCreateOptions {
  image: string;
  workspaceDir: string;
  env: Record<string, string>;
  name?: string;
  extraMounts?: Array<{ hostPath: string; containerPath: string; readonly?: boolean }>;
  entrypoint?: string;
  command?: string[];
  init?: boolean;
  signal?: AbortSignal;
}

export interface Sandbox {
  id: string;
  child: Bun.Subprocess<'pipe', 'pipe', 'pipe'>;
}

export class SandboxCleanupError extends Error {
  readonly sandboxId: string;
  constructor(sandboxId: string, message: string, cause: unknown) {
    super(message, { cause });
    this.name = 'SandboxCleanupError';
    this.sandboxId = sandboxId;
  }
}

export interface SandboxProvider {
  create(options: SandboxCreateOptions): Promise<Sandbox>;
  destroy(sandbox: Sandbox): Promise<void>;
  destroyById(id: string): Promise<void>;
}

interface DockerProcess {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  signalCode: NodeJS.Signals | number | null;
  kill(signal?: NodeJS.Signals | number): void;
}

export type SpawnFn = (command: string, args: readonly string[]) => DockerProcess;

export const spawnDocker: SpawnFn = (command, args) =>
  Bun.spawn([command, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });

export async function readChunks(
  stream: ReadableStream<Uint8Array>,
  onChunk: (chunk: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true });
    if (text !== '') onChunk(text);
  }
  const rest = decoder.decode();
  if (rest !== '') onChunk(rest);
}

export interface DockerProcessResult {
  code: number | null;
  aborted: boolean;
  stdout: string;
  stderr: string;
}

export function runDockerProcess(options: {
  args: string[];
  tailLimit: number;
  spawn?: SpawnFn;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  onOutput?: ((chunk: string) => void) | undefined;
}): Promise<DockerProcessResult> {
  const { args, tailLimit, signal, timeoutMs, onOutput } = options;
  const child = (options.spawn ?? spawnDocker)('docker', args);
  return new Promise<DockerProcessResult>((resolveCommand, reject) => {
    let stdout = '';
    let stderr = '';
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`docker ${args[0] ?? 'command'} timed out after ${timeoutMs}ms`));
          }, timeoutMs);
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      if (timer !== undefined) clearTimeout(timer);
    };
    if (signal?.aborted) onAbort();
    Promise.all([
      readChunks(child.stdout, (chunk) => {
        stdout = (stdout + chunk).slice(-tailLimit);
        onOutput?.(chunk);
      }),
      readChunks(child.stderr, (chunk) => {
        stderr = (stderr + chunk).slice(-tailLimit);
        onOutput?.(chunk);
      }),
      child.exited,
    ]).then(
      ([, , exitCode]) => {
        cleanup();
        resolveCommand({
          code: child.signalCode === null ? exitCode : null,
          aborted,
          stdout,
          stderr,
        });
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

export const dockerHardeningArgs = (options: { mountConfigTmpfs: boolean }): string[] => [
  '--read-only',
  '--tmpfs',
  '/tmp:rw,noexec,nosuid,size=64m',
  ...(options.mountConfigTmpfs
    ? ['--tmpfs', `${CONFIG_CONTAINER_DIR}:rw,noexec,nosuid,size=64m,uid=1000,gid=1000`]
    : []),
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--user',
  '1000:1000',
  '--workdir',
  '/app',
];

const SANDBOX_TASK_OUTPUT_MAX_BYTES = SUPERVISOR_INPUT_MAX_BYTES;

type SandboxTaskExit =
  | { kind: 'closing' }
  | { kind: 'startup_timeout' }
  | { kind: 'timeout' }
  | { kind: 'output_too_large' }
  | { kind: 'exited'; detail: string };

type SandboxTaskOutcome<TOutput> =
  | { started: false; exit: SandboxTaskExit; stderr: string }
  | { started: true; result: TOutput; stderr: string }
  | { started: true; result: undefined; exit: SandboxTaskExit; stderr: string };

type DoneState<TOutput> = { kind: 'result'; value: TOutput } | SandboxTaskExit;

interface SandboxTaskHandlers<TOutput, TResult> {
  complete(outcome: SandboxTaskOutcome<TOutput>): TResult;
  fail(error: unknown, closing: boolean): TResult;
}

export function oneShotHandlers<
  TOutput extends { ok: boolean; error?: string | undefined },
  TResult,
>(opts: {
  logger: { warn(obj: Record<string, unknown>, msg: string): void };
  logContext: Record<string, unknown>;
  elapsed: () => Record<string, unknown>;
  timeoutMs: number;
  closingMessage: string;
  timeoutMessage: string;
  reportedFailureLog: string;
  failedLog: string;
  cancelledLog: string;
  crashedLog: string;
  onSuccess: (output: TOutput, stderrTail?: string) => TResult;
  onFailure: (error: string, stderrTail?: string) => TResult;
}): SandboxTaskHandlers<TOutput, TResult> {
  const startupTimeoutMsg = `沙盒启动超时（${opts.timeoutMs}ms），请检查 Docker 服务与镜像后重试`;
  return {
    complete: (outcome) => {
      if (!outcome.started)
        return opts.onFailure(
          outcome.exit.kind === 'closing' ? opts.closingMessage : startupTimeoutMsg,
        );
      const tail = redactSecrets(outcome.stderr.trim()).split('\n').at(-1)?.slice(0, 300) ?? '';
      if (!('exit' in outcome)) {
        if (!outcome.result.ok) {
          opts.logger.warn(
            { ...opts.logContext, ...opts.elapsed(), stderr: redactSecrets(outcome.stderr) },
            opts.reportedFailureLog,
          );
          return opts.onFailure(
            redactSecrets(outcome.result.error ?? 'command failed'),
            tail || undefined,
          );
        }
        return opts.onSuccess(outcome.result, tail || undefined);
      }
      const { exit } = outcome;
      const reason =
        exit.kind === 'closing'
          ? opts.closingMessage
          : exit.kind === 'timeout' || exit.kind === 'startup_timeout'
            ? opts.timeoutMessage
            : exit.kind === 'output_too_large'
              ? `沙盒输出超过 ${SANDBOX_TASK_OUTPUT_MAX_BYTES} 字节上限`
              : `沙盒没有返回结果（${exit.detail}）`;
      opts.logger.warn(
        { ...opts.logContext, ...opts.elapsed(), stderr: redactSecrets(outcome.stderr) },
        opts.failedLog,
      );
      return opts.onFailure(tail ? `${reason}: ${tail}` : reason, tail || undefined);
    },
    fail: (err, closing) => {
      if (closing) {
        opts.logger.warn(opts.logContext, opts.cancelledLog);
        return opts.onFailure(opts.closingMessage);
      }
      opts.logger.warn({ err, ...opts.logContext }, opts.crashedLog);
      return opts.onFailure(`无法启动沙盒：${redactSecrets(errorText(err))}`);
    },
  };
}

export async function runSandboxTask<TOutput, TResult>(
  opts: {
    provider: Pick<SandboxProvider, 'create' | 'destroy'>;
    logger: { warn(obj: Record<string, unknown>, msg: string): void };
    closing: AbortSignal | undefined;
    create: SandboxCreateOptions;
    payload: unknown;
    parseLine: (line: string) => TOutput | null;
    startupMs?: number;
    totalMs: number;
    stderrMaxBytes: number;
    stderrKeep: 'head' | 'tail';
    logContext: Record<string, unknown>;
    cleanupLog: string;
    lateCleanupLog: string;
  },
  handlers: SandboxTaskHandlers<TOutput, TResult>,
): Promise<TResult> {
  let sandbox: Sandbox | undefined;
  let abandoned = false;
  let destroyed = false;
  const createAbort = new AbortController();
  const destroy = async () => {
    if (!sandbox || destroyed) return;
    destroyed = true;
    sandbox.child.kill('SIGKILL');
    await opts.provider
      .destroy(sandbox)
      .catch((err: unknown) => opts.logger.warn({ err, ...opts.logContext }, opts.cleanupLog));
  };
  let resolveDone: (value: DoneState<TOutput>) => void = () => {};
  const done = new Promise<DoneState<TOutput>>((resolveFn) => {
    resolveDone = resolveFn;
  });
  let settled = false;
  let lastExit: SandboxTaskExit | undefined;
  const finish = (state: DoneState<TOutput>) => {
    if (settled) return;
    settled = true;
    if (state.kind !== 'result') lastExit = state;
    resolveDone(state);
  };
  const onClosing = () => {
    createAbort.abort();
    finish({ kind: 'closing' });
  };
  if (opts.closing?.aborted) onClosing();
  opts.closing?.addEventListener('abort', onClosing, { once: true });

  let stderr = '';
  const collectStderr = (chunk: string) => {
    stderr =
      opts.stderrKeep === 'head'
        ? stderr.length < opts.stderrMaxBytes
          ? (stderr + chunk).slice(0, opts.stderrMaxBytes)
          : stderr
        : (stderr + chunk).slice(-opts.stderrMaxBytes);
  };
  let timer = setTimeout(
    () => finish({ kind: opts.startupMs === undefined ? 'timeout' : 'startup_timeout' }),
    opts.startupMs ?? opts.totalMs,
  );
  try {
    const creating = opts.provider.create({ ...opts.create, signal: createAbort.signal });
    void creating.then(
      (late) => {
        if (abandoned) {
          void opts.provider
            .destroy(late)
            .catch((err: unknown) =>
              opts.logger.warn(
                { err, ...opts.logContext, sandboxId: late.id },
                opts.lateCleanupLog,
              ),
            );
        }
      },
      () => undefined,
    );
    const created = await Promise.race([creating, done.then(() => undefined)]);
    if (!created) {
      abandoned = true;
      createAbort.abort();
      return handlers.complete({
        started: false,
        exit: lastExit ?? { kind: 'exited', detail: 'unknown' },
        stderr,
      });
    }
    sandbox = created;
    if (opts.startupMs !== undefined) {
      clearTimeout(timer);
      timer = setTimeout(() => finish({ kind: 'timeout' }), opts.totalMs);
    }
    const { child } = created;
    let outputTooLarge = false;
    const reader = createNdjsonReader({
      maxBytes: SANDBOX_TASK_OUTPUT_MAX_BYTES,
      onLine: (line) => {
        if (outputTooLarge) return;
        const result = opts.parseLine(line);
        if (result) finish({ kind: 'result', value: result });
      },
      onOversize: () => {
        if (outputTooLarge) return;
        outputTooLarge = true;
        finish({ kind: 'output_too_large' });
      },
    });
    const stdoutDone = readChunks(child.stdout, (text) => reader.push(text)).catch((err) =>
      finish({ kind: 'exited', detail: errorText(err) }),
    );
    const stderrDone = readChunks(child.stderr, collectStderr).catch(() => undefined);
    void Promise.all([stdoutDone, stderrDone, child.exited]).then(([, , exitCode]) => {
      const code = child.signalCode === null ? exitCode : null;
      finish({
        kind: 'exited',
        detail: `退出码 ${String(code)}${child.signalCode === null ? '' : ` (${child.signalCode})`}`,
      });
    });
    const written = child.stdin.write(`${JSON.stringify(opts.payload)}\n`);
    if (written instanceof Promise) void written.catch(() => undefined);
    const outcome = await done;
    if (outcome.kind === 'timeout' || outcome.kind === 'closing') createAbort.abort();
    return outcome.kind === 'result'
      ? handlers.complete({ started: true, result: outcome.value, stderr })
      : handlers.complete({ started: true, result: undefined, exit: outcome, stderr });
  } catch (err) {
    return handlers.fail(err, lastExit?.kind === 'closing' || opts.closing?.aborted === true);
  } finally {
    clearTimeout(timer);
    opts.closing?.removeEventListener('abort', onClosing);
    await destroy();
  }
}

export interface DockerSandboxOptions {
  memory: string;
  cpus: number;
  pids: number;
  egress: 'open' | 'none' | 'proxy';
  closing?: AbortSignal;
}

const CLEANUP_TIMEOUT_MS = 10_000;
const OUTPUT_TAIL = 4_000;

function abortCreateError(): Error {
  const error = new Error('sandbox create aborted');
  error.name = 'AbortError';
  return error;
}

const errorDetail = (stderr: string) => {
  const line = stderr.trim().split('\n').at(-1);
  return line === undefined || line === '' ? '' : `: ${line}`;
};

async function runDockerCommand(args: string[], timeoutMs?: number) {
  const result = await runDockerProcess({ args, tailLimit: OUTPUT_TAIL, timeoutMs });
  const ok = result.code === 0;
  return {
    ok,
    missing: !ok && /no such (container|object|image)/i.test(result.stderr),
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export async function resolveLocalImageId(image: string): Promise<string | null> {
  const inspected = await runDockerCommand(
    ['image', 'inspect', '--format', '{{.Id}}', image],
    CLEANUP_TIMEOUT_MS,
  );
  if (inspected.ok) return inspected.stdout.trim() || null;
  if (inspected.missing) return null;
  throw new Error(`docker image inspect ${image} failed${errorDetail(inspected.stderr)}`);
}

export class DockerSandboxProvider implements SandboxProvider {
  private readonly options: DockerSandboxOptions;
  private readonly running = new Set<string>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly closed = new AbortController();

  constructor(options: DockerSandboxOptions) {
    this.options = options;
  }

  async create(options: SandboxCreateOptions): Promise<Sandbox> {
    const signal = AbortSignal.any(
      [options.signal, this.options.closing, this.closed.signal].filter(
        (v): v is AbortSignal => v !== undefined,
      ),
    );
    if (signal.aborted) throw abortCreateError();
    const creating = this.createSandbox(options, signal);
    this.pending.add(creating);
    try {
      return await creating;
    } finally {
      this.pending.delete(creating);
    }
  }

  private async createSandbox(
    options: SandboxCreateOptions,
    signal: AbortSignal,
  ): Promise<Sandbox> {
    const workspace = resolve(options.workspaceDir);
    const name = options.name ?? `agentport-${process.pid}-${Date.now()}`;
    await this.ensureImage(options.image, signal);
    if (signal.aborted) throw abortCreateError();
    const configDirMounted = (options.extraMounts ?? []).some(
      (m) => resolve(m.containerPath) === CONFIG_CONTAINER_DIR,
    );
    const args = [
      'create',
      '--pull=never',
      '--rm',
      '-i',
      '--network',
      this.options.egress === 'none' ? 'none' : 'bridge',
      // macOS 的 Docker Desktop 自带 host.docker.internal；Linux 需要显式映射。
      '--add-host',
      'host.docker.internal:host-gateway',
      '--memory',
      this.options.memory,
      '--cpus',
      String(this.options.cpus),
      '--pids-limit',
      String(this.options.pids),
      ...dockerHardeningArgs({ mountConfigTmpfs: !configDirMounted }),
      ...(options.init === true ? ['--init'] : []),
      '-v',
      `${workspace}:${WORKSPACE_CONTAINER_DIR}:ro`,
      ...(options.extraMounts ?? []).flatMap((m) => [
        '-v',
        `${resolve(m.hostPath)}:${m.containerPath}:${m.readonly ? 'ro' : 'rw'}`,
      ]),
      ...Object.entries(options.env).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
      '--name',
      name,
      ...(options.entrypoint === undefined ? [] : ['--entrypoint', options.entrypoint]),
      options.image,
      ...(options.command ?? []),
    ];
    const created = await runDockerCommand(args);
    if (!created.ok) throw new Error(`docker create ${name} failed${errorDetail(created.stderr)}`);
    this.running.add(name);
    const rollback = async (reason: string) => {
      await this.removeContainer(name).catch((err) => {
        throw new SandboxCleanupError(name, `docker rm -f ${name} failed after ${reason}`, err);
      });
      this.running.delete(name);
    };
    if (signal.aborted) {
      await rollback('create abort');
      throw abortCreateError();
    }
    try {
      return {
        id: name,
        child: Bun.spawn(['docker', 'start', '-ai', name], { stdio: ['pipe', 'pipe', 'pipe'] }),
      };
    } catch (err) {
      await rollback('start spawn failure');
      throw err;
    }
  }

  async destroy(sandbox: Sandbox): Promise<void> {
    try {
      await this.destroyById(sandbox.id);
    } finally {
      sandbox.child.kill('SIGKILL');
    }
  }

  async destroyById(id: string): Promise<void> {
    await this.stopAndRemove(id);
    this.running.delete(id);
  }

  async destroyAll(): Promise<void> {
    this.closed.abort();
    await Promise.allSettled([...this.pending]);
    const ids = [...this.running];
    if (ids.length === 0) return;
    const results = await Promise.allSettled(ids.map((id) => this.stopAndRemove(id)));
    const failures: Error[] = [];
    results.forEach((result, index) => {
      const id = ids[index];
      if (result.status === 'fulfilled') {
        if (id !== undefined) this.running.delete(id);
      } else {
        failures.push(new Error(`sandbox ${String(id)} cleanup failed`, { cause: result.reason }));
      }
    });
    if (failures.length > 0)
      throw new AggregateError(failures, `docker sandbox cleanup failed: ${ids.join(', ')}`);
  }

  async ensureImage(image: string, signal: AbortSignal): Promise<void> {
    const inspected = await runDockerCommand(['image', 'inspect', image], CLEANUP_TIMEOUT_MS);
    if (inspected.ok) return;
    if (!inspected.missing)
      throw new Error(`docker image inspect ${image} failed${errorDetail(inspected.stderr)}`);
    // 镜像 ID（含可选的 sha256: 前缀）是不可变引用：本地缺失时不能隐式 pull，否则同一 run 可能悄悄换成一个内容不同的镜像。
    if (/^(sha256:)?[a-f0-9]{64}$/i.test(image)) {
      throw new Error(
        `sandbox image ${image} is not present locally; refusing to pull an immutable image id`,
      );
    }
    const pulled = await runDockerProcess({
      args: ['pull', image],
      tailLimit: OUTPUT_TAIL,
      signal,
    });
    if (signal.aborted || pulled.aborted) throw abortCreateError();
    if (pulled.code !== 0)
      throw new Error(`docker pull ${image} failed${errorDetail(pulled.stderr)}`);
  }

  private async removeContainer(id: string): Promise<void> {
    const removed = await runDockerCommand(['rm', '-f', id], CLEANUP_TIMEOUT_MS);
    if (removed.ok || removed.missing) return;
    if (!/removal of container .* is already in progress/i.test(removed.stderr)) {
      throw new Error(`docker rm -f ${id} failed${errorDetail(removed.stderr)}`);
    }
    const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const inspected = await runDockerCommand(
        ['container', 'inspect', '--format', '{{.Id}}', id],
        CLEANUP_TIMEOUT_MS,
      );
      if (inspected.missing) return;
      if (!inspected.ok)
        throw new Error(`docker inspect ${id} failed${errorDetail(inspected.stderr)}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    throw new Error(
      `docker rm -f ${id} still in progress after ${CLEANUP_TIMEOUT_MS}ms${errorDetail(removed.stderr)}`,
    );
  }

  private async stopAndRemove(id: string): Promise<void> {
    // stop 只做优雅尝试；它退出 0 也不代表 created 容器被 --rm 删除，清理以 rm 为准。
    await runDockerCommand(['stop', '--time', '5', id], CLEANUP_TIMEOUT_MS).catch(() => {});
    await this.removeContainer(id);
  }
}
