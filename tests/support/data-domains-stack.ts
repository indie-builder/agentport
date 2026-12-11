import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as e2eInfra from '../../scripts/e2e-infra.js';
import { loadTestEnv } from '../../scripts/test-env.js';

export interface DataDomainStackInfo {
  ready: true;
  apiUrl: string;
  wrenUrl: string;
  databaseUrl: string;
  databaseName: string;
  redisUrl: string;
  redisContainerName: string;
  wrenContainerName: string;
  duckdbDir: string;
  adminUser: string;
  adminPassword: string;
  secretKey: string;
}

type PipedProc = Bun.Subprocess<'ignore', 'pipe', 'pipe'>;

const REPO = Bun.fileURLToPath(new URL('../..', import.meta.url));
const WREN_IMAGE = process.env.WREN_RUNTIME_IMAGE ?? 'agentport/wren-runtime:dev';
const SANDBOX_IMAGE = process.env.SANDBOX_IMAGE ?? 'agentport/sandbox:dev';
const ADMIN_USER = 'admin';
const ADMIN_PASSWORD = 'e2e-data-domains-admin-password';

const randSecret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');

async function runCmd(cmd: string, args: string[], timeoutMs = 60_000) {
  const proc = Bun.spawn([cmd, ...args], {
    cwd: REPO,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill('SIGKILL');
  }, timeoutMs);
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  clearTimeout(timer);
  if (timedOut) throw new Error(`${cmd} ${args.join(' ')} timed out after ${timeoutMs}ms`);
  return { code, stdout, stderr };
}

async function freePort(): Promise<number> {
  const srv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = srv.port;
  await srv.stop(true);
  if (port === undefined) throw new Error('unable to allocate ephemeral port');
  return port;
}

function captureOutput(child: PipedProc) {
  let out = '';
  const append = (chunk: string) => {
    if (!chunk) return;
    out += chunk;
    if (out.length > 200_000) out = out.slice(-100_000);
  };
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    for await (const bytes of stream) append(dec.decode(bytes, { stream: true }));
    append(dec.decode());
  };
  void Promise.all([pump(child.stdout), pump(child.stderr)]).catch(() => undefined);
  return {
    all: () => out,
    tail: (lines = 80) => out.split('\n').slice(-lines).join('\n'),
  };
}

