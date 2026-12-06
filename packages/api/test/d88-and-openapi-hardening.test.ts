import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import {
  evaluateToolApproval,
  hashMcpToken,
  isAppError,
  outboundAuthDigest,
  sha256Hex,
  TOOL_APPROVAL_GLOBAL_VERSION,
  TOOL_APPROVAL_POLICY_VERSION,
} from '@agentport/core';
import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import { newId, repo, schema } from '@agentport/db';
import { memoryPolicySchema } from '@agentport/shared';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { RedisClient } from 'bun';
import { and, eq } from 'drizzle-orm';

import type { RequestContext } from '../src/http/context.js';
import { closeIdempotency, withIdempotency } from '../src/http/idempotency.js';
import { createApprovalEvaluator } from '../src/modules/runs/approval-policy.js';
import { buildGeneratedServer } from '../src/modules/servers/generated.js';
import { getQueue } from '../src/queue/producer.js';
import { startSuite, T, type TestSuite } from './helpers.js';

const ready = (await T.ready) && (await T.idle);

function mockIdemCtx(redisUrl: string, key: string, onError?: (obj: unknown, msg?: string) => void): RequestContext {
  return {
    config: { REDIS_URL: redisUrl } as RequestContext['config'],
    request: new Request('http://localhost/api/test', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
    }),
    responseHeaders: new Headers(),
    log: {
      warn: () => undefined,
      error: (obj: unknown, msg?: string) => onError?.(obj, msg),
    } as unknown as RequestContext['log'],
  } as unknown as RequestContext;
}

