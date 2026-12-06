import { RedisClient } from 'bun';

import type { BackendInfra } from './isolated-db.js';

const REDIS_IMAGE = 'redis:8.12.1-alpine@sha256:87c61606a75b9881ae72965b6c1e3a6d676294877cad108035812c34b06b7434';
const REUSABLE_REDIS_NAME = 'agentport_backend_test_redis';
const REUSABLE_REDIS_LABEL = 'agentport.test.reusable=1';
const EPHEMERAL_REDIS_LABEL = 'agentport.test.ephemeral=1';
const REDIS_DBS_PER_CONTAINER = 15;
const LEASE_TTL_SECONDS = '120';
const LEASE_RENEW_INTERVAL_MS = 30_000;
const leaseKey = (idx: number) => `test:lease:db:${idx}`;
const RELEASE_DB_LUA =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SELECT', tonumber(ARGV[2])) redis.call('FLUSHDB') redis.call('SELECT', 0) return redis.call('DEL', KEYS[1]) end return 0";
const RENEW_LEASE_LUA =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('EXPIRE', KEYS[1], ARGV[2]) end return 0";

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
const isDockerUnavailable = (r: DockerResult) =>
  r.code === -1 ||
  /cannot connect to the docker daemon|is the docker daemon running|error during connect/i.test(r.stderr);
const warnDockerUnavailable = (r: DockerResult) =>
  console.warn(`backend tests: Docker/Redis unavailable, Redis-backed suites will skip: ${errOf(r)}`);

const redisRunArgs = (name: string, label: string) => [
  'run',
  '-d',
  '--name',
  name,
  '--label',
  label,
  '--pull=never',
  '-p',
  '127.0.0.1::6379',
  REDIS_IMAGE,
  'redis-server',
  '--save',
  '',
  '--appendonly',
  'no',
];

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

async function inspectContainer(
  target: string,
): Promise<
  | { status: 'missing' }
  | { status: 'unavailable'; result: DockerResult }
  | { status: 'found'; id: string; running: boolean; image: string; port: number | null }
> {
  const res = await docker([
    'inspect',
    '--format',
    '{{.Id}}\t{{.State.Running}}\t{{.Config.Image}}\t{{json .NetworkSettings.Ports}}',
    target,
  ]);
  if (res.code !== 0) {
    return isDockerUnavailable(res) ? { status: 'unavailable', result: res } : { status: 'missing' };
  }
  const [id = '', runStr = '', image = '', portsJson = '{}'] = firstLine(res.stdout).split('\t');
  if (!id) return { status: 'missing' };
  let port: number | null = null;
  try {
    const ports = JSON.parse(portsJson) as Record<string, Array<{ HostPort?: string }> | null> | null;
    const rawPort = Number(ports?.['6379/tcp']?.[0]?.HostPort ?? '');
    if (Number.isInteger(rawPort) && rawPort > 0) port = rawPort;
  } catch {
    port = null;
  }
  return { status: 'found', id, running: runStr === 'true', image, port };
}

async function resolveReadyPort(name: string, containerRef = name): Promise<number> {
  const ins = await inspectContainer(containerRef);
  if (ins.status !== 'found' || ins.port === null) {
    const detail = ins.status === 'unavailable' ? errOf(ins.result) : 'missing 6379/tcp port mapping';
    return discard(
      containerRef,
      new Error(`backend tests: cannot resolve the Redis port for container ${name}: ${detail}`),
      true,
    );
  }
  if (!(await waitForRedis(ins.port))) {
    return discard(
      containerRef,
      new Error(`backend tests: Redis container ${name} did not accept connections on ${ins.port}`),
      true,
    );
  }
  return ins.port;
}

async function waitForConcurrentReusableRedis(): Promise<number | null> {
  for (let i = 0; i < 25; i += 1) {
    const raced = await inspectContainer(REUSABLE_REDIS_NAME);
    if (raced.status === 'unavailable') {
      warnDockerUnavailable(raced.result);
      return null;
    }
    if (raced.status === 'found' && raced.running && raced.image === REDIS_IMAGE && raced.port !== null) {
      if (await waitForRedis(raced.port)) return raced.port;
      break;
    }
    await Bun.sleep(40);
  }
  throw new Error(`backend tests: concurrent Redis container ${REUSABLE_REDIS_NAME} did not become ready`);
}

