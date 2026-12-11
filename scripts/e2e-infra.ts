import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { createDb, isPgCode } from '@agentport/db';
import { RedisClient } from 'bun';
import { migrate } from 'drizzle-orm/bun-sql/migrator';

const REDIS_IMAGE = 'redis:8.12.2-alpine@sha256:7c001f908c1ff6b7cb87fabf75dce17abea4de0f4a4a1e26d94a43a7c2a4ddb2';
const EPHEMERAL_REDIS_LABEL = 'agentport.test.ephemeral=1';
const MIGRATIONS_DIR = Bun.fileURLToPath(new URL('../packages/db/migrations', import.meta.url));

let cachedHash: Promise<string> | undefined;

export interface IsolatedRedis {
  readonly name: string;
  readonly url: string;
  stopped: boolean;
}

export interface IsolatedDatabase {
  readonly name: string;
  readonly url: string;
  close(): Promise<void>;
}

type DockerResult = { readonly code: number; readonly stdout: string; readonly stderr: string };

const firstLine = (s: string) => s.trim().split('\n')[0] ?? '';
const errOf = (r: DockerResult) => firstLine(r.stderr) || `exit ${r.code}`;
const isDockerUnavailable = (r: DockerResult) =>
  r.code === -1 ||
  /cannot connect to the docker daemon|is the docker daemon running|error during connect/i.test(r.stderr);
const dbUrl = (base: string, name: string) => Object.assign(new URL(base), { pathname: `/${name}` }).toString();

async function docker(args: string[]): Promise<DockerResult> {
  try {
    const p = Bun.spawn(['docker', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const [stdout, stderr, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { code, stdout, stderr };
  } catch (err) {
    return { code: -1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
  }
}

async function removeContainer(name: string, ignoreMissing = false) {
  const res = await docker(['rm', '-f', name]);
  if (res.code !== 0 && !(ignoreMissing && /no such container/i.test(res.stderr))) {
    throw new Error(`e2e infra: failed to remove Redis container ${name}: ${errOf(res)}`);
  }
}

async function discard(name: string, original: Error, ignoreMissing = false): Promise<never> {
  try {
    await removeContainer(name, ignoreMissing);
  } catch (cleanupError) {
    throw new AggregateError([original, cleanupError], original.message);
  }
  throw original;
}

async function waitForRedis(port: number): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  while (Date.now() <= deadline) {
    const c = new RedisClient(`redis://127.0.0.1:${port}/0`, { connectionTimeout: 1_000, autoReconnect: false });
    c.onclose = () => undefined;
    try {
      await c.connect();
      if ((await c.ping()) === 'PONG') return true;
    } catch {
      // Docker port proxy accepts TCP before redis-server binds inside the container.
    } finally {
      c.close();
    }
    await Bun.sleep(20);
  }
  return false;
}

async function resolveReadyPort(name: string, containerRef: string): Promise<number> {
  const res = await docker([
    'inspect',
    '--format',
    '{{.Id}}\t{{.State.Running}}\t{{json .NetworkSettings.Ports}}',
    containerRef,
  ]);
  if (res.code !== 0) {
    return discard(containerRef, new Error(`e2e infra: cannot inspect Redis container ${name}: ${errOf(res)}`), true);
  }
  const [id = '', , portsJson = '{}'] = firstLine(res.stdout).split('\t');
  let port: number | null = null;
  try {
    const ports = JSON.parse(portsJson) as Record<string, Array<{ HostPort?: string }> | null> | null;
    const rawPort = Number(ports?.['6379/tcp']?.[0]?.HostPort ?? '');
    if (Number.isInteger(rawPort) && rawPort > 0) port = rawPort;
  } catch {
    port = null;
  }
  if (!id || port === null) {
    return discard(
      containerRef,
      new Error(`e2e infra: cannot resolve the Redis port for container ${name}: missing 6379/tcp port mapping`),
      true,
    );
  }
  if (!(await waitForRedis(port))) {
    return discard(
      containerRef,
      new Error(`e2e infra: Redis container ${name} did not accept connections on ${port}`),
      true,
    );
  }
  return port;
}

export async function startRedisContainer(): Promise<IsolatedRedis | null> {
  const name = `backend_test_redis_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const started = await docker([
    'run',
    '-d',
    '--name',
    name,
    '--label',
    EPHEMERAL_REDIS_LABEL,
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
  if (started.code !== 0) {
    if (isDockerUnavailable(started)) {
      console.warn(`e2e infra: Docker/Redis unavailable: ${errOf(started)}`);
      return null;
    }
    return discard(name, new Error(`e2e infra: cannot start Redis container ${name}: ${errOf(started)}`), true);
  }
  const startedId = firstLine(started.stdout);
  const containerRef = /^[0-9a-f]{12,64}$/i.test(startedId) ? startedId : name;
  const port = await resolveReadyPort(name, containerRef);
  return { name, url: `redis://127.0.0.1:${port}/9`, stopped: false };
}

export async function stopRedisContainer(redis: IsolatedRedis | null) {
  if (!redis || redis.stopped) return;
  await removeContainer(redis.name);
  redis.stopped = true;
}

const collectFiles = (dir: string, root = dir): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const abs = join(dir, e.name);
    return e.isDirectory() ? collectFiles(abs, root) : e.isFile() ? [relative(root, abs).split(sep).join('/')] : [];
  });

function migrationsHash(): Promise<string> {
  if (!cachedHash) {
    cachedHash = (async () => {
      const h = new Bun.CryptoHasher('sha256');
      for (const rel of collectFiles(MIGRATIONS_DIR).sort()) {
        h.update(`${rel}\0`);
        h.update(new Uint8Array(await Bun.file(join(MIGRATIONS_DIR, rel)).arrayBuffer()));
        h.update('\0');
      }
      return h.digest('hex').slice(0, 12);
    })().catch((err: unknown) => {
      cachedHash = undefined;
      throw err;
    });
  }
  return cachedHash;
}

async function retryInUse<T>(op: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i += 1) {
    try {
      return await op();
    } catch (err) {
      if (i >= 20 || !isPgCode(err, '55006')) throw err;
      await Bun.sleep(50);
    }
  }
}

