import { rmSync } from 'node:fs';
import { dirname } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'e2e';

import * as B from './support/browser-api.js';
import type { DataDomainStackInfo } from './support/data-domains-stack.js';

const [REPO, STACK] = [
  Bun.fileURLToPath(new URL('..', import.meta.url)),
  Bun.fileURLToPath(new URL('./support/data-domains-stack.ts', import.meta.url)),
];
const [MASK, DD, fx] = ['••••', '/api/data-domains', B.fixtureFor('data-domains')];
type DomS = Record<'id' | 'slug' | 'description' | 'datasource', string>;
type Domain = DomS & { onlineVersionId: string | null; maskedConnection: Record<string, string> };
type Ver = { id: string; status: 'queued' | 'building' | 'ready' | 'failed'; updatedAt: string };
type VerDet = Ver & { logTail: string; projectFiles: Record<string, string>; mdlManifest: string | null };
type Named = Array<{ name: string }>;
const names = (xs: Named) => xs.map((x) => x.name);
let stack: DataDomainStackInfo | undefined;
let stackProc: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
let stackOutDone: Promise<void> | undefined;
let prevEnv: [string | undefined, string | undefined] | undefined;
let cleanStop = false;
let adminCookie = '';
const http = B.httpClient(() => {
  if (!stack?.apiUrl) throw new Error('Test stack not started');
  return stack.apiUrl;
});
const admin = http.as(() => adminCookie);
async function startStack() {
  cleanStop = false;
  const proc = Bun.spawn(['bun', '--no-env-file', STACK], {
    cwd: REPO,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let stderr = '';
  const drainErr = async () => {
    const reader = proc.stderr.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((stderr += dec.decode(value, { stream: true })).length > 32_000) stderr = stderr.slice(-16_000);
    }
    if ((stderr += dec.decode()).length > 32_000) stderr = stderr.slice(-16_000);
  };
  void drainErr().catch(() => undefined);
  let outDone: Promise<void> | undefined;
  const info = await new Promise<DataDomainStackInfo>((resolve, reject) => {
    let [stdout, started, settled] = ['', false, false];
    const fail = (m: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      reject(new Error(`${m}\n${stderr}`));
    };
    const t = setTimeout(() => {
      proc.kill('SIGKILL');
      fail('Timed out starting stack');
    }, 150_000);
    void proc.exited.then((code) => {
      if (!started) fail(`stack exited (${code}/${proc.signalCode})`);
    });
    const drainOut = async () => {
      const reader = proc.stdout.getReader();
      const dec = new TextDecoder();
      const onChunk = (chunk: string) => {
        if ((stdout += chunk).includes('"stopped":true')) cleanStop = true;
        const nl = started ? -1 : stdout.indexOf('\n');
        if (nl < 0 || settled) return;
        started = true;
        clearTimeout(t);
        try {
          const p = JSON.parse(stdout.slice(0, nl).trim()) as DataDomainStackInfo;
          if (p.ready && p.apiUrl) {
            settled = true;
            resolve(p);
          } else fail('Unexpected stack line');
        } catch (e) {
          fail(`Bad stack JSON (${String(e)})`);
        }
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        onChunk(dec.decode(value, { stream: true }));
      }
      onChunk(dec.decode());
      if (!started) fail(`stack stdout closed (${proc.exitCode}/${proc.signalCode})`);
    };
    outDone = drainOut().catch((e: unknown) => {
      if (!started) fail(`stack stdout error (${String(e)})`);
    });
  });
  return { proc, info, outDone };
}

async function stopStack() {
  if (prevEnv) {
    const [dbUrl, redisUrl] = prevEnv;
    prevEnv = undefined;
    if (dbUrl === undefined) delete process.env.E2E_DATABASE_URL;
    else process.env.E2E_DATABASE_URL = dbUrl;
    if (redisUrl === undefined) delete process.env.E2E_REDIS_URL;
    else process.env.E2E_REDIS_URL = redisUrl;
  }
  const [proc, info, outDone] = [stackProc, stack, stackOutDone];
  [stackProc, stackOutDone] = [undefined, undefined];
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    try {
      await proc.stdin.write('stop\n');
      await proc.stdin.end();
    } catch {
      proc.kill('SIGTERM');
    }
    const waitExit = (ms: number) => Promise.race([proc.exited.then(() => true), B.sleep(ms).then(() => false)]);
    if (!(await waitExit(8_000))) {
      proc.kill('SIGKILL');
      await waitExit(2_000);
    }
  }
  if (outDone) await Promise.race([outDone, B.sleep(500)]);
  if (!info || cleanStop) return;
  for (const c of [info.wrenContainerName, info.redisContainerName])
    Bun.spawnSync(['docker', 'rm', '-f', c], { stdout: 'ignore', stderr: 'ignore' });
  rmSync(dirname(info.duckdbDir), { recursive: true, force: true });
  if (!/^backend_test_dd_[a-f0-9]+$/.test(info.databaseName)) return;
  const drop = JSON.stringify(`drop database if exists "${info.databaseName}" with (force)`);
  const js = `import { loadTestEnv } from './scripts/test-env.js'; import { createDb } from '@agentport/db'; loadTestEnv('.'); const d = createDb(process.env.DATABASE_URL!, { max: 1, statementTimeout: '0' }); await d.client.unsafe(${drop}); await d.client.close();`;
  Bun.spawnSync(['bun', '-e', js], { cwd: REPO, stdout: 'ignore', stderr: 'ignore', timeout: 10_000 });
}

