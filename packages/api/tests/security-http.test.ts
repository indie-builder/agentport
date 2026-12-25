import { describe, expect, spyOn, test } from 'bun:test';

import { AppError } from '@agentport/core';
import * as coreLogger from '@agentport/core/logger';
import type { Database } from '@agentport/db';
import type { Principal } from '@agentport/shared';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';

import { buildApp, extractClientIp, shouldLogRequest } from '../src/app.js';

const { createServiceLogger } = coreLogger;
import type { Config } from '../src/config.js';
import type { AuthService } from '../src/http/auth.js';
import type { AppContext, HttpEnv, RequestContext } from '../src/http/context.js';
import { errorProblem, toAppError } from '../src/http/errors.js';
import { createSecurity } from '../src/http/security.js';
import { registerIntegrationsHttp } from '../src/modules/integrations/http.js';
import { registerServersHttp } from '../src/modules/servers/http.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });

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

function makeAppContext(overrides: Partial<AppContext> = {}): AppContext {
  return {
    db: {} as Database,
    client: {} as AppContext['client'],
    config: makeTestConfig(),
    log: silentLogger,
    auth: {} as AuthService,
    authenticate: async () => undefined,
    ...overrides,
  };
}

function attachProblemErrorHandler(app: Hono<HttpEnv>) {
  app.onError((error, c) => {
    const req = c.get('context');
    const body = errorProblem(req.requestId, error);
    return c.body(JSON.stringify(body), body.status as ContentfulStatusCode, {
      'content-type': 'application/problem+json; charset=utf-8',
    });
  });
}

describe('extractClientIp & request logging scope', () => {
  test('extracts rightmost non-empty X-Forwarded-For IP when TRUST_PROXY is enabled and ignores header when disabled', () => {
    const req = new Request('http://127.0.0.1/api/runs', {
      headers: { 'x-forwarded-for': '203.0.113.1, 198.51.100.77, ' },
    });

    expect(extractClientIp(req, true, '10.0.0.9')).toBe('198.51.100.77');
    expect(extractClientIp(req, false, '10.0.0.9')).toBe('10.0.0.9');
    expect(extractClientIp(new Request('http://127.0.0.1/api/runs'), true, '10.0.0.9')).toBe('10.0.0.9');
    expect(
      extractClientIp(
        new Request('http://127.0.0.1/api/runs', { headers: { 'x-forwarded-for': ' ,  ' } }),
        true,
        '10.0.0.9',
      ),
    ).toBe('10.0.0.9');
    expect(extractClientIp(new Request('http://127.0.0.1/api/runs'), false)).toBe('unknown');
  });

  test('logs /api/, /mcp, /mcp/:serverId, and /tool-approvals/ but excludes /health/', () => {
    expect(shouldLogRequest('/api/runs')).toBe(true);
    expect(shouldLogRequest('/mcp')).toBe(true);
    expect(shouldLogRequest('/mcp/srv_1')).toBe(true);
    expect(shouldLogRequest('/tool-approvals/run_1/srv_1/fetch')).toBe(true);
    expect(shouldLogRequest('/health/live')).toBe(false);
    expect(shouldLogRequest('/assets/index.js')).toBe(false);
  });

  test('buildApp allocates requestScopedLogger lazily only for logged requests', async () => {
    const childSpy = spyOn(coreLogger, 'requestScopedLogger');
    const stubDb = {
      transaction: async () => {
        throw new Error('no db in unit test');
      },
    } as unknown as Database;
    const runtime = await buildApp(makeTestConfig({ RATE_LIMIT_DISABLED: '1', LOG_LEVEL: 'error' }), {
      db: stubDb,
      client: { close: async () => undefined } as unknown as ReturnType<
        typeof import('@agentport/db').createDb
      >['client'],
    });
    try {
      const healthRes = await runtime.app.request('http://127.0.0.1/health/live');
      expect(healthRes.status).toBe(200);
      expect(childSpy).toHaveBeenCalledTimes(0);

      const assetRes = await runtime.app.request('http://127.0.0.1/assets/missing.js');
      expect(assetRes.status).toBe(404);
      expect(childSpy).toHaveBeenCalledTimes(0);

      const apiRes = await runtime.app.request('http://127.0.0.1/api/nonexistent');
      expect(apiRes.status).toBe(404);
      expect(childSpy).toHaveBeenCalledTimes(1);
    } finally {
      childSpy.mockRestore();
      await runtime.close();
    }
  });
});