async function runCleanups(primary: unknown, label: string, ops: Array<() => Promise<unknown>>): Promise<never> {
  const errs: unknown[] = [];
  for (const op of ops) {
    try {
      await op();
    } catch (e) {
      errs.push(e);
    }
  }
  if (errs.length) throw new AggregateError([primary, ...errs], `${label} setup failed and cleanup also failed`);
  throw primary;
}

export async function createIsolatedDatabase(
  prefix: string,
  adminUrl = process.env.DATABASE_URL ?? '',
): Promise<IsolatedDatabase | null> {
  if (!adminUrl) return null;

  const hash = await migrationsHash();
  const [tpl, lockKey] = [`backend_test_tpl_${hash}`, `agentport_isolated_db_tpl_${hash}`];
  const name = `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;

  const admin = createDb(adminUrl, { max: 1, statementTimeout: '0' });
  try {
    let existing: unknown[];
    try {
      existing = await admin.client.unsafe<unknown[]>('select 1 from pg_database where datname = $1', [tpl]);
    } catch {
      return null;
    }

    if (!existing.length) {
      const session = await admin.client.reserve();
      let locked = false;
      try {
        await session.unsafe('select pg_advisory_lock(hashtext($1))', [lockKey]);
        locked = true;
        const existingInLock = await session.unsafe<unknown[]>('select 1 from pg_database where datname = $1', [tpl]);
        if (!existingInLock.length) {
          const tmpName = `backend_test_tpl_tmp_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
          await session.unsafe(`create database "${tmpName}"`);
          let tmpClient: ReturnType<typeof createDb>['client'] | undefined;
          try {
            const tmp = createDb(dbUrl(adminUrl, tmpName), { max: 1 });
            tmpClient = tmp.client;
            await migrate(tmp.db, { migrationsFolder: MIGRATIONS_DIR });
            await tmp.client.close();
            tmpClient = undefined;
            await retryInUse(() => session.unsafe(`alter database "${tmpName}" rename to "${tpl}"`));
          } catch (err) {
            const c = tmpClient;
            await runCleanups(err, `template database ${tpl}`, [
              ...(c ? [() => c.close()] : []),
              () => session.unsafe(`drop database if exists "${tmpName}" with (force)`),
            ]);
          }
        }
      } finally {
        if (locked) await session.unsafe('select pg_advisory_unlock(hashtext($1))', [lockKey]).catch(() => undefined);
        await session.release();
      }
    }

    await retryInUse(() => admin.client.unsafe(`create database "${name}" template "${tpl}"`));
  } finally {
    await admin.client.close();
  }

  let closed = false;
  return {
    name,
    url: dbUrl(adminUrl, name),
    async close() {
      if (closed) return;
      const closer = createDb(adminUrl, { max: 1, statementTimeout: '0' });
      try {
        await closer.client.unsafe(`drop database if exists "${name}" with (force)`);
        closed = true;
      } finally {
        await closer.client.close();
      }
    },
  };
}
