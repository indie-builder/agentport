import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { AppError, hashMcpToken } from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import type { ApiTool, PermissionGrant, Principal } from '@agentport/shared';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import type { Config } from '../src/config.js';
import type { AuthService } from '../src/http/auth.js';
import type { AppContext, HttpEnv, RequestContext } from '../src/http/context.js';
import { errorProblem } from '../src/http/errors.js';
import {
  decodeZipEntries,
  encodePackage,
  encodePackageEntries,
  packBinaryZipVerified,
  packTextZipVerified,
  readZipUpload,
  zipEntriesAsync,
} from '../src/lib/package-zip.js';
import { ensureBootstrap } from '../src/modules/auth/bootstrap.js';
import { defaultPasswordCrypto, type PasswordCrypto } from '../src/modules/auth/password.js';
import { registerAuthRoutes } from '../src/modules/auth/routes.js';
import { openUiActionContent } from '../src/modules/chat/openui.js';
import * as faqIo from '../src/modules/knowledge/faq-io.js';
import { manifestSchema, PKG_FMT } from '../src/modules/knowledge/package-schema.js';
import { invalidatePendingWikiCount, searchKnowledge } from '../src/modules/knowledge/retrieval.js';
import { invalidateGeneratedToolsCache, serverMcpResponse } from '../src/modules/servers/mcp-endpoint.js';

const { normalizeFaqQuestion } = faqIo;

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });
const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  while (spies.length > 0) spies.pop()?.mockRestore();
  invalidateGeneratedToolsCache();
});

function makeTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    REDIS_URL: 'redis://127.0.0.1:6379',
    DATABASE_URL: 'postgres://agentport:agentport@127.0.0.1:5432/agentport',
    DB_POOL_MAX: 2,
    WORKSPACES_DIR: '/tmp',
    KNOWLEDGE_DIR: '/tmp',
    SANDBOX_IMAGE: 'agentport/sandbox:dev',
    SANDBOX_API_URL: 'http://127.0.0.1:3000',
    APP_SECRET_KEY,
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999',
    PORT: 3000,
    SELF_URL: 'http://127.0.0.1:3000',
    ADMIN_USER: 'admin',
    ADMIN_PASSWORD: 'test-admin-password-123',
    JWT_SECRET: '0123456789abcdef0123456789abcdef',
    CORS_ORIGINS: 'http://localhost:5173',
    APPROVAL_WAIT_MS: 60_000,
    GENERATED_PRIVATE_HOST_ALLOWLIST: '',
    MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST: '',
    KNOWLEDGE_PRIVATE_HOST_ALLOWLIST: '',
    WEBHOOK_PRIVATE_HOST_ALLOWLIST: '',
    WREN_RUNTIME_URL: '',
    DB_PREPARE: true,
    ...overrides,
  };
}

function makeRequestContext(overrides: Partial<RequestContext> = {}): RequestContext {
  const base: AppContext = {
    db: {} as Database,
    client: {} as AppContext['client'],
    config: makeTestConfig(),
    log: silentLogger,
    auth: {} as AuthService,
    authenticate: async () => undefined,
  };
  return {
    ...base,
    principal: null,
    requestId: 'req_test_1',
    request: new Request('http://127.0.0.1/api/bootstrap'),
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: performance.now(),
    limit: async () => undefined,
    limitGlobal: async () => undefined,
    ...overrides,
  };
}

async function expectReject(promise: Promise<unknown>, match?: string): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  if (match !== undefined) expect((err as AppError).message).toContain(match);
}

