import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveEnvFile } from '../test-env.ts';

const REDIS_IMAGE =
  'redis:8.10.3-alpine@sha256:21090af93f8324db2f0f0f4f38a7c60369d47d917e000c3423d89d2ae2883537';

export function fail(message) {
  console.error(`[visual-shots] ${message}`);
  process.exitCode = 1;
  throw new Error(`[visual-shots] ${message}`);
}

export function readDotEnv(root) {
  const path = resolveEnvFile(root);
  if (!path)
    fail(
      `缺少 .env（已检查 ${root} 与主 checkout 回落）：需要 ADMIN_USER、ADMIN_PASSWORD，隔离模式还需要 DATABASE_URL`,
    );
  const env = {};
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim(),
      eq = line && !line.startsWith('#') ? line.indexOf('=') : -1;
    if (eq === -1) continue;
    const v = line.slice(eq + 1).trim();
    env[line.slice(0, eq).trim()] = /^(['"]).*\1$/.test(v) ? v.slice(1, -1) : v;
  }
  for (const k of ['ADMIN_USER', 'ADMIN_PASSWORD']) {
    if (process.env[k]) env[k] = process.env[k];
    if (!env[k]) fail(`.env 缺少 ${k}`);
  }
  return env;
}

const sync = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: 'utf8' });
const isPortListening = (port) => {
  const r = sync('lsof', [`-tiTCP:${port}`, '-sTCP:LISTEN']);
  return r.status === 0 && r.stdout.trim().length > 0;
};
const runDocker = (args, errPrefix) => {
  const r = sync('docker', args);
  if (r.status !== 0 && errPrefix)
    fail(`${errPrefix}：${r.stderr?.trim() || r.error?.message || ''}`);
  return r;
};
function runPsql(root, user, ...sql) {
  const args = ['-U', user, '-d', 'postgres', ...sql.flatMap((c) => ['-c', c])];
  const r = sync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', ...args], root);
  return r.status === 0
    ? r
    : sync('docker', ['exec', 'agentport-postgres-1', 'psql', ...args], root);
}
const tailFile = (p) => {
  try {
    return readFileSync(p, 'utf8').trim().split('\n').slice(-25).join('\n');
  } catch {
    return '';
  }
};

export function killProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch (c) {
      if (c.code !== 'ESRCH') console.error(`[visual-shots] 终止进程组 ${pid} 失败：${c.message}`);
    }
  }
}

export function runForeground(command, args, { cwd, env, input, timeoutMs, onChild }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    onChild?.(child);
    let stdout = '',
      stderr = '',
      timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killProcessGroup(child.pid, 'SIGKILL');
        }, timeoutMs)
      : null;
    const finish = (fn) => {
      if (timer) clearTimeout(timer);
      onChild?.(null);
      fn();
    };
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
    child.on('error', (c) => finish(() => rejectPromise(c)));
    child.on('close', (status, signal) =>
      finish(() => resolvePromise({ status, signal, stdout, stderr, timedOut })),
    );
  });
}

function spawnDetached(command, args, cwd, logPath, env) {
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, 'a'),
    child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  child.unref();
  return child;
}

const probe = (url, ok) =>
  fetch(url, { signal: AbortSignal.timeout(2000) }).then(
    (r) => (ok(r.status) ? null : `HTTP ${r.status}`),
    (c) => c.message,
  );