describe('limitGlobal rate limiting across /api and /mcp', () => {
  type EvalRateLimits = (
    redisUrl: string,
    keys: readonly string[],
    maxes: readonly number[],
  ) => Promise<Array<[number, number]>>;

  function mountTestSecurityHono(
    evalRateLimits: EvalRateLimits,
    register: (app: Hono<HttpEnv>, appCtx: AppContext) => void,
    dbOverrides?: Database,
  ) {
    const appCtx = makeAppContext(dbOverrides ? { db: dbOverrides } : {});
    const sec = createSecurity(appCtx, { evalRateLimits });
    const app = new Hono<HttpEnv>();
    attachProblemErrorHandler(app);
    app.use('*', async (c, next) => {
      const req: RequestContext = {
        ...appCtx,
        principal: null,
        requestId: 'req_test_rl',
        request: c.req.raw,
        responseHeaders: new Headers(),
        remoteAddress: '198.51.100.25',
        startedAt: performance.now(),
        limit: (max, bucket) => sec.limit(c, max, bucket),
        limitGlobal: (routeLimit) => sec.limitGlobal(c, routeLimit),
      };
      c.set('context', req);
      await next();
      req.responseHeaders.forEach((v, k) => c.header(k, v));
    });
    register(app, appCtx);
    return app;
  }

  function setupSecurityApp(evalRateLimits: EvalRateLimits) {
    return mountTestSecurityHono(evalRateLimits, (app) => {
      app.all('/mcp', async (c) => {
        await c.get('context').limitGlobal({ max: 60, bucket: 'mcp:platform' });
        await c.get('context').limitGlobal();
        return c.json({ ok: true });
      });
      app.get('/api/runs', async (c) => {
        await c.get('context').limitGlobal();
        return c.json({ ok: true });
      });
      app.get('/health/live', async (c) => {
        await c.get('context').limitGlobal();
        return c.json({ ok: true });
      });
    });
  }

  function setupServersSecurityApp(evalRateLimits: EvalRateLimits) {
    const emptyDb = {
      select: () => {
        const p = Promise.resolve([]);
        const chain = Object.assign(p, {
          from: () => chain,
          where: () => chain,
          limit: () => chain,
        });
        return chain;
      },
    } as unknown as Database;
    return mountTestSecurityHono(
      evalRateLimits,
      (app, appCtx) => {
        registerServersHttp(app, { ...appCtx, invoker: { invoke: async () => '' } });
      },
      emptyDb,
    );
  }

  test('applies global 600/min bucket to /mcp and /api/* and skips /health/live', async () => {
    const calls: Array<{ keys: readonly string[]; maxes: readonly number[] }> = [];
    const app = setupSecurityApp(async (_url, keys, maxes) => {
      calls.push({ keys, maxes });
      return keys.map(() => [1, 60_000]);
    });

    expect((await app.request('http://127.0.0.1/mcp')).status).toBe(200);
    expect((await app.request('http://127.0.0.1/api/runs')).status).toBe(200);
    expect((await app.request('http://127.0.0.1/health/live')).status).toBe(200);

    expect(calls).toEqual([
      {
        keys: ['http:rl:global:600:ip:198.51.100.25', 'http:rl:mcp:platform:60:ip:198.51.100.25'],
        maxes: [600, 60],
      },
      { keys: ['http:rl:global:600:ip:198.51.100.25'], maxes: [600] },
    ]);
  });

  test('returns 429 RATE_LIMITED with Retry-After on /mcp and /api/* when global limit is exceeded', async () => {
    const app = setupSecurityApp(async (_url, keys) => keys.map(() => [601, 15_000]));

    for (const path of ['/mcp', '/api/runs']) {
      const res = await app.request(`http://127.0.0.1${path}`);
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('15');
      expect(res.headers.get('ratelimit-remaining')).toBe('0');
      const body = (await res.json()) as { code: string; status: number; retryable: boolean };
      expect(body.code).toBe('RATE_LIMITED');
      expect(body.status).toBe(429);
      expect(body.retryable).toBe(true);
    }
  });

  test('registerServersHttp invokes both global and mcp:server buckets on /mcp/:serverId and only mcp:server on /tool-approvals/...', async () => {
    const calls: Array<{ keys: readonly string[]; maxes: readonly number[] }> = [];
    const app = setupServersSecurityApp(async (_url, keys, maxes) => {
      calls.push({ keys, maxes });
      return keys.map(() => [1, 60_000]);
    });

    const mcpRes = await app.request('http://127.0.0.1/mcp/srv_1', { method: 'POST' });
    expect(mcpRes.status).toBe(404);

    const approvalRes = await app.request('http://127.0.0.1/tool-approvals/run_1/srv_1/fetch');
    expect(approvalRes.status).toBe(401);

    expect(calls).toEqual([
      {
        keys: ['http:rl:global:600:ip:198.51.100.25', 'http:rl:mcp:server:60:ip:198.51.100.25'],
        maxes: [600, 60],
      },
      {
        keys: ['http:rl:mcp:server:60:ip:198.51.100.25'],
        maxes: [60],
      },
    ]);
  });

  test('registerServersHttp returns 429 RATE_LIMITED with Retry-After on /mcp/:serverId when global or mcp:server limit is exceeded', async () => {
    const globalLimitedApp = setupServersSecurityApp(async () => [[601, 15_000]]);
    const globalRes = await globalLimitedApp.request('http://127.0.0.1/mcp/srv_1', { method: 'POST' });
    expect(globalRes.status).toBe(429);
    expect(globalRes.headers.get('retry-after')).toBe('15');
    expect(globalRes.headers.get('ratelimit-remaining')).toBe('0');
    expect((await globalRes.json()) as { code: string; status: number; retryable: boolean }).toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      retryable: true,
    });

    const serverLimitedApp = setupServersSecurityApp(async () => [
      [1, 60_000],
      [61, 20_000],
    ]);
    const serverRes = await serverLimitedApp.request('http://127.0.0.1/mcp/srv_1', { method: 'POST' });
    expect(serverRes.status).toBe(429);
    expect(serverRes.headers.get('retry-after')).toBe('20');
    expect(serverRes.headers.get('ratelimit-remaining')).toBe('0');
    expect((await serverRes.json()) as { code: string; status: number; retryable: boolean }).toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      retryable: true,
    });
  });
});

