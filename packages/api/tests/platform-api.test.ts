import { describe, expect, spyOn, test } from 'bun:test';

import { isAppError, sha256Hex } from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import type { ErrorCode, Principal } from '@agentport/shared';

import type { Config } from '../src/config.js';
import { authApiToken, ensureTokenKnowledgeBaseAllowed } from '../src/http/api-token.js';
import type { AuthService } from '../src/http/auth.js';
import type { RequestContext } from '../src/http/context.js';
import { formatContextRefsBlock } from '../src/modules/chat/context-refs.js';
import {
  deriveFollowUpSuggestions,
  exportConversation,
  renderConversationMarkdown,
} from '../src/modules/chat/enhancements.js';
import {
  checkEmbedOrigin,
  checkEmbedRateLimit,
  normalizeAllowedOrigins,
} from '../src/modules/integrations/embed-http.js';
import { computeProviderFailoverItem, countConsecutiveFailures } from '../src/modules/model-providers/failover.js';
import { maskEnvVarValue } from '../src/modules/personal/env-vars.js';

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
  test('masks env var values without ever leaking plaintext', () => {
    expect(maskEnvVarValue('')).toBe('••••');
    expect(maskEnvVarValue('abc')).toBe('••••');
    expect(maskEnvVarValue('123456')).toBe('••••');
    expect(maskEnvVarValue('sk-live-secret-9876')).toBe('••••9876');
    expect(maskEnvVarValue('sk-live-secret-9876')).not.toContain('sk-live');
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
