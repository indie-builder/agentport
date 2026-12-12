import { join } from 'node:path';

import { createDb, isPgCode } from '@agentport/db';
import { RedisClient } from 'bun';
import { migrate } from 'drizzle-orm/bun-sql/migrator';

const COMPOSE_PATH = Bun.fileURLToPath(new URL('../docker-compose.yml', import.meta.url));
const MIGRATIONS_DIR = Bun.fileURLToPath(new URL('../packages/db/migrations', import.meta.url));
const randHex = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16);
const firstLine = (s: string) => s.trim().split('\n')[0] ?? '';
const dbUrl = (base: string, name: string) => Object.assign(new URL(base), { pathname: `/${name}` }).toString();
let cachedHash: Promise<string> | undefined;
let cachedRedisImage: Promise<string> | undefined;

const redisImage = () =>
  (cachedRedisImage ??= Bun.file(COMPOSE_PATH)
    .text()
    .then((raw) => {
      const doc = Bun.YAML.parse(raw) as { services?: { redis?: { image?: unknown } } } | null;
      const image = doc?.services?.redis?.image;
      if (typeof image !== 'string' || !image.trim())
        throw new Error('e2e infra: missing services.redis.image in docker-compose.yml');
      return image.trim();
    })
    .catch((e: unknown) => {
      cachedRedisImage = undefined;
      throw e;
    }));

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

export async function docker(args: string[]) {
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

async function rmContainer(name: string, ignoreMissing = false) {
  const r = await docker(['rm', '-f', name]);
  if (r.code !== 0 && !(ignoreMissing && /no such container/i.test(r.stderr)))
    throw new Error(`e2e infra: failed to remove Redis ${name}: ${firstLine(r.stderr) || `exit ${r.code}`}`);
}

async function discard(name: string, err: Error): Promise<never> {
  await rmContainer(name, true).catch((ce) => {
    throw new AggregateError([err, ce], err.message);
  });
  throw err;
}

async function waitForRedis(port: number) {
  const opts = { connectionTimeout: 1_000, autoReconnect: false };
  for (const end = Date.now() + 10_000; Date.now() <= end;) {
    const c = new RedisClient(`redis://127.0.0.1:${port}/0`, opts);
    c.onclose = () => undefined;
    try {
      await c.connect();
      if ((await c.ping()) === 'PONG') return true;
    } catch {
      /* Docker port proxy accepts TCP before redis-server binds. */
    } finally {
      c.close();
    }
    await Bun.sleep(20);
  }
  return false;
}

export async function startRedisContainer(redisDb = 9): Promise<IsolatedRedis | null> {
  const image = await redisImage();
  const name = `backend_test_redis_${randHex()}`;
  const args = `run -d --name ${name} --label agentport.test.ephemeral=1 --pull=never -p 127.0.0.1::6379`.split(' ');
  const res = await docker([...args, image, 'redis-server', '--save', '', '--appendonly', 'no']);
  if (res.code !== 0) {
    const err = firstLine(res.stderr) || `exit ${res.code}`;
    if (
      res.code === -1 ||
      /cannot connect to the docker daemon|is the docker daemon running|error during connect/i.test(res.stderr)
    ) {
      console.warn(`e2e infra: Docker/Redis unavailable: ${err}`);
      return null;
    }
    return discard(name, new Error(`e2e infra: cannot start Redis ${name}: ${err}`));
  }
  const id = firstLine(res.stdout);
  const ref = /^[0-9a-f]{12,64}$/i.test(id) ? id : name;
  const mapped = await docker(['port', ref, '6379/tcp']);
  const port = Number(/:(\d+)\s*$/m.exec(mapped.stdout)?.[1] ?? '');
  if (mapped.code !== 0 || !Number.isInteger(port) || port <= 0)
    return discard(ref, new Error(`e2e infra: missing Redis 6379/tcp for ${name}`));
  if (!(await waitForRedis(port))) return discard(ref, new Error(`e2e infra: Redis ${name} unreachable on ${port}`));
  return { name, url: `redis://127.0.0.1:${port}/${redisDb}`, stopped: false };
}

export async function stopRedisContainer(redis: IsolatedRedis | null) {
  if (!redis || redis.stopped) return;
  await rmContainer(redis.name);
  redis.stopped = true;
}

const migrationsHash = () =>
  (cachedHash ??= (async () => {
    const h = new Bun.CryptoHasher('sha256');
    for (const rel of [...new Bun.Glob('**/*').scanSync({ cwd: MIGRATIONS_DIR, onlyFiles: true })].sort())
      h.update(`${rel}\0`)
        .update(new Uint8Array(await Bun.file(join(MIGRATIONS_DIR, rel)).arrayBuffer()))
        .update('\0');
    return h.digest('hex').slice(0, 12);
  })().catch((e: unknown) => {
    cachedHash = undefined;
    throw e;
  }));

async function retryInUse<T>(op: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i += 1) {
    try {
      return await op();
    } catch (e) {
      if (i >= 20 || !isPgCode(e, '55006')) throw e;
      await Bun.sleep(50);
    }
  }
}

export async function createIsolatedDatabase(
  prefix: string,
  adminUrl = process.env.DATABASE_URL ?? '',
): Promise<IsolatedDatabase | null> {
  if (!adminUrl) return null;
  const hash = await migrationsHash();
  const [tpl, lockKey, name] = [
    `backend_test_tpl_${hash}`,
    `agentport_isolated_db_tpl_${hash}`,
    `${prefix}_${randHex()}`,
  ];
  const admin = createDb(adminUrl, { max: 1, statementTimeout: '0' });
  const hasTpl = (q: typeof admin.client) =>
    q.unsafe<unknown[]>('select 1 from pg_database where datname = $1', [tpl]).then((r) => r.length > 0);
  try {
    const exists = await hasTpl(admin.client).catch(() => null);
    if (exists === null) return null;
    if (!exists) {
      const s = await admin.client.reserve();
      try {
        await s.unsafe('select pg_advisory_lock(hashtext($1))', [lockKey]);
        if (!(await hasTpl(s))) {
          const tmpName = `backend_test_tpl_tmp_${randHex()}`;
          await s.unsafe(`create database "${tmpName}"`);
          const tmp = createDb(dbUrl(adminUrl, tmpName), { max: 1 });
          try {
            await migrate(tmp.db, { migrationsFolder: MIGRATIONS_DIR });
            await tmp.client.close();
            await retryInUse(() => s.unsafe(`alter database "${tmpName}" rename to "${tpl}"`));
          } catch (err) {
            const drop = () => s.unsafe(`drop database if exists "${tmpName}" with (force)`);
            const cErrs = (await Promise.allSettled([tmp.client.close(), drop()]))
              .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
              .map((r) => r.reason);
            if (cErrs.length) throw new AggregateError([err, ...cErrs], `template database ${tpl} setup failed`);
            throw err;
          }
        }
      } finally {
        await s.unsafe('select pg_advisory_unlock(hashtext($1))', [lockKey]).catch(() => undefined);
        await s.release();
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
