import { describe, expect, spyOn, test } from 'bun:test';

import { isAppError, sha256Hex } from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import type { ErrorCode, Principal } from '@agentport/shared';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import type { Config } from '../src/config.js';
import { authApiToken, ensureTokenKnowledgeBaseAllowed } from '../src/http/api-token.js';
import type { AuthService } from '../src/http/auth.js';
import type { HttpEnv, RequestContext } from '../src/http/context.js';
import { errorProblem } from '../src/http/errors.js';
import { createSecurity } from '../src/http/security.js';
import { formatContextRefsBlock } from '../src/modules/chat/context-refs.js';
import {
  deriveFollowUpSuggestions,
  exportConversation,
  renderConversationMarkdown,
  saveChatToKnowledge,
} from '../src/modules/chat/enhancements.js';
import {
  assertEmbedConversationOwnership,
  checkEmbedOrigin,
  checkEmbedRateLimit,
  extractPublicEmbedCitations,
  normalizeAllowedOrigins,
  registerEmbedHttp,
} from '../src/modules/integrations/embed-http.js';
import { computeProviderFailoverItem, countConsecutiveFailures } from '../src/modules/model-providers/failover.js';
import { maskEnvVarValue, upsertUserEnvVar } from '../src/modules/personal/env-vars.js';
import { resolveExternalSearchForBase } from '../src/modules/servers/mcp-knowledge.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });

function makeReqContext(overrides: Partial<RequestContext> = {}): RequestContext {
  const userPrincipal: Principal = {
    kind: 'user',
    authUserId: 'usr_1',
    businessId: 'biz_alice',
    username: 'alice',
    name: 'Alice',
    roles: [],
    grants: [{ permissionId: 'conversations.read', scope: 'own_data' }],
  };
  return {
    db: {} as Database,
    client: {} as RequestContext['client'],
    config: {
      NODE_ENV: 'test',
      APP_SECRET_KEY,
      REDIS_URL: 'redis://127.0.0.1:6379',
    } as Config,
    log: silentLogger,
    auth: {} as AuthService,
    authenticate: async () => undefined,
    passwordCrypto: {} as RequestContext['passwordCrypto'],
    principal: userPrincipal,
    requestId: 'req_test_1',
    request: new Request('http://127.0.0.1/api/test'),
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: 0,
    limit: async () => undefined,
    limitGlobal: async () => undefined,
    ...overrides,
  };
}

async function expectAppError(fn: () => Promise<unknown>, expectedCode: ErrorCode) {
  try {
    await fn();
  } catch (err) {
    expect(isAppError(err)).toBe(true);
    if (isAppError(err)) expect(err.code).toBe(expectedCode);
    return;
  }
  throw new Error(`Expected AppError(${expectedCode}) to be thrown`);
}