describe('AggregateError mapping in toAppError and errorProblem', () => {
  test('maps AggregateError containing AppError to its structured Problem instead of generic 500', () => {
    const agg = new AggregateError(
      [
        new AppError('CONFLICT_STALE', '版本冲突，请刷新重试', { resource: 'memory', resourceId: 'mem_1' }),
        new Error('journal cleanup failed'),
      ],
      'memory write failed and the original files could not be restored; journal kept',
    );

    const mapped = toAppError(agg);
    expect(mapped.code).toBe('CONFLICT_STALE');
    expect(mapped.status).toBe(409);
    expect(mapped.cause).toBe(agg);

    const problem = errorProblem('req_agg_1', agg);
    expect(problem).toMatchObject({
      code: 'CONFLICT_STALE',
      status: 409,
      message: '版本冲突，请刷新重试',
      resource: 'memory',
      resourceId: 'mem_1',
      requestId: 'req_agg_1',
    });
  });

  test('handles nested AggregateError, inner ZodError, and generic AggregateError safely', () => {
    const nested = new AggregateError(
      [
        new Error('disk error'),
        new AggregateError([new AppError('SERVICE_UNAVAILABLE', '依赖暂不可用', { retryable: true })]),
      ],
      'outer failure',
    );
    expect(errorProblem('req_agg_2', nested)).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
      message: '依赖暂不可用',
      retryable: true,
    });

    const parsed = z.object({ name: z.string().min(2, '名称太短') }).safeParse({ name: 'a' });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const zodAgg = new AggregateError([parsed.error, new Error('rollback failed')], 'validation rollback');
      expect(errorProblem('req_agg_3', zodAgg)).toMatchObject({
        code: 'INVALID_INPUT',
        status: 400,
        message: '名称太短',
        path: '/name',
        errors: [{ path: '/name', message: '名称太短' }],
      });
    }

    const genericAgg = new AggregateError([new Error('pg timeout'), new Error('unlink EPERM')], 'rollback failed');
    const genericMapped = toAppError(genericAgg);
    expect(genericMapped.code).toBe('INTERNAL_ERROR');
    expect(genericMapped.message).toBe('rollback failed');
    expect(errorProblem('req_agg_4', genericAgg)).toMatchObject({
      code: 'INTERNAL_ERROR',
      status: 500,
      message: 'Internal server error',
      errorCount: 2,
    });
    expect(errorProblem('req_agg_5', new AggregateError([], 'empty'))).toMatchObject({
      code: 'INTERNAL_ERROR',
      status: 500,
      message: 'Internal server error',
      errorCount: 0,
    });
  });
});

