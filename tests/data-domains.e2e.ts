import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

import { afterAll, beforeAll, describe, expect, test } from 'e2e';

import type { DataDomainStackInfo } from './support/data-domains-stack.js';
import { fixture } from './support/fixture.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const STACK_SCRIPT = fileURLToPath(new URL('./support/data-domains-stack.ts', import.meta.url));
const SECRET_MASK = '••••';

type JsonRec = Record<string, unknown>;
type ApiRes<T = unknown> = { status: number; json: T | null; text: string; headers: Headers };
type McpToolRes = { isError?: boolean; content: Array<{ type: string; text?: string }> };
type DomainDto = {
  id: string;
  name: string;
  slug: string;
  description: string;
  datasource: 'postgres' | 'duckdb';
  onlineVersionId: string | null;
  queryApprovalMode: 'off' | 'all';
  maskedConnection: Record<string, string>;
};
type VersionDto = {
  id: string;
  dataDomainId: string;
  status: 'queued' | 'building' | 'ready' | 'failed';
  updatedAt: string;
};
type VersionDetailDto = VersionDto & {
  logTail: string;
  logTruncated: boolean;
  projectFiles: Record<string, string>;
  mdlManifest: string | null;
};
type RoleMatrix = {
  revision: number;
  roles: Array<{
    id: string;
    name: string;
    systemKey: string | null;
    grants: Array<{ permissionId: string; scope: string }>;
  }>;
};

let stack: DataDomainStackInfo | undefined;
let stackProc: ChildProcessWithoutNullStreams | undefined;
let stackCleanStop = false;
let adminCookie = '';

const uid = () => `${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;

async function startStack(): Promise<{ proc: ChildProcessWithoutNullStreams; info: DataDomainStackInfo }> {
  stackCleanStop = false;
  const proc = spawn('bun', ['--no-env-file', STACK_SCRIPT], {
    cwd: REPO,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let stdoutBuf = '';
  let started = false;
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    if (stderr.length > 32_000) stderr = stderr.slice(-16_000);
  });

  const info = await new Promise<DataDomainStackInfo>((resolve, reject) => {
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`Timed out waiting for data-domains-stack startup\n${stderr}`));
    }, 150_000);

    const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
      clearTimeout(timer);
      reject(new Error(`data-domains-stack exited early (code=${code}, sig=${sig}):\n${stderr}`));
    };
    proc.once('exit', onExit);

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      if (stdoutBuf.includes('"stopped":true')) stackCleanStop = true;
      if (started) return;
      const nl = stdoutBuf.indexOf('\n');
      if (nl < 0) return;
      const line = stdoutBuf.slice(0, nl).trim();
      started = true;
      clearTimeout(timer);
      proc.off('exit', onExit);
      try {
        const parsed = JSON.parse(line) as DataDomainStackInfo;
        if (!parsed.ready || !parsed.apiUrl) {
          reject(new Error(`Unexpected stack startup line: ${line}`));
          return;
        }
        resolve(parsed);
      } catch (err) {
        reject(new Error(`Failed to parse stack JSON: ${line} (${String(err)})\n${stderr}`));
      }
    });
  });

  return { proc, info };
}

async function stopStack(): Promise<void> {
  const proc = stackProc;
  const info = stack;
  stackProc = undefined;

  if (proc && proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.stdin.write('stop\n');
      proc.stdin.end();
    } catch {
      proc.kill('SIGTERM');
    }
    const exited = await Promise.race([
      new Promise<boolean>((res) => proc.once('exit', () => res(true))),
      delay(8_000).then(() => false),
    ]);
    if (!exited) {
      proc.kill('SIGKILL');
      await Promise.race([new Promise<void>((res) => proc.once('exit', () => res())), delay(2_000)]);
    }
  }

  if (info && !stackCleanStop) {
    for (const cname of [info.wrenContainerName, info.redisContainerName]) {
      spawnSync('docker', ['rm', '-f', cname], { stdio: 'ignore' });
    }
    rmSync(dirname(info.duckdbDir), { recursive: true, force: true });
    if (/^backend_test_dd_[a-f0-9]+$/.test(info.databaseName)) {
      spawnSync(
        'bun',
        [
          '-e',
          `import { loadTestEnv } from './scripts/test-env.js'; import { createDb } from '@agentport/db'; loadTestEnv('.'); const d = createDb(process.env.DATABASE_URL!, { max: 1, statementTimeout: '0' }); await d.client.unsafe(${JSON.stringify(`drop database if exists "${info.databaseName}" with (force)`)}); await d.client.close();`,
        ],
        { cwd: REPO, stdio: 'ignore', timeout: 10_000 },
      );
    }
  }
}

async function apiReq<T = unknown>(
  method: string,
  path: string,
  cookie: string,
  body?: unknown,
  opts?: { rawBody?: Uint8Array; contentType?: string },
): Promise<ApiRes<T>> {
  const base = stack?.apiUrl;
  if (!base) throw new Error('Test stack not started');
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  let payload: BodyInit | undefined;
  if (opts?.rawBody !== undefined) {
    headers['content-type'] = opts.contentType ?? 'application/octet-stream';
    payload = Buffer.from(opts.rawBody);
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const r = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(payload !== undefined ? { body: payload } : {}),
  });
  const text = await r.text();
  let json: T | null = null;
  try {
    json = text ? (JSON.parse(text) as T) : null;
  } catch {
    json = null;
  }
  return { status: r.status, json, text, headers: r.headers };
}

async function apiOk<T = unknown>(
  method: string,
  path: string,
  cookie: string,
  body?: unknown,
  expected: number | number[] = [200, 201, 202, 204],
): Promise<T> {
  const res = await apiReq<T>(method, path, cookie, body);
  const ok = Array.isArray(expected) ? expected.includes(res.status) : res.status === expected;
  if (!ok) throw new Error(`${method} ${path} expected ${String(expected)}, got ${res.status}: ${res.text}`);
  return res.json as T;
}

async function loginAs(username: string, password: string): Promise<string> {
  const base = stack?.apiUrl;
  if (!base) throw new Error('Test stack not started');
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (res.status !== 200) {
    throw new Error(`Login failed for ${username}: ${res.status} ${await res.text()}`);
  }
  const setCookies = res.headers.getSetCookie();
  const cookie = setCookies
    .map((c) => c.split(';')[0] ?? '')
    .filter(Boolean)
    .join('; ');
  if (!cookie.includes('agentport_token=')) {
    throw new Error(`Missing agentport_token cookie in login response: ${setCookies.join(', ')}`);
  }
  return cookie;
}

async function waitForVersionTerminal(
  domainId: string,
  versionId: string,
  timeoutMs = 90_000,
): Promise<VersionDetailDto> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const det = await apiOk<VersionDetailDto>(
      'GET',
      `/api/data-domains/${domainId}/versions/${versionId}`,
      adminCookie,
      undefined,
      200,
    );
    if (det.status === 'ready' || det.status === 'failed') return det;
    await delay(200);
  }
  throw new Error(`Timed out waiting for version ${versionId} to finish building`);
}

function fullV5ProjectFiles(opts?: { withRlac?: boolean; brokenView?: boolean }): Record<string, string> {
  const rlacBlock = opts?.withRlac
    ? `row_level_access_controls:
  - name: region_filter
    required_properties:
      - name: region
        required: true
    condition: "region = @region"