export async function startIsolatedStack({
  root,
  logDir,
  apiPort,
  webPort,
  timestamp,
  env,
  state,
}) {
  if (apiPort === webPort) fail(`VISUAL_API_PORT 与 VISUAL_WEB_PORT 不能相同（都是 ${apiPort}）。`);
  for (const port of [apiPort, webPort])
    if (isPortListening(port))
      fail(
        `端口 ${port} 已被占用；先停掉现有栈，或用 VISUAL_API_PORT/VISUAL_WEB_PORT 换端口，或改用 --base-url <url> 复用已有栈。（不会杀别人的进程）`,
      );
  if (!env.DATABASE_URL) fail('.env 缺少 DATABASE_URL');
  const baseDbUrl = new URL(env.DATABASE_URL);
  state.dbUser = decodeURIComponent(baseDbUrl.username);

  const rName = `pace_visual_redis_${randomBytes(8).toString('hex')}`;
  const created = runDocker([
    'create',
    '--name',
    rName,
    '--label',
    'agentport.test.ephemeral=1',
    '--pull=never',
    '-p',
    '127.0.0.1::6379',
    REDIS_IMAGE,
    'redis-server',
    '--save',
    '',
    '--appendonly',
    'no',
  ]);
  const rId = created.stdout?.trim();
  if (/^[a-f0-9]{64}$/.test(rId ?? '')) state.redisId = rId;
  if (created.status !== 0 || !state.redisId)
    fail(
      `创建独享 Redis 失败：${created.stderr?.trim() || created.error?.message || '未返回容器 ID'}`,
    );
  console.log(`[visual-shots] 独享 Redis：${rName}，容器 ID ${state.redisId}`);
  runDocker(['start', state.redisId], '启动独享 Redis 失败');
  const portMatch = /^127\.0\.0\.1:(\d+)$/.exec(
    runDocker(['port', state.redisId, '6379/tcp'], '读取独享 Redis 端口失败').stdout?.trim() ?? '',
  );
  if (!portMatch) fail('读取独享 Redis 端口失败');
  state.redisUrl = `redis://127.0.0.1:${portMatch[1]}/0`;
  for (const dl = Date.now() + 10_000; Date.now() < dl; ) {
    const ping = runDocker(['exec', state.redisId, 'redis-cli', 'ping']);
    if (ping.status === 0 && ping.stdout.trim() === 'PONG') {
      console.log(`[visual-shots] 独享 Redis 就绪：${state.redisUrl}`);
      break;
    }
    await Bun.sleep(100);
  }

  const dbName = `pace_visual_${timestamp.replace(/-/g, '')}_${randomBytes(3).toString('hex')}`;
  if (!/^[a-z0-9_]+$/.test(dbName)) fail(`生成的库名不合法：${dbName}`);
  const create = runPsql(root, state.dbUser, `CREATE DATABASE "${dbName}"`);
  if (create.status !== 0)
    fail(
      `创建临时库失败：${dbName}\n${create.stderr?.trim() || create.stdout?.trim()}\n确认 PostgreSQL 在运行：bun run infra:up 或 docker compose ps`,
    );
  state.dbName = dbName;

  const tempUrl = Object.assign(new URL(baseDbUrl), { pathname: `/${dbName}` }).toString();
  const migrate = spawnSync('bun', ['run', '--filter', '@agentport/db', 'migrate'], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: tempUrl },
    encoding: 'utf8',
  });
  if (migrate.status !== 0)
    fail(
      `迁移临时库失败：\n${(migrate.stdout || '').slice(-3000)}\n${(migrate.stderr || '').slice(-3000)}\n首次运行先构建依赖：bun run --filter @agentport/shared --filter @agentport/db --filter @agentport/core build`,
    );

  mkdirSync(logDir, { recursive: true });
  const apiLog = join(logDir, 'api.log'),
    webLog = join(logDir, 'web.log');
  state.services = [
    {
      label: 'api',
      log: apiLog,
      port: apiPort,
      child: spawnDetached('bun', ['run', '--filter', '@agentport/api', 'dev'], root, apiLog, {
        ...process.env,
        DATABASE_URL: tempUrl,
        REDIS_URL: state.redisUrl,
        PORT: String(apiPort),
        SELF_URL: `http://127.0.0.1:${apiPort}`,
        CORS_ORIGINS: `http://localhost:${webPort}`,
      }),
    },
    {
      label: 'web',
      log: webLog,
      port: webPort,
      child: spawnDetached(
        'bun',
        ['run', 'vite', '--port', String(webPort), '--host', '127.0.0.1'],
        join(root, 'packages/web'),
        webLog,
        { ...process.env, VITE_API_TARGET: `http://localhost:${apiPort}` },
      ),
    },
  ];

  let webErr = '尚未连接',
    apiErr = '尚未连接';
  for (const dl = Date.now() + 60_000; Date.now() < dl; ) {
    for (const s of state.services)
      if (s.child.exitCode !== null)
        fail(
          `${s.label} 提前退出（code ${s.child.exitCode}），日志 ${s.log}：\n${tailFile(s.log)}`,
        );
    [webErr, apiErr] = await Promise.all([
      probe(`http://localhost:${webPort}/`, (s) => s === 200),
      probe(`http://localhost:${apiPort}/api/auth/me`, (s) => s < 500),
    ]);
    if (webErr === null && apiErr === null) return;
    await Bun.sleep(700);
  }
  fail(
    `等待服务就绪超时（60s）：web=${webErr ?? 'ok'} api=${apiErr ?? 'ok'}\n${state.services.map((s) => `${s.label} 日志 ${s.log}:\n${tailFile(s.log)}`).join('\n')}`,
  );
}