const waitVer = (id: string, vid: string) => {
  const read = async () => {
    const d = await admin.get<VerDet>(`${DD}/${id}/versions/${vid}`);
    return d.status === 'ready' || d.status === 'failed' ? d : null;
  };
  return B.waitUntil(`version ${vid}`, 90_000, read, 200);
};

const modelYml = (name: string, spec: string, extra = '') => {
  const col = (s: string) => {
    const [n, t, pk] = s.split(':');
    return `  - name: ${n}\n    type: ${t}\n    is_calculated: false\n    not_null: ${pk ? 'true\n    is_primary_key: true' : 'false'}`;
  };
  return `name: ${name}\ntable_reference:\n  catalog: shop\n  schema: main\n  table: ${name}\ncolumns:\n${spec.split(';').map(col).join('\n')}\nprimary_key: id\n${extra}`;
};
const viewYml = (n: string, s: string, d: string) => `name: ${n}\nstatement: ${s}\nproperties:\n  description: ${d}\n`;
const ORD_SPEC = 'id:INTEGER:1;customer_id:INTEGER;amount:DECIMAL(10, 2);status:VARCHAR';
const PAID_SQL = "SELECT id, customer_id, amount, status FROM orders WHERE status = 'paid'";
const BASE_V5: Record<string, string> = {
  'wren_project.yml':
    'schema_version: 5\nname: shop\nversion: "1.0"\ncatalog: wren\nschema: public\ndata_source: duckdb\n',
  'models/orders/metadata.yml': modelYml('orders', ORD_SPEC),
  'relationships.yml':
    'relationships:\n  - name: orders_customers\n    models: [orders, customers]\n    join_type: MANY_TO_ONE\n    condition: orders.customer_id = customers.id\n',
  'views/paid_orders/metadata.yml': viewYml('paid_orders', PAID_SQL, 'Paid orders only'),
  'cubes/orders_cube/metadata.yml':
    'name: orders_cube\nbase_object: orders\nmeasures:\n  - name: total_amount\n    type: sum\n    expression: "SUM(amount)"\ndimensions:\n  - name: status\n    type: string\n    expression: status\n',
  'knowledge/knowledge.yml': 'schema_version: 1\n',
  'knowledge/rules/business.md':
    '# Business Rules\n\nAll monetary amounts are denominated in USD. Always filter out refunded orders when reporting net revenue.\n',
  'knowledge/sql/revenue_by_region.md':
    "---\nnl: Total paid revenue by customer region\nsql: SELECT c.region, SUM(o.amount) AS revenue FROM orders o JOIN customers c ON o.customer_id = c.id WHERE o.status = 'paid' GROUP BY 1 ORDER BY 1\ndescription: Aggregates paid order revenue grouped by customer region\n---\n",
};
const RLAC_YML =
  'row_level_access_controls:\n  - name: region_filter\n    required_properties:\n      - name: region\n        required: true\n    condition: "region = @region"\n';
