import { type ChildProcess, spawn } from 'node:child_process';

export const logStep = (m: string): void => console.log(`\n==> ${m}`);
export const info = (m: string): void => console.log(`  · ${m}`);
export const shellQuote = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;
export function fail(m: string): never {
  throw new Error(m);
}
export function assert(cond: unknown, m: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${m}`);
  console.log(`  ok  ${m}`);
}

export async function run(
  command: string,
  args: string[],
  options: {
    repo: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
) {
  options.signal?.throwIfAborted();
  const ms = options.timeoutMs ?? 60_000;
  const proc = Bun.spawn([command, ...args], {
    cwd: options.cwd ?? options.repo,
    env: options.env ?? process.env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => proc.kill('SIGKILL'), ms);
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (proc.signalCode === 'SIGKILL') throw new Error(`${command} ${args.join(' ')} 超过 ${ms}ms`);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

export async function freePort(): Promise<number> {
  const srv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = srv.port;
  await srv.stop(true);
  if (port === undefined) fail('无法分配空闲端口');
  return port;
}

export async function pollUntil<T>(
  label: string,
  timeoutMs: number,
  check: () => Promise<T | null | undefined | false>,
  signal?: AbortSignal,
): Promise<T> {
  let lastError: unknown;
  for (const dl = Date.now() + timeoutMs; Date.now() < dl; ) {
    signal?.throwIfAborted();
    try {
      const v = await check();
      if (v) return v;
    } catch (err) {
      lastError = err;
    }
    await Bun.sleep(100);
  }
  throw new Error(
    `等待超时（${timeoutMs}ms）：${label}${lastError ? `；最后错误：${String(lastError)}` : ''}`,
  );
}

const childExit = (child: ChildProcess) =>
  new Promise<void>((resolve) =>
    child.exitCode !== null || child.signalCode !== null
      ? resolve()
      : child.once('exit', () => resolve()),
  );

export async function spawnService(opts: {
  name: string;
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  detached?: boolean;
  tailLines?: number;
  readyTimeoutMs: number;
  readyLabel: string;
  signal: AbortSignal;
  isReady: (out: string) => Promise<boolean>;
}) {
  const child = spawn(opts.cmd, opts.args, {
    cwd: opts.cwd,
    env: opts.env,
    detached: opts.detached,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  const append = (c: Buffer | string) => {
    out += c.toString();
    if (out.length > 400_000) out = out.slice(-200_000);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  const tail = () =>
    out
      .split('\n')
      .slice(-(opts.tailLines ?? 80))
      .join('\n');
  await Promise.race([
    pollUntil(
      opts.readyLabel,
      opts.readyTimeoutMs,
      async () => {
        if (child.exitCode !== null) throw new Error(`${opts.name} 已退出 (${child.exitCode})`);
        return opts.isReady(out);
      },
      opts.signal,
    ),
    childExit(child).then(() => fail(`${opts.name} 在就绪前退出：\n${tail()}`)),
  ]);
  return { child, tail };
}

export async function stopChild(child: ChildProcess | undefined, label: string, waitGroup = false) {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    if (
      !(await Promise.race([
        childExit(child).then(() => true),
        Bun.sleep(20_000).then(() => false),
      ]))
    ) {
      console.error(`${label} 未在 20s 内退出，发送 SIGKILL`);
      child.kill('SIGKILL');
      await childExit(child);
    }
  }
  const pid = child?.pid;
  if (!waitGroup || pid === undefined) return;
  const alive = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'ESRCH') return false;
      throw e;
    }
  };
  if (alive()) {
    process.kill(-pid, 'SIGTERM');
    for (const d = Date.now() + 10_000; alive() && Date.now() < d; ) await Bun.sleep(100);
    if (alive()) process.kill(-pid, 'SIGKILL');
    await pollUntil(`${label}进程组退出`, 10_000, async () => !alive());
  }
  info(`${label}进程组已停稳：pgid=${pid}`);
}
