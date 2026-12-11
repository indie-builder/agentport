import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

import {
  AgentportClient,
  AgentportError,
  type ExternalAgent,
  parseSseStream,
  signWebhookPayload,
  WEBHOOK_SIGNATURE_HEADER,
} from '../packages/sdk/src/index.js';
import { apiOk, browserFetch, uid } from './support/browser-api.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI_DIST_PATH = fileURLToPath(new URL('../packages/cli/dist/index.js', import.meta.url));

const EXPECTED_OPENAPI_V1_PATHS = [
  '/v1/agents',
  '/v1/runs',
  '/v1/runs/{id}',
  '/v1/runs/{id}/cancel',
  '/v1/runs/{id}/instructions',
  '/v1/runs/{id}/events',
  '/v1/runs/{id}/outputs/download',
  '/webhooks/inbound/{id}',
] as const;

const EXPECTED_WEBHOOK_EVENTS = [
  'run.completed',
  'run.failed',
  'run.cancelled',
  'run.timeout',
  'approval.requested',
  'budget.alert',
  'webhook.test',
] as const;

type CreatedAgent = { id: string; slug: string; name: string };
type TokenResponse = {
  id: string;
  token: string;
  previousTokenExpiresAt: string | null;
};
type WebhookResponse = {
  id: string;
  secret: string;
  previousSecretExpiresAt: string | null;
};
type TestDeliveryResponse = {
  id: string;
  endpointId: string;
  eventId: string;
  eventType: string;
  status: string;
};
type OpenApiSpec = {
  openapi?: unknown;
  paths?: Record<string, unknown>;
  webhooks?: Record<string, unknown>;
};

function resolveUrls(appBaseUrl: string | undefined): { baseUrl: string; mcpBaseUrl: string } {
  const baseUrl = process.env.E2E_APP_URL ?? appBaseUrl;
  if (!baseUrl) throw new Error('缺少 E2E_APP_URL 或 app.baseUrl');
  const mcpBaseUrl = process.env.E2E_APP_URL
    ? baseUrl
    : baseUrl.includes(':5173')
      ? (process.env.VITE_API_TARGET ?? 'http://localhost:3000')
      : baseUrl;
  return { baseUrl: baseUrl.replace(/\/+$/, ''), mcpBaseUrl: mcpBaseUrl.replace(/\/+$/, '') };
}

function createTrackedClient(baseUrl: string, apiKey: string) {
  const responses: Array<{ method: string; pathname: string; status: number; headers: Headers }> = [];
  const trackedFetch: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const res = await fetch(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      responses.push({
        method: init?.method ?? 'GET',
        pathname: new URL(url).pathname,
        status: res.status,
        headers: new Headers(res.headers),
      });
      return res;
    },
    { preconnect: fetch.preconnect },
  );
  const client = new AgentportClient({
    baseUrl,
    apiKey,
    fetch: trackedFetch,
    maxRetries: 0,
  });
  return {
    client,
    lastResponse: () => responses.at(-1),
  };
}

async function expectAgentportError(fn: () => Promise<unknown>): Promise<AgentportError> {
  try {
    await fn();
  } catch (err) {
    expect(err instanceof AgentportError).toBe(true);
    if (err instanceof AgentportError) return err;
  }
  throw new Error('预期抛出 AgentportError，但请求成功');
}

async function collectAgents(client: AgentportClient): Promise<ExternalAgent[]> {
  const firstPage = await client.agents.list({ limit: 100 });
  if (firstPage.nextCursor === null) return firstPage.items;
  const all: ExternalAgent[] = [];
  for await (const agent of client.agents.listAutoPaging({ limit: 100 })) {
    all.push(agent);
  }
  return all;
}