describe('package-zip async boundaries & security limits', () => {
  test('round-trips UTF-8 text and UNIX executable bit via async zip/unzip', async () => {
    const archive = await encodePackageEntries([
      { path: 'CLAUDE.md', content: '# 专家提示词\n你好世界', executable: false },
      { path: 'hooks/check.sh', content: '#!/bin/sh\necho ok\n', executable: true },
    ]);

    const entries = await decodeZipEntries(archive);
    expect(entries.get('CLAUDE.md')?.data.toString('utf8')).toBe('# 专家提示词\n你好世界');
    expect(entries.get('CLAUDE.md')?.executable).toBe(false);
    expect(entries.get('hooks/check.sh')?.data.toString('utf8')).toBe('#!/bin/sh\necho ok\n');
    expect(entries.get('hooks/check.sh')?.executable).toBe(true);

    const req = new Request('http://127.0.0.1/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: archive,
    });
    const uploaded = await readZipUpload(req, 'fallback');
    expect(uploaded.get('CLAUDE.md')?.content).toBe('# 专家提示词\n你好世界');
    expect(uploaded.get('hooks/check.sh')?.executable).toBe(true);
  });

  test('preserves __proto__ entries and supports store mode (level 0)', async () => {
    const protoArchive = await encodePackageEntries([
      { path: '__proto__', content: 'safe-value', executable: false },
      { path: 'note.txt', content: 'ok', executable: false },
    ]);
    const decoded = await decodeZipEntries(protoArchive);
    expect(decoded.get('__proto__')?.data.toString('utf8')).toBe('safe-value');
    expect(decoded.get('note.txt')?.data.toString('utf8')).toBe('ok');

    const compressible = new TextEncoder().encode('repeat '.repeat(200));
    const storeEntries = Object.create(null) as Record<string, Uint8Array>;
    storeEntries['big.txt'] = compressible;
    const stored = await zipEntriesAsync(storeEntries, 0);
    const deflated = await zipEntriesAsync(storeEntries, 6);
    expect(stored.byteLength).toBeGreaterThan(deflated.byteLength);
    expect((await decodeZipEntries(stored)).get('big.txt')?.data.equals(compressible)).toBe(true);
  });

  test('enforces path traversal, entry count, entry size, total size, content-type, and corrupt data checks', async () => {
    await expectReject(encodePackage({ '../escape.txt': 'nope' }));
    await expectReject(encodePackage({ '/abs.txt': 'nope' }));
    await expectReject(encodePackage({ 'a\\b.txt': 'nope' }));

    const twoFiles = await encodePackage({ 'a.txt': 'hello', 'b.txt': 'world!' });
    await expectReject(decodeZipEntries(twoFiles, { maxEntries: 1, maxUncompressedBytes: 1024 }), '文件数超过 1 个');
    await expectReject(
      decodeZipEntries(twoFiles, { maxEntries: 10, maxEntryBytes: 5, maxUncompressedBytes: 1024 }),
      '超过 5 字节',
    );
    await expectReject(decodeZipEntries(twoFiles, { maxEntries: 10, maxUncompressedBytes: 8 }), '总大小超过 8 字节');
    await expectReject(decodeZipEntries(Buffer.from('not-a-zip-archive')), '不是有效的 ZIP 包');

    await expectReject(
      readZipUpload(
        new Request('http://127.0.0.1/upload', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        'fallback',
      ),
      'application/zip',
    );

    await expectReject(
      packTextZipVerified([{ path: 'a.txt', content: 'abcdef', executable: false }], {
        maxBytes: 10,
        overMsg: 'too big',
        verifyPrefix: 'verify: ',
      }),
      'too big',
    );

    await expectReject(
      packBinaryZipVerified(
        { 'bin/data.bin': new Uint8Array(64) },
        {
          maxBytes: 1024,
          limits: { maxEntries: 10, maxEntryBytes: 32, maxUncompressedBytes: 1024 },
          label: '测试包',
          splitHint: '请拆分',
          verifyPrefix: 'verify: ',
        },
      ),
      '超过 32 字节',
    );
  });
});

