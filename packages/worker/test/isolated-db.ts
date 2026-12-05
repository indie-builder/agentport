import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { createDb, isPgCode } from '@agentport/db';
import { migrate } from 'drizzle-orm/bun-sql/migrator';

export interface IsolatedDatabase {
  readonly name: string;
  readonly url: string;
  close(): Promise<void>;
}
export interface BackendInfra {
  readonly DATABASE_URL: string;
  readonly REDIS_URL: string;
}

const MIGRATIONS_DIR = Bun.fileURLToPath(new URL('../../db/migrations', import.meta.url));
let cachedHash: Promise<string> | undefined;

const collectFiles = (dir: string, root = dir): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const abs = join(dir, e.name);
    return e.isDirectory()
      ? collectFiles(abs, root)
      : e.isFile()
        ? [relative(root, abs).split(sep).join('/')]
        : [];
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

const dbUrl = (base: string, name: string) =>
  Object.assign(new URL(base), { pathname: `/${name}` }).toString();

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

async function dropDatabase(adminUrl: string, name: string) {
  const admin = createDb(adminUrl, { max: 1, statementTimeout: '0' });
  try {
    await admin.client.unsafe(`drop database if exists "${name}" with (force)`);
  } finally {
    await admin.client.close();
  }
}

async function runCleanups(
  primary: unknown,
  label: string,
  ops: Array<() => Promise<unknown>>,
): Promise<never> {
  const errs: unknown[] = [];
  for (const op of ops) {
    try {
      await op();
    } catch (e) {
      errs.push(e);
    }
  }
  if (errs.length)
    throw new AggregateError([primary, ...errs], `${label} setup failed and cleanup also failed`);
  throw primary;
}

export async function createIsolatedDatabase(
  prefix: string,
  adminUrl = process.env.DATABASE_URL ?? '',
): Promise<IsolatedDatabase | null> {
  if (!adminUrl) return null;
  const name = `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const isolatedUrl = dbUrl(adminUrl, name);

  const admin = createDb(adminUrl, { max: 1 });
  try {
    try {
      await admin.client.unsafe('select 1');
    } catch {
      return null;
    }
    const hash = await migrationsHash();
    const [tpl, lockKey] = [`backend_test_tpl_${hash}`, `agentport_isolated_db_tpl_${hash}`];
    const session = await admin.client.reserve();
    let locked = false;
    try {
      await session.unsafe('set statement_timeout = 0');
      await session.unsafe('select pg_advisory_lock(hashtext($1))', [lockKey]);
      locked = true;
      const existing = await session.unsafe<unknown[]>(
        'select 1 from pg_database where datname = $1',
        [tpl],
      );
      if (!existing.length) {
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
      await retryInUse(() => session.unsafe(`create database "${name}" template "${tpl}"`));
    } finally {
      if (locked)
        await session
          .unsafe('select pg_advisory_unlock(hashtext($1))', [lockKey])
          .catch(() => undefined);
      session.release();
    }
  } finally {
    await admin.client.close();
  }

  const target = createDb(isolatedUrl, { max: 1 });
  try {
    const id = await target.client.unsafe<{ name: string }[]>('select current_database() as name');
    if (id[0]?.name !== name)
      throw new Error(`isolated database identity mismatch: ${id[0]?.name ?? 'none'}`);
  } catch (err) {
    await runCleanups(err, `isolated database ${name}`, [
      () => target.client.close(),
      () => dropDatabase(adminUrl, name),
    ]);
  }
  await target.client.close();

  let closed = false;
  return {
    name,
    url: isolatedUrl,
    async close() {
      if (closed) return;
      await dropDatabase(adminUrl, name);
      closed = true;
    },
  };
}