describe('/api/v1/events/stream Cookie auth permission check', () => {
  function setupEventsApp(authenticate: AppContext['authenticate']) {
    const limitCalls: number[] = [];
    const appCtx = makeAppContext({ authenticate });
    const app = new Hono<HttpEnv>();
    attachProblemErrorHandler(app);
    app.use('*', async (c, next) => {
      const req: RequestContext = {
        ...appCtx,
        principal: null,
        requestId: 'req_sse_auth',
        request: c.req.raw,
        responseHeaders: new Headers(),
        remoteAddress: '127.0.0.1',
        startedAt: performance.now(),
        limit: async () => undefined,
        limitGlobal: async () => {
          limitCalls.push(1);
        },
      };
      c.set('context', req);
      await next();
    });
    registerIntegrationsHttp(app, { timeout: () => undefined });
    return { app, limitCalls };
  }

  test('rejects Cookie session missing runs.read with 403 FORBIDDEN', async () => {
    const userWithoutRunsRead: Principal = {
      kind: 'user',
      authUserId: 'usr_1',
      businessId: 'biz_1',
      username: 'limited',
      name: 'Limited User',
      roles: [],
      grants: [{ permissionId: 'agents.read', scope: 'own_data' }],
    };
    const { app, limitCalls } = setupEventsApp(async (ctx) => {
      ctx.principal = userWithoutRunsRead;
    });

    const res = await app.request('http://127.0.0.1/api/v1/events/stream');
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string; status: number; requestId: string };
    expect(body.code).toBe('FORBIDDEN');
    expect(body.status).toBe(403);
    expect(body.requestId).toBe('req_sse_auth');
    expect(limitCalls).toHaveLength(1);
  });

  test('rejects unauthenticated Cookie request with 401 UNAUTHORIZED', async () => {
    const { app, limitCalls } = setupEventsApp(async () => {
      throw new AppError('UNAUTHORIZED', '请先登录');
    });

    const res = await app.request('http://127.0.0.1/api/v1/events/stream');
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string; status: number };
    expect(body.code).toBe('UNAUTHORIZED');
    expect(body.status).toBe(401);
    expect(limitCalls).toHaveLength(1);
  });
});
