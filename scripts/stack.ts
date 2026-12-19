import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createIsolatedDatabase, startRedisContainer, stopRedisContainer } from './e2e-infra.js';

export type PipedProc = Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
export type ChildProc = Pick<Bun.Subprocess, 'pid' | 'exitCode' | 'signalCode' | 'exited' | 'kill'>;
export type OutputCapture = { all: () => string; tail: (lines?: number) => string };
export type ManagedProc = { proc: PipedProc; all: () => string; tail: (lines?: number) => string };
type OptSig = AbortSignal | undefined;
type Env = NodeJS.ProcessEnv;

export const REPO = Bun.fileURLToPath(new URL('..', import.meta.url));
const PIPED: ['ignore', 'pipe', 'pipe'] = ['ignore', 'pipe', 'pipe'];
export const firstLine = (s: string) => s.trim().split('\n')[0] ?? '';
export const randSecret = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });
export const httpOk = (url: string, ok: (s: number) => boolean = (s) => s === 200) =>
  fetch(url, { signal: AbortSignal.timeout(2_000) }).then(
    (r) => ok(r.status),
    () => false,
  );

export const baseEnv = (extra?: Env): Env => {
  const { PATH = '', HOME = '', TMPDIR = tmpdir(), LANG = 'C.UTF-8', DOCKER_HOST, DOCKER_CONFIG } = process.env;
  const dk = { ...(DOCKER_HOST && { DOCKER_HOST }), ...(DOCKER_CONFIG && { DOCKER_CONFIG }) };
  return { PATH, HOME, TMPDIR, LANG, ...dk, ...extra };
};

export async function runCmd(
  cmd: string,
  args: string[],
  o: { cwd?: string; env?: Env; timeoutMs?: number; signal?: OptSig } = {},
) {
  o.signal?.throwIfAborted();
  const proc = Bun.spawn([cmd, ...args], { cwd: o.cwd ?? REPO, env: o.env ?? process.env, stdio: PIPED });
  const ms = o.timeoutMs ?? 60_000;
  let timedOut = false;
  const timer = setTimeout(() => ((timedOut = true), proc.kill('SIGKILL')), ms);
  const res = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(timer);
  if (timedOut) throw new Error(`${cmd} ${args.join(' ')} timed out after ${ms}ms`);
  return { code: res[0], stdout: res[1], stderr: res[2] };
}

export async function freePort() {
  const srv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const { port } = srv;
  await srv.stop(true);
  if (port === undefined) throw new Error('unable to allocate ephemeral port');
  return port;
}