async function startAndWaitRedis(
  name: string,
  label: string,
  onConflict?: () => Promise<number | null>,
): Promise<number | null> {
  const started = await docker(redisRunArgs(name, label));
  if (started.code !== 0) {
    if (isDockerUnavailable(started)) {
      warnDockerUnavailable(started);
      return null;
    }
    if (onConflict && /already in use|conflict/i.test(started.stderr)) {
      return onConflict();
    }
    return discard(name, new Error(`backend tests: cannot start Redis container ${name}: ${errOf(started)}`), true);
  }
  const startedId = firstLine(started.stdout);
  const containerRef = /^[0-9a-f]{12,64}$/i.test(startedId) ? startedId : name;
  return resolveReadyPort(name, containerRef);
}

async function ensureReusableRedis(): Promise<number | null> {
  const cur = await inspectContainer(REUSABLE_REDIS_NAME);
  if (cur.status === 'unavailable') {
    warnDockerUnavailable(cur.result);
    return null;
  }
  if (cur.status === 'found') {
    if (cur.running && cur.image === REDIS_IMAGE && cur.port !== null && (await waitForRedis(cur.port))) {
      return cur.port;
    }
    await removeContainer(cur.id, true);
  }
  return startAndWaitRedis(REUSABLE_REDIS_NAME, REUSABLE_REDIS_LABEL, waitForConcurrentReusableRedis);
}

async function releaseClaimedDbs(db0Url: string, indices: readonly number[], ownerToken: string) {
  if (!indices.length) return;
  const client = new RedisClient(db0Url, { connectionTimeout: 2_000, autoReconnect: false });
  client.onclose = () => undefined;
  try {
    await client.connect();
    for (const idx of indices) {
      await client.eval(RELEASE_DB_LUA, 1, leaseKey(idx), ownerToken, String(idx));
    }
  } finally {
    client.close();
  }
}

export async function startRedisContainer(): Promise<IsolatedRedis | null> {
  const name = `backend_test_redis_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const port = await startAndWaitRedis(name, EPHEMERAL_REDIS_LABEL);
  if (port === null) return null;
  return { name, url: `redis://127.0.0.1:${port}/9`, stopped: false };
}

export async function stopRedisContainer(redis: IsolatedRedis | null) {
  if (!redis || redis.stopped) return;
  await removeContainer(redis.name);
  redis.stopped = true;
}

/**
 * Claims `count` isolated Redis DB URLs from the reusable test container (`db 1..15`),
 * spawning ephemeral fallback container(s) only when `count > 15` or slots are busy.
 */
