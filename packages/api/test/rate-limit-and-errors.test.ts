import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isAppError } from '@agentport/core';
import { type ApiTokenCreateResult, ERROR_META, problemSchema } from '@agentport/shared';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { RedisClient } from 'bun';

import {
  ACCOUNT_DISABLED_MESSAGE,
  INVALID_BEARER_TOKEN_MESSAGE,
  NOT_LOGGED_IN_MESSAGE,
  publicErrorMessage,
} from '../src/http/errors.js';
import { buildKnowledgeServer } from '../src/modules/knowledge/mcp.js';
import { fetchLeaderboard, searchMarket } from '../src/modules/market/client.js';
import { type IdObj, startSuite, T, type TestSuite } from './helpers.js';

const ready = await T.ready;

async function withMcp<T>(url: string, fn: (c: Client) => Promise<T>) {
  const c = new Client({ name: 'agentport-rate-limit-test', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url)));
  try {
    return await fn(c);
  } finally {
    await c.close();
  }
}

describe('error catalog and message conventions', () => {
  it('removes DOCUMENT_NOT_FOUND and WIKI_NOT_FOUND from ERROR_META and keeps 5xx fixed message', () => {
    expect('DOCUMENT_NOT_FOUND' in ERROR_META).toBe(false);
    expect('WIKI_NOT_FOUND' in ERROR_META).toBe(false);
    expect(problemSchema.shape.code.safeParse('DOCUMENT_NOT_FOUND').success).toBe(false);
    expect(problemSchema.shape.code.safeParse('WIKI_NOT_FOUND').success).toBe(false);
    expect(problemSchema.shape.code.safeParse('NOT_FOUND').success).toBe(true);
    expect(problemSchema.shape.code.safeParse('UPSTREAM_FAILED').success).toBe(true);

    expect(NOT_LOGGED_IN_MESSAGE).toBe('请先登录');
    expect(ACCOUNT_DISABLED_MESSAGE).toBe('账户已停用');
    expect(INVALID_BEARER_TOKEN_MESSAGE).toBe('无效的访问令牌');
    expect(publicErrorMessage({ status: 500, message: 'secret detail' } as never)).toBe('Internal server error');
  });

  it('maps skills.sh failures in market client to UPSTREAM_FAILED instead of bare Error', async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response('bad gateway', { status: 502 })) as unknown as typeof fetch;
      let lbErr: unknown;
      try {
        await fetchLeaderboard('trending');
      } catch (err) {
        lbErr = err;
      }
      expect(isAppError(lbErr)).toBe(true);
      if (isAppError(lbErr)) {
        expect(lbErr.code).toBe('UPSTREAM_FAILED');
        expect(lbErr.status).toBe(502);
        expect(lbErr.retryable).toBe(true);
      }

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ unexpected: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch;
      let searchErr: unknown;
      try {
        await searchMarket(T.u('market-bad-json'));
      } catch (err) {
        searchErr = err;
      }
      expect(isAppError(searchErr)).toBe(true);
      if (isAppError(searchErr)) {
        expect(searchErr.code).toBe('UPSTREAM_FAILED');
        expect(searchErr.status).toBe(502);
        expect(searchErr.retryable).toBe(true);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe.skipIf(!ready)('rate limit identity isolation, Retry-After header propagation and MCP NOT_FOUND', () => {
  let s: TestSuite;
  let knowledgeDir: string;
  let redis: RedisClient;
  const tokenIds: string[] = [];

  beforeAll(async () => {
    knowledgeDir = await mkdtemp(join(tmpdir(), 'rl-err-'));
    s = await startSuite({ RATE_LIMIT_DISABLED: '0', TRUST_PROXY: '1', KNOWLEDGE_DIR: knowledgeDir });
    redis = new RedisClient(s.cfg.REDIS_URL);
  });

  afterAll(async () => {
    if (tokenIds.length > 0) {
      const arr = s.app.client.array(tokenIds, 'TEXT');
      await s.sql('delete from api_tokens where id = any($1::text[])', [arr]);
    }
    redis.close();
    await s.close();
    await rm(knowledgeDir, { recursive: true, force: true });
  });

  it('1. 伪造 Bearer atk_* 共享 IP 限流且无法绕过登录防爆破；合法 API Token 享有独立身份限流桶', async () => {
    const fakeIp = `198.51.100.${(Math.floor(Math.random() * 200) + 10).toString()}`;
    const cFakeA = s.anon.with({ 'x-forwarded-for': fakeIp, authorization: `Bearer atk_${T.u('fake-a')}` });
    const cFakeB = s.anon.with({ 'x-forwarded-for': fakeIp, authorization: `Bearer atk_${T.u('fake-b')}` });
    const cAnon = s.anon.with({ 'x-forwarded-for': fakeIp });

    // 未鉴权伪造 atk_* 与匿名请求必须共享同一 IP 全局桶
    const g1 = await cFakeA.raw('GET', 'auth/me', undefined, 200);
    expect(g1.headers.get('RateLimit-Limit')).toBe('600');
    expect(g1.headers.get('RateLimit-Remaining')).toBe('599');
    const g2 = await cFakeB.raw('GET', 'auth/me', undefined, 200);
    expect(g2.headers.get('RateLimit-Remaining')).toBe('598');
    const g3 = await cAnon.raw('GET', 'auth/me', undefined, 200);
    expect(g3.headers.get('RateLimit-Remaining')).toBe('597');

    // 登录接口每次更换随机 Bearer atk_* 仍共享同一 IP 桶，第 11 次触发 429
    const loginIp = `198.51.101.${(Math.floor(Math.random() * 200) + 10).toString()}`;
    for (let i = 0; i < 10; i += 1) {
      const res = await s.anon
        .with({ 'x-forwarded-for': loginIp, authorization: `Bearer atk_${T.u(`brute-${i}`)}` })
        .raw('POST', 'auth/login', { username: 'nobody', password: 'wrong-password' });
      expect(res.statusCode).not.toBe(429);
      expect(res.headers.get('RateLimit-Limit')).toBe('10');
      expect(res.headers.get('RateLimit-Remaining')).toBe(String(9 - i));
    }
    const blockedLogin = await s.anon
      .with({ 'x-forwarded-for': loginIp, authorization: `Bearer atk_${T.u('brute-overflow')}` })
      .raw('POST', 'auth/login', { username: 'nobody', password: 'wrong-password' }, 429);
    expect(problemSchema.parse(blockedLogin.json())).toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      retryable: true,
    });

    // 同 IP、同用户签发两个合法 API Token，按各自 token:{id} 独立计数
    const tokenIp = `198.51.102.${(Math.floor(Math.random() * 200) + 10).toString()}`;
    const owner = await s.account('admin', 'Token限流用户');
    const ag = await s.agent({}, owner.api);
    const run = await s.run(ag.id, { biz: owner.businessId, status: 'succeeded' });
    const tokA = await owner.api.post<ApiTokenCreateResult>('integrations/tokens', {
      name: T.u('rl-tok-a'),
      scopes: ['runs.read'],
    });
    const tokB = await owner.api.post<ApiTokenCreateResult>('integrations/tokens', {
      name: T.u('rl-tok-b'),
      scopes: ['runs.read'],
    });
    tokenIds.push(tokA.id, tokB.id);

    const v1A = s.anon.with({ 'x-forwarded-for': tokenIp, authorization: `Bearer ${tokA.token}` });
    const v1B = s.anon.with({ 'x-forwarded-for': tokenIp, authorization: `Bearer ${tokB.token}` });

    const rA1 = await v1A.raw('GET', `v1/runs/${run.runId}`, undefined, 200);
    expect(rA1.headers.get('RateLimit-Limit')).toBe('120');
    expect(rA1.headers.get('RateLimit-Remaining')).toBe('119');

    const rA2 = await v1A.raw('GET', `v1/runs/${run.runId}`, undefined, 200);
    expect(rA2.headers.get('RateLimit-Limit')).toBe('120');
    expect(rA2.headers.get('RateLimit-Remaining')).toBe('118');

    const rB1 = await v1B.raw('GET', `v1/runs/${run.runId}`, undefined, 200);
    expect(rB1.headers.get('RateLimit-Limit')).toBe('120');
    expect(rB1.headers.get('RateLimit-Remaining')).toBe('119');

    // 两枚合法 API Token 各自命中独立的 600/min 全局桶，不消耗 IP 全局桶；伪造 Token 则仍记入 IP 桶
    expect(await redis.get(`http:rl:global:600:token:${tokA.id}`)).toBe('2');
    expect(await redis.get(`http:rl:global:600:token:${tokB.id}`)).toBe('1');
    expect(await redis.get(`http:rl:global:600:ip:${tokenIp}`)).toBeNull();

    // 耗尽 tokA 的 600/min 全局桶时仅拦截 tokA，同 IP 的 tokB 与匿名 IP 仍正常放行
    await redis.set(`http:rl:global:600:token:${tokA.id}`, '600', 'EX', 60);
    const blockedTokA = await v1A.raw('GET', `v1/runs/${run.runId}`, undefined, 429);
    expect(problemSchema.parse(blockedTokA.json())).toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    expect(blockedTokA.headers.get('RateLimit-Limit')).toBe('600');
    await v1B.raw('GET', `v1/runs/${run.runId}`, undefined, 200);
    expect(await redis.get(`http:rl:global:600:token:${tokB.id}`)).toBe('2');

    await s.anon
      .with({ 'x-forwarded-for': tokenIp, authorization: `Bearer atk_${T.u('fake-token-ip')}` })
      .raw('GET', `v1/runs/${run.runId}`, undefined, 401);
    expect(await redis.get(`http:rl:global:600:ip:${tokenIp}`)).toBe('1');
  });

  it('1b. 同 IP 下不同登录用户的 600/min 全局桶相互独立（oRPC 与原生路由均生效且不重复计数）', async () => {
    const sharedIp = `198.51.103.${(Math.floor(Math.random() * 200) + 10).toString()}`;
    const userA = await s.account('admin', '全局限流用户A');
    const userB = await s.account('admin', '全局限流用户B');
    const clientA = userA.api.with({ 'x-forwarded-for': sharedIp });
    const clientB = userB.api.with({ 'x-forwarded-for': sharedIp });
    const anonIp = s.anon.with({ 'x-forwarded-for': sharedIp });

    // oRPC 路由与原生 HTTP 路由均按 user:{businessId} 独立计数，且 /api/docs/openapi.json（双重 access 中间件）仅扣减 1 次
    const a1 = await clientA.raw('GET', 'agents', undefined, 200);
    expect(a1.headers.get('RateLimit-Limit')).toBe('600');
    expect(a1.headers.get('RateLimit-Remaining')).toBe('599');

    const a2 = await clientA.raw('GET', 'runs/export', undefined, 200);
    expect(a2.headers.get('RateLimit-Limit')).toBe('600');
    expect(a2.headers.get('RateLimit-Remaining')).toBe('598');

    const a3 = await clientA.raw('GET', 'docs/openapi.json', undefined, 200);
    expect(a3.headers.get('RateLimit-Limit')).toBe('600');
    expect(a3.headers.get('RateLimit-Remaining')).toBe('597');

    // 同 IP 下另一用户与未鉴权请求各自拥有独立 600/min 桶
    const b1 = await clientB.raw('GET', 'agents', undefined, 200);
    expect(b1.headers.get('RateLimit-Limit')).toBe('600');
    expect(b1.headers.get('RateLimit-Remaining')).toBe('599');

    const anonRes = await anonIp.raw('GET', 'agents', undefined, 401);
    expect(anonRes.headers.get('RateLimit-Limit')).toBe('600');
    expect(anonRes.headers.get('RateLimit-Remaining')).toBe('599');

    // 耗尽 userA 全局桶后触发 429，同 IP 下 userB 仍正常请求
    await redis.set(`http:rl:global:600:user:${userA.businessId}`, '600', 'EX', 60);
    const blockedA = await clientA.raw('GET', 'agents', undefined, 429);
    expect(problemSchema.parse(blockedA.json())).toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    expect(blockedA.headers.get('RateLimit-Limit')).toBe('600');

    const b2 = await clientB.raw('GET', 'runs/export', undefined, 200);
    expect(b2.headers.get('RateLimit-Limit')).toBe('600');
    expect(b2.headers.get('RateLimit-Remaining')).toBe('598');
  });

  it('1c. 限流 Redis 客户端并发冷启动连接合并为单次连接且在 idle 关闭后可恢复', async () => {
    const concIp = `198.51.104.${(Math.floor(Math.random() * 200) + 10).toString()}`;
    const user = await s.account('admin', '并发限流用户');
    const cli = user.api.with({ 'x-forwarded-for': concIp });
    const results = await Promise.all(Array.from({ length: 8 }, () => cli.raw('GET', 'agents', undefined, 200)));
    const remaining = results.map((r) => Number(r.headers.get('RateLimit-Remaining'))).sort((a, b) => a - b);
    expect(remaining).toEqual([592, 593, 594, 595, 596, 597, 598, 599]);
  });

  it('2. 同一 IP 下不同登录用户的 oRPC 局部限流相互独立，且触发 429 时保留 Retry-After 与 RateLimit-* 响应头', async () => {
    const sharedIp = `203.0.113.${(Math.floor(Math.random() * 200) + 10).toString()}`;
    const userA = await s.account('admin', '限流用户A');
    const userB = await s.account('admin', '限流用户B');
    const clientA = userA.api.with({ 'x-forwarded-for': sharedIp });
    const clientB = userB.api.with({ 'x-forwarded-for': sharedIp });

    for (let i = 0; i < 10; i += 1) {
      const res = await clientA.raw('POST', 'eval/runs', { agentId: 'agt_nonexistent', caseIds: ['evc_1'] });
      expect(res.statusCode).not.toBe(429);
      expect(res.headers.get('RateLimit-Limit')).toBe('10');
      expect(res.headers.get('RateLimit-Remaining')).toBe(String(9 - i));
    }

    const blocked = await clientA.raw('POST', 'eval/runs', { agentId: 'agt_nonexistent', caseIds: ['evc_1'] }, 429);
    const problem = problemSchema.parse(blocked.json());
    expect(problem).toMatchObject({ code: 'RATE_LIMITED', status: 429, retryable: true });

    const retryAfter = blocked.headers.get('Retry-After');
    expect(retryAfter).not.toBeNull();
    expect(Number(retryAfter)).toBeGreaterThan(0);
    expect(blocked.headers.get('RateLimit-Limit')).toBe('10');
    expect(blocked.headers.get('RateLimit-Remaining')).toBe('0');

    const resB = await clientB.raw('POST', 'eval/runs', { agentId: 'agt_nonexistent', caseIds: ['evc_1'] });
    expect(resB.statusCode).not.toBe(429);
    expect(resB.headers.get('RateLimit-Limit')).toBe('10');
    expect(resB.headers.get('RateLimit-Remaining')).toBe('9');
    expect(resB.headers.get('Retry-After')).toBeNull();
  });

  it('3. 知识库 MCP knowledge_read 缺省文档与 Wiki 返回 NOT_FOUND 且附带中文消息与 resource 字段', async () => {
    const embUrl = s.mock('/embeddings', () => Response.json({ data: [] }));
    const profile = await s.post<IdObj>('knowledge/model-profiles', {
      kind: 'embedding',
      name: T.u('mcp-emb'),
      endpointUrl: embUrl,
      model: 'test-emb',
    });
    s.tr.profiles.push(profile.id);
    const base = await s.post<IdObj>('knowledge/bases', {
      slug: T.u('mcp-kb'),
      name: 'MCP 测试知识库',
      embeddingProfileId: profile.id,
    });
    s.tr.bases.push(base.id);

    const mcpHandler = buildKnowledgeServer({
      db: s.app.db,
      baseId: base.id,
      serverId: 'srv_test',
      runId: 'run_test',
      secretKey: s.cfg.APP_SECRET_KEY,
      knowledgeDir,
    });
    const mcpSrv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => mcpHandler.fetch(req) });
    const mcpUrl = `http://127.0.0.1:${mcpSrv.port}`;

    try {
      await withMcp(mcpUrl, async (client) => {
        const docRes = await client.callTool({
          name: 'knowledge_read',
          arguments: { target: { kind: 'document', id: 'kdc_missing' } },
        });
        expect(docRes.isError).toBe(true);
        expect((docRes.content as Array<{ text?: string }>)[0]?.text).toBe('NOT_FOUND: 文档不存在或不可读');
        expect(docRes.structuredContent).toEqual({ resource: 'document' });

        const wikiRes = await client.callTool({
          name: 'knowledge_read',
          arguments: { target: { kind: 'wiki', id: 'kwp_missing' } },
        });
        expect(wikiRes.isError).toBe(true);
        expect((wikiRes.content as Array<{ text?: string }>)[0]?.text).toBe('NOT_FOUND: Wiki 页面不存在或不可读');
        expect(wikiRes.structuredContent).toEqual({ resource: 'wiki_page' });
      });
    } finally {
      await mcpSrv.stop(true);
    }
  });
});