async function pollUntil<T>(
  label: string,
  timeoutMs: number,
  check: () => Promise<T | null | undefined | false>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)${lastErr ? `: ${Bun.inspect(lastErr)}` : ''}`);
}

async function waitReady(
  child: PipedProc,
  label: string,
  timeoutMs: number,
  tail: () => string,
  check: () => Promise<boolean>,
) {
  await Promise.race([
    pollUntil(label, timeoutMs, async () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`${label} exited prematurely (${child.exitCode ?? child.signalCode}):\n${tail()}`);
      }
      return check();
    }),
    child.exited.then(() => {
      throw new Error(`${label} exited before becoming ready:\n${tail()}`);
    }),
  ]);
}

async function stopChild(child: PipedProc | undefined, graceMs = 10_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(graceMs).then(() => false)]);
  if (!exited) {
    child.kill('SIGKILL');
    await child.exited;
  }
}

async function main() {
  loadTestEnv(REPO);
  const adminDbUrl = process.env.DATABASE_URL?.trim();
  if (!adminDbUrl) throw new Error('DATABASE_URL missing from environment / .env');

  let runRoot = '';
  let wrenContainerName = '';
  let isoDb: e2eInfra.IsolatedDatabase | null = null;
  let isoRedis: e2eInfra.IsolatedRedis | null = null;
  let apiProc: PipedProc | undefined;
  let workerProc: PipedProc | undefined;
  let apiTail = () => '';
  let workerTail = () => '';

  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => {
    cleanupPromise ??= (async () => {
      await Promise.allSettled([stopChild(workerProc, 1_500), stopChild(apiProc, 1_000)]);
      const closeDb = async () => {
        if (!isoDb) return;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await isoDb.close();
            return;
          } catch (err) {
            if (attempt === 2) throw err;
            await Bun.sleep(150);
          }
        }
      };
      const results = await Promise.allSettled([
        wrenContainerName ? runCmd('docker', ['rm', '-f', wrenContainerName], 15_000) : Promise.resolve(),
        e2eInfra.stopRedisContainer(isoRedis),
        closeDb(),
        runRoot ? rm(runRoot, { recursive: true, force: true }) : Promise.resolve(),
      ]);
      for (const res of results) {
        if (res.status === 'rejected') {
          process.stderr.write(`Cleanup step failed: ${String(res.reason)}\n`);
        }
      }
    })();
    return cleanupPromise;
  };

  try {
    runRoot = await realpath(await mkdtemp(join(tmpdir(), 'agentport-e2e-dd-')));
    const duckdbDir = join(runRoot, 'duckdb');
    const workspacesDir = join(runRoot, 'workspaces');
    const knowledgeDir = join(runRoot, 'knowledge');
    await Promise.all([
      mkdir(duckdbDir, { recursive: true }),
      mkdir(workspacesDir, { recursive: true }),
      mkdir(knowledgeDir, { recursive: true }),
    ]);
    await chmod(duckdbDir, 0o777);

    const seedPy = [
      'import duckdb, os, sys',
      'p = sys.argv[1]',
      'c = duckdb.connect(p)',
      'c.execute("CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR, region VARCHAR)")',
      "c.execute(\"INSERT INTO customers VALUES (1, 'Alice', 'APAC'), (2, 'Bob', 'EMEA')\")",
      'c.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id), amount DECIMAL(10, 2), status VARCHAR)")',
      "c.execute(\"INSERT INTO orders VALUES (101, 1, 12.50, 'paid'), (102, 1, 7.50, 'paid'), (103, 2, 30.00, 'refunded')\")",
      'c.close()',
      'os.chmod(p, 0o644)',
    ].join('; ');
    const seeded = await runCmd('docker', [
      'run',
      '--rm',
      '-v',
      `${duckdbDir}:/data/duckdb`,
      '--entrypoint',
      'python',
      WREN_IMAGE,
      '-c',
      seedPy,
      '/data/duckdb/shop.duckdb',
    ]);
    if (seeded.code !== 0) {
      throw new Error(`DuckDB seed failed (exit ${seeded.code}): ${seeded.stderr}`);
    }

    wrenContainerName = `agentport_e2e_wren_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const wrenStart = await runCmd('docker', [
      'run',
      '-d',
      '--name',
      wrenContainerName,
      '--label',
      'agentport.test.ephemeral=1',
      '--pull=never',
      '-v',
      `${join(REPO, 'infra/wren-runtime/app.py')}:/app/app.py:ro`,
      '-v',
      `${duckdbDir}:/data/duckdb:ro`,
      '-e',
      'WREN_LOCAL_FILE_ROOT=/data/duckdb',
      '-p',
      '127.0.0.1:0:8080',
      WREN_IMAGE,
    ]);
    if (wrenStart.code !== 0) {
      throw new Error(`wren-runtime container failed to start: ${wrenStart.stderr}`);
    }

    const portRes = await runCmd('docker', ['port', wrenContainerName, '8080/tcp'], 15_000);
    if (portRes.code !== 0) {
      throw new Error(`docker port failed for ${wrenContainerName}: ${portRes.stderr}`);
    }
    const portMatch = /:(\d+)\s*$/m.exec(portRes.stdout.trim());
    if (!portMatch?.[1]) {
      throw new Error(`Unable to parse wren-runtime host port from: ${portRes.stdout}`);
    }
    const wrenUrl = `http://127.0.0.1:${portMatch[1]}`;

    await pollUntil('wren-runtime /health', 30_000, async () => {
      const r = await fetch(`${wrenUrl}/health`);
      if (r.status !== 200) return false;
      const body = (await r.json()) as { ok?: unknown };
      return body.ok === true;
    });

    const [createdDb, startedRedis, apiPort, modelProxyPort] = await Promise.all([
      e2eInfra.createIsolatedDatabase('backend_test_dd', adminDbUrl),
      e2eInfra.startRedisContainer(),
      freePort(),
      freePort(),
    ]);
    if (!createdDb) throw new Error('PostgreSQL unavailable: failed to create isolated database');
    if (!startedRedis) throw new Error('Redis unavailable: failed to start isolated container');
    isoDb = createdDb;
    isoRedis = startedRedis;

    const apiUrl = `http://127.0.0.1:${apiPort}`;
    const appSecret = randSecret();
    const jwtSecret = randSecret();
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      LANG: process.env.LANG ?? 'C.UTF-8',
      ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
      ...(process.env.DOCKER_CONFIG ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG } : {}),
    };

    apiProc = Bun.spawn(['bun', join(REPO, 'packages/api/src/index.ts')], {
      cwd: join(REPO, 'packages/api'),
      env: {
        ...baseEnv,
        NODE_ENV: 'development',
        LOG_LEVEL: 'info',
        PORT: String(apiPort),
        SELF_URL: apiUrl,
        DATABASE_URL: isoDb.url,
        REDIS_URL: isoRedis.url,
        APP_SECRET_KEY: appSecret,
        JWT_SECRET: jwtSecret,
        ADMIN_USER,
        ADMIN_PASSWORD,
        ALLOW_WEAK_ADMIN_PASSWORD: 'true',
        AGENTPORT_BACKEND_TEST: '1',
        RATE_LIMIT_DISABLED: '1',
        CORS_ORIGINS: apiUrl,
        WORKSPACES_DIR: workspacesDir,
        KNOWLEDGE_DIR: knowledgeDir,
        SANDBOX_IMAGE,
        WREN_RUNTIME_URL: wrenUrl,
        GENERATED_PRIVATE_HOST_ALLOWLIST: '',
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const apiCap = captureOutput(apiProc);
    apiTail = () => apiCap.tail(80);
    await waitReady(apiProc, 'API /health/ready', 60_000, apiTail, async () =>
      fetch(`${apiUrl}/health/ready`).then(
        (r) => r.status === 200,
        () => false,
      ),
    );

    workerProc = Bun.spawn(['bun', join(REPO, 'packages/worker/src/index.ts')], {
      cwd: join(REPO, 'packages/worker'),
      env: {
        ...baseEnv,
        NODE_ENV: 'development',
        LOG_LEVEL: 'info',
        DATABASE_URL: isoDb.url,
        REDIS_URL: isoRedis.url,
        APP_SECRET_KEY: appSecret,
        MODEL_PROXY_PORT: String(modelProxyPort),
        WORKSPACES_DIR: workspacesDir,
        HOST_WORKSPACES_DIR: workspacesDir,
        KNOWLEDGE_DIR: knowledgeDir,
        SANDBOX_IMAGE,
        SANDBOX_API_URL: apiUrl,
        SANDBOX_EGRESS: 'open',
        SANDBOX_MAX_ACTIVE: '1',
        AGENT_MAX_CONCURRENT: '1',
        WREN_RUNTIME_URL: wrenUrl,
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const workerCap = captureOutput(workerProc);
    workerTail = () => workerCap.tail(100);
    await waitReady(workerProc, 'worker started', 60_000, workerTail, async () =>
      workerCap.all().includes('worker started'),
    );

    const info: DataDomainStackInfo = {
      ready: true,
      apiUrl,
      wrenUrl,
      databaseUrl: isoDb.url,
      databaseName: isoDb.name,
      redisUrl: isoRedis.url,
      redisContainerName: isoRedis.name,
      wrenContainerName,
      duckdbDir,
      adminUser: ADMIN_USER,
      adminPassword: ADMIN_PASSWORD,
      secretKey: appSecret,
    };

    const done = Promise.withResolvers<void>();
    const requestStop = () => done.resolve();
    process.once('SIGTERM', requestStop);
    process.once('SIGINT', requestStop);
    process.stdin.setEncoding('utf8');
    process.stdin.resume();
    let buf = '';
    process.stdin.on('data', (chunk: string) => {
      buf += chunk;
      if (buf.includes('stop')) requestStop();
    });
    process.stdin.once('end', requestStop);

    process.stdout.write(`${JSON.stringify(info)}\n`);
    await done.promise;
    await cleanup();
    process.stdout.write('{"stopped":true}\n');
  } catch (err) {
    process.stderr.write(`Stack failure: ${err instanceof Error ? err.stack : String(err)}\n`);
    if (apiTail()) process.stderr.write(`--- API tail ---\n${apiTail()}\n`);
    if (workerTail()) process.stderr.write(`--- Worker tail ---\n${workerTail()}\n`);
    await cleanup().catch((ce) => process.stderr.write(`Cleanup failure: ${String(ce)}\n`));
    process.exitCode = 1;
  }
}

await main();