describe('embed channel Origin, CSP, and sliding-window rate limit', () => {
  test('normalizes allowedOrigins and rejects CSP-injecting or invalid entries', () => {
    expect(
      normalizeAllowedOrigins(['https://Docs.Example.com/', 'https://*.example.com', 'portal.corp.internal']),
    ).toEqual(['https://docs.example.com', 'https://*.example.com', 'portal.corp.internal']);

    expect(() => normalizeAllowedOrigins(['https://evil.com; script-src *'])).toThrow();
    expect(() => normalizeAllowedOrigins(['javascript:alert(1)'])).toThrow();
  });

  test('enforces strict Origin/Referer allowlist and emits matching CSP frame-ancestors + CORS', () => {
    const open = checkEmbedOrigin([], 'https://any.site', null);
    expect(open.allowed).toBe(true);
    expect(open.corsAllowOrigin).toBe('https://any.site');
    expect(open.cspHeader).toContain('frame-ancestors *');

    const exactOk = checkEmbedOrigin(['https://docs.example.com'], 'https://docs.example.com', null);
    expect(exactOk.allowed).toBe(true);
    expect(exactOk.corsAllowOrigin).toBe('https://docs.example.com');
    expect(exactOk.cspHeader).toContain("frame-ancestors 'self' https://docs.example.com");

    const wildcardOk = checkEmbedOrigin(['https://*.example.com'], null, 'https://app.example.com/page');
    expect(wildcardOk.allowed).toBe(true);
    expect(wildcardOk.corsAllowOrigin).toBe('https://app.example.com');

    const evilBlocked = checkEmbedOrigin(['https://docs.example.com'], 'https://evil.example.org', null);
    expect(evilBlocked.allowed).toBe(false);
    expect(evilBlocked.corsAllowOrigin).toBeNull();

    const missingOriginBlocked = checkEmbedOrigin(['https://docs.example.com'], null, null);
    expect(missingOriginBlocked.allowed).toBe(false);

    // Same-origin iframe API call is allowed when matching server selfOrigin while CSP stays strict
    const selfIframeOk = checkEmbedOrigin(['https://docs.example.com'], 'https://agentport.internal', null, [
      'https://agentport.internal',
    ]);
    expect(selfIframeOk.allowed).toBe(true);
    expect(selfIframeOk.cspHeader).toContain("frame-ancestors 'self' https://docs.example.com");

    // Host+port wildcard matching
    const portWildOk = checkEmbedOrigin(['*.example.com:8080'], 'https://app.example.com:8080', null);
    expect(portWildOk.allowed).toBe(true);
    const portWildWrongPort = checkEmbedOrigin(['*.example.com:8080'], 'https://app.example.com:9090', null);
    expect(portWildWrongPort.allowed).toBe(false);
  });

  test('strips internal documentId/chunkId from public embed citations', () => {
    const cites = extractPublicEmbedCitations(
      JSON.stringify({
        hits: [
          {
            documentId: 'kdoc_secret',
            chunkId: 'kchk_secret',
            title: '产品 FAQ',
            heading: '计费',
            quote: '按量计费',
            sourceUrl: 'https://docs.example.com/billing',
          },
        ],
      }),
    );
    expect(cites).toEqual([
      { title: '产品 FAQ', heading: '计费', quote: '按量计费', sourceUrl: 'https://docs.example.com/billing' },
    ]);
    expect('documentId' in (cites[0] ?? {})).toBe(false);
    expect('chunkId' in (cites[0] ?? {})).toBe(false);
  });

  test('prevents embed conversation IDOR hijacking across channels and visitors', async () => {
    const fakeDb = (rows: Array<{ metadata: Record<string, string> }>) =>
      ({
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: () => ({
                limit: async () => rows,
              }),
            }),
          }),
        }),
      }) as unknown as Database;

    await expectAppError(
      () => assertEmbedConversationOwnership(fakeDb([]), { conversationId: 'conv_internal_1', channelId: 'emb_1' }),
      'NOT_FOUND',
    );
    await expectAppError(
      () =>
        assertEmbedConversationOwnership(fakeDb([{ metadata: { embedChannelId: 'emb_1', visitorId: 'vis_a' } }]), {
          conversationId: 'conv_1',
          channelId: 'emb_1',
          visitorId: 'vis_b',
        }),
      'FORBIDDEN',
    );
    await expect(
      assertEmbedConversationOwnership(fakeDb([{ metadata: { embedChannelId: 'emb_1', visitorId: 'vis_a' } }]), {
        conversationId: 'conv_1',
        channelId: 'emb_1',
        visitorId: 'vis_a',
      }),
    ).resolves.toBeUndefined();
  });

  test('sets dynamic frame-ancestors on GET /embed/:token and bypasses global cors on OPTIONS /api/embed/:token/*', async () => {
    const findSpy = spyOn(repo.embedChannels, 'findEmbedChannelByPublicToken').mockResolvedValue({
      id: 'emb_1',
      agentId: 'agt_1',
      agentName: '客服专家',
      name: '官网挂件',
      publicToken: 'emb_tok_public',
      createdBy: 'biz_alice',
      enabled: true,
      allowedOrigins: ['https://docs.example.com'],
      welcomeMessage: '你好',
      theme: 'system',
      rateLimitPerMinute: 20,
      rateLimitPerDay: 500,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    try {
      const app = new Hono<HttpEnv>();
      const appCtx = {
        db: {} as Database,
        client: {} as RequestContext['client'],
        config: {
          NODE_ENV: 'test',
          APP_SECRET_KEY,
          REDIS_URL: 'redis://127.0.0.1:6379',
          CORS_ORIGINS: 'http://localhost:5173',
          SELF_URL: 'http://127.0.0.1:3000',
        } as Config,
        log: silentLogger,
        auth: {} as AuthService,
        authenticate: async () => undefined,
        passwordCrypto: {} as RequestContext['passwordCrypto'],
      };
      const security = createSecurity(appCtx);
      app.use('*', async (c, next) => {
        const req = makeReqContext({
          request: c.req.raw,
          config: appCtx.config,
          responseHeaders: new Headers(),
        });
        c.set('context', req);
        await next();
        req.responseHeaders.forEach((v, k) => {
          if (k !== 'set-cookie') c.header(k, v);
        });
      });
      app.onError((error, c) => {
        const body = errorProblem(c.get('context').requestId, error);
        return c.body(JSON.stringify(body), body.status as ContentfulStatusCode, {
          'content-type': 'application/problem+json; charset=utf-8',
        });
      });
      for (const mw of security.middleware) app.use('*', mw);
      registerEmbedHttp(app, { timeout: () => undefined });
      app.get('/embed/:token', (c) => c.html('<!doctype html><html><body>embed</body></html>'));

      const pageRes = await app.fetch(new Request('http://127.0.0.1:3000/embed/emb_tok_public'));
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get('content-security-policy')).toContain(
        "frame-ancestors 'self' https://docs.example.com",
      );
      expect(pageRes.headers.get('x-frame-options')).toBeNull();

      const preflightOk = await app.fetch(
        new Request('http://127.0.0.1:3000/api/embed/emb_tok_public/chat', {
          method: 'OPTIONS',
          headers: { origin: 'https://docs.example.com', 'access-control-request-method': 'POST' },
        }),
      );
      expect(preflightOk.status).toBe(204);
      expect(preflightOk.headers.get('access-control-allow-origin')).toBe('https://docs.example.com');

      const preflightBlocked = await app.fetch(
        new Request('http://127.0.0.1:3000/api/embed/emb_tok_public/chat', {
          method: 'OPTIONS',
          headers: { origin: 'https://evil.example.org', 'access-control-request-method': 'POST' },
        }),
      );
      expect(preflightBlocked.status).toBe(403);
    } finally {
      findSpy.mockRestore();
    }
  });

  test('enforces minute and day sliding-window limits with Retry-After seconds', async () => {
    const allowed = await checkEmbedRateLimit({
      redisUrl: 'redis://unused',
      channelId: 'emb_1',
      clientIp: '203.0.113.10',
      perMinute: 20,
      perDay: 500,
      evalScript: async (keys, args) => {
        expect(keys).toEqual(['embed:rl:min:emb_1:203.0.113.10', 'embed:rl:day:emb_1:203.0.113.10']);
        expect(args[3]).toBe('20');
        expect(args[5]).toBe('500');
        return [1, 0, 0];
      },
    });
    expect(allowed).toEqual({ allowed: true });

    const minuteBlocked = await checkEmbedRateLimit({
      redisUrl: 'redis://unused',
      channelId: 'emb_1',
      clientIp: '203.0.113.10',
      perMinute: 2,
      perDay: 500,
      evalScript: async () => [0, 1, 14_200],
    });
    expect(minuteBlocked).toEqual({ allowed: false, limitKind: 'minute', retryAfterSeconds: 15 });

    const dayBlocked = await checkEmbedRateLimit({
      redisUrl: 'redis://unused',
      channelId: 'emb_1',
      clientIp: '203.0.113.10',
      perMinute: 20,
      perDay: 100,
      evalScript: async () => [0, 2, 3_600_000],
    });
    expect(dayBlocked).toEqual({ allowed: false, limitKind: 'day', retryAfterSeconds: 3600 });
  });
});