`
    : '';
  const files: Record<string, string> = {
    'wren_project.yml': `schema_version: 5
name: shop
version: "1.0"
catalog: wren
schema: public
data_source: duckdb
`,
    'models/customers/metadata.yml': `name: customers
table_reference:
  catalog: shop
  schema: main
  table: customers
columns:
  - name: id
    type: INTEGER
    is_calculated: false
    not_null: true
    is_primary_key: true
  - name: name
    type: VARCHAR
    is_calculated: false
    not_null: false
  - name: region
    type: VARCHAR
    is_calculated: false
    not_null: false
primary_key: id
${rlacBlock}`,
    'models/orders/metadata.yml': `name: orders
table_reference:
  catalog: shop
  schema: main
  table: orders
columns:
  - name: id
    type: INTEGER
    is_calculated: false
    not_null: true
    is_primary_key: true
  - name: customer_id
    type: INTEGER
    is_calculated: false
    not_null: false
  - name: amount
    type: DECIMAL(10, 2)
    is_calculated: false
    not_null: false
  - name: status
    type: VARCHAR
    is_calculated: false
    not_null: false
primary_key: id
`,
    'relationships.yml': `relationships:
  - name: orders_customers
    models: [orders, customers]
    join_type: MANY_TO_ONE
    condition: orders.customer_id = customers.id
`,
    'views/paid_orders/metadata.yml': `name: paid_orders
statement: SELECT id, customer_id, amount, status FROM orders WHERE status = 'paid'
properties:
  description: Paid orders only
`,
    'cubes/orders_cube/metadata.yml': `name: orders_cube
base_object: orders
measures:
  - name: total_amount
    type: sum
    expression: "SUM(amount)"
dimensions:
  - name: status
    type: string
    expression: status
`,
    'knowledge/knowledge.yml': `schema_version: 1
`,
    'knowledge/rules/business.md': `# Business Rules

All monetary amounts are denominated in USD. Always filter out refunded orders when reporting net revenue.
`,
    'knowledge/sql/revenue_by_region.md': `---
nl: Total paid revenue by customer region
sql: SELECT c.region, SUM(o.amount) AS revenue FROM orders o JOIN customers c ON o.customer_id = c.id WHERE o.status = 'paid' GROUP BY 1 ORDER BY 1
description: Aggregates paid order revenue grouped by customer region
---
`,
  };
  if (opts?.withRlac) {
    files['views/rlac_customers/metadata.yml'] = `name: rlac_customers
statement: SELECT id, name, region FROM customers
properties:
  description: View querying RLAC-protected customers model
`;
  }
  if (opts?.brokenView) {
    files['views/broken_view/metadata.yml'] = `name: broken_view
statement: SELECT * FROM nonexistent_table
properties:
  description: Broken view for failure test
`;
  }
  return files;
}

async function createDuckDbDomain(
  tag: string,
  extra?: { queryApprovalMode?: 'off' | 'all'; extraConn?: Record<string, string> },
): Promise<DomainDto> {
  const s = uid();
  return apiOk<DomainDto>(
    'POST',
    '/api/data-domains',
    adminCookie,
    {
      name: `E2E ${tag} ${s}`,
      slug: `e2e-dd-${tag}-${s}`.toLowerCase(),
      description: `E2E domain for ${tag}`,
      datasource: 'duckdb',
      queryApprovalMode: extra?.queryApprovalMode ?? 'off',
      connection: { url: '/data/duckdb', format: 'duckdb', ...extra?.extraConn },
    },
    201,
  );
}

async function buildAndPublishV5(domainId: string, opts?: { withRlac?: boolean }): Promise<VersionDetailDto> {
  const ver = await apiOk<VersionDto>(
    'POST',
    `/api/data-domains/${domainId}/versions`,
    adminCookie,
    { projectFiles: fullV5ProjectFiles(opts) },
    202,
  );
  const det = await waitForVersionTerminal(domainId, ver.id);
  expect(det.status, `Version build failed: ${det.logTail}`).toBe('ready');
  await apiOk<DomainDto>(
    'PUT',
    `/api/data-domains/${domainId}/online-version`,
    adminCookie,
    { versionId: ver.id },
    200,
  );
  return det;
}

async function findDataDomainServerId(domainId: string): Promise<string> {
  const page = await apiOk<{
    items: Array<{ id: string; name: string; kind: string; config?: { dataDomainId?: string } }>;
  }>('GET', '/api/servers?limit=100', adminCookie, undefined, 200);
  const found = page.items.find((s) => s.kind === 'data_domain' && s.config?.dataDomainId === domainId);
  if (!found) throw new Error(`Managed server for data domain ${domainId} not found`);
  return found.id;
}

class McpHttpClient {
  private seq = 1;
  private protocolVersion = '2025-03-26';

  constructor(
    private readonly url: string,
    private readonly runId: string,
    private readonly token: string,
  ) {}

  async rawPost(payload: unknown, withProtocol = true): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`,
      'x-agentport-run-id': this.runId,
    };
    if (withProtocol) headers['mcp-protocol-version'] = this.protocolVersion;
    return fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
  }

  private async rpc<T>(method: string, params?: unknown): Promise<T> {
    const id = this.seq++;
    const res = await this.rawPost(
      { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) },
      method !== 'initialize',
    );
    if (!res.ok) {
      throw new Error(`MCP ${method} HTTP ${res.status}: ${await res.text()}`);
    }
    const ct = res.headers.get('content-type') ?? '';
    const text = await res.text();
    let msg: { result?: T; error?: { code?: number; message?: string } };
    if (ct.includes('text/event-stream')) {
      const dataLines = text
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6).trim())
        .filter(Boolean);
      const last = dataLines.at(-1);
      if (!last) throw new Error(`Empty SSE response for MCP ${method}: ${text}`);
      msg = JSON.parse(last) as typeof msg;
    } else {
      msg = JSON.parse(text) as typeof msg;
    }
    if (msg.error) {
      throw new Error(`MCP JSON-RPC error (${msg.error.code}): ${msg.error.message}`);
    }
    return msg.result as T;
  }

  async initialize(): Promise<void> {
    const res = await this.rpc<{ protocolVersion?: string }>('initialize', {
      protocolVersion: this.protocolVersion,
      capabilities: {},
      clientInfo: { name: 'e2e-mcp-client', version: '1.0.0' },
    });
    if (res.protocolVersion) this.protocolVersion = res.protocolVersion;
    const notif = await this.rawPost({ jsonrpc: '2.0', method: 'notifications/initialized' }, true);
    if (!notif.ok && notif.status !== 202 && notif.status !== 204) {
      throw new Error(`MCP notifications/initialized failed: ${notif.status}`);
    }
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolRes> {
    return this.rpc<McpToolRes>('tools/call', { name, arguments: args });
  }
}

