import { connect } from 'node:net';
import type { BackendInfra } from './isolated-db.js';

const REDIS_IMAGE =
  'redis:8.10.3-alpine@sha256:21090af93f8324db2f0f0f4f38a7c60369d47d917e000c3423d89d2ae2883537';
export const UNAVAILABLE: BackendInfra = {
  DATABASE_URL: 'postgres://unreachable@127.0.0.1:1/backend_infra_unavailable',
  REDIS_URL: 'redis://127.0.0.1:1/9',
};
export interface IsolatedRedis {
  readonly name: string;
  readonly url: string;
  stopped: boolean;
}
type DockerResult = { readonly code: number; readonly stdout: string; readonly stderr: string };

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

const firstLine = (s: string) => s.trim().split('\n')[0] ?? '';
const errOf = (r: DockerResult) => firstLine(r.stderr) || `exit ${r.code}`;

async function removeContainer(name: string, ignoreMissing = false) {
  const res = await docker(['rm', '-f', name]);
  if (res.code !== 0 && !(ignoreMissing && /no such container/i.test(res.stderr))) {
    throw new Error(`backend tests: failed to remove Redis container ${name}: ${errOf(res)}`);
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

function waitForPort(port: number): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  return new Promise((resolve) => {
    const attempt = () => {
      const s = connect({ host: '127.0.0.1', port });
      s.once('connect', () => {
        s.destroy();
        resolve(true);
      });
      s.once('error', () => {
        s.destroy();
        if (Date.now() > deadline) resolve(false);
        else setTimeout(attempt, 20);
      });
    };
    attempt();
  });
}

export async function startRedisContainer(): Promise<IsolatedRedis | null> {
  const name = `backend_test_redis_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const started = await docker([
    'run',
    '-d',
    '--name',
    name,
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
  if (started.code !== 0) {
    const unavail =
      started.code === -1 ||
      /cannot connect to the docker daemon|is the docker daemon running|error during connect/i.test(
        started.stderr,
      );
    if (unavail) {
      console.warn(
        `backend tests: Docker/Redis unavailable, Redis-backed suites will skip: ${errOf(started)}`,
      );
      return null;
    }
    return discard(
      name,
      new Error(`backend tests: cannot start Redis container ${name}: ${errOf(started)}`),
      true,
    );
  }
  const portRes = await docker(['port', name, '6379/tcp']);
  const portLine = firstLine(portRes.stdout);
  const port = Number(portLine.slice(portLine.lastIndexOf(':') + 1));
  if (portRes.code !== 0 || !Number.isInteger(port) || port <= 0) {
    const detail = portRes.code === 0 ? `unexpected port output "${portLine}"` : errOf(portRes);
    return discard(
      name,
      new Error(`backend tests: cannot resolve the Redis port for container ${name}: ${detail}`),
    );
  }
  if (!(await waitForPort(port))) {
    return discard(
      name,
      new Error(`backend tests: Redis container ${name} did not accept connections on ${port}`),
    );
  }
  return { name, url: `redis://127.0.0.1:${port}/9`, stopped: false };
}

export async function stopRedisContainer(redis: IsolatedRedis | null) {
  if (!redis || redis.stopped) return;
  await removeContainer(redis.name);
  redis.stopped = true;
}

export default async function setup(): Promise<{ env: BackendInfra; close(): Promise<void> }> {
  const { createIsolatedDatabase } = await import('./isolated-db.js');
  const [dbRes, redisRes] = await Promise.allSettled([
    createIsolatedDatabase('backend_test'),
    startRedisContainer(),
  ]);
  const [database, redis] = [
    dbRes.status === 'fulfilled' ? dbRes.value : null,
    redisRes.status === 'fulfilled' ? redisRes.value : null,
  ];
  const setupErrs = [dbRes, redisRes].flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  if (setupErrs.length) {
    const cleanErrs = (
      await Promise.allSettled([database?.close() ?? Promise.resolve(), stopRedisContainer(redis)])
    ).flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    const all = [...setupErrs, ...cleanErrs];
    if (all.length === 1) throw all[0];
    throw new AggregateError(
      all,
      cleanErrs.length
        ? 'backend tests: setup failed and cleanup also failed'
        : 'backend tests: setup failed',
    );
  }
  console[database ? 'info' : 'warn'](
    database
      ? `backend tests: PostgreSQL database ${database.name}`
      : 'backend tests: PostgreSQL unavailable, database-backed suites will skip',
  );
  if (redis) console.info(`backend tests: Redis container ${redis.name}`);
  const missing = [...(database ? [] : ['PostgreSQL']), ...(redis ? [] : ['Redis'])];
  return {
    env: {
      DATABASE_URL: database?.url ?? UNAVAILABLE.DATABASE_URL,
      REDIS_URL: redis?.url ?? UNAVAILABLE.REDIS_URL,
    },
    async close() {
      const fails = (
        await Promise.allSettled([
          stopRedisContainer(redis),
          database?.close() ?? Promise.resolve(),
        ])
      ).flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
      if (missing.length) {
        const err = new Error(
          `backend tests: missing infrastructure (${missing.join(', ')}); dependent suites were skipped, not passed`,
        );
        if (fails.length) throw new AggregateError([...fails, err], err.message);
        throw err;
      }
      if (fails.length) throw new AggregateError(fails, 'backend tests: teardown failed');
    },
  };
}