describe('GET /api/bootstrap', () => {
  function createBootstrapApp(
    getSession: () => Promise<{ response: unknown; headers: Headers }>,
    principal: Principal | null = null,
  ) {
    const app = new Hono<HttpEnv>();
    const db = {} as Database;
    app.use('*', async (c, next) => {
      const ctx = makeRequestContext({
        db,
        principal,
        request: c.req.raw,
        auth: {
          api: { getSession },
        } as unknown as AuthService,
      });
      c.set('context', ctx);
      await next();
      ctx.responseHeaders.forEach((v, k) => {
        if (k !== 'set-cookie') c.header(k, v);
      });
      for (const cookie of ctx.responseHeaders.getSetCookie()) c.header('set-cookie', cookie, { append: true });
    });
    app.onError((error, c) => {
      const req = c.get('context');
      const body = errorProblem(req.requestId, error);
      return c.body(JSON.stringify(body), body.status as ContentfulStatusCode, {
        'content-type': 'application/problem+json; charset=utf-8',
      });
    });
    registerAuthRoutes(app, async () => undefined);
    return { app, db };
  }

  test('returns 401 with private, no-store when unauthenticated', async () => {
    const { app } = createBootstrapApp(async () => ({ response: null, headers: new Headers() }));
    const res = await app.request('http://127.0.0.1/api/bootstrap');
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  test('revokes sessions and returns 401 with private, no-store for disabled accounts', async () => {
    const revokeSpy = spyOn(repo.access, 'revokeAuthUserSessions').mockResolvedValue(undefined);
    spies.push(revokeSpy);
    const { app } = createBootstrapApp(async () => ({
      response: {
        session: { id: 'sess_dis' },
        user: { id: 'auth_u1', businessId: 'u_dis', username: 'dis', name: 'Disabled', disabled: true },
      },
      headers: new Headers(),
    }));

    const res = await app.request('http://127.0.0.1/api/bootstrap');
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(revokeSpy).toHaveBeenCalledTimes(1);
  });

  test('returns user, roles, grants, deduplicated permissions, and businessId-scoped unreadNotificationCount', async () => {
    const grants: PermissionGrant[] = [
      { permissionId: 'agents.read', scope: 'owned_agents' },
      { permissionId: 'agents.read', scope: 'authorized_agents' },
      { permissionId: 'conversations.read', scope: 'own_data' },
    ];
    const accessSpy = spyOn(repo.access, 'getUserAccess').mockResolvedValue({
      roles: [{ id: 'role_1', name: 'Member', systemKey: null }],
      grants,
    });
    const unreadSpy = spyOn(repo.notifications, 'unreadCount').mockResolvedValue(7);
    spies.push(accessSpy, unreadSpy);

    const sessionHeaders = new Headers();
    sessionHeaders.append('set-cookie', 'agentport.session_token=refreshed; Path=/; HttpOnly');
    const { app, db } = createBootstrapApp(async () => ({
      response: {
        session: { id: 'sess_ok' },
        user: { id: 'auth_u2', businessId: 'emp_42', username: 'alice', name: 'Alice', disabled: false },
      },
      headers: sessionHeaders,
    }));

    const res = await app.request('http://127.0.0.1/api/bootstrap');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('set-cookie')).toContain('agentport.session_token=refreshed');
    expect(await res.json()).toEqual({
      user: { businessId: 'emp_42', username: 'alice', name: 'Alice' },
      roles: [{ id: 'role_1', name: 'Member', systemKey: null }],
      grants,
      permissions: ['agents.read', 'conversations.read'],
      unreadNotificationCount: 7,
    });
    expect(accessSpy).toHaveBeenCalledWith(db, 'emp_42');
    expect(unreadSpy).toHaveBeenCalledWith(db, 'emp_42');
  });
});

describe('mcp-endpoint compiled tool cache & lazy faq-io opencc', () => {
  const sampleToolRow = {
    id: 'tool_1',
    serverId: 'srv_gen_1',
    name: 'get_ticket',
    description: 'Fetch ticket',
    method: 'GET' as const,
    pathTemplate: '/tickets/{id}',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    outputSchema: null,
    paramsIn: 'query' as const,
    enabled: true,
    approvalMode: 'allow' as const,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  function makeMcpToolsListRequest(token: string, runId?: string) {
    return new Request('http://127.0.0.1/mcp/srv_gen_1', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(runId ? { 'x-agentport-run-id': runId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
  }

  test('caches compiled generated tools by (serverId, updatedAt) and invalidates cleanly', async () => {
    let updatedAt = new Date('2026-06-01T00:00:00.000Z');
    const getServerSpy = spyOn(repo.servers, 'getServer').mockImplementation(async () => ({
      id: 'srv_gen_1',
      name: 'Support API',
      description: '',
      kind: 'generated',
      config: { baseUrl: 'https://api.example.com', mcpToken: 'secret-token' },
      secretsEncrypted: null,
      ownerBusinessId: 'emp_1',
      lastTestedAt: null,
      lastTestOk: null,
      lastToolCount: null,
      lastTestRuntimeEnvironment: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt,
    }));
    const listToolsSpy = spyOn(repo.servers, 'listApiTools').mockResolvedValue([sampleToolRow]);
    spies.push(getServerSpy, listToolsSpy);

    const ctx = makeRequestContext();
    const r1 = await serverMcpResponse(makeMcpToolsListRequest('secret-token'), ctx, 'srv_gen_1');
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain('get_ticket');
    expect(listToolsSpy).toHaveBeenCalledTimes(1);
    expect(getServerSpy).toHaveBeenCalledTimes(1);

    // Same (serverId, updatedAt) hits LRU cache without re-querying api_tools
    const r2 = await serverMcpResponse(makeMcpToolsListRequest('secret-token'), ctx, 'srv_gen_1');
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain('get_ticket');
    expect(listToolsSpy).toHaveBeenCalledTimes(1);

    // Rejects invalid bearer token even when compiled tools are cached
    await expectReject(serverMcpResponse(makeMcpToolsListRequest('wrong-token'), ctx, 'srv_gen_1'));

    // New updatedAt misses cache and reloads tools
    updatedAt = new Date('2026-06-01T00:05:00.000Z');
    const r3 = await serverMcpResponse(makeMcpToolsListRequest('secret-token'), ctx, 'srv_gen_1');
    expect(r3.status).toBe(200);
    expect(listToolsSpy).toHaveBeenCalledTimes(2);

    // Explicit invalidation clears cached entry for that serverId
    invalidateGeneratedToolsCache('srv_gen_1');
    const r4 = await serverMcpResponse(makeMcpToolsListRequest('secret-token'), ctx, 'srv_gen_1');
    expect(r4.status).toBe(200);
    expect(listToolsSpy).toHaveBeenCalledTimes(3);
  });

  test('authenticates run token per request and isolates run snapshot tool cache', async () => {
    const runToken = 'ephemeral-run-token';
    const snapTool: ApiTool = {
      id: 'tool_snap',
      serverId: 'srv_gen_1',
      name: 'snapshot_tool',
      description: 'Snapshot tool',
      method: 'GET',
      pathTemplate: '/snap',
      inputSchema: { type: 'object', properties: {} },
      paramsIn: 'query',
      enabled: true,
      approvalMode: 'allow',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const serverRow = {
      id: 'srv_gen_1',
      name: 'Support API',
      description: '',
      kind: 'generated' as const,
      config: { baseUrl: 'https://api.example.com', mcpToken: 'static-token' },
      secretsEncrypted: null,
      ownerBusinessId: 'emp_1',
      lastTestedAt: null,
      lastTestOk: null,
      lastToolCount: null,
      lastTestRuntimeEnvironment: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    };
    spies.push(
      spyOn(repo.servers, 'getServer').mockResolvedValue(serverRow),
      spyOn(repo.runs, 'getRunToken').mockResolvedValue({
        hash: hashMcpToken(runToken),
        expiresAt: new Date(Date.now() + 60_000),
      }),
      spyOn(repo.runs, 'getRunServerSnapshot').mockResolvedValue({
        id: serverRow.id,
        name: serverRow.name,
        kind: serverRow.kind,
        config: { baseUrl: 'https://api.example.com' },
        secretsEncrypted: null,
        updatedAt: serverRow.updatedAt.toISOString(),
        tools: [snapTool],
      }),
      spyOn(repo.runs, 'getRunAgentId').mockResolvedValue('agt_1'),
    );
    const listToolsSpy = spyOn(repo.servers, 'listApiTools').mockResolvedValue([sampleToolRow]);
    spies.push(listToolsSpy);

    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ status: 'running' }],
          }),
        }),
      }),
    } as unknown as Database;
    const ctx = makeRequestContext({ db: mockDb });

    const res = await serverMcpResponse(makeMcpToolsListRequest(runToken, 'run_42'), ctx, 'srv_gen_1');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('snapshot_tool');
    expect(listToolsSpy).toHaveBeenCalledTimes(0);
  });

  test('lazily initializes opencc-js in normalizeFaqQuestion', () => {
    expect(normalizeFaqQuestion('  繁體中文 測試 https://example.com/a ？ ')).toBe('繁体中文测试');
  });

  test('production password crypto has no fast$ fallback and bootstrap accepts injected PasswordCrypto', async () => {
    const hash = await defaultPasswordCrypto.hash('secret-password-123');
    expect(hash.startsWith('fast$')).toBe(false);
    expect(await defaultPasswordCrypto.verify({ hash, password: 'secret-password-123' })).toBe(true);
    await expect(
      defaultPasswordCrypto.verify({
        hash: `fast$${'a'.repeat(32)}$${'b'.repeat(64)}`,
        password: 'secret-password-123',
      }),
    ).rejects.toThrow('Invalid password hash');

    let capturedHash = '';
    spies.push(
      spyOn(repo.access, 'ensureBootstrap').mockImplementation(async (_db, opts) => {
        capturedHash = await opts.createPasswordHash();
      }),
    );
    const customCrypto: PasswordCrypto = {
      hash: async (pw) => `injected:${pw}`,
      verify: async ({ hash: h, password: pw }) => h === `injected:${pw}`,
    };
    await ensureBootstrap({} as Database, makeTestConfig(), customCrypto);
    expect(capturedHash).toBe('injected:test-admin-password-123');
  });

  test('openUiActionContent preserves top-level context only and never promotes params.context', () => {
    const nested = openUiActionContent({
      type: 'continue_conversation',
      message: 'go',
      params: { context: { fromParams: true }, step: 1 },
    });
    expect(nested[1].context).toBeUndefined();
    expect(nested[1].params).toEqual({ context: { fromParams: true }, step: 1 });

    const top = openUiActionContent({
      type: 'continue_conversation',
      message: 'go',
      params: { step: 2 },
      context: { fromTop: true },
    });
    expect(top[1].context).toEqual({ fromTop: true });
    expect(top[1].params).toEqual({ step: 2 });
  });

  test('knowledge package format uses agentport/knowledge@1 and rejects legacy pace/knowledge@1', () => {
    expect(PKG_FMT).toBe('agentport/knowledge@1');
    expect(manifestSchema.shape.format.safeParse('agentport/knowledge@1').success).toBe(true);
    expect(manifestSchema.shape.format.safeParse('pace/knowledge@1').success).toBe(false);
  });

  test('searchKnowledge uses single LATERAL plainto_tsquery, skips FAQ normalization when no FAQ hits, and caches pending wiki count', async () => {
    const dialect = new PgDialect();
    const normSpy = spyOn(faqIo, 'normalizeFaqQuestion');
    spies.push(normSpy);

    const executedSql: string[] = [];
    let pendingWikiCount = 2;
    let wikiCountQueries = 0;
    const mockDb = {
      execute: async (query: Parameters<typeof dialect.sqlToQuery>[0]) => {
        const compiled = dialect.sqlToQuery(query);
        executedSql.push(compiled.sql);
        if (compiled.sql.includes('select count(*)::int as count from knowledge_wiki_pages')) {
          wikiCountQueries += 1;
          return [{ count: pendingWikiCount }];
        }
        return [
          {
            chunk_id: 'kchk_1',
            document_id: 'kdoc_1',
            version_id: 'kdv_1',
            heading: null,
            content: 'hello world',
            page_from: null,
            page_to: null,
            title: 'Doc 1',
            source_url: null,
            metadata: {},
            content_kind: 'document',
            locator: null,
            parent_ordinal: null,
            wiki_page_id: null,
            wiki_version_id: null,
            rank: 0.5,
          },
        ];
      },
    } as unknown as Database;

    const base = {
      id: 'kb_cache_test',
      name: 'Test Base',
      description: '',
      status: 'active' as const,
      ownerBusinessId: 'biz_1',
      embeddingProfileId: 'kmp_1',
      rerankProfileId: null,
      settings: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as Parameters<typeof searchKnowledge>[4] extends infer P
      ? P extends { base?: infer B }
        ? NonNullable<B>
        : never
      : never;

    const r1 = await searchKnowledge(
      mockDb,
      base.id,
      { q: 'hello world', kinds: ['document', 'wiki'], rerank: false },
      { secretKey: APP_SECRET_KEY },
      { base, seg: 'hello world', embeddingProfile: null },
    );
    expect(r1.hits).toHaveLength(1);
    expect(r1.warnings.some((w) => w.code === 'wiki_index_pending' && w.message.includes('2 个'))).toBe(true);
    expect(normSpy).toHaveBeenCalledTimes(0);
    expect(wikiCountQueries).toBe(1);

    const ftsSql = executedSql.find((s) => s.includes('plainto_tsquery'))!;
    expect(ftsSql).toContain('cross join lateral (select plainto_tsquery(');
    expect(ftsSql.match(/plainto_tsquery\(/g)).toHaveLength(1);

    // Second search within TTL reuses cached pending count
    pendingWikiCount = 0;
    const r2 = await searchKnowledge(
      mockDb,
      base.id,
      { q: 'hello world', kinds: ['document', 'wiki'], rerank: false },
      { secretKey: APP_SECRET_KEY },
      { base, seg: 'hello world', embeddingProfile: null },
    );
    expect(wikiCountQueries).toBe(1);
    expect(r2.warnings.some((w) => w.code === 'wiki_index_pending')).toBe(true);

    // Explicit invalidation refreshes pending count from DB
    invalidatePendingWikiCount(mockDb, base.id);
    const r3 = await searchKnowledge(
      mockDb,
      base.id,
      { q: 'hello world', kinds: ['document', 'wiki'], rerank: false },
      { secretKey: APP_SECRET_KEY },
      { base, seg: 'hello world', embeddingProfile: null },
    );
    expect(wikiCountQueries).toBe(2);
    expect(r3.warnings.some((w) => w.code === 'wiki_index_pending')).toBe(false);
  });
});