function parseMcpJson<T = JsonRec>(res: McpToolRes): T {
  expect(res.isError).not.toBe(true);
  const text = res.content.find((c) => c.type === 'text')?.text;
  if (!text) throw new Error(`Expected text content in MCP tool result: ${JSON.stringify(res)}`);
  return JSON.parse(text) as T;
}

function parseMcpError(res: McpToolRes): { code: string; message: string; raw: string } {
  expect(res.isError).toBe(true);
  const raw = res.content.find((c) => c.type === 'text')?.text ?? '';
  const colon = raw.indexOf(':');
  return colon > 0
    ? { code: raw.slice(0, colon).trim(), message: raw.slice(colon + 1).trim(), raw }
    : { code: '', message: raw, raw };
}

function readZipTextEntries(zipBuf: Buffer): Map<string, string> {
  let eocd = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65_557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50 && zipBuf.readUInt16LE(i + 20) === zipBuf.length - i - 22) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Invalid ZIP: missing EOCD');
  const count = zipBuf.readUInt16LE(eocd + 10);
  let ptr = zipBuf.readUInt32LE(eocd + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < count; i += 1) {
    if (zipBuf.readUInt32LE(ptr) !== 0x02014b50) throw new Error('Invalid ZIP central directory header');
    const comp = zipBuf.readUInt16LE(ptr + 10);
    const cSize = zipBuf.readUInt32LE(ptr + 20);
    const nLen = zipBuf.readUInt16LE(ptr + 28);
    const exLen = zipBuf.readUInt16LE(ptr + 30);
    const cmtLen = zipBuf.readUInt16LE(ptr + 32);
    const lOff = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nLen).toString('utf8');
    ptr += 46 + nLen + exLen + cmtLen;
    if (name.endsWith('/')) continue;
    const lNameLen = zipBuf.readUInt16LE(lOff + 26);
    const lExLen = zipBuf.readUInt16LE(lOff + 28);
    const dataStart = lOff + 30 + lNameLen + lExLen;
    const raw = zipBuf.subarray(dataStart, dataStart + cSize);
    const inflated = comp === 0 ? raw : inflateRawSync(raw);
    out.set(name, inflated.toString('utf8'));
  }
  return out;
}