async function callMcpJsonRpc(
  mcpUrl: string,
  token: string,
  payload: Record<string, unknown>,
  protocolVersion?: string,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(protocolVersion !== undefined ? { 'mcp-protocol-version': protocolVersion } : {}),
    },
    body: JSON.stringify(payload),
  });
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream') && res.body) {
    for await (const ev of parseSseStream(res.body)) {
      if (ev.data) return { status: res.status, body: JSON.parse(ev.data) as unknown };
    }
    return { status: res.status, body: null };
  }
  const text = await res.text();
  if (!text) return { status: res.status, body: null };
  return {
    status: res.status,
    body: contentType.includes('json') || text.trimStart().startsWith('{') ? (JSON.parse(text) as unknown) : text,
  };
}

test('public OpenAPI v1 contract, docs UI, and unauthenticated Problem+JSON', async ({ app }) => {
  const { baseUrl } = resolveUrls(app.baseUrl);

  const specRes = await fetch(`${baseUrl}/api/v1/openapi.json`);
  expect(specRes.status).toBe(200);
  expect(specRes.headers.get('x-request-id') ?? '').toMatch(/^req_/);
  const spec = (await specRes.json()) as OpenApiSpec;
  expect(typeof spec.openapi === 'string' && spec.openapi.startsWith('3.1.')).toBe(true);

  const pathKeys = Object.keys(spec.paths ?? {});
  for (const expectedPath of EXPECTED_OPENAPI_V1_PATHS) {
    expect(pathKeys).toContain(expectedPath);
  }
  for (const pathKey of pathKeys) {
    expect(pathKey.startsWith('/v1/') || pathKey.startsWith('/webhooks/inbound/')).toBe(true);
  }

  const webhookKeys = Object.keys(spec.webhooks ?? {});
  for (const expectedEvent of EXPECTED_WEBHOOK_EVENTS) {
    expect(webhookKeys).toContain(expectedEvent);
  }

  const docsRes = await fetch(`${baseUrl}/api/v1/docs`);
  expect(docsRes.status).toBe(200);
  expect(docsRes.headers.get('content-type') ?? '').toContain('text/html');
  expect(await docsRes.text()).toContain('/api/v1/openapi.json');

  const unauthRes = await fetch(`${baseUrl}/api/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: 'agt_01h2xcejqtf2nbrexx3vqjhp41', message: 'unauth' }),
  });
  expect(unauthRes.status).toBe(401);
  expect(unauthRes.headers.get('content-type') ?? '').toContain('application/problem+json');
  const problem = (await unauthRes.json()) as {
    status?: unknown;
    code?: unknown;
    docUrl?: unknown;
    requestId?: unknown;
  };
  expect(problem.status).toBe(401);
  expect(problem.code).toBe('UNAUTHORIZED');
  expect(typeof problem.docUrl === 'string' && problem.docUrl.startsWith('/api/v1/docs#error-')).toBe(true);
  expect(typeof problem.requestId === 'string' && problem.requestId.startsWith('req_')).toBe(true);
});

test(
  'restricted API token, dual-key rotation, v1 run lifecycle, webhooks, /mcp, and CLI',
  { session: 'admin', timeout: 180_000 },
  async ({ app, browser }) => {
    const { baseUrl, mcpBaseUrl } = resolveUrls(app.baseUrl);
    await app.open('/');
    const suffix = uid().toLowerCase();

    const createdAgentIds: string[] = [];
    const createdTokenIds: string[] = [];
    const createdWebhookIds: string[] = [];
    const activeRunIds: string[] = [];
    const errors: unknown[] = [];

    try {
      const agentA = await apiOk<CreatedAgent>(
        browser,
        'POST',
        '/api/agents',
        { slug: `e2e-int-a-${suffix}`, name: `E2E 集成专家 A ${suffix}` },
        201,
      );
      createdAgentIds.push(agentA.id);

      const agentB = await apiOk<CreatedAgent>(
        browser,
        'POST',
        '/api/agents',
        { slug: `e2e-int-b-${suffix}`, name: `E2E 集成专家 B ${suffix}` },
        201,
      );
      createdAgentIds.push(agentB.id);

      // 回归校验（Blocker #2）：maxConcurrentRuns=1 并发已满时，同 key 同参重放仍返回 202 + Idempotency-Replayed: true，新 key 返回 429 RATE_LIMITED
      const concTok = await apiOk<TokenResponse>(
        browser,
        'POST',
        '/api/integrations/tokens',
        {
          name: `E2E 并发限制 ${suffix}`,
          scopes: ['agents.read', 'runs.create', 'runs.read', 'runs.cancel'],
          allowedAgentIds: [agentA.id],
          maxConcurrentRuns: 1,
        },
        201,
      );
      createdTokenIds.push(concTok.id);

      const concSdk = createTrackedClient(baseUrl, concTok.token);
      const concIdemKey = `e2e-conc-${suffix}-1`;
      const concPrompt = `并发上限回归测试 ${suffix}`;
      const concRun = await concSdk.client.runs.create(
        { agentId: agentA.id, message: concPrompt },
        { idempotencyKey: concIdemKey },
      );
      activeRunIds.push(concRun.data.runId);
      expect(concSdk.lastResponse()?.status).toBe(202);

      const concReplay = await concSdk.client.runs.create(
        { agentId: agentA.id, message: concPrompt },
        { idempotencyKey: concIdemKey },
      );
      const concReplayHttp = concSdk.lastResponse();
      expect(concReplayHttp?.status).toBe(202);
      expect(concReplayHttp?.headers.get('idempotency-replayed')).toBe('true');
      expect(concReplay.replayed).toBe(true);
      expect(concReplay.data.runId).toBe(concRun.data.runId);

      const concLimitErr = await expectAgentportError(() =>
        concSdk.client.runs.create(
          { agentId: agentA.id, message: `超并发新请求 ${suffix}` },
          { idempotencyKey: `e2e-conc-${suffix}-2` },
        ),
      );
      expect(concLimitErr.status).toBe(429);
      expect(concLimitErr.code).toBe('RATE_LIMITED');

      await concSdk.client.runs.cancel(concRun.data.runId);

      const tok1 = await apiOk<TokenResponse>(
        browser,
        'POST',
        '/api/integrations/tokens',
        {
          name: `E2E 受限令牌 ${suffix}`,
          scopes: ['agents.read', 'runs.create', 'runs.read', 'runs.cancel', 'mcp.invoke'],
          allowedAgentIds: [agentA.id],
          maxConcurrentRuns: 2,
        },
        201,
      );
      createdTokenIds.push(tok1.id);
      expect(tok1.token.startsWith('atk_')).toBe(true);

      const sdk1 = createTrackedClient(baseUrl, tok1.token);

      const visibleAgents = await collectAgents(sdk1.client);
      expect(visibleAgents.some((a) => a.id === agentA.id)).toBe(true);
      expect(visibleAgents.some((a) => a.id === agentB.id)).toBe(false);

      const forbiddenErr = await expectAgentportError(() =>
        sdk1.client.runs.create({ agentId: agentB.id, message: '禁止访问 B' }),
      );
      expect(forbiddenErr.status).toBe(403);
      expect(forbiddenErr.code).toBe('FORBIDDEN');

      const idemKey = `e2e-idem-${suffix}`;
      const runPrompt = `v1 集成测试指令 ${suffix}`;
      const created = await sdk1.client.runs.create(
        { agentId: agentA.id, message: runPrompt, metadata: { ticket: 'T-100' } },
        { idempotencyKey: idemKey },
      );
      activeRunIds.push(created.data.runId);
      const createHttp = sdk1.lastResponse();
      expect(createHttp?.status).toBe(202);
      expect(createHttp?.headers.get('idempotency-key')).toBe(idemKey);
      expect(createHttp?.headers.get('idempotency-replayed')).toBeNull();
      expect(created.idempotencyKey).toBe(idemKey);
      expect(created.replayed).toBe(false);
      expect(created.requestId ?? '').toMatch(/^req_/);
      expect(created.data.runId).toMatch(/^run_/);
      expect(created.data.metadata).toEqual({ ticket: 'T-100' });

      const replayed = await sdk1.client.runs.create(
        { agentId: agentA.id, message: runPrompt, metadata: { ticket: 'T-100' } },
        { idempotencyKey: idemKey },
      );
      const replayHttp = sdk1.lastResponse();
      expect(replayHttp?.status).toBe(202);
      expect(replayHttp?.headers.get('idempotency-replayed')).toBe('true');
      expect(replayed.replayed).toBe(true);
      expect(replayed.data.runId).toBe(created.data.runId);

      const conflictErr = await expectAgentportError(() =>
        sdk1.client.runs.create(
          { agentId: agentA.id, message: `变更参数触发幂等冲突 ${suffix}`, metadata: { ticket: 'T-100' } },
          { idempotencyKey: idemKey },
        ),
      );
      expect(conflictErr.status).toBe(422);
      expect(conflictErr.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
      expect(conflictErr.retryable).toBe(false);

      const listedRuns = await sdk1.client.runs.list({ agentId: agentA.id, limit: 20 });
      expect(listedRuns.items.some((r) => r.id === created.data.runId)).toBe(true);

      const runDetail = await sdk1.client.runs.get(created.data.runId, { expand: ['messages'] });
      expect(runDetail.metadata).toEqual({ ticket: 'T-100' });
      expect(Array.isArray(runDetail.messages)).toBe(true);
      expect(runDetail.messages?.some((m) => m.role === 'user' && m.text?.includes(runPrompt))).toBe(true);

      const instr = await sdk1.client.runs.addInstruction(created.data.runId, '补充说明');
      expect(sdk1.lastResponse()?.status).toBe(201);
      expect(instr.runId).toBe(created.data.runId);
      expect(instr.id).toMatch(/^rin_/);

      const rotated = await apiOk<TokenResponse>(
        browser,
        'POST',
        `/api/integrations/tokens/${tok1.id}/rotate`,
        { gracePeriodHours: 24 },
        200,
      );
      expect(rotated.token.startsWith('atk_')).toBe(true);
      expect(rotated.token).not.toBe(tok1.token);
      expect(rotated.previousTokenExpiresAt).not.toBeNull();

      const newToken = rotated.token;
      const oldAgents = await collectAgents(sdk1.client);
      expect(oldAgents.some((a) => a.id === agentA.id)).toBe(true);

      const sdk2 = createTrackedClient(baseUrl, newToken);
      const newAgents = await collectAgents(sdk2.client);
      expect(newAgents.some((a) => a.id === agentA.id)).toBe(true);
      expect(newAgents.some((a) => a.id === agentB.id)).toBe(false);

      const cancelled = await sdk2.client.runs.cancel(created.data.runId);
      expect(cancelled.id).toBe(created.data.runId);
      expect(cancelled.cancelled).toBe(true);
      expect(['cancelled', 'running']).toContain(cancelled.status);

      // 3. Webhook 双密钥轮换 + Agentport-Signature 入站 + 出站测试事件
      const inbound = await apiOk<WebhookResponse>(
        browser,
        'POST',
        '/api/integrations/webhooks',
        { name: `E2E 入站 ${suffix}`, direction: 'inbound', agentId: agentA.id },
        201,
      );
      createdWebhookIds.push(inbound.id);
      const secret1 = inbound.secret;
      expect(secret1.startsWith('whsec_')).toBe(true);

      const inboundUrl = `${baseUrl}/api/webhooks/inbound/${inbound.id}`;
      const evt1 = `evt-in-${suffix}-1`;
      const body1 = JSON.stringify({
        eventId: evt1,
        message: `Webhook 入站触发 ${suffix}`,
        metadata: { source: 'inbound-e2e' },
      });
      const ts1 = Math.floor(Date.now() / 1000);
      const sig1 = await signWebhookPayload([secret1], ts1, body1);

      const whRes1 = await fetch(inboundUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [WEBHOOK_SIGNATURE_HEADER]: sig1 },
        body: body1,
      });
      expect(whRes1.status).toBe(202);
      expect(whRes1.headers.get('idempotency-key')).toBe(evt1);
      const whJson1 = (await whRes1.json()) as { runId: string; metadata: Record<string, string> };
      activeRunIds.push(whJson1.runId);
      expect(whJson1.runId).toMatch(/^run_/);
      expect(whJson1.metadata).toEqual({ source: 'inbound-e2e' });

      const whReplayRes = await fetch(inboundUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [WEBHOOK_SIGNATURE_HEADER]: sig1 },
        body: body1,
      });
      expect(whReplayRes.status).toBe(202);
      expect(whReplayRes.headers.get('idempotency-replayed')).toBe('true');
      const whReplayJson = (await whReplayRes.json()) as { runId: string };
      expect(whReplayJson.runId).toBe(whJson1.runId);

      const badSigRes = await fetch(inboundUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [WEBHOOK_SIGNATURE_HEADER]: `t=${ts1},v1=${'0'.repeat(64)}`,
        },
        body: body1,
      });
      expect(badSigRes.status).toBe(401);

      const rotatedWh = await apiOk<WebhookResponse>(
        browser,
        'POST',
        `/api/integrations/webhooks/${inbound.id}/rotate-secret`,
        { gracePeriodHours: 24 },
        200,
      );
      const secret2 = rotatedWh.secret;
      expect(secret2.startsWith('whsec_')).toBe(true);
      expect(secret2).not.toBe(secret1);

      const ts2 = Math.floor(Date.now() / 1000);
      const body2 = JSON.stringify({ eventId: `evt-in-${suffix}-2`, message: `旧密钥宽限期触发 ${suffix}` });
      const whOldSecretRes = await fetch(inboundUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [WEBHOOK_SIGNATURE_HEADER]: await signWebhookPayload([secret1], ts2, body2),
        },
        body: body2,
      });
      expect(whOldSecretRes.status).toBe(202);
      activeRunIds.push(((await whOldSecretRes.json()) as { runId: string }).runId);

      const body3 = JSON.stringify({ eventId: `evt-in-${suffix}-3`, message: `新密钥触发 ${suffix}` });
      const whNewSecretRes = await fetch(inboundUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [WEBHOOK_SIGNATURE_HEADER]: await signWebhookPayload([secret2], ts2, body3),
        },
        body: body3,
      });
      expect(whNewSecretRes.status).toBe(202);
      activeRunIds.push(((await whNewSecretRes.json()) as { runId: string }).runId);

      const outbound = await apiOk<WebhookResponse>(
        browser,
        'POST',
        '/api/integrations/webhooks',
        {
          name: `E2E 出站 ${suffix}`,
          direction: 'outbound',
          url: 'https://1.1.1.1/agentport-e2e-webhook',
          events: ['run.completed', 'webhook.test'],
        },
        201,
      );
      createdWebhookIds.push(outbound.id);

      const testDelivery = await apiOk<TestDeliveryResponse>(
        browser,
        'POST',
        `/api/integrations/webhooks/${outbound.id}/test`,
        undefined,
        200,
      );
      expect(testDelivery.endpointId).toBe(outbound.id);
      expect(testDelivery.eventType).toBe('webhook.test');
      expect(testDelivery.eventId).toMatch(/^evt_/);

      // 4. 平台 /mcp 支持受限 atk_ 鉴权
      const mcpEndpoint = `${mcpBaseUrl}/mcp`;
      const mcpInit = await callMcpJsonRpc(mcpEndpoint, newToken, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'agentport-e2e', version: '1.0.0' },
        },
      });
      expect(mcpInit.status).toBe(200);
      const initResult = (mcpInit.body as { result?: { protocolVersion?: string; serverInfo?: { name?: string } } })
        .result;
      expect(initResult?.serverInfo?.name).toBe('agentport');

      const mcpList = await callMcpJsonRpc(
        mcpEndpoint,
        newToken,
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        initResult?.protocolVersion,
      );
      expect(mcpList.status).toBe(200);
      const toolNames =
        (mcpList.body as { result?: { tools?: Array<{ name: string }> } }).result?.tools?.map((t) => t.name) ?? [];
      expect(toolNames).toContain(`run_${agentA.slug}`);
      expect(toolNames).not.toContain(`run_${agentB.slug}`);

      const noMcpTok = await apiOk<TokenResponse>(
        browser,
        'POST',
        '/api/integrations/tokens',
        { name: `E2E 无 MCP 权限 ${suffix}`, scopes: ['agents.read'], allowedAgentIds: [agentA.id] },
        201,
      );
      createdTokenIds.push(noMcpTok.id);
      const mcpDenied = await callMcpJsonRpc(mcpEndpoint, noMcpTok.token, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list',
      });
      expect([401, 403]).toContain(mcpDenied.status);

      // 回归校验（Blocker #3）：仅含 agents.read 的 token 连接实时事件流必须返回 403 FORBIDDEN
      const streamDeniedRes = await fetch(`${baseUrl}/api/integrations/events/stream`, {
        headers: {
          authorization: `Bearer ${noMcpTok.token}`,
          accept: 'text/event-stream',
        },
        signal: AbortSignal.timeout(5_000),
      });
      if (streamDeniedRes.status !== 403) {
        await streamDeniedRes.body?.cancel().catch(() => undefined);
      }
      expect(streamDeniedRes.status).toBe(403);
      const streamDeniedProblem = (await streamDeniedRes.json()) as { code?: unknown };
      expect(streamDeniedProblem.code).toBe('FORBIDDEN');

      // 5. @agentport/cli 真实集成
      const { stdout: cliStdout } = await execFileAsync(
        'bun',
        [CLI_DIST_PATH, 'agents', 'list', '--url', baseUrl, '--token', newToken, '--json'],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            AGENTPORT_CONFIG_PATH: '/tmp/agentport-e2e-cli-nonexistent.json',
          },
          timeout: 30_000,
        },
      );
      const cliJson = JSON.parse(cliStdout) as { items: ExternalAgent[] };
      expect(cliJson.items.some((a) => a.id === agentA.id)).toBe(true);
      expect(cliJson.items.some((a) => a.id === agentB.id)).toBe(false);
    } catch (err) {
      errors.push(err);
    } finally {
      for (const runId of activeRunIds) {
        const res = await browserFetch(browser, 'POST', `/api/chat/${runId}/cancel`).catch((err: unknown) => {
          errors.push(err);
          return null;
        });
        if (res && ![200, 202, 404, 409].includes(res.status)) {
          errors.push(new Error(`取消运行 ${runId} 失败 ${res.status}: ${res.text}`));
        }
      }
      const cleanups: Array<readonly [string, string, readonly number[]]> = [
        ...createdWebhookIds.map((id) => [`/api/integrations/webhooks/${id}`, `webhook ${id}`, [204, 404]] as const),
        ...createdTokenIds.map((id) => [`/api/integrations/tokens/${id}`, `token ${id}`, [204, 404]] as const),
        ...createdAgentIds.map((id) => [`/api/agents/${id}`, `agent ${id}`, [204, 404]] as const),
      ];
      for (const [path, label, okStatuses] of cleanups) {
        const res = await browserFetch(browser, 'DELETE', path).catch((err: unknown) => {
          errors.push(err);
          return null;
        });
        if (res && !okStatuses.includes(res.status)) {
          errors.push(new Error(`清理 ${label} 失败 ${res.status}: ${res.text}`));
        }
      }
    }

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'integrations-v1 E2E 失败或清理异常');
  },
);
