import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { CONFIG_CONTAINER_DIR, errorText, WORKSPACE_CONTAINER_DIR } from '@agentport/shared';
import * as Bun from 'bun';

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
  readonly stdin: {
    write(data: string | Uint8Array): number | Promise<number>;
    end?(): number | Promise<number> | void;
  };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | number | null;
  kill(signal?: NodeJS.Signals | number): void;
}

const DEFAULT_DOCKER_SOCKET = '/var/run/docker.sock';
const ATTACH_HEADER_MAX_BYTES = 16 * 1024;
const HEADER_TERMINATOR = new Uint8Array([0x0d, 0x0a, 0x0d, 0x0a]);
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export function resolveDockerSocketPath(
  env: { DOCKER_HOST?: string | undefined; DOCKER_CONTEXT?: string | undefined } = {},
): string | null {
  const ctx = env.DOCKER_CONTEXT?.trim();
  if (ctx && ctx !== 'default') return null;
  const host = env.DOCKER_HOST?.trim();
  if (host) {
    if (!host.startsWith('unix://')) return null;
    const sock = host.slice('unix://'.length);
    return sock && existsSync(sock) ? sock : null;
  }
  return existsSync(DEFAULT_DOCKER_SOCKET) ? DEFAULT_DOCKER_SOCKET : null;
}

export function parseDockerMemoryBytes(value: string): number {
  const m = /^([1-9]\d*)([bkmg])?$/i.exec(value.trim());
  if (!m) throw new Error(`invalid docker memory value: ${value}`);
  const n = Number(m[1]);
  const unit = (m[2] ?? 'b').toLowerCase();
  const scale = unit === 'g' ? 1024 ** 3 : unit === 'm' ? 1024 ** 2 : unit === 'k' ? 1024 : 1;
  return n * scale;
}

function findHeaderEnd(buf: Uint8Array): number {
  for (let i = 0; i <= buf.byteLength - 4; i += 1) {
    if (
      buf[i] === HEADER_TERMINATOR[0] &&
      buf[i + 1] === HEADER_TERMINATOR[1] &&
      buf[i + 2] === HEADER_TERMINATOR[2] &&
      buf[i + 3] === HEADER_TERMINATOR[3]
    ) {
      return i + 4;
    }
  }
  return -1;
}

function extractDockerError(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown };
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {}
  return trimmed.split('\n').at(-1) ?? trimmed;
}

async function dockerApiRequest(
  socketPath: string,
  path: string,
  opts: { method?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal | undefined } = {},
) {
  const signals = [opts.signal, opts.timeoutMs !== undefined ? AbortSignal.timeout(opts.timeoutMs) : undefined].filter(
    (s): s is AbortSignal => s !== undefined,
  );
  const res = await fetch(`http://localhost${path}`, {
    unix: socketPath,
    method: opts.method ?? 'GET',
    ...(opts.body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(opts.body) }
      : {}),
    ...(signals.length === 1 ? { signal: signals[0] } : signals.length > 1 ? { signal: AbortSignal.any(signals) } : {}),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, text, detail: extractDockerError(text) };
}

export async function inspectDockerImageViaSocket(
  socketPath: string,
  image: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: true; id: string } | { ok: false; missing: boolean; error: string }> {
  const res = await dockerApiRequest(socketPath, `/images/${encodeURIComponent(image)}/json`, { timeoutMs, signal });
  if (res.ok) {
    const data = JSON.parse(res.text) as { Id?: unknown };
    return { ok: true, id: typeof data.Id === 'string' ? data.Id : '' };
  }
  return { ok: false, missing: res.status === 404, error: res.detail || `HTTP ${res.status}` };
}

export async function inspectDockerContainerRunningViaSocket(
  socketPath: string,
  name: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: true; running: boolean } | { ok: false; missing: boolean; error: string }> {
  const res = await dockerApiRequest(socketPath, `/containers/${encodeURIComponent(name)}/json`, {
    timeoutMs,
    signal,
  });
  if (res.ok) {
    const data = JSON.parse(res.text) as { State?: { Running?: unknown } };
    return { ok: true, running: data.State?.Running === true };
  }
  return { ok: false, missing: res.status === 404, error: res.detail || `HTTP ${res.status}` };
}