const RLAC_V = viewYml(
  'rlac_customers',
  'SELECT id, name, region FROM customers',
  'View querying RLAC-protected customers model',
);
const BAD_V = viewYml('broken_view', 'SELECT * FROM nonexistent_table', 'Broken view for failure test');
const v5Files = (o?: { withRlac?: boolean; brokenView?: boolean }): Record<string, string> => {
  const cust = modelYml('customers', 'id:INTEGER:1;name:VARCHAR;region:VARCHAR', o?.withRlac ? RLAC_YML : '');
  const f: Record<string, string> = { ...BASE_V5, 'models/customers/metadata.yml': cust };
  if (o?.withRlac) f['views/rlac_customers/metadata.yml'] = RLAC_V;
  if (o?.brokenView) f['views/broken_view/metadata.yml'] = BAD_V;
  return f;
};

const mkDomain = (tag: string, extra?: { queryApprovalMode?: 'off' | 'all'; extraConn?: Record<string, string> }) => {
  const s = B.uid();
  const connection = { url: '/data/duckdb', format: 'duckdb', ...extra?.extraConn };
  const base = { name: `E2E ${tag} ${s}`, slug: `e2e-dd-${tag}-${s}`.toLowerCase(), description: `E2E ${tag}` };
  const opts = { datasource: 'duckdb', queryApprovalMode: extra?.queryApprovalMode ?? 'off', connection };
  return admin.post<Domain>(DD, { ...base, ...opts }, 201);
};

async function publishV5(id: string, opts?: { withRlac?: boolean }) {
  const ver = await admin.post<Ver>(`${DD}/${id}/versions`, { projectFiles: v5Files(opts) }, 202);
  const det = await waitVer(id, ver.id);
  expect(det.status, `Version build failed: ${det.logTail}`).toBe('ready');
  await admin.put(`${DD}/${id}/online-version`, { versionId: ver.id });
  return det;
}

async function ddServerId(id: string) {
  type Srv = { id: string; kind: string; config?: { dataDomainId?: string } };
  const { items } = await admin.get<{ items: Srv[] }>('/api/servers?limit=100');
  const found = items.find((s) => s.kind === 'data_domain' && s.config?.dataDomainId === id);
  if (!found) throw new Error(`Managed server for data domain ${id} not found`);
  return found.id;
}

async function setupMcp(id: string, tag: string) {
  const serverId = await ddServerId(id);
  const [slug, name] = [`e2e-dd-${tag}-${B.uid()}`.toLowerCase(), `E2E ${tag} ${B.uid()}`];
  const ag = await B.mkAgent(admin, slug, name, { serverIds: [serverId] });
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('hex');
  const runArg = { agentId: ag.id, serverId, businessId: 'bootstrap-admin', token };
  const { runId } = await fx('createActiveRunForMcp', runArg);
  const mcp = B.mcpClient(`${stack!.apiUrl}/mcp/${serverId}`, token, { 'x-agentport-run-id': runId });
  await mcp.initialize();
  return { serverId, runId, mcp };
}

type Grants = ReadonlyArray<readonly [string, string]>;
async function scopedUser(tag: string, roleName: string, grants: Grants, domainId: string, canManage: boolean) {
  const { created: role } = await B.addUserRole(admin, roleName, grants);
  const t = B.uid();
  const [businessId, username, password] = [`e2e-dd-${tag}-${t}`, `e2e_dd_${tag}_${t}`, `E2e-dd-${tag}-${t}-pass`];
  const acc = { businessId, username, password, name: `E2E DD ${tag} ${t}`, roleIds: [role.id] };
  await admin.post('/api/accounts', acc, 201);
  const grant = { resourceKind: 'data_domain', resourceId: domainId, businessId, canUse: true, canManage };
  await admin.put('/api/governance/resource-grants', grant);
  const cookie = await http.login(username, password);
  return { cookie, api: http.as(() => cookie), tag: t };
}

