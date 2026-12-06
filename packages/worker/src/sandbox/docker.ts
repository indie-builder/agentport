import { resolve } from 'node:path';

import { CONFIG_CONTAINER_DIR, WORKSPACE_CONTAINER_DIR } from '@agentport/shared';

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

export interface SandboxChild {
  readonly stdin: { write(data: string | Uint8Array): number | Promise<number> };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | number | null;
  kill(signal?: NodeJS.Signals | number): void;
}

export interface Sandbox {
  id: string;
  child: SandboxChild;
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

export type SpawnFn = (
  command: string,
  args: readonly string[],
) => {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  signalCode: NodeJS.Signals | number | null;
  kill(signal?: NodeJS.Signals | number): void;
};
export const spawnDocker: SpawnFn = (cmd, args) => Bun.spawn([cmd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });

export async function readChunks(stream: ReadableStream<Uint8Array>, onChunk: (c: string) => void) {
  const dec = new TextDecoder();
  for await (const chunk of stream) {
    const t = dec.decode(chunk, { stream: true });
    if (t) onChunk(t);
  }
  const rest = dec.decode();
  if (rest) onChunk(rest);
}

export function runDockerProcess(opts: {
  args: string[];
  tailLimit: number;
  spawn?: SpawnFn;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  onOutput?: ((chunk: string) => void) | undefined;
}): Promise<{ code: number | null; aborted: boolean; stdout: string; stderr: string }> {
  const { args, tailLimit, signal, timeoutMs, onOutput } = opts;
  return new Promise((res, rej) => {
    let [stdout, stderr, aborted] = ['', '', false];
    const child = (opts.spawn ?? spawnDocker)('docker', args);
    const onAbort = () => {
      aborted = true;
      child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const onTimeout = () => {
      child.kill('SIGKILL');
      rej(new Error(`docker ${args[0] ?? 'command'} timed out after ${timeoutMs}ms`));
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(onTimeout, timeoutMs);
    const done = () => {
      signal?.removeEventListener('abort', onAbort);
      if (timer !== undefined) clearTimeout(timer);
    };
    if (signal?.aborted) onAbort();
    const tail = (prev: string, c: string) => {
      onOutput?.(c);
      return (prev + c).slice(-tailLimit);
    };
    Promise.all([
      readChunks(child.stdout, (c) => {
        stdout = tail(stdout, c);
      }),
      readChunks(child.stderr, (c) => {
        stderr = tail(stderr, c);
      }),
      child.exited,
    ]).then(
      ([, , code]) => {
        done();
        res({ code: child.signalCode === null ? code : null, aborted, stdout, stderr });
      },
      (err) => {
        done();
        rej(err);
      },
    );
  });
}

const HARDEN_HEAD = '--read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m'.split(' ');
const HARDEN_TAIL = '--cap-drop ALL --security-opt no-new-privileges --user 1000:1000 --workdir /app'.split(' ');
export const dockerHardeningArgs = (opts: { mountConfigTmpfs: boolean }) => [
  ...HARDEN_HEAD,
  ...(opts.mountConfigTmpfs ? ['--tmpfs', `${CONFIG_CONTAINER_DIR}:rw,noexec,nosuid,size=64m,uid=1000,gid=1000`] : []),
  ...HARDEN_TAIL,
];

const CLEANUP_MS = 10_000;
const OUTPUT_TAIL = 4_000;
const abortErr = () => Object.assign(new Error('sandbox create aborted'), { name: 'AbortError' });
const errDetail = (s: string) => {
  const line = s.trim().split('\n').at(-1);
  return line ? `: ${line}` : '';
};

async function dockerCmd(
  args: string[],
  timeoutMs?: number,
  signal?: AbortSignal,
  run: typeof runDockerProcess = runDockerProcess,
) {
  const r = await run({ args, tailLimit: OUTPUT_TAIL, timeoutMs, signal });
  const missing = r.code !== 0 && /no such (container|object|image)/i.test(r.stderr);
  return { ok: r.code === 0, missing, aborted: r.aborted, code: r.code, stdout: r.stdout, stderr: r.stderr };
}

export async function resolveLocalImageId(image: string): Promise<string | null> {
  const r = await dockerCmd(['image', 'inspect', '--format', '{{.Id}}', image], CLEANUP_MS);
  if (r.ok) return r.stdout.trim() || null;
  if (r.missing) return null;
  throw new Error(`docker image inspect ${image} failed${errDetail(r.stderr)}`);
}

const RUN_BASE = 'run --pull=never --rm -i --add-host host.docker.internal:host-gateway'.split(' ');
const isImmutableImage = (image: string) => /^(sha256:)?[a-f0-9]{64}$/i.test(image);
const isMissingImageError = (stderr: string) => /no such image|unable to find image/i.test(stderr);
const defaultSpawnRun = (args: string[]): SandboxChild =>
  Bun.spawn(['docker', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });

export class DockerSandboxProvider implements SandboxProvider {
  private readonly running = new Set<string>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly verifiedImages = new Set<string>();
  private readonly closed = new AbortController();

  constructor(
    private readonly opts: {
      memory: string;
      cpus: number;
      pids: number;
      egress: 'open' | 'none' | 'proxy';
      closing?: AbortSignal;
      runCmd?: typeof runDockerProcess;
      spawnRun?: (args: string[]) => SandboxChild;
    },
  ) {}

  private cmd(args: string[], timeoutMs?: number, signal?: AbortSignal) {
    return dockerCmd(args, timeoutMs, signal, this.opts.runCmd);
  }

  async create(options: SandboxCreateOptions): Promise<Sandbox> {
    const sigs = [options.signal, this.opts.closing, this.closed.signal].filter(
      (v): v is AbortSignal => v !== undefined,
    );
    const sig = AbortSignal.any(sigs);
    if (sig.aborted) throw abortErr();
    const p = this.createSandbox(options, sig);
    this.pending.add(p);
    try {
      return await p;
    } finally {
      this.pending.delete(p);
    }
  }

  private async createSandbox(o: SandboxCreateOptions, sig: AbortSignal): Promise<Sandbox> {
    const name = o.name ?? `agentport-${process.pid}-${Date.now()}`;
    const cacheHit = this.verifiedImages.has(o.image);
    await this.ensureImage(o.image, sig);
    if (sig.aborted) throw abortErr();
    const mounts = o.extraMounts ?? [];
    const cfgMounted = mounts.some((m) => resolve(m.containerPath) === CONFIG_CONTAINER_DIR);
    const net = this.opts.egress === 'none' ? 'none' : 'bridge';
    const limits = [
      '--network',
      net,
      '--memory',
      this.opts.memory,
      '--cpus',
      String(this.opts.cpus),
      '--pids-limit',
      String(this.opts.pids),
    ];
    const runArgs = [
      ...RUN_BASE,
      ...limits,
      ...dockerHardeningArgs({ mountConfigTmpfs: !cfgMounted }),
      ...(o.init ? ['--init'] : []),
      '-v',
      `${resolve(o.workspaceDir)}:${WORKSPACE_CONTAINER_DIR}:ro`,
      ...mounts.flatMap((m) => ['-v', `${resolve(m.hostPath)}:${m.containerPath}:${m.readonly ? 'ro' : 'rw'}`]),
      ...Object.entries(o.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      '--name',
      name,
      ...(o.entrypoint ? ['--entrypoint', o.entrypoint] : []),
      o.image,
      ...(o.command ?? []),
    ];
    this.running.add(name);
    const rollback = async (why: string) => {
      await this.removeContainer(name).catch((err) => {
        throw new SandboxCleanupError(name, `docker rm -f ${name} failed after ${why}`, err);
      });
      this.running.delete(name);
    };
    const spawn = () => (this.opts.spawnRun ?? defaultSpawnRun)(runArgs);
    let proc: SandboxChild;
    try {
      proc = spawn();
    } catch (err) {
      await rollback('run spawn failure');
      throw err;
    }
    if (sig.aborted) {
      proc.kill('SIGKILL');
      await rollback('run abort');
      throw abortErr();
    }
    const child = cacheHit && !isImmutableImage(o.image) ? this.wrapCacheRetryChild(proc, o.image, sig, spawn) : proc;
    return { id: name, child };
  }

  private wrapCacheRetryChild(
    initialProc: SandboxChild,
    image: string,
    sig: AbortSignal,
    respawn: () => SandboxChild,
  ): SandboxChild {
    let proc = initialProc;
    let [hasStdout, retryStarted, respawned, killed, settled] = [false, false, false, false, false];
    const killAc = new AbortController();
    const retrySig = AbortSignal.any([sig, killAc.signal]);
    const stdinReplay: Array<string | Uint8Array> = [];
    const stderrChunks: Uint8Array[] = [];
    let stderrTail = '';
    const dec = new TextDecoder();
    const exited = Promise.withResolvers<number>();
    let outCtrl!: ReadableStreamDefaultController<Uint8Array>;
    let errCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const safeEnqueue = (ctrl: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array) => {
      try {
        ctrl.enqueue(chunk);
      } catch {}
    };
    const safeClose = (ctrl: ReadableStreamDefaultController<Uint8Array>) => {
      try {
        ctrl.close();
      } catch {}
    };
    const flushStderr = () => {
      for (const c of stderrChunks.splice(0)) safeEnqueue(errCtrl, c);
    };

    const stdout = new ReadableStream<Uint8Array>({
      start: (c) => {
        outCtrl = c;
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start: (c) => {
        errCtrl = c;
      },
    });

    const attach = (p: SandboxChild, canRetry: boolean) => {
      const outPump = (async () => {
        const reader = p.stdout.getReader();
        try {
          for (let r = await reader.read(); !r.done; r = await reader.read()) {
            if (!hasStdout) {
              hasStdout = true;
              stdinReplay.length = 0;
              flushStderr();
            }
            safeEnqueue(outCtrl, r.value);
          }
        } catch {
        } finally {
          reader.releaseLock();
        }
      })();
      const errPump = (async () => {
        const reader = p.stderr.getReader();
        try {
          for (let r = await reader.read(); !r.done; r = await reader.read()) {
            if (hasStdout || !canRetry) {
              safeEnqueue(errCtrl, r.value);
            } else {
              stderrChunks.push(r.value);
              stderrTail = (stderrTail + dec.decode(r.value, { stream: true })).slice(-OUTPUT_TAIL);
            }
          }
          if (!hasStdout && canRetry) {
            stderrTail = (stderrTail + dec.decode()).slice(-OUTPUT_TAIL);
          }
        } catch {
        } finally {
          reader.releaseLock();
        }
      })();
      void Promise.all([outPump, errPump, p.exited]).then(async ([, , code]) => {
        const shouldRetry =
          canRetry &&
          !hasStdout &&
          !retryStarted &&
          !killed &&
          !sig.aborted &&
          code !== 0 &&
          isMissingImageError(stderrTail);
        if (shouldRetry) {
          retryStarted = true;
          this.verifiedImages.delete(image);
          stderrChunks.length = 0;
          stderrTail = '';
          const retry = (async () => {
            try {
              await this.ensureImage(image, retrySig);
              if (sig.aborted || killed) throw abortErr();
              const nextProc = respawn();
              proc = nextProc;
              for (const chunk of stdinReplay.splice(0)) {
                try {
                  void Promise.resolve(nextProc.stdin.write(chunk)).catch(() => {});
                } catch {}
              }
              respawned = true;
              attach(nextProc, false);
            } catch (err) {
              const msg = `${err instanceof Error ? err.message : String(err)}\n`;
              safeEnqueue(errCtrl, new TextEncoder().encode(msg));
              settled = true;
              safeClose(outCtrl);
              safeClose(errCtrl);
              exited.resolve(code);
            }
          })();
          this.pending.add(retry);
          void retry.finally(() => {
            this.pending.delete(retry);
          });
          return;
        }
        flushStderr();
        settled = true;
        safeClose(outCtrl);
        safeClose(errCtrl);
        exited.resolve(code);
      });
    };

    attach(proc, true);

    return {
      stdin: {
        write(data) {
          if (!hasStdout && !respawned && !settled) stdinReplay.push(data);
          if (retryStarted && !respawned) {
            return typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
          }
          try {
            const w = proc.stdin.write(data);
            if (w instanceof Promise && !hasStdout && !respawned) {
              return w.catch(() => (typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength));
            }
            return w;
          } catch {
            return typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
          }
        },
      },
      stdout,
      stderr,
      exited: exited.promise,
      get exitCode() {
        return settled ? proc.exitCode : null;
      },
      get signalCode() {
        return settled ? proc.signalCode : null;
      },
      kill(signal) {
        killed = true;
        killAc.abort();
        proc.kill(signal);
      },
    };
  }

  async destroy(sandbox: Sandbox) {
    try {
      await this.destroyById(sandbox.id);
    } finally {
      sandbox.child.kill('SIGKILL');
    }
  }

  async destroyById(id: string) {
    await this.stopAndRemove(id);
    this.running.delete(id);
  }

  async destroyAll() {
    this.closed.abort();
    await Promise.allSettled(this.pending);
    const ids = [...this.running];
    if (!ids.length) return;
    const res = await Promise.allSettled(ids.map((id) => this.stopAndRemove(id)));
    const errs = res.flatMap((r, i) => {
      const id = ids[i];
      if (r.status === 'fulfilled') {
        if (id) this.running.delete(id);
        return [];
      }
      return [new Error(`sandbox ${String(id)} cleanup failed`, { cause: r.reason })];
    });
    if (errs.length) throw new AggregateError(errs, `docker sandbox cleanup failed: ${ids.join(', ')}`);
  }

  async ensureImage(image: string, signal: AbortSignal) {
    if (this.verifiedImages.has(image)) return;
    const r = await this.cmd(['image', 'inspect', image], CLEANUP_MS);
    if (r.ok) {
      this.verifiedImages.add(image);
      return;
    }
    if (!r.missing) throw new Error(`docker image inspect ${image} failed${errDetail(r.stderr)}`);
    if (isImmutableImage(image)) {
      throw new Error(`sandbox image ${image} is not present locally; refusing to pull an immutable image id`);
    }
    const pulled = await this.cmd(['pull', image], undefined, signal).catch((err) => {
      throw signal.aborted ? abortErr() : err;
    });
    if (signal.aborted || pulled.aborted) throw abortErr();
    if (!pulled.ok) throw new Error(`docker pull ${image} failed${errDetail(pulled.stderr)}`);
    this.verifiedImages.add(image);
  }

  private async removeContainer(id: string) {
    const r = await this.cmd(['rm', '-f', id], CLEANUP_MS);
    if (r.ok || r.missing) return;
    if (!/removal of container .* is already in progress/i.test(r.stderr)) {
      throw new Error(`docker rm -f ${id} failed${errDetail(r.stderr)}`);
    }
    for (const end = Date.now() + CLEANUP_MS; Date.now() < end;) {
      const i = await this.cmd(['container', 'inspect', '--format', '{{.Id}}', id], CLEANUP_MS);
      if (i.missing) return;
      if (!i.ok) throw new Error(`docker inspect ${id} failed${errDetail(i.stderr)}`);
      await Bun.sleep(100);
    }
    throw new Error(`docker rm -f ${id} still in progress after ${CLEANUP_MS}ms${errDetail(r.stderr)}`);
  }

  private async stopAndRemove(id: string) {
    await this.cmd(['stop', '--time', '5', id], CLEANUP_MS).catch(() => {});
    await this.removeContainer(id);
  }
}
