import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

import * as Sdk from '../packages/sdk/src/index.js';
import * as B from './support/browser-api.js';

const REPO = Bun.fileURLToPath(new URL('../', import.meta.url));
const CLI = Bun.fileURLToPath(new URL('../packages/cli/src/index.ts', import.meta.url));
const INT = '/api/integrations';
const V1_PATHS =
  '/v1/agents /v1/events/stream /v1/runs /v1/runs/{id} /v1/runs/{id}/cancel /v1/runs/{id}/instructions /v1/runs/{id}/events /v1/runs/{id}/outputs/download /webhooks/inbound/{id}';
const WH_EVENTS = 'run.completed run.failed run.cancelled run.timeout approval.requested budget.alert webhook.test';
type Tok = { id: string; token: string; previousTokenExpiresAt: string | null };
type Wh = { id: string; secret: string; previousSecretExpiresAt: string | null };

function resolveUrls(appBaseUrl: string | undefined) {
  const base = process.env.E2E_APP_URL ?? appBaseUrl;
  if (!base) throw new Error('缺少 E2E_APP_URL 或 app.baseUrl');
  const devApi = base.includes(':5173') ? (process.env.VITE_API_TARGET ?? 'http://localhost:3000') : base;
  const mcpBaseUrl = (process.env.E2E_APP_URL ? base : devApi).replace(/\/+$/, '');
  return { baseUrl: base.replace(/\/+$/, ''), mcpBaseUrl };
}

function trackedSdk(baseUrl: string, apiKey: string) {
  const rs: Array<{ status: number; headers: Headers }> = [];
  const fn = async (i: string | URL | Request, init?: RequestInit) => {
    const r = await fetch(i, init);
    rs.push({ status: r.status, headers: new Headers(r.headers) });
    return r;
  };
  const tf: typeof fetch = Object.assign(fn, { preconnect: fetch.preconnect });
  return { client: new Sdk.AgentportClient({ baseUrl, apiKey, fetch: tf, maxRetries: 0 }), last: () => rs.at(-1) };
}

async function expectErr(fn: () => Promise<unknown>): Promise<Sdk.AgentportError> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof Sdk.AgentportError) return err;
    expect(err instanceof Sdk.AgentportError).toBe(true);
  }
  throw new Error('预期抛出 AgentportError，但请求成功');
}

async function listIds(client: Sdk.AgentportClient) {
  const first = await client.agents.list({ limit: 100 });
  if (first.nextCursor === null) return first.items.map((a) => a.id);
  const ids: string[] = [];
  for await (const a of client.agents.listAutoPaging({ limit: 100 })) ids.push(a.id);
  return ids;
}

test('public OpenAPI v1 contract, docs UI, and unauthenticated Problem+JSON', async ({ app }) => {
  const { baseUrl } = resolveUrls(app.baseUrl);
  const specRes = await fetch(`${baseUrl}/api/v1/openapi.json`);
  expect(specRes.status).toBe(200);
  expect(specRes.headers.get('x-request-id') ?? '').toMatch(/^req_/);
  type Spec = { openapi?: unknown; paths?: Record<string, unknown>; webhooks?: Record<string, unknown> };
  const spec = (await specRes.json()) as Spec;
  expect(typeof spec.openapi === 'string' && spec.openapi.startsWith('3.1.')).toBe(true);
  const pathKeys = Object.keys(spec.paths ?? {});
  for (const p of V1_PATHS.split(' ')) expect(pathKeys).toContain(p);
  for (const p of pathKeys) expect(p.startsWith('/v1/') || p.startsWith('/webhooks/inbound/')).toBe(true);
  for (const e of WH_EVENTS.split(' ')) expect(Object.keys(spec.webhooks ?? {})).toContain(e);
  const docsRes = await fetch(`${baseUrl}/api/v1/docs`);
  expect(docsRes.status).toBe(200);
  expect(docsRes.headers.get('content-type') ?? '').toContain('text/html');
  expect(await docsRes.text()).toContain('/api/v1/openapi.json');
  const unauthBody = JSON.stringify({ agentId: 'agt_01h2xcejqtf2nbrexx3vqjhp41', message: 'unauth' });
  const unauthInit = { method: 'POST', headers: { 'content-type': 'application/json' }, body: unauthBody };
  const unauth = await fetch(`${baseUrl}/api/v1/runs`, unauthInit);
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get('content-type') ?? '').toContain('application/problem+json');
  const prob = (await unauth.json()) as { status?: unknown; code?: unknown; docUrl?: unknown; requestId?: unknown };
  expect(prob).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
  expect(typeof prob.docUrl === 'string' && prob.docUrl.startsWith('/api/v1/docs#error-')).toBe(true);
  expect(typeof prob.requestId === 'string' && prob.requestId.startsWith('req_')).toBe(true);
});