describe('chat enhancements: exportConversation restricted guard, contextRefs, and suggestions', () => {
  test('blocks exporting data_domain_restricted conversations with FORBIDDEN', async () => {
    const getConvSpy = spyOn(repo.chat, 'getConversation').mockResolvedValue({
      id: 'conv_restricted_1',
      agentId: 'agt_1',
      title: '受限报表分析',
      createdBy: 'biz_alice',
      dataDomainRestricted: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    } as unknown as Awaited<ReturnType<typeof repo.chat.getConversation>>);
    const restrictedSpy = spyOn(repo.chat, 'isConversationDataDomainRestricted').mockResolvedValue(true);
    try {
      const ctx = makeReqContext();
      await expectAppError(() => exportConversation(ctx, 'conv_restricted_1'), 'FORBIDDEN');
    } finally {
      getConvSpy.mockRestore();
      restrictedSpy.mockRestore();
    }
  });

  test('blocks saveChatToKnowledge on restricted conversation even when only sourceMessageId is supplied', async () => {
    const getBaseSpy = spyOn(repo.knowledge, 'getBase').mockResolvedValue({
      id: 'kb_01h00000000000000000000001',
      ownerBusinessId: 'biz_alice',
      status: 'active',
      settings: {},
    } as unknown as Awaited<ReturnType<typeof repo.knowledge.getBase>>);
    const getConvSpy = spyOn(repo.chat, 'getConversation').mockResolvedValue({
      id: 'conv_01h00000000000000000000001',
      agentId: 'agt_1',
      title: '受限会话',
      createdBy: 'biz_alice',
      dataDomainRestricted: true,
      createdAt: new Date(),
    } as unknown as Awaited<ReturnType<typeof repo.chat.getConversation>>);
    const restrictedSpy = spyOn(repo.chat, 'isConversationDataDomainRestricted').mockResolvedValue(true);
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ conversationId: 'conv_01h00000000000000000000001' }],
          }),
        }),
      }),
    } as unknown as Database;
    const ctx = makeReqContext({
      db: fakeDb,
      principal: {
        kind: 'user',
        authUserId: 'usr_1',
        businessId: 'biz_alice',
        username: 'alice',
        name: 'Alice',
        roles: [],
        grants: [
          { permissionId: 'knowledge.content.manage', scope: 'own_data' },
          { permissionId: 'conversations.read', scope: 'own_data' },
        ],
      },
    });
    try {
      await expectAppError(
        () =>
          saveChatToKnowledge(ctx, {
            baseId: 'kb_01h00000000000000000000001',
            mode: 'document',
            title: '沉淀笔记',
            content: '内容',
            sourceMessageId: 'msg_01h00000000000000000000001',
          }),
        'FORBIDDEN',
      );
      await expectAppError(
        () =>
          saveChatToKnowledge(ctx, {
            baseId: 'kb_01h00000000000000000000001',
            mode: 'document',
            title: '沉淀笔记',
            content: '内容',
            sourceConversationId: 'conv_01h00000000000000000000002',
            sourceMessageId: 'msg_01h00000000000000000000001',
          }),
        'INVALID_INPUT',
      );
    } finally {
      getBaseSpy.mockRestore();
      getConvSpy.mockRestore();
      restrictedSpy.mockRestore();
    }
  });

  test('renders clean Markdown export including turns and knowledge citations', () => {
    const { filename, markdown } = renderConversationMarkdown({
      id: 'conv_1',
      title: '发布流程 / Q&A',
      agentName: '研发助手',
      exportedAt: new Date('2026-05-01T12:00:00.000Z'),
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: '怎么发布新版本？' },
          createdAt: new Date('2026-05-01T11:58:00Z'),
        },
        {
          role: 'tool',
          content: JSON.stringify({
            hits: [
              {
                documentId: 'kdoc_1',
                chunkId: 'kchk_1',
                title: '发布手册',
                heading: '灰度步骤',
                sourceUrl: 'https://docs.example.com/release',
              },
            ],
          }),
          createdAt: new Date('2026-05-01T11:58:10Z'),
        },
        {
          role: 'assistant',
          content: { type: 'text', text: '请先运行 `bun run ci:fast`，再合入主分支。' },
          createdAt: new Date('2026-05-01T11:58:20Z'),
        },
      ],
    });
    expect(filename).toBe('发布流程 _ Q&A.md');
    expect(markdown).toContain('# 发布流程 / Q&A');
    expect(markdown).toContain('研发助手');
    expect(markdown).toContain('## 用户');
    expect(markdown).toContain('## 助手');
    expect(markdown).toContain('**参考来源**');
    expect(markdown).toContain('发布手册 — 灰度步骤 ([来源](https://docs.example.com/release))');
  });

  test('formats structured [User Referenced Context] block and derives contextual follow-up suggestions', () => {
    const block = formatContextRefsBlock([
      { kind: 'knowledge_base', id: 'kb_1', label: '产品手册' },
      { kind: 'knowledge_document', id: 'kdoc_1', label: '计费说明', baseId: 'kb_1', baseName: '产品手册' },
      { kind: 'skill', id: 'skl_1', label: 'SQL 分析', slug: 'sql-analysis' },
    ]);
    expect(block).toContain('[User Referenced Context]');
    expect(block).toContain('Knowledge Base: 产品手册 (baseId: kb_1)');
    expect(block).toContain('Knowledge Document: 计费说明 (documentId: kdoc_1, baseId: kb_1, baseName: 产品手册)');
    expect(block).toContain('Skill: SQL 分析 (slug: sql-analysis, skillId: skl_1)');
    expect(block).toContain('[/User Referenced Context]');

    const suggestions = deriveFollowUpSuggestions({
      lastAssistantText:
        '### 灰度发布策略\n先在预发验证，再按 10% 流量逐步放量。\n### 回滚预案\n监控异常立即切回旧版本。',
      recentUserTexts: ['如何做灰度发布？'],
      sampleQuestions: ['灰度发布需要哪些监控指标？'],
    });
    expect(suggestions.length).toBeGreaterThanOrEqual(3);
    expect(suggestions.length).toBeLessThanOrEqual(4);
    expect(suggestions[0]).toBe('灰度发布需要哪些监控指标？');
  });
});