export function stopStack(root, state) {
  for (const s of state.services) if (s.child) killProcessGroup(s.child.pid, 'SIGTERM');
  for (
    const dl = Date.now() + 2000;
    Date.now() < dl && state.services.some((s) => isPortListening(s.port));
  )
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  for (const s of state.services) {
    if (s.child && isPortListening(s.port)) killProcessGroup(s.child.pid, 'SIGKILL');
    if (isPortListening(s.port))
      console.warn(
        `[visual-shots] 端口 ${s.port} 仍被占用，但不是本工具启动的进程，未终止；请手动检查。`,
      );
  }
  if (state.redisId) {
    const rm = runDocker(['rm', '-f', state.redisId]);
    if (rm.status !== 0) {
      console.error(
        `[visual-shots] 独享 Redis 清理失败：${rm.stderr?.trim()}\n手动执行：docker rm -f ${state.redisId}`,
      );
      process.exitCode = 1;
    } else console.log(`[visual-shots] 已删除独享 Redis 容器 ${state.redisId}`);
  }
  if (state.dbName) {
    const res = runPsql(
      root,
      state.dbUser,
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${state.dbName}' AND pid <> pg_backend_pid()`,
      `DROP DATABASE IF EXISTS "${state.dbName}"`,
    );
    if (res.status !== 0) {
      console.error(
        `[visual-shots] 临时库清理失败：${state.dbName}\n${res.stderr?.trim() || res.stdout?.trim()}\n手动执行：docker compose exec -T postgres psql -U ${state.dbUser} -d postgres -c 'DROP DATABASE IF EXISTS "${state.dbName}"'`,
      );
      process.exitCode = 1;
    } else console.log(`[visual-shots] 已删除临时库 ${state.dbName}`);
  }
}

export function printKeepHint(state) {
  if (!state.dbName && !state.redisId) return;
  const lines = ['\n[visual-shots] --keep 已保留环境：'];
  for (const s of state.services)
    lines.push(
      `  ${s.label}: pid ${s.child.pid}, 日志 ${s.log}\n  手动停止 ${s.label}：kill -- -${s.child.pid}`,
    );
  if (state.redisId)
    lines.push(
      `  独享 Redis：${state.redisUrl ?? '尚未就绪'}，容器 ID ${state.redisId}\n  手动删除 Redis：docker rm -f ${state.redisId}`,
    );
  if (state.dbName)
    lines.push(
      `  临时库：${state.dbName}\n  docker compose exec -T postgres psql -U ${state.dbUser} -d postgres -c 'DROP DATABASE IF EXISTS "${state.dbName}"'`,
    );
  console.log(lines.join('\n'));
}