export async function startDockerContainerViaSocket(
  socketPath: string,
  name: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: true; alreadyRunning: boolean } | { ok: false; missing: boolean; error: string }> {
  const res = await dockerApiRequest(socketPath, `/containers/${encodeURIComponent(name)}/start`, {
    method: 'POST',
    timeoutMs,
    signal,
  });
  if (res.ok || res.status === 304) return { ok: true, alreadyRunning: res.status === 304 };
  return { ok: false, missing: res.status === 404, error: res.detail || `HTTP ${res.status}` };
}

export async function stopDockerContainerViaSocket(
  socketPath: string,
  name: string,
  stopGraceSec: number,
  timeoutMs: number,
): Promise<{ ok: true; alreadyStopped: boolean } | { ok: false; missing: boolean; error: string }> {
  const sec = Math.max(0, Math.floor(stopGraceSec));
  const res = await dockerApiRequest(socketPath, `/containers/${encodeURIComponent(name)}/stop?t=${sec}`, {
    method: 'POST',
    timeoutMs,
  });
  if (res.ok || res.status === 304) return { ok: true, alreadyStopped: res.status === 304 };
  return { ok: false, missing: res.status === 404, error: res.detail || `HTTP ${res.status}` };
}

export async function removeDockerContainerViaSocket(socketPath: string, id: string, timeoutMs: number): Promise<void> {
  const encoded = encodeURIComponent(id);
  const res = await dockerApiRequest(socketPath, `/containers/${encoded}?force=1`, {
    method: 'DELETE',
    timeoutMs,
  });
  if (res.ok || res.status === 404) return;
  if (res.status !== 409 && !/removal of container .* is already in progress/i.test(res.detail)) {
    throw new Error(`docker rm -f ${id} failed: ${res.detail || `HTTP ${res.status}`}`);
  }
  for (const end = Date.now() + timeoutMs; Date.now() < end;) {
    const check = await dockerApiRequest(socketPath, `/containers/${encoded}/json`, { timeoutMs });
    if (check.status === 404) return;
    if (!check.ok) throw new Error(`docker inspect ${id} failed: ${check.detail || `HTTP ${check.status}`}`);
    await Bun.sleep(100);
  }
  throw new Error(`docker rm -f ${id} still in progress after ${timeoutMs}ms: ${res.detail}`);
}

export function createDockerStreamDemuxer(
  onStdout: (chunk: Uint8Array) => void,
  onStderr: (chunk: Uint8Array) => void,
) {
  const header = new Uint8Array(8);
  const headerView = new DataView(header.buffer);
  let headerPos = 0;
  let streamType = 0;
  let remaining = 0;
  return {
    push(chunk: Uint8Array) {
      let offset = 0;
      while (offset < chunk.byteLength) {
        if (remaining === 0) {
          const need = 8 - headerPos;
          const take = Math.min(need, chunk.byteLength - offset);
          header.set(chunk.subarray(offset, offset + take), headerPos);
          headerPos += take;
          offset += take;
          if (headerPos < 8) return;
          streamType = header[0] ?? 0;
          remaining = headerView.getUint32(4, false);
          headerPos = 0;
          continue;
        }
        const take = Math.min(remaining, chunk.byteLength - offset);
        const slice = chunk.slice(offset, offset + take);
        if (streamType === 1) onStdout(slice);
        else if (streamType === 2) onStderr(slice);
        offset += take;
        remaining -= take;
      }
    },
  };
}

interface AttachedSocket {
  stdin: SandboxChild['stdin'];
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  readonly closed: Promise<void>;
  close(): void;
}