describe('personal env vars masking & model provider failover state', () => {
  test('masks env var values without ever leaking plaintext and rejects reserved keys on upsert', async () => {
    expect(maskEnvVarValue('')).toBe('••••');
    expect(maskEnvVarValue('abc')).toBe('••••');
    expect(maskEnvVarValue('123456')).toBe('••••');
    expect(maskEnvVarValue('sk-live-secret-9876')).toBe('••••9876');
    expect(maskEnvVarValue('sk-live-secret-9876')).not.toContain('sk-live');

    const ctx = makeReqContext();
    for (const key of ['NODE_OPTIONS', 'BUN_OPTIONS', 'BASH_ENV', 'GIT_SSH_COMMAND', 'ANTHROPIC_API_KEY']) {
      await expectAppError(
        () => upsertUserEnvVar(ctx, { key, value: 'val', scope: 'sandbox', description: null }),
        'INVALID_INPUT',
      );
    }
  });

  test('inherits knowledge base retrievalDefaults when external search params are omitted', () => {
    const inherited = resolveExternalSearchForBase(
      {
        retrievalDefaults: {
          topK: 15,
          rerank: false,
          kinds: ['faq'],
          minVectorScore: 0.45,
          rrfK: 60,
          onlyRecommended: true,
          faqPriority: true,
          faqDirectAnswerThreshold: 0.92,
          imageVectorMinScore: 0.25,
        },
      },
      { query: '报销流程' },
    );
    expect(inherited.limit).toBe(15);
    expect(inherited.rerank).toBe(false);
    expect(inherited.kinds).toEqual(['faq']);
    expect(inherited.minVectorScore).toBe(0.45);
    expect(inherited.faqPriority).toBe(true);

    const overridden = resolveExternalSearchForBase(
      {
        retrievalDefaults: {
          topK: 15,
          rerank: false,
          kinds: ['faq'],
          minVectorScore: 0.45,
          rrfK: 60,
          onlyRecommended: true,
          faqPriority: true,
          faqDirectAnswerThreshold: 0.92,
          imageVectorMinScore: 0.25,
        },
      },
      { query: '报销流程', topK: 5, rerank: true, kinds: ['document'] },
    );
    expect(overridden.limit).toBe(5);
    expect(overridden.rerank).toBe(true);
    expect(overridden.kinds).toEqual(['document']);
  });

  test('computes closed, open (with cooldown), and half_open provider circuit states', () => {
    const now = new Date('2026-06-01T10:00:00.000Z');
    expect(
      countConsecutiveFailures([
        { statusCode: 500, errorKind: 'server_error' },
        { statusCode: 502, errorKind: 'server_error' },
        { statusCode: 200, errorKind: null },
        { statusCode: 500, errorKind: 'server_error' },
      ]),
    ).toBe(2);

    const openItem = computeProviderFailoverItem({
      providerId: 'mp_1',
      name: 'Primary',
      enabled: true,
      priority: 10,
      lastError: 'HTTP 503',
      lastErrorAt: new Date(now.getTime() - 60_000),
      lastSuccessAt: null,
      recentRequests: 4,
      recentErrors: 4,
      consecutiveFailures: 3,
      now,
    });
    expect(openItem.state).toBe('open');
    expect(openItem.cooldownUntil).toBe(new Date(now.getTime() + 4 * 60_000).toISOString());

    const halfOpenItem = computeProviderFailoverItem({
      providerId: 'mp_2',
      name: 'Secondary',
      enabled: true,
      priority: 20,
      lastError: 'HTTP 503',
      lastErrorAt: new Date(now.getTime() - 10 * 60_000),
      lastSuccessAt: null,
      recentRequests: 6,
      recentErrors: 3,
      consecutiveFailures: 3,
      now,
    });
    expect(halfOpenItem.state).toBe('half_open');
    expect(halfOpenItem.cooldownUntil).toBeNull();
  });
});