describe('D-88 pure unit & SSRF endpoint guards', () => {
  it('1. assertServerEndpoint 在 allowlist 命中前强制校验 http/https 协议与内嵌凭据', async () => {
    const opts = { nodeEnv: 'production', allowlist: 'allowed.internal,127.0.0.1:8080', allowDevLocal: false };
    expect(assertServerEndpoint('ftp://allowed.internal/data', opts)).rejects.toMatchObject({
      code: 'INVALID_URL',
    });
    expect(assertServerEndpoint('file:///etc/passwd', opts)).rejects.toMatchObject({ code: 'INVALID_URL' });
    expect(assertServerEndpoint('gopher://allowed.internal/', opts)).rejects.toMatchObject({
      code: 'INVALID_URL',
    });
    expect(assertServerEndpoint('https://user:secret@allowed.internal/v1', opts)).rejects.toMatchObject({
      code: 'INVALID_URL',
    });
    expect(assertServerEndpoint('http://token@127.0.0.1:8080/api', opts)).rejects.toMatchObject({
      code: 'INVALID_URL',
    });
    expect(assertSafeUrl('http://user:pass@93.184.216.34/', 'production')).rejects.toMatchObject({
      code: 'INVALID_URL',
    });

    expect(assertServerEndpoint('https://allowed.internal/v1', opts)).resolves.toBeUndefined();
    expect(assertServerEndpoint('http://127.0.0.1:8080/api', opts)).resolves.toBeUndefined();
  });

  it('2. evaluateToolApproval decisionHash 纳入 authDigest 与全局策略版本', () => {
    const baseCtx = {
      agentId: 'agt_test',
      serverId: 'srv_test',
      toolId: 'tol_test',
      method: 'POST',
      pathTemplate: '/v1/items',
      baseUrl: 'https://api.example.com',
      paramsIn: 'body',
      roles: ['agent:user'],
    };
    const d1 = evaluateToolApproval('ask', [], {
      ...baseCtx,
      authDigest: outboundAuthDigest({ authorization: 'Bearer tok-1' }),
    });
    const d2 = evaluateToolApproval('ask', [], {
      ...baseCtx,
      authDigest: outboundAuthDigest({ authorization: 'Bearer tok-2' }),
    });
    const dGlobal = evaluateToolApproval('ask', [], {
      ...baseCtx,
      authDigest: outboundAuthDigest({ authorization: 'Bearer tok-1' }),
      globalPolicyVersion: TOOL_APPROVAL_GLOBAL_VERSION + 1,
    });
    const dDefault = evaluateToolApproval('ask', [], {
      ...baseCtx,
      authDigest: outboundAuthDigest({ authorization: 'Bearer tok-1' }),
    });

    expect(TOOL_APPROVAL_POLICY_VERSION).toBeGreaterThanOrEqual(2);
    expect(d1.decisionHash).toBe(dDefault.decisionHash);
    expect(d1.decisionHash).not.toBe(d2.decisionHash);
    expect(d1.decisionHash).not.toBe(dGlobal.decisionHash);
  });

  it('3. buildGeneratedServer 在运行取消后立即中止在途 fetch 请求', async () => {
    let active = true;
    let upstreamAborted = false;
    let notifyArrived!: () => void;
    const arrived = new Promise<void>((resolve) => {
      notifyArrived = resolve;
    });

    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        req.signal.addEventListener('abort', () => {
          upstreamAborted = true;
        });
        notifyArrived();
        return new Promise<Response>((resolve) => {
          const timer = setTimeout(() => resolve(Response.json({ ok: true })), 10_000);
          req.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
        });
      },
    });

    const mcp = buildGeneratedServer({
      nodeEnv: 'test',
      privateHostAllowlist: '127.0.0.1',
      name: 'slow-srv',
      baseUrl: `http://127.0.0.1:${srv.port}`,
      headers: {},
      isRunActive: async () => active,
      tools: [
        {
          id: 'tol_slow',
          serverId: 'srv_slow',
          name: 'slow_op',
          description: 'slow tool',
          method: 'GET',
          pathTemplate: '/slow',
          inputSchema: {},
          outputSchema: null,
          paramsIn: 'query',
          approvalMode: 'allow',
          enabled: true,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();

    try {
      await mcp.connect(st);
      await client.connect(ct);
      const t0 = Date.now();
      const call = client.callTool({ name: 'slow_op', arguments: {} });
      await arrived;
      active = false;
      const res = await call;
      const elapsed = Date.now() - t0;

      expect(elapsed).toBeLessThan(2_000);
      expect(res.isError).toBe(true);
      const first = res.content[0];
      expect(first && first.type === 'text' ? first.text : '').toContain('调用已取消：slow_op');
      for (let i = 0; i < 40 && !upstreamAborted; i += 1) await Bun.sleep(5);
      expect(upstreamAborted).toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await mcp.close().catch(() => undefined);
      await srv.stop(true);
    }
  });
});

describe.skipIf(!ready)('D-88, OpenAPI parity & idempotency hardening e2e', () => {
  let s: TestSuite;
  let redis: RedisClient;
  const policyIds: string[] = [];
  const createdKeys: string[] = [];
  const trackKey = (scope: string, actor: string, key: string) => {
    createdKeys.push(`http:idem:${scope}:${actor}:${sha256Hex(key)}`);
    return key;
  };

  beforeAll(async () => {
    s = await startSuite({ GENERATED_PRIVATE_HOST_ALLOWLIST: '127.0.0.1', RATE_LIMIT_DISABLED: '1' });
    redis = new RedisClient(s.cfg.REDIS_URL);
  });

  afterAll(async () => {
    await T.rmJobs(getQueue(), s.tr.runs);
    for (const id of policyIds) await repo.toolApprovalPolicies.delete(s.app.db, id).catch(() => undefined);
    if (createdKeys.length > 0) await redis.del(...createdKeys).catch(() => undefined);
    closeIdempotency();
    redis.close();
    await s.close();
  });

  it('4. OpenUI callTool 桥接执行 recheckApproval，阻止在途策略升级/审批过期/凭据轮换后的上游 fetch', async () => {
    let upstreamHits = 0;
    const upUrl = s.mock('/bridge-ping', () => {
      upstreamHits += 1;
      return Response.json({ ok: true, hit: upstreamHits });
    });
    const srv = await s.server({ baseUrl: upUrl, headers: { Authorization: 'Bearer v1-secret' } });
    const tool = await s.tool(srv.id, 'bridge_ping', 'ask');
    await s.app.db.update(schema.apiTools).set({ pathTemplate: '/bridge-ping' }).where(eq(schema.apiTools.id, tool.id));
    const ag = await s.agent({ uiFormat: 'openui', serverIds: [srv.id] });
    const cid = await s.conv(ag.id, 'OpenUI recheck 回归');
    const mcpName = `mcp__${srv.name}__${tool.name}`;
    const msgId = newId('message');
    const prog = `\`\`\`openui-lang\nroot = Card([q])\nq = Query(${JSON.stringify(mcpName)}, {}, {})\n\`\`\``;
    await s.app.db.insert(schema.messages).values({
      id: msgId,
      conversationId: cid,
      role: 'assistant',
      content: { type: 'text', text: prog },
      uiFormat: 'openui',
      uiProgram: prog,
    });

    const ou = `chat/${cid}/openui`;
    const body = { messageId: msgId, blockKey: 's0', args: {} };
    const req1 = await s.post<{ status: string; approvalId: string }>(`${ou}/tools/${T.enc(mcpName)}`, body, 202);
    expect(req1.status).toBe('approval_required');
    await s.post(`${ou}/approvals/${req1.approvalId}/approve`, undefined, 200);

    // 正常已批准调用命中上游一次
    const okRes = await s.post<{ status: string; data?: { ok: boolean; hit: number } }>(
      `${ou}/tools/${T.enc(mcpName)}`,
      body,
      200,
    );
    expect(okRes).toEqual({ status: 'ok', data: { ok: true, hit: 1 } });
    expect(upstreamHits).toBe(1);

    // D-88 ③：轮换生成式服务出站 headers 后，旧 OpenUI 批准立即失效（需重新审批）
    await s.patch(`servers/${srv.id}`, { headers: { Authorization: 'Bearer v2-secret' } });
    const req2 = await s.post<{ status: string; approvalId: string }>(`${ou}/tools/${T.enc(mcpName)}`, body, 202);
    expect(req2.status).toBe('approval_required');
    expect(req2.approvalId).not.toBe(req1.approvalId);
    await s.post(`${ou}/approvals/${req2.approvalId}/approve`, undefined, 200);

    // D-88 ①：在 checkOutbound 阶段与 fetch 之间的微窗口插入 deny 策略，recheckApproval 必须拦截 fetch
    const dbObj = s.app.db as unknown as { select: typeof s.app.db.select };
    const origSelect = dbObj.select;
    let injectedDeny = false;
    try {
      dbObj.select = ((...selArgs: Parameters<typeof origSelect>) => {
        const q = origSelect.apply(s.app.db, selArgs) as unknown as {
          from: (table: unknown) => Record<string, unknown>;
        };
        const origFrom = q.from.bind(q);
        q.from = (table: unknown) => {
          const built = origFrom(table);
          if (table === schema.contentPolicies && !injectedDeny) {
            const origExec = built.execute as (...a: unknown[]) => Promise<unknown>;
            built.execute = async (...execArgs: unknown[]) => {
              if (!injectedDeny) {
                injectedDeny = true;
                const p = await repo.toolApprovalPolicies.create(
                  s.app.db,
                  {
                    agentId: ag.id,
                    serverId: srv.id,
                    toolId: tool.id,
                    role: null,
                    httpMethod: null,
                    pathTemplate: null,
                    approvalMode: 'deny',
                    enabled: true,
                  },
                  T.admin,
                );
                policyIds.push(p.id);
              }
              return origExec.apply(built, execArgs);
            };
          }
          return built;
        };
        return q as unknown as ReturnType<typeof origSelect>;
      }) as typeof origSelect;
      const blocked = await s.post<{ status: string; error?: string }>(`${ou}/tools/${T.enc(mcpName)}`, body, 200);
      expect(blocked.status).toBe('error');
      expect(blocked.error).toContain('禁止调用');
      expect(injectedDeny).toBe(true);
      expect(upstreamHits).toBe(1);
    } finally {
      dbObj.select = origSelect;
    }

    const denyAudits = await s.sql<{ id: string }>(
      "select id from audit_log where target = $1 and action = 'openui.tool.denied' and status = 'denied'",
      [cid],
    );
    expect(denyAudits.length).toBeGreaterThanOrEqual(1);
    s.tr.audit.push(cid);
  });

  it('5. getRunServerSnapshot 对未固定版本子级及停用/解绑子级统一 fail-closed', async () => {
    const srv = await s.server();
    const child = await s.agent({ name: '子专家', slug: T.u('snap-child'), serverIds: [srv.id] });
    const parent = await s.agent({ name: '主专家', slug: T.u('snap-parent'), subAgentIds: [child.id] });
    // 将主/子恢复为未固定发布版本的草稿态以覆盖 def === null + publishedVersion === null 场景
    await s.app.db
      .update(schema.agents)
      .set({ parentId: parent.id, publishedVersion: null, publishedAt: null })
      .where(eq(schema.agents.id, child.id));
    await s.app.db
      .update(schema.agents)
      .set({ publishedVersion: null, publishedAt: null })
      .where(eq(schema.agents.id, parent.id));

    const { runId: rPinnedIds } = await s.run(parent.id, { serverIds: [srv.id] });
    const { runId: rNullIds } = await s.run(parent.id);

    // 未固定版本子级 live 绑定完整时可解析
    expect((await repo.runs.getRunServerSnapshot(s.app.db, rPinnedIds, srv.id))?.id).toBe(srv.id);
    expect((await repo.runs.getRunServerSnapshot(s.app.db, rNullIds, srv.id))?.id).toBe(srv.id);

    // 移除子级 live server 绑定后，两种 run 都必须 fail-closed 抛 FORBIDDEN（不可返回 null 回退 live 表）
    await s.sql('delete from agent_servers where agent_id = $1', [child.id]);
    expect(repo.runs.getRunServerSnapshot(s.app.db, rPinnedIds, srv.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(repo.runs.getRunServerSnapshot(s.app.db, rNullIds, srv.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    // 重新绑定后停用子级：同样必须 fail-closed
    await s.app.db.insert(schema.agentServers).values({ agentId: child.id, serverId: srv.id });
    await s.app.db.update(schema.agents).set({ enabled: false }).where(eq(schema.agents.id, child.id));
    expect(repo.runs.getRunServerSnapshot(s.app.db, rNullIds, srv.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    // 启用并发布子级：startedAt 为 null 或早于 publishedAt 时 fail-closed，晚于时解析发布快照
    await s.app.db
      .update(schema.agents)
      .set({ enabled: true, publishedVersion: 1, publishedAt: new Date() })
      .where(eq(schema.agents.id, child.id));
    expect(repo.runs.getRunServerSnapshot(s.app.db, rNullIds, srv.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const { runId: rBeforePub } = await s.run(parent.id, { startedAt: new Date(Date.now() - 60_000) });
    expect(repo.runs.getRunServerSnapshot(s.app.db, rBeforePub, srv.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const { runId: rAfterPub } = await s.run(parent.id, { startedAt: new Date(Date.now() + 60_000) });
    expect((await repo.runs.getRunServerSnapshot(s.app.db, rAfterPub, srv.id))?.id).toBe(srv.id);

    // 固定主版本缺失时 fail-closed
    const { runId: rMissingVer } = await s.run(parent.id, { agentVersion: 999 });
    expect(repo.runs.getRunServerSnapshot(s.app.db, rMissingVer, srv.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    // definitionSnapshot 含未固定发布版本子级时 fail-closed
    const { runId: rSnapUnpinnedChild } = await s.run(parent.id, {
      definitionSnapshot: {
        agent: { ...parent, publishedVersion: null, publishedAt: null },
        rules: [],
        outputStyles: [],
        workflows: [],
        hooks: { enabled: false, config: null, files: [] },
        memoryPolicy: memoryPolicySchema.parse({}),
        resources: {
          servers: [],
          skills: [],
          plugins: [],
          subAgents: [
            {
              id: child.id,
              name: child.name,
              updatedAt: new Date().toISOString(),
              publishedVersion: null,
            },
          ],
          runtimeEnvironment: null,
        },
      },
    });
    expect(repo.runs.getRunServerSnapshot(s.app.db, rSnapUnpinnedChild, srv.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('6. /tool-approvals 在来源或工具失效时统一作废挂起审批并立即返回 409', async () => {
    const srv = await s.server();
    const a = await s.agent({ serverIds: [srv.id] });
    const tok = T.u('mcp-run-token');
    const { runId } = await s.run(a.id, { mcpTokenHash: hashMcpToken(tok), serverIds: [srv.id] });
    const tool = await s.tool(srv.id, 'stale_tool', 'ask');
    const ev = createApprovalEvaluator({
      db: s.app.db,
      runId,
      serverId: srv.id,
      secretKey: s.app.config.APP_SECRET_KEY,
    });
    const { decisionHash } = await ev({ ...tool, method: 'GET' });

    const seedPending = async () => {
      const apr = await s.app.db.transaction((tx) =>
        repo.runs.requestApproval(tx, {
          runId,
          serverId: srv.id,
          toolName: tool.name,
          decisionHash,
          expiresAt: new Date(Date.now() + 60_000),
        }),
      );
      await s.app.db.insert(schema.notifications).values({
        id: newId('notification'),
        businessId: T.admin,
        kind: 'approval',
        title: '待审批',
        body: tool.name,
        link: `/runs/${runId}`,
        sourceId: `approval:${runId}:${apr.id}`,
      });
      return apr;
    };

    const mcpClient = s.anon.with({ 'x-agentport-run-id': runId, authorization: `Bearer ${tok}` });
    const url = `/tool-approvals/${runId}/${srv.id}/${tool.name}`;

    // 工具被禁用后：PUT（无 approvalId）返回 409 且作废审批 + 标记通知已读
    const apr1 = await seedPending();
    await s.app.db.update(schema.apiTools).set({ enabled: false }).where(eq(schema.apiTools.id, tool.id));
    await mcpClient.prob('PUT', url, 'CONFLICT');
    const [row1] = await s.app.db
      .select({ supersededAt: schema.approvalRequests.supersededAt })
      .from(schema.approvalRequests)
      .where(eq(schema.approvalRequests.id, apr1.id));
    expect(row1?.supersededAt).toBeInstanceOf(Date);
    const n1 = await s.val<Date | null>('select read_at from notifications where source_id=$1', [
      `approval:${runId}:${apr1.id}`,
    ]);
    expect(n1).toBeInstanceOf(Date);

    // 重新启用工具，再移除绑定导致 getRunServerSnapshot 抛 FORBIDDEN：无/有 approvalId 的 GET 也必须统一作废并 409
    await s.app.db.update(schema.apiTools).set({ enabled: true }).where(eq(schema.apiTools.id, tool.id));
    const apr2 = await seedPending();
    await s.patch(`agents/${a.id}`, { serverIds: [] });
    await mcpClient.prob('GET', url, 'CONFLICT');
    const [row2] = await s.app.db
      .select({ supersededAt: schema.approvalRequests.supersededAt })
      .from(schema.approvalRequests)
      .where(eq(schema.approvalRequests.id, apr2.id));
    expect(row2?.supersededAt).toBeInstanceOf(Date);

    await s.patch(`agents/${a.id}`, { serverIds: [srv.id] });
    const apr3 = await seedPending();
    await s.patch(`agents/${a.id}`, { serverIds: [] });
    await mcpClient.prob('GET', `${url}?approvalId=${apr3.id}`, 'CONFLICT');
    const [row3] = await s.app.db
      .select({ supersededAt: schema.approvalRequests.supersededAt })
      .from(schema.approvalRequests)
      .where(eq(schema.approvalRequests.id, apr3.id));
    expect(row3?.supersededAt).toBeInstanceOf(Date);

    // D-88 ③：沙盒路径轮换生成式服务出站 headers 后，旧审批立即失效并被作废
    await s.patch(`agents/${a.id}`, { serverIds: [srv.id] });
    await s.patch(`servers/${srv.id}`, { headers: { Authorization: 'Bearer v1-secret' } });
    const decV1 = await ev({ ...tool, method: 'GET' });
    const apr4 = await s.app.db.transaction((tx) =>
      repo.runs.requestApproval(tx, {
        runId,
        serverId: srv.id,
        toolName: tool.name,
        decisionHash: decV1.decisionHash,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
    await s.post(`runs/${runId}/approve`, { approvalId: apr4.id }, 200);
    await T.has(mcpClient.get(`${url}?approvalId=${apr4.id}`), { status: 'approved', approvalId: apr4.id });
    await s.patch(`servers/${srv.id}`, { headers: { Authorization: 'Bearer v2-secret' } });
    await mcpClient.prob('GET', `${url}?approvalId=${apr4.id}`, 'CONFLICT');
    const [row4] = await s.app.db
      .select({ supersededAt: schema.approvalRequests.supersededAt })
      .from(schema.approvalRequests)
      .where(eq(schema.approvalRequests.id, apr4.id));
    expect(row4?.supersededAt).toBeInstanceOf(Date);
    const decV2 = await ev({ ...tool, method: 'GET' });
    expect(decV2.decisionHash).not.toBe(decV1.decisionHash);
    expect(decV2.approved).toBe(false);
  });

  it('7. 删除 api_tool 同事务审计已关联策略并作废挂起中的运行/OpenUI 审批', async () => {
    const srv = await s.server();
    const a = await s.agent({ uiFormat: 'openui', serverIds: [srv.id] });
    const tool = await s.tool(srv.id, 'del_gov_tool', 'ask');
    const policy = await repo.toolApprovalPolicies.create(
      s.app.db,
      {
        agentId: a.id,
        serverId: srv.id,
        toolId: tool.id,
        role: null,
        httpMethod: null,
        pathTemplate: null,
        approvalMode: 'deny',
        enabled: true,
      },
      T.admin,
    );
    policyIds.push(policy.id);

    const { runId, conversationId } = await s.run(a.id);
    const runApr = await s.app.db.transaction((tx) =>
      repo.runs.requestApproval(tx, {
        runId,
        serverId: srv.id,
        toolName: tool.name,
        decisionHash: sha256Hex('pending-run-hash'),
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
    const openuiName = `mcp__${srv.name}__${tool.name}`;
    const uiApr = await repo.chat.requestOpenUiApproval(s.app.db, {
      conversationId,
      messageId: newId('message'),
      serverId: srv.id,
      toolName: openuiName,
      decisionHash: sha256Hex('pending-ui-hash'),
    });

    await s.del(`servers/${srv.id}/tools/${tool.id}`, 204);

    // 策略已被级联清理，且删除审计保留完整快照；待审批请求已作废
    const remPol = await s.sql('select id from tool_approval_policies where id=$1', [policy.id]);
    expect(remPol).toHaveLength(0);

    const [audit] = await s.sql<{ detail: Record<string, string> | null }>(
      "select detail from audit_log where target=$1 and action='server.tool.deleted' order by id desc limit 1",
      [srv.id],
    );
    expect(audit?.detail?.toolId).toBe(tool.id);
    expect(audit?.detail?.deletedPoliciesCount).toBe('1');
    expect(JSON.parse(audit?.detail?.deletedPolicies ?? '[]')).toMatchObject([
      { id: policy.id, toolId: tool.id, approvalMode: 'deny' },
    ]);
    expect(audit?.detail?.voidedApprovalsCount).toBe('2');
    expect(JSON.parse(audit?.detail?.voidedApprovalIds ?? '[]')).toEqual(expect.arrayContaining([runApr.id, uiApr.id]));

    const [aprRow] = await s.app.db
      .select({ supersededAt: schema.approvalRequests.supersededAt, deniedAt: schema.approvalRequests.deniedAt })
      .from(schema.approvalRequests)
      .where(eq(schema.approvalRequests.id, runApr.id));
    expect(aprRow?.supersededAt).toBeInstanceOf(Date);
    expect(aprRow?.deniedAt).toBeInstanceOf(Date);
    await T.has(s.get(`runs/${runId}/approvals`), { items: [] });
    await s.prob('POST', `runs/${runId}/approve`, 'CONFLICT', { approvalId: runApr.id });
    await s.prob('POST', `chat/${conversationId}/openui/approvals/${uiApr.id}/approve`, 'NOT_FOUND');
  });

  it('8. OpenAPI /v1 与原生 /api/openapi.json 对齐状态码、healthMetrics 鉴权与 SSE Last-Event-ID', async () => {
    type Doc = {
      paths: Record<
        string,
        Record<
          string,
          {
            security?: unknown[];
            parameters?: Array<{ name: string; in: string; required?: boolean }>;
            responses?: Record<string, unknown>;
          }
        >
      >;
    };
    const v1 = await s.anon.get<Doc>('v1/openapi.json');
    expect(Object.keys(v1.paths['/v1/runs']?.post?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '202', '400', '401', '403', '404', '409', '413', '429', '500', '503']),
    );
    expect(Object.keys(v1.paths['/v1/runs/{id}']?.get?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '400', '401', '403', '404', '429', '500', '503']),
    );
    expect(Object.keys(v1.paths['/webhooks/inbound/{id}']?.post?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '202', '400', '401', '403', '404', '409', '413', '429', '500', '503']),
    );

    const nat = await s.get<Doc>('openapi.json');
    expect(nat.paths['/health/live']?.get?.security).toBeUndefined();
    expect(nat.paths['/health/ready']?.get?.security).toBeUndefined();
    expect(nat.paths['/health/metrics']?.get?.security).toEqual([{ sessionCookie: [] }]);
    for (const p of ['/chat/{runId}/events', '/channels/{id}/events', '/channels/{id}/runs/{runId}/events']) {
      expect(nat.paths[p]?.get?.parameters).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'Last-Event-ID', in: 'header', required: false })]),
      );
    }
  });

  it('9. withIdempotency 提交失败保留锁防重复执行，并在长耗时期间自动续期 TTL', async () => {
    // 9a. COMMIT_DONE_LUA 失败后不可删除 in_progress 锁
    const failKey = trackKey('unit.commit.fail', 'u_commit', T.u('commit-fail'));
    const failRedisKey = `http:idem:unit.commit.fail:u_commit:${sha256Hex(failKey)}`;
    const errLogs: unknown[] = [];
    let execCount = 0;

    const sendDesc = Object.getOwnPropertyDescriptor(RedisClient.prototype, 'send');
    if (!sendDesc || typeof sendDesc.value !== 'function') throw new Error('missing RedisClient.prototype.send');
    const origSend = sendDesc.value as (
      this: RedisClient,
      cmd: string,
      args: string[],
    ) => ReturnType<RedisClient['send']>;
    RedisClient.prototype.send = async function (this: RedisClient, cmd: string, args: string[]) {
      if (cmd === 'EVAL' && args[1] === '1' && args[2] === failRedisKey && args[0]?.includes("'SET'")) {
        throw new Error('simulated redis commit outage');
      }
      return origSend.call(this, cmd, args);
    };
    try {
      const res = await withIdempotency(
        mockIdemCtx(s.cfg.REDIS_URL, failKey, (o) => errLogs.push(o)),
        { scope: 'unit.commit.fail', actor: 'u_commit', payload: { x: 1 } },
        async () => {
          execCount += 1;
          return { committed: true, execCount };
        },
      );
      expect(res).toEqual({ committed: true, execCount: 1 });
      expect(errLogs.length).toBe(1);
    } finally {
      Object.defineProperty(RedisClient.prototype, 'send', sendDesc);
    }

    // 锁必须仍存在，立即重试必须返回 409 CONFLICT 而非重复执行 fn
    const lockedVal = await redis.get(failRedisKey);
    expect(lockedVal).not.toBeNull();
    expect(JSON.parse(lockedVal!)).toMatchObject({ state: 'in_progress' });
    let retryErr: unknown;
    try {
      await withIdempotency(
        mockIdemCtx(s.cfg.REDIS_URL, failKey),
        { scope: 'unit.commit.fail', actor: 'u_commit', payload: { x: 1 } },
        async () => {
          execCount += 1;
          return { committed: false, execCount };
        },
      );
    } catch (err) {
      retryErr = err;
    }
    expect(isAppError(retryErr)).toBe(true);
    if (isAppError(retryErr)) expect(retryErr.code).toBe('CONFLICT');
    expect(execCount).toBe(1);

    // 9b. 长耗时执行期间周期性续期 TTL，防止超过初始 inProgressTtlSeconds 后被并发重入
    const renewKey = trackKey('unit.renew', 'u_renew', T.u('renew-ttl'));
    const renewRedisKey = `http:idem:unit.renew:u_renew:${sha256Hex(renewKey)}`;
    let slowRuns = 0;
    const slow = withIdempotency(
      mockIdemCtx(s.cfg.REDIS_URL, renewKey),
      { scope: 'unit.renew', actor: 'u_renew', payload: { slow: 1 }, inProgressTtlSeconds: 1, renewIntervalMs: 120 },
      async () => {
        slowRuns += 1;
        await Bun.sleep(1_350);
        return { done: true, slowRuns };
      },
    );

    await Bun.sleep(1_100);
    expect(await redis.ttl(renewRedisKey)).toBeGreaterThan(0);
    let midErr: unknown;
    try {
      await withIdempotency(
        mockIdemCtx(s.cfg.REDIS_URL, renewKey),
        { scope: 'unit.renew', actor: 'u_renew', payload: { slow: 1 }, inProgressTtlSeconds: 1, renewIntervalMs: 120 },
        async () => ({ done: false }),
      );
    } catch (err) {
      midErr = err;
    }
    expect(isAppError(midErr)).toBe(true);
    if (isAppError(midErr)) expect(midErr.code).toBe('CONFLICT');

    expect(await slow).toEqual({ done: true, slowRuns: 1 });
    const replayCtx = mockIdemCtx(s.cfg.REDIS_URL, renewKey);
    expect(
      await withIdempotency<{ done: boolean; slowRuns?: number }>(
        replayCtx,
        { scope: 'unit.renew', actor: 'u_renew', payload: { slow: 1 } },
        async () => ({ done: false }),
      ),
    ).toEqual({ done: true, slowRuns: 1 });
    expect(replayCtx.responseHeaders.get('idempotency-replayed')).toBe('true');
  });

  it('10. POST /api/chat 入队 503 后同 Idempotency-Key 重试复用已接收运行，不重复写消息与运行', async () => {
    const a = await s.agent();
    const key = trackKey('chat.start', T.admin, T.u('chat-503'));
    const cli = s.with({ 'Idempotency-Key': key });
    const payload = { agentId: a.id, message: '队列故障后恢复的对话消息' };
    const q = getQueue();
    const origAdd = q.add.bind(q);

    try {
      q.add = (async () => {
        throw new Error('simulated chat queue outage');
      }) as typeof q.add;
      await cli.prob('POST', 'chat', 'SERVICE_UNAVAILABLE', payload);
    } finally {
      q.add = origAdd;
    }

    const failedRuns = await s.sql<{ id: string; conversation_id: string; status: string; error_kind: string | null }>(
      'select id, conversation_id, status, error_kind from agent_runs where agent_id = $1',
      [a.id],
    );
    expect(failedRuns).toHaveLength(1);
    const first = failedRuns[0]!;
    s.tr.runs.push(first.id);
    expect(first).toMatchObject({ status: 'failed', error_kind: 'infra' });

    // 不同 payload 使用同一幂等键在 retry 阶段也必须拒绝 409 CONFLICT
    await cli.prob('POST', 'chat', 'CONFLICT', { agentId: a.id, message: '不同的消息' });

    // 同 payload 重试恢复成功：返回同一 runId / conversationId，仅保留一条消息/运行/审计
    const recovered = await cli.post<{ runId: string; conversationId: string }>('chat', payload, 202);
    expect(recovered).toEqual({ runId: first.id, conversationId: first.conversation_id });

    const runsAfter = await s.sql<{ id: string; status: string; error: string | null; error_kind: string | null }>(
      'select id, status, error, error_kind from agent_runs where conversation_id = $1',
      [first.conversation_id],
    );
    expect([...runsAfter]).toEqual([{ id: first.id, status: 'queued', error: null, error_kind: null }]);

    const msgsAfter = await s.app.db
      .select({ id: schema.messages.id, role: schema.messages.role })
      .from(schema.messages)
      .where(and(eq(schema.messages.conversationId, first.conversation_id), eq(schema.messages.role, 'user')));
    expect(msgsAfter).toHaveLength(1);

    const audRows = await s.sql<{ id: string }>(
      "select id from audit_log where target = $1 and action = 'agent.run.requested'",
      [first.id],
    );
    expect(audRows).toHaveLength(1);

    s.tr.audit.push(first.id);
    // 恢复成功后再次重放命中 done 缓存并返回 Idempotency-Replayed: true
    const replayed = await cli.raw('POST', 'chat', payload, 202);
    expect(replayed.json()).toEqual(recovered);
    expect(replayed.headers.get('Idempotency-Replayed')).toBe('true');
  });
});