async function attachContainerSocket(
  socketPath: string,
  containerId: string,
  signal: AbortSignal,
): Promise<AttachedSocket> {
  let stdoutCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let stderrCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (stdoutCtrl = c) });
  const stderr = new ReadableStream<Uint8Array>({ start: (c) => void (stderrCtrl = c) });
  let streamsClosed = false;
  const closeStreams = () => {
    if (streamsClosed) return;
    streamsClosed = true;
    try {
      stdoutCtrl?.close();
    } catch {}
    try {
      stderrCtrl?.close();
    } catch {}
  };
  const demuxer = createDockerStreamDemuxer(
    (c) => {
      if (!streamsClosed) stdoutCtrl?.enqueue(c);
    },
    (c) => {
      if (!streamsClosed) stderrCtrl?.enqueue(c);
    },
  );

  const upgraded = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let headerDone = false;
  let headerChunks = new Uint8Array(0);
  let sockClosed = false;
  let wantShutdown = false;
  let shutDown = false;
  const writeQueue: Uint8Array[] = [];
  let sockRef: Bun.Socket<undefined> | undefined;

  const finishClosed = () => {
    if (sockClosed) return;
    sockClosed = true;
    writeQueue.length = 0;
    closeStreams();
    if (!headerDone)
      upgraded.reject(new Error(`docker attach socket closed before upgrade completed (${containerId})`));
    closed.resolve();
  };
  const flushWrites = (socket: Bun.Socket<undefined>) => {
    while (writeQueue.length > 0 && !sockClosed) {
      const head = writeQueue[0];
      if (!head) break;
      const n = socket.write(head);
      if (n <= 0) return;
      if (n < head.byteLength) {
        writeQueue[0] = head.subarray(n);
        return;
      }
      writeQueue.shift();
    }
    if (wantShutdown && !shutDown && !sockClosed) {
      shutDown = true;
      socket.shutdown();
    }
  };
  const requestText = [
    `POST /containers/${encodeURIComponent(containerId)}/attach?stream=1&stdin=1&stdout=1&stderr=1 HTTP/1.1`,
    'Host: localhost',
    'Connection: Upgrade',
    'Upgrade: tcp',
    'Content-Length: 0',
    '',
    '',
  ].join('\r\n');

  const onAbort = () => {
    sockRef?.end();
    finishClosed();
  };
  if (signal.aborted) throw Object.assign(new Error('sandbox create aborted'), { name: 'AbortError' });
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    const sock = await Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          sockRef = socket;
          socket.write(requestText);
        },
        data(_socket, raw) {
          const data = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          if (headerDone) {
            demuxer.push(data);
            return;
          }
          const combined = new Uint8Array(headerChunks.byteLength + data.byteLength);
          combined.set(headerChunks, 0);
          combined.set(data, headerChunks.byteLength);
          const endIdx = findHeaderEnd(combined);
          if (endIdx === -1) {
            if (combined.byteLength > ATTACH_HEADER_MAX_BYTES) {
              upgraded.reject(new Error(`docker attach response header exceeded ${ATTACH_HEADER_MAX_BYTES} bytes`));
              sockRef?.end();
              return;
            }
            headerChunks = combined;
            return;
          }
          const headText = TEXT_DECODER.decode(combined.subarray(0, endIdx));
          const statusLine = headText.split('\r\n', 1)[0] ?? '';
          if (!/^HTTP\/1\.[01]\s+(101|200)\b/.test(statusLine)) {
            const bodyTail = TEXT_DECODER.decode(combined.subarray(endIdx));
            upgraded.reject(new Error(`docker attach failed: ${statusLine} ${extractDockerError(bodyTail)}`.trim()));
            sockRef?.end();
            return;
          }
          headerDone = true;
          headerChunks = new Uint8Array(0);
          upgraded.resolve();
          if (endIdx < combined.byteLength) demuxer.push(combined.subarray(endIdx));
        },
        drain(socket) {
          flushWrites(socket);
        },
        close() {
          finishClosed();
        },
        end() {
          finishClosed();
        },
        error(_socket, err) {
          upgraded.reject(err);
          finishClosed();
        },
      },
    });
    sockRef = sock;
    await upgraded.promise;
    return {
      stdin: {
        write(data) {
          if (sockClosed || wantShutdown) throw new Error('docker attach stdin is closed');
          const bytes = typeof data === 'string' ? TEXT_ENCODER.encode(data) : data;
          if (bytes.byteLength === 0) return 0;
          writeQueue.push(bytes);
          flushWrites(sock);
          return bytes.byteLength;
        },
        end() {
          if (sockClosed || shutDown) return;
          wantShutdown = true;
          flushWrites(sock);
        },
      },
      stdout,
      stderr,
      closed: closed.promise,
      close() {
        if (!sockClosed) {
          try {
            sock.end();
          } catch {}
          finishClosed();
        }
      },
    };
  } catch (err) {
    sockRef?.end();
    closeStreams();
    throw err;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function createContainerViaSocket(opts: {
  socketPath: string;
  name: string;
  create: SandboxCreateOptions;
  memory: string;
  cpus: number;
  pids: number;
  egress: 'open' | 'none' | 'proxy';
  signal: AbortSignal;
}): Promise<SandboxChild> {
  const { socketPath, name, create: o, signal } = opts;
  const mounts = o.extraMounts ?? [];
  const mountConfigTmpfs = !mounts.some((m) => resolve(m.containerPath) === CONFIG_CONTAINER_DIR);
  const memBytes = parseDockerMemoryBytes(opts.memory);
  const tmpfs: Record<string, string> = {
    '/tmp': 'rw,noexec,nosuid,size=64m',
    ...(mountConfigTmpfs ? { [CONFIG_CONTAINER_DIR]: 'rw,noexec,nosuid,size=64m,uid=1000,gid=1000' } : {}),
  };
  const body = {
    Image: o.image,
    User: '1000:1000',
    WorkingDir: '/app',
    Env: Object.entries(o.env).map(([k, v]) => `${k}=${v}`),
    ...(o.entrypoint ? { Entrypoint: [o.entrypoint] } : {}),
    ...(o.command ? { Cmd: o.command } : {}),
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    OpenStdin: true,
    StdinOnce: true,
    Tty: false,
    HostConfig: {
      AutoRemove: true,
      NetworkMode: opts.egress === 'none' ? 'none' : 'bridge',
      ExtraHosts: ['host.docker.internal:host-gateway'],
      Memory: memBytes,
      MemorySwap: memBytes,
      NanoCpus: Math.round(opts.cpus * 1e9),
      PidsLimit: opts.pids,
      ReadonlyRootfs: true,
      Tmpfs: tmpfs,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      IpcMode: 'none',
      Ulimits: [{ Name: 'nofile', Soft: 2048, Hard: 4096 }],
      ...(o.init ? { Init: true } : {}),
      Binds: [
        `${resolve(o.workspaceDir)}:${WORKSPACE_CONTAINER_DIR}:ro`,
        ...mounts.map((m) => `${resolve(m.hostPath)}:${m.containerPath}:${m.readonly ? 'ro' : 'rw'}`),
      ],
    },
  };
  const created = await dockerApiRequest(socketPath, `/containers/create?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    body,
    signal,
  });
  if (!created.ok) {
    throw new Error(`docker container create ${name} failed: ${created.detail || `HTTP ${created.status}`}`);
  }
  const parsed = JSON.parse(created.text) as { Id?: unknown };
  const containerId = typeof parsed.Id === 'string' && parsed.Id ? parsed.Id : name;

  let attached: AttachedSocket | undefined;
  const waitAc = new AbortController();
  try {
    attached = await attachContainerSocket(socketPath, containerId, signal);
    const waitP = dockerApiRequest(
      socketPath,
      `/containers/${encodeURIComponent(containerId)}/wait?condition=next-exit`,
      {
        method: 'POST',
        signal: waitAc.signal,
      },
    ).then(
      (res) => {
        if (!res.ok) return res.status === 404 ? 0 : 1;
        try {
          const w = JSON.parse(res.text) as { StatusCode?: unknown };
          return typeof w.StatusCode === 'number' && Number.isInteger(w.StatusCode) ? w.StatusCode : 0;
        } catch {
          return 0;
        }
      },
      () => null as number | null,
    );
    const started = await dockerApiRequest(socketPath, `/containers/${encodeURIComponent(containerId)}/start`, {
      method: 'POST',
      signal,
    });
    if (!started.ok) {
      throw new Error(`docker container start ${name} failed: ${started.detail || `HTTP ${started.status}`}`);
    }

    let exitCode: number | null = null;
    let signalCode: NodeJS.Signals | number | null = null;
    let killed = false;
    const exitedP = Promise.all([waitP, attached.closed]).then(([code]) => {
      const resolvedCode = code ?? (killed ? 137 : 0);
      if (signalCode === null) exitCode = resolvedCode;
      return resolvedCode;
    });
    return {
      stdin: attached.stdin,
      stdout: attached.stdout,
      stderr: attached.stderr,
      exited: exitedP,
      get exitCode() {
        return exitCode;
      },
      get signalCode() {
        return signalCode;
      },
      kill(sig: NodeJS.Signals | number = 'SIGKILL') {
        if (killed) return;
        killed = true;
        if (exitCode === null && signalCode === null) signalCode = sig;
        const sigParam = typeof sig === 'number' ? String(sig) : sig;
        void dockerApiRequest(
          socketPath,
          `/containers/${encodeURIComponent(containerId)}/kill?signal=${encodeURIComponent(sigParam)}`,
          { method: 'POST', timeoutMs: 5_000 },
        ).catch(() => undefined);
        attached?.close();
        setTimeout(() => waitAc.abort(), 5_000).unref();
      },
    };
  } catch (err) {
    waitAc.abort();
    attached?.close();
    throw new Error(`docker socket launch failed (${name}): ${errorText(err)}`, { cause: err });
  }
}