export async function acquireTestRedisSlots(
  count: number,
): Promise<{ urls: string[]; release(): Promise<void> } | null> {
  if (count <= 0) return { urls: [], async release() {} };
  const port = await ensureReusableRedis();
  if (port === null) return null;

  const baseUrl = (dbIdx: number) => `redis://127.0.0.1:${port}/${dbIdx}`;
  const db0Url = baseUrl(0);
  const ownerToken = crypto.randomUUID();
  const claimed: number[] = [];

  const client = new RedisClient(db0Url, { connectionTimeout: 2_000, autoReconnect: false });
  client.onclose = () => undefined;
  try {
    await client.connect();
    const reusableLimit = Math.min(count, REDIS_DBS_PER_CONTAINER);
    for (let idx = 1; idx <= REDIS_DBS_PER_CONTAINER && claimed.length < reusableLimit; idx += 1) {
      if ((await client.set(leaseKey(idx), ownerToken, 'NX', 'EX', LEASE_TTL_SECONDS)) === 'OK') claimed.push(idx);
    }
    for (const idx of claimed) {
      await client.send('SELECT', [String(idx)]);
      await client.flushdb();
    }
    if (claimed.length) await client.send('SELECT', ['0']);
  } catch (err) {
    await releaseClaimedDbs(db0Url, claimed, ownerToken).catch(() => undefined);
    throw err;
  } finally {
    client.close();
  }

  const urls = claimed.map((idx) => baseUrl(idx));
  const remaining = count - claimed.length;
  const ephemeral: IsolatedRedis[] = [];
  if (remaining > 0) {
    const needed = Math.ceil(remaining / REDIS_DBS_PER_CONTAINER);
    try {
      const settled = await Promise.allSettled(Array.from({ length: needed }, () => startRedisContainer()));
      const errs: unknown[] = [];
      for (const r of settled) {
        if (r.status === 'fulfilled') {
          if (r.value) ephemeral.push(r.value);
        } else errs.push(r.reason);
      }
      if (errs.length) {
        throw errs.length === 1 ? errs[0] : new AggregateError(errs, 'backend tests: fallback Redis start failed');
      }
      if (ephemeral.length !== needed) {
        throw new Error('backend tests: fallback Redis container unavailable');
      }
      for (let i = 0; i < remaining; i += 1) {
        const rd = ephemeral[Math.floor(i / REDIS_DBS_PER_CONTAINER)];
        if (!rd) throw new Error('backend tests: missing fallback Redis container');
        const u = new URL(rd.url);
        u.pathname = `/${(i % REDIS_DBS_PER_CONTAINER) + 1}`;
        urls.push(u.toString());
      }
    } catch (err) {
      await Promise.allSettled([
        releaseClaimedDbs(db0Url, claimed, ownerToken),
        ...ephemeral.map((r) => stopRedisContainer(r)),
      ]);
      throw err;
    }
  }

  let released = false;
  let renewInFlight: Promise<void> | null = null;
  const renewLeases = async () => {
    if (released || renewInFlight || !claimed.length) return;
    const run = (async () => {
      const renewClient = new RedisClient(db0Url, { connectionTimeout: 2_000, autoReconnect: false });
      renewClient.onclose = () => undefined;
      try {
        await renewClient.connect();
        for (const idx of claimed) {
          if (released) break;
          await renewClient.eval(RENEW_LEASE_LUA, 1, leaseKey(idx), ownerToken, LEASE_TTL_SECONDS);
        }
      } catch {
        // Best-effort heartbeat; release() cleans up claimed DBs regardless.
      } finally {
        renewClient.close();
      }
    })();
    renewInFlight = run;
    try {
      await run;
    } finally {
      if (renewInFlight === run) renewInFlight = null;
    }
  };
  const renewTimer = claimed.length
    ? setInterval(() => {
        void renewLeases();
      }, LEASE_RENEW_INTERVAL_MS)
    : null;
  renewTimer?.unref();

  return {
    urls,
    async release() {
      if (released) return;
      released = true;
      if (renewTimer) clearInterval(renewTimer);
      await renewInFlight?.catch(() => undefined);
      const settled = await Promise.allSettled([
        releaseClaimedDbs(db0Url, claimed, ownerToken),
        ...ephemeral.map((r) => stopRedisContainer(r)),
      ]);
      const errs = settled.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
      if (errs.length === 1) throw errs[0];
      if (errs.length > 1) throw new AggregateError(errs, 'backend tests: failed to release Redis slots');
    },
  };
}

export default async function setup(): Promise<{ env: BackendInfra; close(): Promise<void> }> {
  const { createIsolatedDatabase } = await import('./isolated-db.js');
  const [dbRes, redisRes] = await Promise.allSettled([
    createIsolatedDatabase('backend_test'),
    acquireTestRedisSlots(1),
  ]);
  const [database, redis] = [
    dbRes.status === 'fulfilled' ? dbRes.value : null,
    redisRes.status === 'fulfilled' ? redisRes.value : null,
  ];
  const setupErrs = [dbRes, redisRes].flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  if (setupErrs.length) {
    const cleanErrs = (
      await Promise.allSettled([database?.close() ?? Promise.resolve(), redis?.release() ?? Promise.resolve()])
    ).flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    const all = [...setupErrs, ...cleanErrs];
    if (all.length === 1) throw all[0];
    throw new AggregateError(
      all,
      cleanErrs.length ? 'backend tests: setup failed and cleanup also failed' : 'backend tests: setup failed',
    );
  }
  console[database ? 'info' : 'warn'](
    database
      ? `backend tests: PostgreSQL database ${database.name}`
      : 'backend tests: PostgreSQL unavailable, database-backed suites will skip',
  );
  if (redis?.urls[0]) console.info(`backend tests: Redis ${redis.urls[0]}`);
  const missing = [...(database ? [] : ['PostgreSQL']), ...(redis ? [] : ['Redis'])];
  return {
    env: {
      DATABASE_URL: database?.url ?? UNAVAILABLE.DATABASE_URL,
      REDIS_URL: redis?.urls[0] ?? UNAVAILABLE.REDIS_URL,
    },
    async close() {
      const fails = (
        await Promise.allSettled([redis?.release() ?? Promise.resolve(), database?.close() ?? Promise.resolve()])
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