describe('v1.knowledgeBases API token scope & allowedKnowledgeBaseIds enforcement', () => {
  test('enforces allowedKnowledgeBaseIds allowlist cleanly', () => {
    expect(() => ensureTokenKnowledgeBaseAllowed({ allowedKnowledgeBaseIds: null }, 'kb_any')).not.toThrow();
    expect(() => ensureTokenKnowledgeBaseAllowed({ allowedKnowledgeBaseIds: ['kb_a', 'kb_b'] }, 'kb_a')).not.toThrow();
    expect(() => ensureTokenKnowledgeBaseAllowed({ allowedKnowledgeBaseIds: ['kb_a'] }, 'kb_forbidden')).toThrow();
  });

  test('authApiToken validates knowledge.read / knowledge.write scope and baseId allowlist', async () => {
    const rawToken = 'atk_unit_test_kb_token';
    const tokenHash = sha256Hex(rawToken);
    const getTokenSpy = spyOn(repo.security, 'getApiTokenByHash').mockImplementation(async (_db, hash) =>
      hash === tokenHash
        ? ({
            id: 'tok_1',
            ownerBusinessId: 'biz_alice',
            scopes: ['knowledge.read'],
            allowedAgentIds: null,
            allowedKnowledgeBaseIds: ['kb_allowed'],
            maxConcurrentRuns: null,
            expiresAt: null,
            revokedAt: null,
            previousTokenExpiresAt: null,
          } as unknown as Awaited<ReturnType<typeof repo.security.getApiTokenByHash>>)
        : null,
    );
    const touchSpy = spyOn(repo.security, 'touchApiToken').mockResolvedValue(undefined);
    const getUserSpy = spyOn(repo.access, 'getAuthUserForPrincipal').mockResolvedValue({
      id: 'usr_1',
      businessId: 'biz_alice',
      name: 'Alice',
      username: 'alice',
      disabled: false,
    } as Awaited<ReturnType<typeof repo.access.getAuthUserForPrincipal>>);
    const getAccessSpy = spyOn(repo.access, 'getUserAccess').mockResolvedValue({
      roles: [],
      grants: [{ permissionId: 'knowledge.read', scope: 'own_data' }],
    });
    try {
      const makeAuthCtx = () =>
        makeReqContext({
          principal: null,
          request: new Request('http://127.0.0.1/api/v1/knowledge-bases', {
            headers: { authorization: `Bearer ${rawToken}` },
          }),
        });

      const okTok = await authApiToken(makeAuthCtx(), 'knowledge.read', { baseId: 'kb_allowed' });
      expect(okTok.id).toBe('tok_1');

      await expectAppError(() => authApiToken(makeAuthCtx(), 'knowledge.write', { baseId: 'kb_allowed' }), 'FORBIDDEN');
      await expectAppError(() => authApiToken(makeAuthCtx(), 'knowledge.read', { baseId: 'kb_denied' }), 'FORBIDDEN');
    } finally {
      getTokenSpy.mockRestore();
      touchSpy.mockRestore();
      getUserSpy.mockRestore();
      getAccessSpy.mockRestore();
    }
  });
});