const SUITE = 'data domains e2e (real wren-runtime + duckdb + isolated PG/Redis)';
describe(SUITE, { parallel: false, timeout: 180_000 }, () => {
  beforeAll(async () => {
    test.setTimeout(180_000);
    const started = await startStack();
    [stackProc, stack, stackOutDone] = [started.proc, started.info, started.outDone];
    prevEnv = [process.env.E2E_DATABASE_URL, process.env.E2E_REDIS_URL];
    [process.env.E2E_DATABASE_URL, process.env.E2E_REDIS_URL] = [stack.databaseUrl, stack.redisUrl];
    adminCookie = await http.login(stack.adminUser, stack.adminPassword);
  });
  afterAll(stopStack);

  test('1. Connection Security & Testing (DuckDB valid, path traversal rejected, Postgres SSRF rejected)', async () => {
    const tc = `${DD}/test-connection`;
    const duck = { datasource: 'duckdb', connection: { url: '/data/duckdb', format: 'duckdb' } };
    expect(await admin.post(tc, duck, 200)).toMatchObject({ ok: true });
    const badDuck = { datasource: 'duckdb', connection: { url: '/data/duckdb/../etc', format: 'duckdb' } };
    const pgMeta = { host: '169.254.169.254', port: '5432', database: 'app', user: 'u', password: 'p' };
    const pgUrl = { connection_url: 'postgres://u:p@8.8.8.8:5432/app?hostaddr=127.0.0.1' };
    await admin.bad('POST', tc, 400, 'INVALID_INPUT', badDuck);
    await admin.bad('POST', tc, 400, ['INVALID_INPUT', 'INVALID_URL'], { datasource: 'postgres', connection: pgMeta });
    await admin.bad('POST', tc, 400, 'INVALID_INPUT', { datasource: 'postgres', connection: pgUrl });
  });
  test('2. CRUD, Secret Masking & Partial Update', async () => {
    const created = await mkDomain('crud', { extraConn: { api_token: 'super-secret-value' } });
    const [base, masked] = [`${DD}/${created.id}`, { url: '/data/duckdb', format: 'duckdb', api_token: MASK }];
    expect(created.maskedConnection).toEqual(masked);
    const det = await admin.raw('GET', base);
    expect(det.status === 200 && !det.text.includes('super-secret-value')).toBe(true);
    expect((JSON.parse(det.text) as Domain).maskedConnection).toEqual(masked);
    expect(await admin.post(`${base}/test-connection`, undefined, 200)).toMatchObject({ ok: true });
    const upd = await admin.patch<Domain>(base, { description: 'Updated description only' });
    expect(upd).toMatchObject({ description: 'Updated description only', maskedConnection: masked });
    expect((await admin.patch<Domain>(base, { connection: masked })).maskedConnection.api_token).toBe(MASK);
    const dec = await fx('decryptConnection', created.id, stack!.secretKey);
    expect(dec).toEqual({ url: '/data/duckdb', format: 'duckdb', api_token: 'super-secret-value' });
    await admin.bad('PATCH', base, 400, 'INVALID_INPUT', { datasource: 'postgres' });
    const mdl = await admin.post<Ver>(`${base}/generate-mdl`, undefined, 202);
    expect(mdl.status).toBe('ready');
    expect((await admin.put<Domain>(`${base}/online-version`, { versionId: mdl.id })).onlineVersionId).toBe(mdl.id);
    const pg = { host: '8.8.8.8', port: '5432', database: 'analytics', user: 'reader', password: 'pw' };
    const sw = await admin.patch<Domain>(base, { datasource: 'postgres', connection: pg });
    expect(sw).toMatchObject({ datasource: 'postgres', onlineVersionId: null });
    expect(sw.maskedConnection.password).toBe(MASK);
  });
  test('3. Dialect Reflection (generateMdl)', async () => {
    const d = await mkDomain('genmdl');
    const ver = await admin.post<Ver>(`${DD}/${d.id}/generate-mdl`, undefined, 202);
    expect(ver.status).toBe('ready');
    const det = await admin.get<VerDet>(`${DD}/${d.id}/versions/${ver.id}`);
    expect(det.status === 'ready' && Boolean(det.mdlManifest)).toBe(true);
    const checks: Record<string, string[]> = {
      'wren_project.yml': ['data_source: duckdb'],
      'knowledge/knowledge.yml': ['schema_version: 1'],
      'models/customers/metadata.yml': ['primary_key: id', 'region'],
      'models/orders/metadata.yml': ['primary_key: id', 'amount'],
      'relationships.yml': ['orders', 'customers'],
    };
    for (const [f, xs] of Object.entries(checks)) for (const s of xs) expect(det.projectFiles[f]).toContain(s);
  });
  test('4. v5 Build, Semantic Validation & Rebuild', async () => {
    const d = await mkDomain('v5build');
    const vs = `${DD}/${d.id}/versions`;
    const v5Q = await admin.post<Ver>(vs, { projectFiles: v5Files() }, 202);
    expect(v5Q.status).toBe('queued');
    const v5Det = await waitVer(d.id, v5Q.id);
    expect(v5Det.status, `v5 build failed: ${v5Det.logTail}`).toBe('ready');
    for (const k of ['orders_cube', 'paid_orders']) expect(v5Det.mdlManifest).toContain(k);
    const badQ = await admin.post<Ver>(vs, { projectFiles: v5Files({ brokenView: true }) }, 202);
    const badDet = await waitVer(d.id, badQ.id);
    expect(badDet.status === 'failed' && /nonexistent_table|broken_view|dry-plan failed/i.test(badDet.logTail)).toBe(
      true,
    );
    await admin.bad('POST', `${vs}/${v5Q.id}/rebuild`, 409, 'CONFLICT');
    await B.sleep(10);
    expect((await admin.post<Ver>(`${vs}/${badQ.id}/rebuild`, undefined, 202)).status).toBe('queued');
    const reb = await waitVer(d.id, badQ.id);
    expect(reb.status === 'failed' && reb.mdlManifest === null).toBe(true);
    expect(reb.logTail).toMatch(/nonexistent_table|broken_view|dry-plan failed/i);
    expect(Date.parse(reb.updatedAt)).toBeGreaterThan(Date.parse(badDet.updatedAt));
    const leakYml =
      'name: passwd_leak\nref_sql: "SELECT * FROM read_csv(\'/etc/passwd\', header=false)"\ncolumns:\n  - name: column0\n    type: VARCHAR\n    is_calculated: false\n    not_null: false\n';
    const leakFiles = { ...v5Files(), 'models/passwd_leak/metadata.yml': leakYml };
    const unsafeQ = await admin.post<Ver>(vs, { projectFiles: leakFiles }, 202);
    const unsafeDet = await waitVer(d.id, unsafeQ.id);
    if (unsafeDet.status === 'ready') {
      const pv = { sql: 'SELECT column0 FROM passwd_leak', maxRows: 10 };
      const leak = await admin.post<{ ok: boolean; error?: string }>(`${vs}/${unsafeQ.id}/preview-query`, pv, 200);
      expect(leak.ok === false && Boolean(leak.error)).toBe(true);
    } else expect(unsafeDet.status).toBe('failed');
  });
  test('5. Dry-Plan & Preview Query (duplicate columns + decimal formatting + queryLogs)', async () => {
    const d = await mkDomain('preview');
    const v5 = await publishV5(d.id);
    const vb = `${DD}/${d.id}/versions/${v5.id}`;
    type Dp = { ok: boolean; dialectSql?: string; error?: string };
    const dp = (sql: string) => admin.post<Dp>(`${vb}/dry-plan`, { sql }, 200);
    const dpOk = await dp('SELECT id, amount FROM orders ORDER BY id');
    expect(dpOk.ok && Boolean(dpOk.dialectSql)).toBe(true);
    const dpDml = await dp('DELETE FROM orders');
    expect(dpDml.ok === false && Boolean(dpDml.error)).toBe(true);
    const dpMiss = await dp('SELECT * FROM shop.main.orders');
    expect(dpMiss).toMatchObject({ ok: false, code: 'MODEL_NOT_FOUND', phase: 'SQL_POLICY_CHECK' });
    const joinSql =
      'SELECT o.id, c.id, SUM(o.amount) AS total FROM orders o JOIN customers c ON o.customer_id = c.id GROUP BY 1, 2 ORDER BY 1';
    const rows = JSON.parse('[[101,1,"12.50"],[102,1,"7.50"],[103,2,"30.00"]]') as unknown[];
    const pvRes = await admin.post(`${vb}/preview-query`, { sql: joinSql, maxRows: 100 }, 200);
    expect(pvRes).toMatchObject({ ok: true, columns: ['id', 'id_1', 'total'], rowCount: 3, rows });
    type Log = { serverId: string; status: string; rowCount: number | null };
    const logs = await admin.get<{ items: Log[] }>(`${DD}/${d.id}/query-logs?limit=20`);
    expect(logs.items.some((l) => l.serverId === 'preview' && l.status === 'ok' && l.rowCount === 3)).toBe(true);
  });
  test('6. Publish & Full MCP Tool Suite via Real /mcp/:serverId Endpoint', async () => {
    const d = await mkDomain('mcp');
    await publishV5(d.id);
    const { runId, mcp } = await setupMcp(d.id, 'mcp');
    const ok = mcp.callOk;
    const modNames = names((await ok<{ items: Named }>('list_models')).items);
    expect(modNames).toEqual(expect.arrayContaining(['customers', 'orders', 'paid_orders']));
    const ord = await ok<{ columns: Named; relationships: Named }>('describe_model', { name: 'orders' });
    expect(ord).toMatchObject({ kind: 'model', primaryKey: 'id' });
    expect(names(ord.columns)).toEqual(['id', 'customer_id', 'amount', 'status']);
    expect(names(ord.relationships)).toContain('orders_customers');
    expect(names((await ok<{ cubes: Named }>('list_cubes')).cubes)).toContain('orders_cube');
    const cube = await ok<{ measures: unknown[] }>('describe_cube', { name: 'orders_cube' });
    expect(cube).toMatchObject({ name: 'orders_cube', baseObject: 'orders' });
    expect(cube.measures.length).toBeGreaterThan(0);
    const instr = await ok<{ rules: Array<{ path: string; content: string }> }>('get_instructions');
    expect(instr.rules.some((r) => r.path === 'knowledge/rules/business.md' && r.content.includes('USD'))).toBe(true);
    type Rec = { items: Array<{ path: string }>; matchedCount: number };
    const rec = await ok<Rec>('recall_queries', { query: 'region' });
    expect(rec.matchedCount >= 1 && rec.items.some((q) => q.path === 'knowledge/sql/revenue_by_region.md')).toBe(true);
    const funcs = await ok<{ functions: unknown[] }>('list_functions');
    expect(Array.isArray(funcs.functions) && funcs.functions.length > 0).toBe(true);
    const plan = await ok<{ dialectSql: string }>('dry_plan', { sql: 'SELECT id, amount FROM orders' });
    expect(plan.dialectSql).toBeTruthy();
    const cArgs = { cube: 'orders_cube', measures: ['total_amount'] };
    const cSql = await ok<{ sql: string }>('query_cube', { ...cArgs, sqlOnly: true });
    expect(cSql.sql.toUpperCase()).toContain('SUM');
    expect(await ok('query_cube', { ...cArgs, sqlOnly: false })).toMatchObject({ rowCount: 1, rows: [['50.00']] });
    const ordRows = JSON.parse('[[101,"12.50"],[102,"7.50"],[103,"30.00"]]') as unknown[];
    const runRes = await ok('run_sql', { sql: 'SELECT id, amount FROM orders ORDER BY id' });
    expect(runRes).toMatchObject({ columns: ['id', 'amount'], rows: ordRows });
    const sqlBad = await mcp.callErr('run_sql', { sql: 'SELECT bad_col FROM orders' });
    expect(sqlBad.code).not.toBe('');
    expect(sqlBad.raw).toMatch(/bad_col|COLUMN_NOT_FOUND|describe_model/i);
    const qUrl = `${DD}/${d.id}/query-logs?status=error&runId=${encodeURIComponent(runId)}`;
    const errLogs = await admin.get<{ items: Array<{ errorMessage: string }> }>(qUrl);
    expect(errLogs.items.length).toBeGreaterThanOrEqual(1);
    expect(errLogs.items[0]?.errorMessage).toMatch(/bad_col|COLUMN_NOT_FOUND|list_models/i);
    expect((await admin.raw('GET', `/api/runs/${runId}/export`)).status).toBe(403);
    const expList = await admin.get<{ items: Array<{ id: string }> }>('/api/runs/export?limit=100');
    expect(expList.items.some((r) => r.id === runId)).toBe(false);
    await admin.bad('POST', `/api/runs/${runId}/skill-draft`, 403, 'FORBIDDEN');
    await fx('completeRun', runId);
    expect([401, 403]).toContain((await mcp.rawPost({ jsonrpc: '2.0', id: 999, method: 'tools/list' })).status);
    const hoAg = await B.mkAgent(admin, `e2e-dd-ho-${B.uid()}`.toLowerCase(), `E2E DD HO ${B.uid()}`);
    const hoCh = await admin.post<{ id: string }>('/api/channels', { name: `E2E DD HO ${B.uid()}` }, 201);
    await admin.post(`/api/channels/${hoCh.id}/agents`, { agentId: hoAg.id, autoWakeOnAll: false }, 201);
    const hoBody = { sourceRunId: runId, targetAgentId: hoAg.id };
    await admin.bad('POST', `/api/channels/${hoCh.id}/handoffs`, 403, 'FORBIDDEN', hoBody);
  });
  test('7. Query Approval Mode (all) & Quota Preservation', async () => {
    const d = await mkDomain('approval', { queryApprovalMode: 'off' });
    const base = `${DD}/${d.id}`;
    await publishV5(d.id);
    await admin.patch(base, { queryApprovalMode: 'all' });
    const { mcp } = await setupMcp(d.id, 'app');
    const logCnt = async () => (await admin.get<{ items: unknown[] }>(`${base}/query-logs?limit=100`)).items.length;
    const before = await logCnt();
    const decide = async (sql: string, decision: 'reject' | 'approve', note: string, status: string) => {
      const p = await mcp.callOk<{ approvalId: string }>('run_sql', { sql });
      expect(p).toMatchObject({ status: 'pending_approval', dataDomainId: d.id });
      expect(p.approvalId).toBeTruthy();
      const dec = await admin.post(`${base}/approvals/${p.approvalId}/decision`, { decision, note }, 200);
      expect(dec).toMatchObject({ status });
    };
    const sql1 = 'SELECT id, name FROM customers WHERE id = 1';
    await decide(sql1, 'reject', 'Reject test SQL', 'rejected');
    expect(await logCnt()).toBe(before);
    expect((await mcp.callErr('run_sql', { sql: sql1 })).code).toBe('QUERY_REJECTED');
    expect(await logCnt()).toBe(before);
    const sql2 = 'SELECT id, name FROM customers ORDER BY id';
    await decide(sql2, 'approve', 'Approved test SQL', 'approved');
    const ok2 = { rowCount: 2, rows: JSON.parse('[[1,"Alice"],[2,"Bob"]]') as unknown[] };
    expect(await mcp.callOk('run_sql', { sql: sql2 })).toMatchObject(ok2);
    expect(await logCnt()).toBe(before + 1);
    const missPath = `${base}/approvals/ddqa_00000000000000000000000000/decision`;
    expect((await admin.raw('POST', missPath, { decision: 'approve', note: '' })).status).toBe(404);
  });
  test('8. RLAC Fail-Closed (IDENTITY_REQUIRED) & Property Filtering', async () => {
    const d = await mkDomain('rlac');
    const base = `${DD}/${d.id}`;
    const ver = await publishV5(d.id, { withRlac: true });
    expect(ver.mdlManifest).toContain('rlac_customers');
    const { mcp } = await setupMcp(d.id, 'rlac');
    const custSql = 'SELECT id, name, region FROM customers ORDER BY id';
    const pvUrl = `${base}/versions/${ver.id}/preview-query`;
    const apac = { properties: { region: "'APAC'" } };
    expect((await mcp.callErr('run_sql', { sql: custSql })).code).toBe('IDENTITY_REQUIRED');
    await admin.bad('PUT', `${base}/identities/nonexistent-biz-${B.uid()}`, 400, 'INVALID_INPUT', apac);
    await admin.put(`${base}/identities/bootstrap-admin`, apac);
    const rlacSqls = [custSql, 'SELECT id, name, region FROM rlac_customers ORDER BY id'];
    for (const sql of rlacSqls)
      expect(await mcp.callOk('run_sql', { sql })).toMatchObject({ rowCount: 1, rows: [[1, 'Alice', 'APAC']] });
    const pvAs = await admin.post(pvUrl, { sql: custSql, businessId: 'bootstrap-admin', maxRows: 10 }, 200);
    expect(pvAs).toMatchObject({ ok: true, rowCount: 1, rows: [[1, 'Alice', 'APAC']] });
    const bGrants: Grants = ['read', 'build'].map((k) => [`data_domains.${k}`, 'authorized_resources'] as const);
    const { api: builder } = await scopedUser('builder', `E2E DD BuildOnly ${B.uid()}`, bGrants, d.id, true);
    const ordPv = await builder.post(pvUrl, { sql: 'SELECT id, amount FROM orders ORDER BY id', maxRows: 10 }, 200);
    expect(ordPv).toMatchObject({ ok: true, rowCount: 3 });
    await builder.bad('POST', pvUrl, 403, 'FORBIDDEN', { sql: custSql, businessId: 'bootstrap-admin', maxRows: 10 });
  });
  test('9. Enrich Atomic queued State & Active-Delete Guard', async () => {
    const d = await mkDomain('enrich');
    const base = `${DD}/${d.id}`;
    const readyVer = await publishV5(d.id);
    await fx('pauseEnrichQueue');
    let proposalId: string | undefined;
    try {
      const eBody = { sourceVersionId: readyVer.id, instruction: 'Add currency and net revenue descriptions' };
      const prop = await admin.post<{ id: string; status: string }>(`${base}/enrich`, eBody, 202);
      proposalId = prop.id;
      expect(prop.status).toBe('queued');
      await admin.bad('DELETE', base, 409, 'CONFLICT');
      const claimed = (await fx('claimEnrichmentConcurrently', prop.id)).filter((c) => c !== null);
      expect(claimed.length === 1 && claimed[0]?.status === 'generating').toBe(true);
      await admin.bad('DELETE', base, 409, 'CONFLICT');
      await fx('failEnrichmentProposal', prop.id, 'cancelled by e2e test');
      await fx('resumeEnrichQueue', prop.id);
      proposalId = undefined;
      expect((await admin.raw('DELETE', base)).status).toBe(204);
    } finally {
      await fx('resumeEnrichQueue', proposalId).catch(() => undefined);
    }
  });
  test('10. Authorization Split & Agent Package Portability', async () => {
    const d = await mkDomain('portable');
    const serverId = await ddServerId(d.id);
    const owned =
      'read config.read config.update bindings.manage files.read rules.read styles.read workflows.read memory.read export import delete';
    const agGrants = owned.split(' ').map((p) => [`agents.${p}`, 'owned_agents'] as const);
    const grants: Grants = [['data_domains.read', 'authorized_resources'], ['agents.create', 'own_data'], ...agGrants];
    const { cookie, api: user, tag } = await scopedUser('user', `E2E DD Portable ${B.uid()}`, grants, d.id, false);
    expect((await user.raw('GET', '/api/servers')).status).toBe(403);
    const opts = await user.get<{
      servers: Array<{ id: string; name: string; kind: string; dataDomainId?: string | null }>;
    }>('/api/agents/options');
    const hasDd = opts.servers.some(
      (s) => s.id === serverId && s.kind === 'data_domain' && s.name === `dd-${d.slug}` && s.dataDomainId === d.id,
    );
    expect(hasDd).toBe(true);
    const agSlug = `e2e-dd-portable-${tag}`.toLowerCase();
    const agent = await B.mkAgent(user, agSlug, `E2E Portable Agent ${tag}`, { serverIds: [serverId] });
    expect(agent.serverIds).toContain(serverId);
    const expRes = await fetch(`${stack!.apiUrl}/api/agents/${agent.id}/export`, { headers: { cookie } });
    expect(expRes.status).toBe(200);
    const zipBytes = new Uint8Array(await expRes.arrayBuffer());
    const sidecarFile = (await new Bun.Archive(zipBytes, { format: 'zip' }).files()).get('agentport.json');
    const sidecarBytes = sidecarFile ? await sidecarFile.bytes() : undefined;
    expect(sidecarBytes).toBeTruthy();
    type Sidecar = { servers: Array<{ name: string; kind: string; dataDomainSlug?: string; url?: string }> };
    const sidecar = JSON.parse(new TextDecoder().decode(sidecarBytes)) as Sidecar;
    const exportedDd = sidecar.servers.find((s) => s.name === `dd-${d.slug}`);
    const expMeta = { name: `dd-${d.slug}`, description: '', secretKeys: [] };
    expect(exportedDd).toEqual({ ...expMeta, kind: 'data_domain', dataDomainSlug: d.slug });
    expect(exportedDd?.url).toBeUndefined();
    const impSlug = encodeURIComponent(`e2e-dd-imported-${tag}`.toLowerCase());
    const impUrl = `/api/agents/import?slug=${impSlug}&name=${encodeURIComponent(`E2E Imported ${tag}`)}`;
    const imp = await user.raw('POST', impUrl, undefined, { rawBody: zipBytes, contentType: 'application/zip' });
    expect(imp.status).toBe(201);
    type Imp = { agent: { serverIds: string[] }; createdServers: string[]; reusedServers: string[] };
    const impJ = JSON.parse(imp.text) as Imp;
    expect(impJ.createdServers).toEqual([]);
    expect(impJ.reusedServers).toContain(`dd-${d.slug}`);
    expect(impJ.agent.serverIds).toEqual([serverId]);
  });
});
