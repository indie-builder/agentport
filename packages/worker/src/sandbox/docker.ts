import { resolve } from 'node:path';

import { CONFIG_CONTAINER_DIR, WORKSPACE_CONTAINER_DIR } from '@agentport/shared';

import { dockerClientEnv } from '../config.js';
import {
  createContainerViaSocket,
  inspectDockerImageViaSocket,
  removeDockerContainerViaSocket,
  resolveDockerSocketPath,
  type SandboxChild,
  type SandboxCreateOptions,
} from './docker-socket.js';

export type { SandboxChild, SandboxCreateOptions };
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
) => Pick<SandboxChild, 'stdout' | 'stderr' | 'exited' | 'signalCode' | 'kill'>;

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

export async function runDockerProcess(opts: {
  args: string[];
  tailLimit: number;
  spawn?: SpawnFn;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  onOutput?: ((chunk: string) => void) | undefined;
}) {
  const { args, tailLimit, signal, timeoutMs, onOutput } = opts;
  let [aborted, timer] = [false, undefined as NodeJS.Timeout | undefined];
  const child = (opts.spawn ?? spawnDocker)('docker', args);
  const onAbort = () => {
    aborted = true;
    child.kill('SIGTERM');
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const collect = async (s: ReadableStream<Uint8Array>, out = '') => {
    await readChunks(s, (c) => {
      onOutput?.(c);
      out = (out + c).slice(-tailLimit);
    });
    return out;
  };
  const run = Promise.all([collect(child.stdout), collect(child.stderr), child.exited]).then(
    ([stdout, stderr, code]) => ({ code: child.signalCode === null ? code : null, aborted, stdout, stderr }),
  );
  try {
    if (timeoutMs === undefined) return await run;
    void run.catch(() => undefined);
    return await Promise.race([
      run,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          child.kill('SIGKILL');
          rej(new Error(`docker ${args[0] ?? 'command'} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    clearTimeout(timer);
  }
}

export const dockerHardeningArgs = (opts: { mountConfigTmpfs: boolean }) => [
  ...'--read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m'.split(' '),
  ...(opts.mountConfigTmpfs ? ['--tmpfs', `${CONFIG_CONTAINER_DIR}:rw,noexec,nosuid,size=64m,uid=1000,gid=1000`] : []),
  ...'--cap-drop ALL --security-opt no-new-privileges --ipc=none --ulimit nofile=2048:4096 --user 1000:1000 --workdir /app'.split(
    ' ',
  ),
];

const [CLEANUP_MS, GRACEFUL_EXIT_MS] = [10_000, 6_000];
const abortErr = () => Object.assign(new Error('sandbox create aborted'), { name: 'AbortError' });
const errDetail = (s: string) => s.trim().split('\n').at(-1)?.replace(/^/, ': ') ?? '';

async function dockerCmd(args: string[], timeoutMs?: number, signal?: AbortSignal, run = runDockerProcess) {
  const r = await run({ args, tailLimit: 4_000, timeoutMs, signal });
  return { ...r, ok: r.code === 0, missing: r.code !== 0 && /no such (container|object|image)/i.test(r.stderr) };
}

export async function resolveLocalImageId(image: string): Promise<string | null> {
  const socketPath = resolveDockerSocketPath(dockerClientEnv());
  if (socketPath) {
    const r = await inspectDockerImageViaSocket(socketPath, image, CLEANUP_MS);
    if (r.ok) return r.id.trim() || null;
    if (r.missing) return null;
    throw new Error(`docker image inspect ${image} failed: ${r.error}`);
  }
  const r = await dockerCmd(['image', 'inspect', '--format', '{{.Id}}', image], CLEANUP_MS);
  if (r.ok) return r.stdout.trim() || null;
  if (r.missing) return null;
  throw new Error(`docker image inspect ${image} failed${errDetail(r.stderr)}`);
}

export class DockerSandboxProvider implements SandboxProvider {
  private readonly running = new Set<string>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly verifiedImages = new Set<string>();
  private readonly closed = new AbortController();
  private readonly socketPath: string | null;

  constructor(
    private readonly opts: {
      memory: string;
      cpus: number;
      pids: number;
      egress: 'open' | 'none' | 'proxy';
      closing?: AbortSignal;
      runCmd?: typeof runDockerProcess;
      spawnRun?: (args: string[]) => SandboxChild;
      socketPath?: string | null;
    },
  ) {
    this.socketPath =
      opts.socketPath !== undefined
        ? opts.socketPath
        : opts.spawnRun || opts.runCmd
          ? null
          : resolveDockerSocketPath(dockerClientEnv());
  }

  private cmd = (args: string[], timeoutMs?: number, signal?: AbortSignal) =>
    dockerCmd(args, timeoutMs, signal, this.opts.runCmd);

  async create(o: SandboxCreateOptions): Promise<Sandbox> {
    const sig = AbortSignal.any([o.signal, this.opts.closing, this.closed.signal].filter((v) => v !== undefined));
    if (sig.aborted) throw abortErr();
    const p = (async () => {
      const name = o.name ?? `agentport-${process.pid}-${Date.now()}`;
      await this.ensureImage(o.image, sig);
      if (sig.aborted) throw abortErr();
      const mounts = o.extraMounts ?? [];
      const net = this.opts.egress === 'none' ? 'none' : 'bridge';
      const base = `run --pull=never --rm -i --add-host host.docker.internal:host-gateway --network=${net} --memory=${this.opts.memory} --memory-swap=${this.opts.memory} --cpus=${this.opts.cpus} --pids-limit=${this.opts.pids}`;
      const runArgs = [
        ...base.split(' '),
        ...dockerHardeningArgs({
          mountConfigTmpfs: !mounts.some((m) => resolve(m.containerPath) === CONFIG_CONTAINER_DIR),
        }),
        ...(o.init ? ['--init'] : []),
        `--volume=${resolve(o.workspaceDir)}:${WORKSPACE_CONTAINER_DIR}:ro`,
        ...mounts.map((m) => `--volume=${resolve(m.hostPath)}:${m.containerPath}:${m.readonly ? 'ro' : 'rw'}`),
        ...Object.entries(o.env).map(([k, v]) => `--env=${k}=${v}`),
        `--name=${name}`,
        ...(o.entrypoint ? [`--entrypoint=${o.entrypoint}`] : []),
        o.image,
        ...(o.command ?? []),
      ];
      this.running.add(name);
      try {
        const child = this.socketPath
          ? await createContainerViaSocket({
              socketPath: this.socketPath,
              name,
              create: o,
              memory: this.opts.memory,
              cpus: this.opts.cpus,
              pids: this.opts.pids,
              egress: this.opts.egress,
              signal: sig,
            })
          : this.opts.spawnRun
            ? this.opts.spawnRun(runArgs)
            : Bun.spawn(['docker', ...runArgs], { stdio: ['pipe', 'pipe', 'pipe'] });
        if (!sig.aborted) return { id: name, child };
        child.kill('SIGKILL');
        throw abortErr();
      } catch (err) {
        const why = sig.aborted ? 'run abort' : 'run spawn failure';
        await this.removeContainer(name).catch((ce) => {
          throw new SandboxCleanupError(name, `docker rm -f ${name} failed after ${why}`, ce);
        });
        this.running.delete(name);
        throw err;
      }
    })();
    this.pending.add(p);
    try {
      return await p;
    } finally {
      this.pending.delete(p);
    }
  }

  async destroy(sandbox: Sandbox) {
    const { child, id } = sandbox;
    try {
      // 正常退出优先关 stdin 通知 session-supervisor 退出，等 --rm 自清（超时 6s，大于 supervisor GRACE_MS 5s），再兜底 docker rm -f。
      if (child.exitCode === null && child.signalCode === null && typeof child.stdin.end === 'function') {
        try {
          await Promise.resolve(child.stdin.end()).catch(() => undefined);
        } catch {}
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            child.exited.catch(() => undefined),
            new Promise<void>((r) => {
              timer = setTimeout(r, GRACEFUL_EXIT_MS);
              timer.unref();
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      await this.destroyById(id);
    } finally {
      child.kill('SIGKILL');
    }
  }
  async destroyById(id: string) {
    await this.removeContainer(id);
    this.running.delete(id);
  }
  async destroyAll() {
    this.closed.abort();
    await Promise.allSettled(this.pending);
    const ids = [...this.running];
    const errs: Error[] = [];
    await Promise.all(
      ids.map((id) =>
        this.destroyById(id).catch((cause) => void errs.push(new Error(`sandbox ${id} cleanup failed`, { cause }))),
      ),
    );
    if (errs.length) throw new AggregateError(errs, `docker sandbox cleanup failed: ${ids.join(', ')}`);
  }

  async ensureImage(image: string, signal: AbortSignal) {
    if (this.verifiedImages.has(image)) return;
    if (this.socketPath) {
      const r = await inspectDockerImageViaSocket(this.socketPath, image, CLEANUP_MS, signal);
      if (r.ok) {
        this.verifiedImages.add(image);
        if (r.id.trim()) this.verifiedImages.add(r.id.trim());
        return;
      }
      if (!r.missing) throw new Error(`docker image inspect ${image} failed: ${r.error}`);
    } else {
      const r = await this.cmd(['image', 'inspect', '--format', '{{.Id}}', image], CLEANUP_MS);
      if (r.ok) {
        this.verifiedImages.add(image);
        if (r.stdout.trim()) this.verifiedImages.add(r.stdout.trim());
        return;
      }
      if (!r.missing) throw new Error(`docker image inspect ${image} failed${errDetail(r.stderr)}`);
    }
    if (/^(sha256:)?[a-f0-9]{64}$/i.test(image))
      throw new Error(`sandbox image ${image} is not present locally; refusing to pull an immutable image id`);
    const pulled = await this.cmd(['pull', image], undefined, signal).catch((err) => {
      throw signal.aborted ? abortErr() : err;
    });
    if (signal.aborted || pulled.aborted) throw abortErr();
    if (!pulled.ok) throw new Error(`docker pull ${image} failed${errDetail(pulled.stderr)}`);
    this.verifiedImages.add(image);
  }

  private async removeContainer(id: string) {
    if (this.socketPath) return removeDockerContainerViaSocket(this.socketPath, id, CLEANUP_MS);
    const r = await this.cmd(['rm', '-f', id], CLEANUP_MS);
    if (r.ok || r.missing) return;
    if (!/removal of container .* is already in progress/i.test(r.stderr))
      throw new Error(`docker rm -f ${id} failed${errDetail(r.stderr)}`);
    for (const end = Date.now() + CLEANUP_MS; Date.now() < end;) {
      const i = await this.cmd(['container', 'inspect', '--format', '{{.Id}}', id], CLEANUP_MS);
      if (i.missing) return;
      if (!i.ok) throw new Error(`docker inspect ${id} failed${errDetail(i.stderr)}`);
      await Bun.sleep(100);
    }
    throw new Error(`docker rm -f ${id} still in progress after ${CLEANUP_MS}ms${errDetail(r.stderr)}`);
  }
}