const FULL_NAME = 'restricted API token, dual-key rotation, v1 run lifecycle, webhooks, /mcp, and CLI';
test(FULL_NAME, { session: 'admin', timeout: 180_000 }, async ({ app, browser }) => {
  const [{ baseUrl, mcpBaseUrl }, api, s] = [resolveUrls(app.baseUrl), B.browserApi(browser), B.uid().toLowerCase()];
  await app.open('/');
  const ids = { ag: [] as string[], tok: [] as string[], wh: [] as string[], run: [] as string[] };
  const errors: unknown[] = [];
  const newAg = async (tag: string, label: string) => {
    const a = await B.mkAgent(api, `e2e-int-${tag}-${s}`, `E2E 集成专家 ${label} ${s}`);
    ids.ag.push(a.id);
    return a;
  };
  const mkTok = async (body: Record<string, unknown>) => {
    const t = await api.post<Tok>(`${INT}/tokens`, body, 201);
    ids.tok.push(t.id);
    return t;
  };
  type SdkT = ReturnType<typeof trackedSdk>;
  type RunReq = { agentId: string; message: string; metadata?: Record<string, string> };
  const createReplay = async (sdk: SdkT, req: RunReq, key: string) => {
    const r1 = await sdk.client.runs.create(req, { idempotencyKey: key });
    ids.run.push(r1.data.runId);
    expect(sdk.last()?.status).toBe(202);
    expect(sdk.last()?.headers.get('idempotency-key')).toBe(key);
    expect(sdk.last()?.headers.get('idempotency-replayed')).toBeNull();
    const r2 = await sdk.client.runs.create(req, { idempotencyKey: key });
    expect(sdk.last()?.status).toBe(202);
    expect(sdk.last()?.headers.get('idempotency-replayed')).toBe('true');
    expect(r2).toMatchObject({ replayed: true, data: { runId: r1.data.runId } });
    return r1;
  };
  try {
    const [agentA, agentB] = [await newAg('a', 'A'), await newAg('b', 'B')];
    const onlyA = (xs: string[]) => (expect(xs).toContain(agentA.id), expect(xs).not.toContain(agentB.id));
    const scopes = ['agents.read', 'runs.create', 'runs.read', 'runs.cancel'];
    // maxConcurrentRuns=1: same-key replay returns 202 + Idempotency-Replayed: true; new key returns 429 RATE_LIMITED
    const cTok = await mkTok({ name: `E2E 并发限制 ${s}`, scopes, allowedAgentIds: [agentA.id], maxConcurrentRuns: 1 });
    const cSdk = trackedSdk(baseUrl, cTok.token);
    const cRun = await createReplay(cSdk, { agentId: agentA.id, message: `并发上限回归测试 ${s}` }, `e2e-conc-${s}-1`);
    const cReq2 = { agentId: agentA.id, message: `超并发新请求 ${s}` };
    const cOver = () => cSdk.client.runs.create(cReq2, { idempotencyKey: `e2e-conc-${s}-2` });
    expect(await expectErr(cOver)).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
    await cSdk.client.runs.cancel(cRun.data.runId);
    const t1Scopes = [...scopes, 'mcp.invoke'];
    const t1B = { name: `E2E 受限令牌 ${s}`, scopes: t1Scopes, allowedAgentIds: [agentA.id], maxConcurrentRuns: 2 };
    const tok1 = await mkTok(t1B);
    expect(tok1.token.startsWith('atk_')).toBe(true);
    const sdk1 = trackedSdk(baseUrl, tok1.token);
    onlyA(await listIds(sdk1.client));
    const banB = () => sdk1.client.runs.create({ agentId: agentB.id, message: '禁止访问 B' });
    expect(await expectErr(banB)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    const [idemKey, runPrompt] = [`e2e-idem-${s}`, `v1 集成测试指令 ${s}`];
    const runReq = { agentId: agentA.id, message: runPrompt, metadata: { ticket: 'T-100' } };
    const created = await createReplay(sdk1, runReq, idemKey);
    expect(created).toMatchObject({ idempotencyKey: idemKey, replayed: false });
    expect(created.requestId ?? '').toMatch(/^req_/);
    expect(created.data.runId).toMatch(/^run_/);
    expect(created.data.metadata).toEqual({ ticket: 'T-100' });
    const badReq = { ...runReq, message: `变更参数触发幂等冲突 ${s}` };
    const conf = () => sdk1.client.runs.create(badReq, { idempotencyKey: idemKey });
    expect(await expectErr(conf)).toMatchObject({ status: 422, code: 'IDEMPOTENCY_KEY_CONFLICT', retryable: false });
    const listed = await sdk1.client.runs.list({ agentId: agentA.id, limit: 20 });
    expect(listed.items.some((r) => r.id === created.data.runId)).toBe(true);
    const det = await sdk1.client.runs.get(created.data.runId, { expand: ['messages'] });
    expect(det.metadata).toEqual({ ticket: 'T-100' });
    const ms = det.messages;
    expect(Array.isArray(ms) && ms.some((m) => m.role === 'user' && m.text?.includes(runPrompt))).toBe(true);
    const instr = await sdk1.client.runs.addInstruction(created.data.runId, '补充说明');
    expect(sdk1.last()?.status === 201 && instr.data.runId === created.data.runId).toBe(true);
    expect(instr.data.id).toMatch(/^rin_/);
    expect(instr.replayed).toBe(false);
    expect(instr.idempotencyKey.length).toBeGreaterThan(0);
    expect(instr.requestId ?? '').toMatch(/^req_/);
    const rot = await api.post<Tok>(`${INT}/tokens/${tok1.id}/rotate`, { gracePeriodHours: 24 }, 200);
    expect(rot.token.startsWith('atk_') && rot.token !== tok1.token && rot.previousTokenExpiresAt !== null).toBe(true);
    expect(await listIds(sdk1.client)).toContain(agentA.id);
    const sdk2 = trackedSdk(baseUrl, rot.token);
    onlyA(await listIds(sdk2.client));
    const can = await sdk2.client.runs.cancel(created.data.runId);
    expect(can).toMatchObject({ id: created.data.runId, cancelled: true });
    expect(['cancelled', 'running']).toContain(can.status);
    // Webhook dual-key rotation + inbound signature + outbound test
    const inBody = { name: `E2E 入站 ${s}`, direction: 'inbound', agentId: agentA.id };
    const inWh = await api.post<Wh>(`${INT}/webhooks`, inBody, 201);
    ids.wh.push(inWh.id);
    expect(inWh.secret.startsWith('whsec_')).toBe(true);
    const postIn = (body: string, sig: string) => {
      const headers = { 'content-type': 'application/json', [Sdk.WEBHOOK_SIGNATURE_HEADER]: sig };
      return fetch(`${baseUrl}/api/webhooks/inbound/${inWh.id}`, { method: 'POST', headers, body });
    };
    const [evt1, ts1] = [`evt-in-${s}-1`, Math.floor(Date.now() / 1000)];
    const p1 = { eventId: evt1, message: `Webhook 入站触发 ${s}`, metadata: { source: 'inbound-e2e' } };
    const body1 = JSON.stringify(p1);
    const sig1 = await Sdk.signWebhookPayload([inWh.secret], ts1, body1);
    const wh1 = await postIn(body1, sig1);
    expect(wh1.status === 202 && wh1.headers.get('idempotency-key') === evt1).toBe(true);
    const wh1J = (await wh1.json()) as { runId: string; metadata: Record<string, string> };
    ids.run.push(wh1J.runId);
    expect(wh1J.runId).toMatch(/^run_/);
    expect(wh1J.metadata).toEqual({ source: 'inbound-e2e' });
    const whRep = await postIn(body1, sig1);
    expect(whRep.status === 202 && whRep.headers.get('idempotency-replayed') === 'true').toBe(true);
    expect(((await whRep.json()) as { runId: string }).runId).toBe(wh1J.runId);
    expect((await postIn(body1, `t=${ts1},v1=${'0'.repeat(64)}`)).status).toBe(401);
    const rotWh = await api.post<Wh>(`${INT}/webhooks/${inWh.id}/rotate-secret`, { gracePeriodHours: 24 }, 200);
    expect(rotWh.secret.startsWith('whsec_') && rotWh.secret !== inWh.secret).toBe(true);
    const ts2 = Math.floor(Date.now() / 1000);
    const wPairs = [
      [inWh.secret, 2, `旧密钥宽限期触发 ${s}`],
      [rotWh.secret, 3, `新密钥触发 ${s}`],
    ] as const;
    for (const [sec, n, msg] of wPairs) {
      const b = JSON.stringify({ eventId: `evt-in-${s}-${n}`, message: msg });
      const r = await postIn(b, await Sdk.signWebhookPayload([sec], ts2, b));
      expect(r.status).toBe(202);
      ids.run.push(((await r.json()) as { runId: string }).runId);
    }
    const outUrl = 'https://1.1.1.1/agentport-e2e-webhook';
    const outEvs = ['run.completed', 'webhook.test'];
    const outWh = await api.post<Wh>(
      `${INT}/webhooks`,
      { name: `E2E 出站 ${s}`, direction: 'outbound', url: outUrl, events: outEvs },
      201,
    );
    ids.wh.push(outWh.id);
    type TDel = { endpointId: string; eventId: string; eventType: string };
    const tDel = await api.post<TDel>(`${INT}/webhooks/${outWh.id}/test`, undefined, 200);
    expect(tDel).toMatchObject({ endpointId: outWh.id, eventType: 'webhook.test' });
    expect(tDel.eventId).toMatch(/^evt_/);
    // /mcp auth & scope enforcement + event stream guard
    const mcp = B.mcpClient(`${mcpBaseUrl}/mcp`, rot.token, {}, '2025-11-25');
    expect((await mcp.initialize('agentport-e2e', false)).serverInfo?.name).toBe('agentport');
    const tools = (await mcp.rpc<{ tools?: Array<{ name: string }> }>('tools/list')).tools?.map((t) => t.name) ?? [];
    expect(tools).toContain(`run_${agentA.slug}`);
    expect(tools).not.toContain(`run_${agentB.slug}`);
    const noMcp = await mkTok({ name: `E2E 无 MCP 权限 ${s}`, scopes: ['agents.read'], allowedAgentIds: [agentA.id] });
    const deniedMcp = await B.mcpClient(`${mcpBaseUrl}/mcp`, noMcp.token).rpcRaw('tools/list', undefined, false);
    expect([401, 403]).toContain(deniedMcp.status);
    const sHeaders = { authorization: `Bearer ${noMcp.token}`, accept: 'text/event-stream' };
    const sInit = { headers: sHeaders, signal: AbortSignal.timeout(5_000) };
    const sRes = await fetch(`${baseUrl}/api/v1/events/stream`, sInit);
    if (sRes.status !== 403) await sRes.body?.cancel().catch(() => undefined);
    expect(sRes.status).toBe(403);
    expect(((await sRes.json()) as { code?: unknown }).code).toBe('FORBIDDEN');
    // @agentport/cli real integration
    const cliEnv = { ...process.env, AGENTPORT_CONFIG_PATH: '/tmp/agentport-e2e-cli-nonexistent.json' };
    const cliArgs = [CLI, 'agents', 'list', '--url', baseUrl, '--token', rot.token, '--json'];
    const proc = Bun.spawn(['bun', ...cliArgs], { cwd: REPO, env: cliEnv, stdout: 'pipe', stderr: 'pipe' });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, 30_000);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).finally(() => clearTimeout(timer));
    if (timedOut) throw new Error(`CLI timed out after 30s\n${stderr}`);
    if (exitCode !== 0) throw new Error(`CLI failed (${exitCode})\n${stderr}`);
    onlyA((JSON.parse(stdout) as { items: Sdk.ExternalAgent[] }).items.map((a) => a.id));
  } catch (err) {
    errors.push(err);
  } finally {
    const cl: B.CleanItem[] = [
      ...ids.run.map((id): B.CleanItem => ['POST', `/api/chat/${id}/cancel`, `run ${id}`, [200, 202, 404, 409]]),
      ...ids.wh.map((id): B.CleanItem => ['DELETE', `${INT}/webhooks/${id}`, `webhook ${id}`, [204, 404]]),
      ...ids.tok.map((id): B.CleanItem => ['DELETE', `${INT}/tokens/${id}`, `token ${id}`, [204, 404]]),
      ...ids.ag.map((id): B.CleanItem => ['DELETE', `/api/agents/${id}`, `agent ${id}`, [204, 404]]),
    ];
    await B.cleanAll(api, cl, errors);
  }
  B.throwCollected(errors, 'integrations-v1 E2E 失败或清理异常');
});
