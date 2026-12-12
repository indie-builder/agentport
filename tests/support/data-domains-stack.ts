import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type IsolatedDatabase, type IsolatedRedis, stopRedisContainer } from '../../scripts/e2e-infra.js';
import * as S from '../../scripts/stack.js';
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

const WREN = process.env.WREN_RUNTIME_IMAGE ?? 'agentport/wren-runtime:dev';
const SBX = process.env.SANDBOX_IMAGE ?? 'agentport/sandbox:dev';
const [ADMIN_USER, ADMIN_PASSWORD] = ['admin', 'e2e-data-domains-admin-password'];
const SEED_PY = `import duckdb,os,sys;p=sys.argv[1];c=duckdb.connect(p);c.execute("CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR, region VARCHAR)");c.execute("INSERT INTO customers VALUES (1,'Alice','APAC'),(2,'Bob','EMEA')");c.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id), amount DECIMAL(10, 2), status VARCHAR)");c.execute("INSERT INTO orders VALUES (101,1,12.50,'paid'),(102,1,7.50,'paid'),(103,2,30.00,'refunded')");c.close();os.chmod(p,0o644)`;
const dk = async (cmd: string, tail: string[] = [], ms?: number) => {
  const r = await S.runCmd('docker', [...cmd.split(' '), ...tail], ms ? { timeoutMs: ms } : {});
  if (r.code !== 0) throw new Error(`docker ${cmd.split(' ')[0]} failed (${r.code}): ${r.stderr}`);
  return r.stdout;
};
loadTestEnv(S.REPO);
const adminDbUrl = process.env.DATABASE_URL?.trim();
if (!adminDbUrl) throw new Error('DATABASE_URL missing from environment / .env');
let [root, wren] = ['', ''];
let isoDb: IsolatedDatabase | null = null;
let isoRedis: IsolatedRedis | null = null;
let api: S.ManagedProc | undefined;
let worker: S.ManagedProc | undefined;
let cleanP: Promise<void> | undefined;
const cleanup = () =>
  (cleanP ??= (async () => {
    const stops = [S.stopChild(worker?.proc, { graceMs: 1_500 }), S.stopChild(api?.proc, { graceMs: 1_000 })];
    await Promise.allSettled(stops);
    const closeDb = async () => {
      for (let i = 0; isoDb && i < 3; i += 1) {
        try {
          return await isoDb.close();
        } catch (e) {
          if (i === 2) throw e;
          await Bun.sleep(150);
        }
      }
    };
    const jobs: Promise<unknown>[] = [stopRedisContainer(isoRedis), closeDb()];
    if (wren) jobs.push(dk(`rm -f ${wren}`, [], 15_000));
    if (root) jobs.push(rm(root, { recursive: true, force: true }));
    for (const r of await Promise.allSettled(jobs))
      if (r.status === 'rejected') process.stderr.write(`Cleanup failed: ${String(r.reason)}\n`);
  })());

try {
  root = await realpath(await mkdtemp(join(tmpdir(), 'agentport-e2e-dd-')));
  const dirs = ['duckdb', 'workspaces', 'knowledge'].map((d) => join(root, d)) as [string, string, string];
  const [duckdbDir, workspacesDir, knowledgeDir] = dirs;
  await Promise.all(dirs.map((d) => mkdir(d, { recursive: true })));
  await chmod(duckdbDir, 0o777);
  const pyTail = [SEED_PY, '/data/duckdb/shop.duckdb'];
  await dk(`run --rm -v ${duckdbDir}:/data/duckdb --entrypoint python ${WREN} -c`, pyTail);
  wren = `agentport_e2e_wren_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const appPy = `${join(S.REPO, 'infra/wren-runtime/app.py')}:/app/app.py:ro`;
  const runCmd = `run -d --name ${wren} --label agentport.test.ephemeral=1 --pull=never -v ${appPy} -v ${duckdbDir}:/data/duckdb:ro -e WREN_LOCAL_FILE_ROOT=/data/duckdb -p 127.0.0.1:0:8080 ${WREN}`;
  await dk(runCmd);
  const portOut = await dk(`port ${wren} 8080/tcp`, [], 15_000);
  const port = /:(\d+)\s*$/m.exec(portOut.trim())?.[1];
  if (!port) throw new Error(`wren-runtime port parse failed: ${portOut}`);
  const wrenUrl = `http://127.0.0.1:${port}`;
  const health = () =>
    fetch(`${wrenUrl}/health`).then(
      async (r) => r.status === 200 && ((await r.json()) as { ok?: unknown }).ok === true,
    );
  await S.pollUntil('wren-runtime /health', 30_000, health);
  const infraP = [S.startIsolatedInfra('backend_test_dd', adminDbUrl), S.freePort(), S.freePort()] as const;
  const [{ db, redis }, portApi, portProxy] = await Promise.all(infraP);
  [isoDb, isoRedis] = [db, redis];
  const secretKey = S.randSecret();
  const base = { dbUrl: db.url, redisUrl: redis.url, appSecret: secretKey, workspacesDir, knowledgeDir };
  const aEnv: NodeJS.ProcessEnv = { ALLOW_WEAK_ADMIN_PASSWORD: 'true', AGENTPORT_BACKEND_TEST: '1' };
  Object.assign(aEnv, { SANDBOX_IMAGE: SBX, WREN_RUNTIME_URL: wrenUrl, GENERATED_PRIVATE_HOST_ALLOWLIST: '' });
  const aOpts = { ...base, port: portApi, adminUser: ADMIN_USER, adminPassword: ADMIN_PASSWORD, extraEnv: aEnv };
  const apiSrv = await S.startApi(aOpts);
  api = apiSrv;
  const wEnv = { SANDBOX_IMAGE: SBX, SANDBOX_MAX_ACTIVE: '1', WREN_RUNTIME_URL: wrenUrl };
  worker = await S.startWorker({ ...base, modelProxyPort: portProxy, sandboxApiUrl: apiSrv.url, extraEnv: wEnv });
  const i1 = { ready: true as const, apiUrl: apiSrv.url, wrenUrl, databaseUrl: db.url, databaseName: db.name };
  const i2 = { redisUrl: redis.url, redisContainerName: redis.name, wrenContainerName: wren, duckdbDir };
  const info: DataDomainStackInfo = { ...i1, ...i2, adminUser: ADMIN_USER, adminPassword: ADMIN_PASSWORD, secretKey };
  const done = Promise.withResolvers<void>();
  const stop = () => done.resolve();
  let buf = '';
  process.once('SIGTERM', stop).once('SIGINT', stop);
  process.stdin.setEncoding('utf8').resume().once('end', stop);
  process.stdin.on('data', (c: string) => ((buf += c).includes('stop') ? stop() : undefined));
  process.stdout.write(`${JSON.stringify(info)}\n`);
  await done.promise;
  await cleanup();
  process.stdout.write('{"stopped":true}\n');
} catch (err) {
  process.stderr.write(`Stack failure: ${err instanceof Error ? err.stack : String(err)}\n`);
  if (api?.tail(80)) process.stderr.write(`--- API tail ---\n${api.tail(80)}\n`);
  if (worker?.tail(100)) process.stderr.write(`--- Worker tail ---\n${worker.tail(100)}\n`);
  await cleanup().catch((ce) => process.stderr.write(`Cleanup failure: ${String(ce)}\n`));
  process.exitCode = 1;
}