describe(
  'data domains e2e (real wren-runtime + duckdb + isolated PG/Redis)',
  { parallel: false, timeout: 180_000 },
  () => {
    beforeAll(async () => {
      test.setTimeout(180_000);
      const started = await startStack();
      stackProc = started.proc;
      stack = started.info;
      process.env.E2E_DATABASE_URL = stack.databaseUrl;
      process.env.E2E_REDIS_URL = stack.redisUrl;
      adminCookie = await loginAs(stack.adminUser, stack.adminPassword);
    });

    afterAll(async () => {
      await stopStack();
    });

    test('1. Connection Security & Testing (DuckDB valid, path traversal rejected, Postgres SSRF rejected)', async () => {
      const okRes = await apiOk<{ ok: boolean; error?: string }>(
        'POST',
        '/api/data-domains/test-connection',
        adminCookie,
        { datasource: 'duckdb', connection: { url: '/data/duckdb', format: 'duckdb' } },
        200,
      );
      expect(okRes.ok).toBe(true);

      const traversal = await apiReq<{ code?: string; ok?: boolean }>(
        'POST',
        '/api/data-domains/test-connection',
        adminCookie,
        { datasource: 'duckdb', connection: { url: '/data/duckdb/../etc', format: 'duckdb' } },
      );
      expect(traversal.status).toBe(400);
      expect(traversal.json?.code).toBe('INVALID_INPUT');

      const ssrf = await apiReq<{ code?: string; message?: string }>(
        'POST',
        '/api/data-domains/test-connection',
        adminCookie,
        {
          datasource: 'postgres',
          connection: { host: '169.254.169.254', port: '5432', database: 'app', user: 'u', password: 'p' },
        },
      );
      expect(ssrf.status).toBe(400);
      expect(['INVALID_INPUT', 'INVALID_URL']).toContain(ssrf.json?.code);

      const hostaddrUrl = await apiReq<{ code?: string; message?: string }>(
        'POST',
        '/api/data-domains/test-connection',
        adminCookie,
        {
          datasource: 'postgres',
          connection: { connection_url: 'postgres://u:p@8.8.8.8:5432/app?hostaddr=127.0.0.1' },
        },
      );
      expect(hostaddrUrl.status).toBe(400);
      expect(hostaddrUrl.json?.code).toBe('INVALID_INPUT');
    });

    test('2. CRUD, Secret Masking & Partial Update', async () => {
      const created = await createDuckDbDomain('crud', { extraConn: { api_token: 'super-secret-value' } });
      expect(created.maskedConnection).toEqual({
        url: '/data/duckdb',
        format: 'duckdb',
        api_token: SECRET_MASK,
      });

      const detRes = await apiReq<DomainDto>('GET', `/api/data-domains/${created.id}`, adminCookie);
      expect(detRes.status).toBe(200);
      expect(detRes.text).not.toContain('super-secret-value');
      expect(detRes.json?.maskedConnection.api_token).toBe(SECRET_MASK);
      expect(detRes.json?.maskedConnection.url).toBe('/data/duckdb');

      const testSaved = await apiOk<{ ok: boolean }>(
        'POST',
        `/api/data-domains/${created.id}/test-connection`,
        adminCookie,
        undefined,
        200,
      );
      expect(testSaved.ok).toBe(true);

      const descPatched = await apiOk<DomainDto>(
        'PATCH',
        `/api/data-domains/${created.id}`,
        adminCookie,
        { description: 'Updated description only' },
        200,
      );
      expect(descPatched.description).toBe('Updated description only');
      expect(descPatched.maskedConnection).toEqual({
        url: '/data/duckdb',
        format: 'duckdb',
        api_token: SECRET_MASK,
      });

      const maskPatched = await apiOk<DomainDto>(
        'PATCH',
        `/api/data-domains/${created.id}`,
        adminCookie,
        { connection: { url: '/data/duckdb', format: 'duckdb', api_token: SECRET_MASK } },
        200,
      );
      expect(maskPatched.maskedConnection.api_token).toBe(SECRET_MASK);
      const decrypted = await fixture('data-domains', 'decryptConnection', created.id, stack!.secretKey);
      expect(decrypted).toEqual({
        url: '/data/duckdb',
        format: 'duckdb',
        api_token: 'super-secret-value',
      });

      const badSwitch = await apiReq<{ code?: string }>('PATCH', `/api/data-domains/${created.id}`, adminCookie, {
        datasource: 'postgres',
      });
      expect(badSwitch.status).toBe(400);
      expect(badSwitch.json?.code).toBe('INVALID_INPUT');

      const mdlVer = await apiOk<VersionDto>(
        'POST',
        `/api/data-domains/${created.id}/generate-mdl`,
        adminCookie,
        undefined,
        202,
      );
      expect(mdlVer.status).toBe('ready');
      const published = await apiOk<DomainDto>(
        'PUT',
        `/api/data-domains/${created.id}/online-version`,
        adminCookie,
        { versionId: mdlVer.id },
        200,
      );
      expect(published.onlineVersionId).toBe(mdlVer.id);

      const switched = await apiOk<DomainDto>(
        'PATCH',
        `/api/data-domains/${created.id}`,
        adminCookie,
        {
          datasource: 'postgres',
          connection: { host: '8.8.8.8', port: '5432', database: 'analytics', user: 'reader', password: 'pw' },
        },
        200,
      );
      expect(switched.datasource).toBe('postgres');
      expect(switched.onlineVersionId).toBeNull();
      expect(switched.maskedConnection.password).toBe(SECRET_MASK);
    });

    test('3. Dialect Reflection (generateMdl)', async () => {
      const domain = await createDuckDbDomain('genmdl');
      const ver = await apiOk<VersionDto>(
        'POST',
        `/api/data-domains/${domain.id}/generate-mdl`,
        adminCookie,
        undefined,
        202,
      );
      expect(ver.status).toBe('ready');

      const det = await apiOk<VersionDetailDto>(
        'GET',
        `/api/data-domains/${domain.id}/versions/${ver.id}`,
        adminCookie,
        undefined,
        200,
      );
      expect(det.status).toBe('ready');
      expect(det.mdlManifest).toBeTruthy();

      const files = det.projectFiles;
      expect(files['wren_project.yml']).toContain('data_source: duckdb');
      expect(files['knowledge/knowledge.yml']).toContain('schema_version: 1');
      expect(files['models/customers/metadata.yml']).toContain('primary_key: id');
      expect(files['models/customers/metadata.yml']).toContain('region');
      expect(files['models/orders/metadata.yml']).toContain('primary_key: id');
      expect(files['models/orders/metadata.yml']).toContain('amount');
      expect(files['relationships.yml']).toContain('orders');
      expect(files['relationships.yml']).toContain('customers');
    });

    test('4. v5 Build, Semantic Validation & Rebuild', async () => {
      const domain = await createDuckDbDomain('v5build');

      const v5Queued = await apiOk<VersionDto>(
        'POST',
        `/api/data-domains/${domain.id}/versions`,
        adminCookie,
        { projectFiles: fullV5ProjectFiles() },
        202,
      );
      expect(v5Queued.status).toBe('queued');
      const v5Det = await waitForVersionTerminal(domain.id, v5Queued.id);
      expect(v5Det.status, `v5 build failed: ${v5Det.logTail}`).toBe('ready');
      expect(v5Det.mdlManifest).toContain('orders_cube');
      expect(v5Det.mdlManifest).toContain('paid_orders');

      const badQueued = await apiOk<VersionDto>(
        'POST',
        `/api/data-domains/${domain.id}/versions`,
        adminCookie,
        { projectFiles: fullV5ProjectFiles({ brokenView: true }) },
        202,
      );
      const badDet = await waitForVersionTerminal(domain.id, badQueued.id);
      expect(badDet.status).toBe('failed');
      expect(badDet.logTail).toMatch(/nonexistent_table|broken_view|dry-plan failed/i);

      const readyRebuild = await apiReq<{ code?: string }>(
        'POST',
        `/api/data-domains/${domain.id}/versions/${v5Queued.id}/rebuild`,
        adminCookie,
      );
      expect(readyRebuild.status).toBe(409);
      expect(readyRebuild.json?.code).toBe('CONFLICT');

      await delay(10);
      const rebuilt = await apiOk<VersionDto>(
        'POST',
        `/api/data-domains/${domain.id}/versions/${badQueued.id}/rebuild`,
        adminCookie,
        undefined,
        202,
      );
      expect(rebuilt.status).toBe('queued');
      const rebuiltTerminal = await waitForVersionTerminal(domain.id, badQueued.id);
      expect(rebuiltTerminal.status).toBe('failed');
      expect(rebuiltTerminal.logTail).toMatch(/nonexistent_table|broken_view|dry-plan failed/i);
      expect(rebuiltTerminal.mdlManifest).toBeNull();
      expect(Date.parse(rebuiltTerminal.updatedAt)).toBeGreaterThan(Date.parse(badDet.updatedAt));

      const unsafeRefQueued = await apiOk<VersionDto>(
        'POST',
        `/api/data-domains/${domain.id}/versions`,
        adminCookie,
        {
          projectFiles: {
            ...fullV5ProjectFiles(),
            'models/passwd_leak/metadata.yml': `name: passwd_leak
ref_sql: "SELECT * FROM read_csv('/etc/passwd', header=false)"
columns:
  - name: column0
    type: VARCHAR
    is_calculated: false
    not_null: false
`,
          },
        },
        202,
      );
      const unsafeRefDet = await waitForVersionTerminal(domain.id, unsafeRefQueued.id);
      if (unsafeRefDet.status === 'ready') {
        const leakPreview = await apiOk<{ ok: boolean; error?: string }>(
          'POST',
          `/api/data-domains/${domain.id}/versions/${unsafeRefQueued.id}/preview-query`,
          adminCookie,
          { sql: 'SELECT column0 FROM passwd_leak', maxRows: 10 },
          200,
        );
        expect(leakPreview.ok).toBe(false);
        expect(leakPreview.error).toBeTruthy();
      } else {
        expect(unsafeRefDet.status).toBe('failed');
      }
    });

    test('5. Dry-Plan & Preview Query (duplicate columns + decimal formatting + queryLogs)', async () => {
      const domain = await createDuckDbDomain('preview');
      const v5 = await buildAndPublishV5(domain.id);

      const dpOk = await apiOk<{ ok: boolean; dialectSql?: string }>(
        'POST',
        `/api/data-domains/${domain.id}/versions/${v5.id}/dry-plan`,
        adminCookie,
        { sql: 'SELECT id, amount FROM orders ORDER BY id' },
        200,
      );
      expect(dpOk.ok).toBe(true);
      expect(dpOk.dialectSql).toBeTruthy();

      const dpDml = await apiOk<{ ok: boolean; code?: string; phase?: string | null; error?: string }>(
        'POST',
        `/api/data-domains/${domain.id}/versions/${v5.id}/dry-plan`,
        adminCookie,
        { sql: 'DELETE FROM orders' },
        200,
      );
      expect(dpDml.ok).toBe(false);
      expect(dpDml.error).toBeTruthy();

      const dpQual = await apiOk<{ ok: boolean; code?: string; phase?: string | null; error?: string }>(
        'POST',
        `/api/data-domains/${domain.id}/versions/${v5.id}/dry-plan`,
        adminCookie,
        { sql: 'SELECT * FROM shop.main.orders' },
        200,
      );
      expect(dpQual.ok).toBe(false);
      expect(dpQual.code).toBe('MODEL_NOT_FOUND');
      expect(dpQual.phase).toBe('SQL_POLICY_CHECK');

      const preview = await apiOk<{ ok: boolean; columns?: string[]; rows?: unknown[][]; rowCount?: number }>(
        'POST',
        `/api/data-domains/${domain.id}/versions/${v5.id}/preview-query`,
        adminCookie,
        {
          sql: 'SELECT o.id, c.id, SUM(o.amount) AS total FROM orders o JOIN customers c ON o.customer_id = c.id GROUP BY 1, 2 ORDER BY 1',
          maxRows: 100,
        },
        200,
      );
      expect(preview.ok).toBe(true);
      expect(preview.columns).toEqual(['id', 'id_1', 'total']);
      expect(preview.rowCount).toBe(3);
      expect(preview.rows).toEqual([
        [101, 1, '12.50'],
        [102, 1, '7.50'],
        [103, 2, '30.00'],
      ]);

      const logs = await apiOk<{ items: Array<{ serverId: string; status: string; rowCount: number | null }> }>(
        'GET',
        `/api/data-domains/${domain.id}/query-logs?limit=20`,
        adminCookie,
        undefined,
        200,
      );
      expect(logs.items.some((l) => l.serverId === 'preview' && l.status === 'ok' && l.rowCount === 3)).toBe(true);
    });

    test('6. Publish & Full MCP Tool Suite via Real /mcp/:serverId Endpoint', async () => {
      const domain = await createDuckDbDomain('mcp');
      await buildAndPublishV5(domain.id);
      const serverId = await findDataDomainServerId(domain.id);

      const agent = await apiOk<{ id: string }>(
        'POST',
        '/api/agents',
        adminCookie,
        {
          slug: `e2e-dd-mcp-agent-${uid()}`.toLowerCase(),
          name: `E2E MCP Agent ${uid()}`,
          serverIds: [serverId],
        },
        201,
      );

      const mcpToken = randomBytes(24).toString('hex');
      const { runId } = await fixture('data-domains', 'createActiveRunForMcp', {
        agentId: agent.id,
        serverId,
        businessId: 'bootstrap-admin',
        token: mcpToken,
      });

      const mcp = new McpHttpClient(`${stack!.apiUrl}/mcp/${serverId}`, runId, mcpToken);
      await mcp.initialize();

      const models = parseMcpJson<{ items: Array<{ name: string; type: string }> }>(await mcp.callTool('list_models'));
      expect(models.items.map((m) => m.name)).toEqual(expect.arrayContaining(['customers', 'orders', 'paid_orders']));

      const descOrder = parseMcpJson<{
        kind: string;
        name: string;
        primaryKey: string | null;
        columns: Array<{ name: string }>;
        relationships: Array<{ name: string }>;
      }>(await mcp.callTool('describe_model', { name: 'orders' }));
      expect(descOrder.kind).toBe('model');
      expect(descOrder.primaryKey).toBe('id');
      expect(descOrder.columns.map((c) => c.name)).toEqual(['id', 'customer_id', 'amount', 'status']);
      expect(descOrder.relationships.map((r) => r.name)).toContain('orders_customers');

      const cubes = parseMcpJson<{ cubes: Array<{ name: string }> }>(await mcp.callTool('list_cubes'));
      expect(cubes.cubes.map((c) => c.name)).toContain('orders_cube');

      const descCube = parseMcpJson<{ name: string; baseObject: string; measures: unknown[]; dimensions: unknown[] }>(
        await mcp.callTool('describe_cube', { name: 'orders_cube' }),
      );
      expect(descCube.name).toBe('orders_cube');
      expect(descCube.baseObject).toBe('orders');
      expect(descCube.measures.length).toBeGreaterThan(0);

      const instr = parseMcpJson<{ rules: Array<{ path: string; content: string }> }>(
        await mcp.callTool('get_instructions'),
      );
      expect(instr.rules.some((r) => r.path === 'knowledge/rules/business.md' && r.content.includes('USD'))).toBe(true);

      const recalled = parseMcpJson<{ items: Array<{ path: string; nl: string; sql: string }>; matchedCount: number }>(
        await mcp.callTool('recall_queries', { query: 'region' }),
      );
      expect(recalled.matchedCount).toBeGreaterThanOrEqual(1);
      expect(recalled.items.some((q) => q.path === 'knowledge/sql/revenue_by_region.md')).toBe(true);

      const funcs = parseMcpJson<{ functions: unknown[] }>(await mcp.callTool('list_functions'));
      expect(Array.isArray(funcs.functions)).toBe(true);
      expect(funcs.functions.length).toBeGreaterThan(0);

      const dry = parseMcpJson<{ dialectSql: string }>(
        await mcp.callTool('dry_plan', { sql: 'SELECT id, amount FROM orders' }),
      );
      expect(dry.dialectSql).toBeTruthy();

      const cubeSqlOnly = parseMcpJson<{ sql: string }>(
        await mcp.callTool('query_cube', { cube: 'orders_cube', measures: ['total_amount'], sqlOnly: true }),
      );
      expect(cubeSqlOnly.sql.toUpperCase()).toContain('SUM');

      const cubeLive = parseMcpJson<{ sql: string; columns: string[]; rows: unknown[][]; rowCount: number }>(
        await mcp.callTool('query_cube', { cube: 'orders_cube', measures: ['total_amount'], sqlOnly: false }),
      );
      expect(cubeLive.rowCount).toBe(1);
      expect(cubeLive.rows).toEqual([['50.00']]);

      const sqlOk = parseMcpJson<{ columns: string[]; rows: unknown[][]; rowCount: number }>(
        await mcp.callTool('run_sql', { sql: 'SELECT id, amount FROM orders ORDER BY id' }),
      );
      expect(sqlOk.columns).toEqual(['id', 'amount']);
      expect(sqlOk.rows).toEqual([
        [101, '12.50'],
        [102, '7.50'],
        [103, '30.00'],
      ]);

      const sqlBad = parseMcpError(await mcp.callTool('run_sql', { sql: 'SELECT bad_col FROM orders' }));
      expect(sqlBad.code).not.toBe('');
      expect(sqlBad.raw).toMatch(/bad_col|COLUMN_NOT_FOUND|describe_model/i);

      const errLogs = await apiOk<{ items: Array<{ status: string; errorMessage: string; runId: string }> }>(
        'GET',
        `/api/data-domains/${domain.id}/query-logs?status=error&runId=${encodeURIComponent(runId)}`,
        adminCookie,
        undefined,
        200,
      );
      expect(errLogs.items.length).toBeGreaterThanOrEqual(1);
      expect(errLogs.items[0]?.errorMessage).toMatch(/bad_col|COLUMN_NOT_FOUND|list_models/i);

      const singleExport = await apiReq('GET', `/api/runs/${runId}/export`, adminCookie);
      expect(singleExport.status).toBe(403);

      const bulkExport = await apiOk<{ items: Array<{ id: string }> }>(
        'GET',
        '/api/runs/export?limit=100',
        adminCookie,
        undefined,
        200,
      );
      expect(bulkExport.items.some((r) => r.id === runId)).toBe(false);

      const skillDraftBlocked = await apiReq<{ code?: string }>('POST', `/api/runs/${runId}/skill-draft`, adminCookie);
      expect(skillDraftBlocked.status).toBe(403);
      expect(skillDraftBlocked.json?.code).toBe('FORBIDDEN');

      await fixture('data-domains', 'completeRun', runId);
      const rejectedAfterDone = await mcp.rawPost({ jsonrpc: '2.0', id: 999, method: 'tools/list' });
      expect([401, 403]).toContain(rejectedAfterDone.status);

      const hoTargetAgent = await apiOk<{ id: string }>(
        'POST',
        '/api/agents',
        adminCookie,
        { slug: `e2e-dd-ho-${uid()}`.toLowerCase(), name: `E2E DD HO Target ${uid()}` },
        201,
      );
      const hoChannel = await apiOk<{ id: string }>(
        'POST',
        '/api/channels',
        adminCookie,
        { name: `E2E DD HO ${uid()}` },
        201,
      );
      await apiOk(
        'POST',
        `/api/channels/${hoChannel.id}/agents`,
        adminCookie,
        { agentId: hoTargetAgent.id, autoWakeOnAll: false },
        201,
      );
      const handoffBlocked = await apiReq<{ code?: string }>(
        'POST',
        `/api/channels/${hoChannel.id}/handoffs`,
        adminCookie,
        { sourceRunId: runId, targetAgentId: hoTargetAgent.id },
      );
      expect(handoffBlocked.status).toBe(403);
      expect(handoffBlocked.json?.code).toBe('FORBIDDEN');
    });

    test('7. Query Approval Mode (all) & Quota Preservation', async () => {
      const domain = await createDuckDbDomain('approval', { queryApprovalMode: 'off' });
      await buildAndPublishV5(domain.id);
      await apiOk<DomainDto>('PATCH', `/api/data-domains/${domain.id}`, adminCookie, { queryApprovalMode: 'all' }, 200);

      const serverId = await findDataDomainServerId(domain.id);
      const agent = await apiOk<{ id: string }>(
        'POST',
        '/api/agents',
        adminCookie,
        { slug: `e2e-dd-app-${uid()}`.toLowerCase(), name: `E2E Approval Agent ${uid()}`, serverIds: [serverId] },
        201,
      );
      const token = randomBytes(24).toString('hex');
      const { runId } = await fixture('data-domains', 'createActiveRunForMcp', {
        agentId: agent.id,
        serverId,
        businessId: 'bootstrap-admin',
        token,
      });

      const mcp = new McpHttpClient(`${stack!.apiUrl}/mcp/${serverId}`, runId, token);
      await mcp.initialize();

      const countLogs = async () =>
        (
          await apiOk<{ items: unknown[] }>(
            'GET',
            `/api/data-domains/${domain.id}/query-logs?limit=100`,
            adminCookie,
            undefined,
            200,
          )
        ).items.length;
      const beforeCount = await countLogs();

      const sql1 = 'SELECT id, name FROM customers WHERE id = 1';
      const pending1 = parseMcpJson<{ status: string; approvalId: string; dataDomainId: string }>(
        await mcp.callTool('run_sql', { sql: sql1 }),
      );
      expect(pending1.status).toBe('pending_approval');
      expect(pending1.dataDomainId).toBe(domain.id);
      expect(pending1.approvalId).toBeTruthy();
      expect(await countLogs()).toBe(beforeCount);

      const decRej = await apiOk<{ status: string }>(
        'POST',
        `/api/data-domains/${domain.id}/approvals/${pending1.approvalId}/decision`,
        adminCookie,
        { decision: 'reject', note: 'Reject test SQL' },
        200,
      );
      expect(decRej.status).toBe('rejected');

      const rejErr = parseMcpError(await mcp.callTool('run_sql', { sql: sql1 }));
      expect(rejErr.code).toBe('QUERY_REJECTED');
      expect(await countLogs()).toBe(beforeCount);

      const sql2 = 'SELECT id, name FROM customers ORDER BY id';
      const pending2 = parseMcpJson<{ status: string; approvalId: string }>(
        await mcp.callTool('run_sql', { sql: sql2 }),
      );
      expect(pending2.status).toBe('pending_approval');

      const decApp = await apiOk<{ status: string }>(
        'POST',
        `/api/data-domains/${domain.id}/approvals/${pending2.approvalId}/decision`,
        adminCookie,
        { decision: 'approve', note: 'Approved test SQL' },
        200,
      );
      expect(decApp.status).toBe('approved');

      const exec2 = parseMcpJson<{ rows: unknown[][]; rowCount: number }>(await mcp.callTool('run_sql', { sql: sql2 }));
      expect(exec2.rowCount).toBe(2);
      expect(exec2.rows).toEqual([
        [1, 'Alice'],
        [2, 'Bob'],
      ]);
      expect(await countLogs()).toBe(beforeCount + 1);

      const missingApp = await apiReq(
        'POST',
        `/api/data-domains/${domain.id}/approvals/ddqa_00000000000000000000000000/decision`,
        adminCookie,
        { decision: 'approve', note: '' },
      );
      expect(missingApp.status).toBe(404);
    });

    test('8. RLAC Fail-Closed (IDENTITY_REQUIRED) & Property Filtering', async () => {
      const domain = await createDuckDbDomain('rlac');
      const rlacVer = await buildAndPublishV5(domain.id, { withRlac: true });
      expect(rlacVer.mdlManifest).toContain('rlac_customers');
      const serverId = await findDataDomainServerId(domain.id);

      const agent = await apiOk<{ id: string }>(
        'POST',
        '/api/agents',
        adminCookie,
        { slug: `e2e-dd-rlac-${uid()}`.toLowerCase(), name: `E2E RLAC Agent ${uid()}`, serverIds: [serverId] },
        201,
      );
      const token = randomBytes(24).toString('hex');
      const { runId } = await fixture('data-domains', 'createActiveRunForMcp', {
        agentId: agent.id,
        serverId,
        businessId: 'bootstrap-admin',
        token,
      });

      const mcp = new McpHttpClient(`${stack!.apiUrl}/mcp/${serverId}`, runId, token);
      await mcp.initialize();

      const denied = parseMcpError(
        await mcp.callTool('run_sql', { sql: 'SELECT id, name, region FROM customers ORDER BY id' }),
      );
      expect(denied.code).toBe('IDENTITY_REQUIRED');

      const badBiz = await apiReq<{ code?: string }>(
        'PUT',
        `/api/data-domains/${domain.id}/identities/nonexistent-biz-${uid()}`,
        adminCookie,
        { properties: { region: "'APAC'" } },
      );
      expect(badBiz.status).toBe(400);
      expect(badBiz.json?.code).toBe('INVALID_INPUT');

      await apiOk(
        'PUT',
        `/api/data-domains/${domain.id}/identities/bootstrap-admin`,
        adminCookie,
        { properties: { region: "'APAC'" } },
        200,
      );

      const filtered = parseMcpJson<{ columns: string[]; rows: unknown[][]; rowCount: number }>(
        await mcp.callTool('run_sql', { sql: 'SELECT id, name, region FROM customers ORDER BY id' }),
      );
      expect(filtered.rowCount).toBe(1);
      expect(filtered.rows).toEqual([[1, 'Alice', 'APAC']]);

      const filteredView = parseMcpJson<{ columns: string[]; rows: unknown[][]; rowCount: number }>(
        await mcp.callTool('run_sql', { sql: 'SELECT id, name, region FROM rlac_customers ORDER BY id' }),
      );
      expect(filteredView.rowCount).toBe(1);
      expect(filteredView.rows).toEqual([[1, 'Alice', 'APAC']]);

      const adminPreviewAs = await apiOk<{ ok: boolean; rows?: unknown[][]; rowCount?: number }>(
        'POST',
        `/api/data-domains/${domain.id}/versions/${rlacVer.id}/preview-query`,
        adminCookie,
        { sql: 'SELECT id, name, region FROM customers ORDER BY id', businessId: 'bootstrap-admin', maxRows: 10 },
        200,
      );
      expect(adminPreviewAs.ok).toBe(true);
      expect(adminPreviewAs.rowCount).toBe(1);
      expect(adminPreviewAs.rows).toEqual([[1, 'Alice', 'APAC']]);

      const matrix = await apiOk<RoleMatrix>('GET', '/api/roles', adminCookie, undefined, 200);
      const userRole = matrix.roles.find((r) => r.systemKey === 'user');
      if (!userRole) throw new Error('Missing built-in user role');

      const buildOnlyRoleName = `E2E DD BuildOnly ${uid()}`;
      const updatedMatrix = await apiOk<RoleMatrix>(
        'PUT',
        '/api/roles',
        adminCookie,
        {
          expectedRevision: matrix.revision,
          roles: [
            ...matrix.roles.map(({ id, name, grants }) => ({ id, name, grants })),
            {
              name: buildOnlyRoleName,
              grants: [
                ...userRole.grants,
                { permissionId: 'data_domains.read', scope: 'authorized_resources' },
                { permissionId: 'data_domains.build', scope: 'authorized_resources' },
              ],
            },
          ],
        },
        200,
      );
      const buildOnlyRole = updatedMatrix.roles.find((r) => r.name === buildOnlyRoleName);
      if (!buildOnlyRole) throw new Error('Build-only role not created');

      const bTag = uid();
      const bBizId = `e2e-dd-builder-${bTag}`;
      const bUser = `e2e_dd_builder_${bTag}`;
      const bPass = `E2e-dd-b-${bTag}-pass`;
      await apiOk(
        'POST',
        '/api/accounts',
        adminCookie,
        {
          businessId: bBizId,
          username: bUser,
          password: bPass,
          name: `E2E DD Builder ${bTag}`,
          roleIds: [buildOnlyRole.id],
        },
        201,
      );
      await apiOk(
        'PUT',
        '/api/governance/resource-grants',
        adminCookie,
        { resourceKind: 'data_domain', resourceId: domain.id, businessId: bBizId, canUse: true, canManage: true },
        200,
      );
      const builderCookie = await loginAs(bUser, bPass);

      const previewOwnOk = await apiOk<{ ok: boolean; rowCount?: number }>(
        'POST',
        `/api/data-domains/${domain.id}/versions/${rlacVer.id}/preview-query`,
        builderCookie,
        { sql: 'SELECT id, amount FROM orders ORDER BY id', maxRows: 10 },
        200,
      );
      expect(previewOwnOk.ok).toBe(true);
      expect(previewOwnOk.rowCount).toBe(3);

      const previewImpersonateForbidden = await apiReq<{ code?: string }>(
        'POST',
        `/api/data-domains/${domain.id}/versions/${rlacVer.id}/preview-query`,
        builderCookie,
        { sql: 'SELECT id, name, region FROM customers ORDER BY id', businessId: 'bootstrap-admin', maxRows: 10 },
      );
      expect(previewImpersonateForbidden.status).toBe(403);
      expect(previewImpersonateForbidden.json?.code).toBe('FORBIDDEN');
    });

    test('9. Enrich Atomic queued State & Active-Delete Guard', async () => {
      const domain = await createDuckDbDomain('enrich');
      const readyVer = await buildAndPublishV5(domain.id);

      await fixture('data-domains', 'pauseEnrichQueue');
      let proposalId: string | undefined;
      try {
        const proposal = await apiOk<{ id: string; status: string }>(
          'POST',
          `/api/data-domains/${domain.id}/enrich`,
          adminCookie,
          { sourceVersionId: readyVer.id, instruction: 'Add currency and net revenue descriptions' },
          202,
        );
        proposalId = proposal.id;
        expect(proposal.status).toBe('queued');

        const delQueued = await apiReq<{ code?: string }>('DELETE', `/api/data-domains/${domain.id}`, adminCookie);
        expect(delQueued.status).toBe(409);
        expect(delQueued.json?.code).toBe('CONFLICT');

        const [claim1, claim2] = await fixture('data-domains', 'claimEnrichmentConcurrently', proposal.id);
        const claimed = [claim1, claim2].filter((c) => c !== null);
        expect(claimed).toHaveLength(1);
        expect(claimed[0]?.status).toBe('generating');

        const delGenerating = await apiReq<{ code?: string }>('DELETE', `/api/data-domains/${domain.id}`, adminCookie);
        expect(delGenerating.status).toBe(409);
        expect(delGenerating.json?.code).toBe('CONFLICT');

        await fixture('data-domains', 'failEnrichmentProposal', proposal.id, 'cancelled by e2e test');
        await fixture('data-domains', 'resumeEnrichQueue', proposal.id);
        proposalId = undefined;

        const delOk = await apiReq('DELETE', `/api/data-domains/${domain.id}`, adminCookie);
        expect(delOk.status).toBe(204);
      } finally {
        await fixture('data-domains', 'resumeEnrichQueue', proposalId).catch(() => undefined);
      }
    });

    test('10. Authorization Split & Agent Package Portability', async () => {
      const domain = await createDuckDbDomain('portable');
      const serverId = await findDataDomainServerId(domain.id);

      const matrix = await apiOk<RoleMatrix>('GET', '/api/roles', adminCookie, undefined, 200);
      const userRole = matrix.roles.find((r) => r.systemKey === 'user');
      if (!userRole) throw new Error('Missing built-in user role');

      const customRoleName = `E2E DD Portable ${uid()}`;
      const extraGrants = [
        ['data_domains.read', 'authorized_resources'],
        ['agents.create', 'own_data'],
        ['agents.read', 'owned_agents'],
        ['agents.config.read', 'owned_agents'],
        ['agents.config.update', 'owned_agents'],
        ['agents.bindings.manage', 'owned_agents'],
        ['agents.files.read', 'owned_agents'],
        ['agents.rules.read', 'owned_agents'],
        ['agents.styles.read', 'owned_agents'],
        ['agents.workflows.read', 'owned_agents'],
        ['agents.memory.read', 'owned_agents'],
        ['agents.export', 'owned_agents'],
        ['agents.import', 'owned_agents'],
        ['agents.delete', 'owned_agents'],
      ].map(([permissionId, scope]) => ({ permissionId: permissionId!, scope: scope! }));

      const updatedMatrix = await apiOk<RoleMatrix>(
        'PUT',
        '/api/roles',
        adminCookie,
        {
          expectedRevision: matrix.revision,
          roles: [
            ...matrix.roles.map(({ id, name, grants }) => ({ id, name, grants })),
            { name: customRoleName, grants: [...userRole.grants, ...extraGrants] },
          ],
        },
        200,
      );
      const customRole = updatedMatrix.roles.find((r) => r.name === customRoleName);
      if (!customRole) throw new Error('Custom role not created');

      const userTag = uid();
      const userBizId = `e2e-dd-user-${userTag}`;
      const username = `e2e_dd_user_${userTag}`;
      const password = `E2e-dd-${userTag}-pass`;
      await apiOk(
        'POST',
        '/api/accounts',
        adminCookie,
        { businessId: userBizId, username, password, name: `E2E DD User ${userTag}`, roleIds: [customRole.id] },
        201,
      );

      await apiOk(
        'PUT',
        '/api/governance/resource-grants',
        adminCookie,
        { resourceKind: 'data_domain', resourceId: domain.id, businessId: userBizId, canUse: true, canManage: false },
        200,
      );

      const userCookie = await loginAs(username, password);
      const srvForbidden = await apiReq('GET', '/api/servers', userCookie);
      expect(srvForbidden.status).toBe(403);

      const options = await apiOk<{ servers: Array<{ id: string; name: string; kind: string }> }>(
        'GET',
        '/api/agents/options',
        userCookie,
        undefined,
        200,
      );
      expect(
        options.servers.some((s) => s.id === serverId && s.kind === 'data_domain' && s.name === `dd-${domain.slug}`),
      ).toBe(true);

      const agent = await apiOk<{ id: string; slug: string; serverIds: string[] }>(
        'POST',
        '/api/agents',
        userCookie,
        {
          slug: `e2e-dd-portable-${userTag}`.toLowerCase(),
          name: `E2E Portable Agent ${userTag}`,
          serverIds: [serverId],
        },
        201,
      );
      expect(agent.serverIds).toContain(serverId);

      const expRes = await fetch(`${stack!.apiUrl}/api/agents/${agent.id}/export`, {
        headers: { cookie: userCookie },
      });
      expect(expRes.status).toBe(200);
      const zipBytes = Buffer.from(await expRes.arrayBuffer());
      const entries = readZipTextEntries(zipBytes);
      const sidecarText = entries.get('agentport.json');
      expect(sidecarText).toBeTruthy();

      const sidecar = JSON.parse(sidecarText!) as {
        servers: Array<{ name: string; kind: string; dataDomainSlug?: string; url?: string }>;
      };
      const exportedDd = sidecar.servers.find((s) => s.name === `dd-${domain.slug}`);
      expect(exportedDd).toEqual({
        name: `dd-${domain.slug}`,
        description: '',
        secretKeys: [],
        kind: 'data_domain',
        dataDomainSlug: domain.slug,
      });
      expect(exportedDd?.url).toBeUndefined();

      const impSlug = `e2e-dd-imported-${userTag}`.toLowerCase();
      const impRes = await apiReq<{
        agent: { id: string; slug: string; serverIds: string[] };
        createdServers: string[];
        reusedServers: string[];
      }>(
        'POST',
        `/api/agents/import?slug=${encodeURIComponent(impSlug)}&name=${encodeURIComponent(`E2E Imported ${userTag}`)}`,
        userCookie,
        undefined,
        { rawBody: zipBytes, contentType: 'application/zip' },
      );
      expect(impRes.status).toBe(201);
      expect(impRes.json?.createdServers).toEqual([]);
      expect(impRes.json?.reusedServers).toContain(`dd-${domain.slug}`);
      expect(impRes.json?.agent.serverIds).toEqual([serverId]);
    });
  },
);