export async function pollUntil<T>(
  label: string,
  ms: number,
  check: () => Promise<T | null | undefined | false>,
  signal?: AbortSignal,
): Promise<T> {
  let lastErr: unknown;
  for (const end = Date.now() + ms; Date.now() < end;) {
    signal?.throwIfAborted();
    try {
      const v = await check();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${label} (${ms}ms)${lastErr ? `: ${Bun.inspect(lastErr)}` : ''}`);
}

type ProcOpts = {
  cmd: string;
  args: string[];
  cwd: string;
  env: Env;
  label: string;
  readyTimeoutMs?: number;
  ready: (cap: OutputCapture) => Promise<boolean>;
  detached?: boolean | undefined;
  maxLogLen?: number;
  tailLines?: number;
  signal?: OptSig;
};

export async function startProc(o: ProcOpts): Promise<ManagedProc> {
  const proc = Bun.spawn([o.cmd, ...o.args], { cwd: o.cwd, env: o.env, detached: o.detached ?? false, stdio: PIPED });
  const maxLen = o.maxLogLen ?? 200_000;
  let out = '';
  const pump = async (s: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    for await (const c of s) {
      out += dec.decode(c, { stream: true });
      if (out.length > maxLen) out = out.slice(-(maxLen >> 1));
    }
    out += dec.decode();
  };
  void Promise.all([pump(proc.stdout), pump(proc.stderr)]).catch(() => undefined);
  const cap: OutputCapture = { all: () => out, tail: (n = o.tailLines ?? 80) => out.split('\n').slice(-n).join('\n') };
  const check = async () => {
    if (proc.exitCode !== null || proc.signalCode !== null)
      throw new Error(`${o.label} exited prematurely (${proc.exitCode ?? proc.signalCode}):\n${cap.tail()}`);
    return o.ready(cap);
  };
  const onExit = proc.exited.then(() => {
    throw new Error(`${o.label} exited before becoming ready:\n${cap.tail()}`);
  });
  await Promise.race([pollUntil(o.label, o.readyTimeoutMs ?? 60_000, check, o.signal), onExit]);
  return { proc, ...cap };
}

export async function stopChild(
  child: ChildProc | undefined,
  o: { graceMs?: number; group?: boolean; label?: string } = {},
) {
  const grace = o.graceMs ?? 10_000;
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    if (!(await Promise.race([child.exited.then(() => true), Bun.sleep(grace).then(() => false)]))) {
      if (o.label) console.error(`${o.label} did not exit within ${grace}ms, sending SIGKILL`);
      child.kill('SIGKILL');
      await child.exited;
    }
  }
  if (!o.group || child?.pid === undefined) return;
  const { pid } = child;
  const alive = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'ESRCH') return false;
      throw e;
    }
  };
  if (!alive()) return;
  process.kill(-pid, 'SIGTERM');
  for (const end = Date.now() + 10_000; alive() && Date.now() < end;) await Bun.sleep(100);
  if (alive()) process.kill(-pid, 'SIGKILL');
  await pollUntil(`${o.label ?? 'process'} group exit`, 10_000, async () => !alive());
}

export async function startIsolatedInfra(dbPrefix: string, adminDbUrl = process.env.DATABASE_URL ?? '', redisDb = 9) {
  const [db, redis] = await Promise.all([createIsolatedDatabase(dbPrefix, adminDbUrl), startRedisContainer(redisDb)]);
  if (!db || !redis) {
    await Promise.allSettled([db?.close(), stopRedisContainer(redis)]);
    throw new Error(`${!db ? 'PostgreSQL' : 'Redis'} unavailable: failed to start isolated resource`);
  }
  return { db, redis };
}

type SvcBase = {
  dbUrl: string;
  redisUrl: string;
  appSecret: string;
  workspacesDir: string;
  knowledgeDir: string;
  extraEnv?: Env;
  signal?: OptSig;
};

const startBunSvc = (
  pkg: string,
  label: string,
  ready: ProcOpts['ready'],
  o: SvcBase & { detached?: boolean | undefined; readyTimeoutMs?: number; tailLines?: number },
  extra: Env,
) => {
  const e1 = { NODE_ENV: 'development', LOG_LEVEL: 'info', DATABASE_URL: o.dbUrl, REDIS_URL: o.redisUrl };
  const e2 = { APP_SECRET_KEY: o.appSecret, WORKSPACES_DIR: o.workspacesDir, KNOWLEDGE_DIR: o.knowledgeDir };
  const cwd = join(REPO, 'packages', pkg);
  const env = baseEnv({ ...e1, ...e2, ...extra, ...o.extraEnv });
  const base = { cmd: 'bun', args: [join(cwd, 'src/index.ts')], cwd, env, label, ready, signal: o.signal };
  const opt = {
    detached: o.detached,
    ...(o.readyTimeoutMs !== undefined && { readyTimeoutMs: o.readyTimeoutMs }),
    ...(o.tailLines !== undefined && { tailLines: o.tailLines }),
  };
  return startProc({ ...base, ...opt });
};

export const startApi = async (o: SvcBase & { port: number; adminUser: string; adminPassword: string }) => {
  const url = `http://127.0.0.1:${o.port}`;
  const a1 = { PORT: String(o.port), SELF_URL: url, JWT_SECRET: randSecret(), RATE_LIMIT_DISABLED: '1' };
  const a2 = { ADMIN_USER: o.adminUser, ADMIN_PASSWORD: o.adminPassword, CORS_ORIGINS: url };
  const proc = await startBunSvc('api', 'API /health/ready', () => httpOk(`${url}/health/ready`), o, { ...a1, ...a2 });
  return { ...proc, url };
};

export const startWorker = (
  o: SvcBase & {
    modelProxyPort: number;
    sandboxApiUrl: string;
    detached?: boolean | undefined;
    readyTimeoutMs?: number;
  },
) => {
  const w1 = { MODEL_PROXY_PORT: String(o.modelProxyPort), HOST_WORKSPACES_DIR: o.workspacesDir };
  const w2 = { SANDBOX_API_URL: o.sandboxApiUrl, SANDBOX_EGRESS: 'open', AGENT_MAX_CONCURRENT: '1' };
  const ready = async (cap: OutputCapture) => cap.all().includes('worker started');
  return startBunSvc('worker', 'worker started', ready, { ...o, tailLines: 120 }, { ...w1, ...w2 });
};
