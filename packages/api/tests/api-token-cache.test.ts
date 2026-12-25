import { describe, expect, spyOn, test } from 'bun:test';

import { isAppError, sha256Hex } from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, newId, repo } from '@agentport/db';
import type { ErrorCode, Principal } from '@agentport/shared';
import { call } from '@orpc/server';

import type { Config } from '../src/config.js';
import { authApiToken, invalidateApiTokenCache } from '../src/http/api-token.js';
import type { AuthService } from '../src/http/auth.js';
import type { RequestContext } from '../src/http/context.js';
import { authRouter } from '../src/modules/auth/router.js';
import { integrationsRouter } from '../src/modules/integrations/router.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });

function makeConfig(): Config {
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
  };
}

function makeCtx(db: Database, rawToken?: string, principal: Principal | null = null): RequestContext {
  return {
    db,
    client: {} as RequestContext['client'],
    config: makeConfig(),
    log: silentLogger,
    auth: {} as AuthService,
    authenticate: async () => undefined,
    principal,
    requestId: 'req_tok_cache',
    request: new Request('http://127.0.0.1/api/v1/agents', {
      headers: rawToken ? { authorization: `Bearer ${rawToken}` } : {},
    }),
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: performance.now(),
    limit: async () => undefined,
    limitGlobal: async () => undefined,
  };
}

type ApiTokenAuthRow = NonNullable<Awaited<ReturnType<typeof repo.security.getApiTokenByHash>>>;

function makeTokenRow(overrides: Partial<ApiTokenAuthRow> = {}): ApiTokenAuthRow {
  return {
    id: 'atk_1',
    ownerBusinessId: 'biz_alice',
    tokenHash: 'hash_default',
    previousTokenHash: null,
    scopes: ['agents.read'],
    allowedAgentIds: null,
    allowedKnowledgeBaseIds: null,
    maxConcurrentRuns: null,
    expiresAt: null,
    revokedAt: null,
    previousTokenExpiresAt: null,
    ...overrides,
  };
}

async function expectAppError(fn: () => Promise<unknown>, code: ErrorCode) {
  try {
    await fn();
  } catch (err) {
    expect(isAppError(err)).toBe(true);
    if (isAppError(err)) expect(err.code).toBe(code);
    return;
  }
  throw new Error(`expected AppError(${code})`);
}

function stubAuthUser(disabledByBiz: Record<string, boolean> = {}) {
  const userSpy = spyOn(repo.access, 'getAuthUserForPrincipal').mockImplementation(async (_db, biz) => ({
    id: `usr_${biz}`,
    businessId: biz,
    name: biz,
    username: biz,
    disabled: disabledByBiz[biz] ?? false,
  }));
  const accessSpy = spyOn(repo.access, 'getUserAccess').mockResolvedValue({
    roles: [],
    grants: [{ permissionId: 'agents.read', scope: 'own_data' }],
  });
  const touchSpy = spyOn(repo.security, 'touchApiToken').mockResolvedValue(undefined);
  return () => {
    userSpy.mockRestore();
    accessSpy.mockRestore();
    touchSpy.mockRestore();
  };
}

const adminPrincipal: Principal = {
  kind: 'user',
  authUserId: 'usr_admin',
  businessId: 'biz_alice',
  username: 'alice',
  name: 'Alice',
  roles: [],
  grants: [{ permissionId: 'integrations.manage', scope: 'platform' }],
};

describe('API token short-TTL cache & mutation invalidation', () => {
  test('cache hit skips second DB lookup and never caches invalid/revoked tokens', async () => {
    const db = {} as Database;
    const rawValid = 'atk_valid_cache_1';
    const rawRevoked = 'atk_revoked_cache_1';
    const hashValid = sha256Hex(rawValid);
    const hashRevoked = sha256Hex(rawRevoked);

    const getSpy = spyOn(repo.security, 'getApiTokenByHash').mockImplementation(async (_db, hash) => {
      if (hash === hashValid) return makeTokenRow({ id: 'atk_valid_1' });
      if (hash === hashRevoked) return makeTokenRow({ id: 'atk_rev_1', revokedAt: new Date() });
      return null;
    });
    const restore = stubAuthUser();
    try {
      const first = await authApiToken(makeCtx(db, rawValid), 'agents.read');
      const second = await authApiToken(makeCtx(db, rawValid), 'agents.read');
      expect(first.id).toBe('atk_valid_1');
      expect(second.id).toBe('atk_valid_1');
      expect(getSpy).toHaveBeenCalledTimes(1);

      await expectAppError(() => authApiToken(makeCtx(db, rawRevoked), 'agents.read'), 'UNAUTHORIZED');
      await expectAppError(() => authApiToken(makeCtx(db, rawRevoked), 'agents.read'), 'UNAUTHORIZED');
      expect(getSpy).toHaveBeenCalledTimes(3);
    } finally {
      invalidateApiTokenCache(db, { all: true });
      getSpy.mockRestore();
      restore();
    }
  });

  test('checks expiresAt on cache hit and evicts immediately without re-querying DB', async () => {
    const db = {} as Database;
    const raw = 'atk_expiring_1';
    const expiresAt = new Date(Date.now() + 5_000);
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;

    const getSpy = spyOn(repo.security, 'getApiTokenByHash').mockResolvedValue(
      makeTokenRow({ id: 'atk_exp', expiresAt }),
    );
    const restore = stubAuthUser();
    try {
      const ok = await authApiToken(makeCtx(db, raw), 'agents.read');
      expect(ok.id).toBe('atk_exp');
      expect(getSpy).toHaveBeenCalledTimes(1);

      fakeNow = expiresAt.getTime() + 1;
      await expectAppError(() => authApiToken(makeCtx(db, raw), 'agents.read'), 'UNAUTHORIZED');
      expect(getSpy).toHaveBeenCalledTimes(1);
    } finally {
      Date.now = realNow;
      invalidateApiTokenCache(db, { all: true });
      getSpy.mockRestore();
      restore();
    }
  });

  test('invalidateApiTokenCache scopes eviction by tokenId and ownerBusinessId', async () => {
    const db = {} as Database;
    const tA1 = 'atk_a1';
    const tA2 = 'atk_a2';
    const tB1 = 'atk_b1';
    const rows = new Map<string, ApiTokenAuthRow>([
      [sha256Hex(tA1), makeTokenRow({ id: 'tok_a1', ownerBusinessId: 'biz_a' })],
      [sha256Hex(tA2), makeTokenRow({ id: 'tok_a2', ownerBusinessId: 'biz_a' })],
      [sha256Hex(tB1), makeTokenRow({ id: 'tok_b1', ownerBusinessId: 'biz_b' })],
    ]);

    const getSpy = spyOn(repo.security, 'getApiTokenByHash').mockImplementation(
      async (_db, hash) => rows.get(hash) ?? null,
    );
    const restore = stubAuthUser();
    try {
      await authApiToken(makeCtx(db, tA1), 'agents.read');
      await authApiToken(makeCtx(db, tA2), 'agents.read');
      await authApiToken(makeCtx(db, tB1), 'agents.read');
      expect(getSpy).toHaveBeenCalledTimes(3);

      invalidateApiTokenCache(db, { tokenId: 'tok_a1' });
      await authApiToken(makeCtx(db, tA1), 'agents.read');
      await authApiToken(makeCtx(db, tA2), 'agents.read');
      await authApiToken(makeCtx(db, tB1), 'agents.read');
      expect(getSpy).toHaveBeenCalledTimes(4);

      invalidateApiTokenCache(db, { ownerBusinessId: 'biz_a' });
      await authApiToken(makeCtx(db, tA1), 'agents.read');
      await authApiToken(makeCtx(db, tA2), 'agents.read');
      await authApiToken(makeCtx(db, tB1), 'agents.read');
      expect(getSpy).toHaveBeenCalledTimes(6);
    } finally {
      invalidateApiTokenCache(db, { all: true });
      getSpy.mockRestore();
      restore();
    }
  });

  test('revoke, rotate, account disable, and account delete invalidate cached tokens immediately', async () => {
    const db = {} as Database;
    const revId = newId('apiToken');
    const rotId = newId('apiToken');
    const disId = newId('apiToken');
    const delId = newId('apiToken');
    const rawRev = 'atk_router_revoke';
    const rawRot = 'atk_router_rotate';
    const rawDis = 'atk_router_disable';
    const rawDel = 'atk_router_delete';
    const state = new Map<string, ApiTokenAuthRow | null>([
      [sha256Hex(rawRev), makeTokenRow({ id: revId, ownerBusinessId: 'biz_alice' })],
      [sha256Hex(rawRot), makeTokenRow({ id: rotId, ownerBusinessId: 'biz_alice' })],
      [sha256Hex(rawDis), makeTokenRow({ id: disId, ownerBusinessId: 'biz_dis' })],
      [sha256Hex(rawDel), makeTokenRow({ id: delId, ownerBusinessId: 'biz_del' })],
    ]);

    const getSpy = spyOn(repo.security, 'getApiTokenByHash').mockImplementation(
      async (_db, hash) => state.get(hash) ?? null,
    );
    const revokeSpy = spyOn(repo.security, 'revokeApiToken').mockResolvedValue(true);
    const rotateSpy = spyOn(repo.security, 'rotateApiToken').mockResolvedValue({
      id: rotId,
      name: 'rot',
      tokenPrefix: 'atk_new1',
      scopes: ['agents.read'],
      allowedAgentIds: null,
      allowedKnowledgeBaseIds: null,
      maxConcurrentRuns: null,
      expiresAt: null,
      previousTokenExpiresAt: null,
      revokedAt: null,
      lastUsedAt: null,
      createdAt: new Date(),
    });
    const statusSpy = spyOn(repo.access, 'setAccountStatus').mockResolvedValue({
      businessId: 'biz_dis',
      username: 'dis',
      name: 'Dis',
      status: 'disabled',
      roles: [],
      createdAt: new Date().toISOString(),
    });
    const deleteSpy = spyOn(repo.access, 'deleteAccount').mockResolvedValue(true);
    const auditSpy = spyOn(repo.audit, 'writeAudit').mockResolvedValue(undefined);
    const restore = stubAuthUser();
    try {
      for (const raw of [rawRev, rawRot, rawDis, rawDel]) {
        await authApiToken(makeCtx(db, raw), 'agents.read');
      }
      expect(getSpy).toHaveBeenCalledTimes(4);

      state.set(sha256Hex(rawRev), makeTokenRow({ id: revId, ownerBusinessId: 'biz_alice', revokedAt: new Date() }));
      await call(
        integrationsRouter.tokens.revoke,
        { params: { id: revId } },
        { context: makeCtx(db, undefined, adminPrincipal) },
      );
      await expectAppError(() => authApiToken(makeCtx(db, rawRev), 'agents.read'), 'UNAUTHORIZED');

      state.set(sha256Hex(rawRot), null);
      await call(
        integrationsRouter.tokens.rotate,
        { params: { id: rotId }, body: { gracePeriodHours: 0 } },
        { context: makeCtx(db, undefined, adminPrincipal) },
      );
      await expectAppError(() => authApiToken(makeCtx(db, rawRot), 'agents.read'), 'UNAUTHORIZED');

      state.set(sha256Hex(rawDis), makeTokenRow({ id: disId, ownerBusinessId: 'biz_dis', revokedAt: new Date() }));
      await call(
        authRouter.accounts.status,
        { params: { businessId: 'biz_dis' }, body: { status: 'disabled' } },
        { context: makeCtx(db, undefined, adminPrincipal) },
      );
      await expectAppError(() => authApiToken(makeCtx(db, rawDis), 'agents.read'), 'UNAUTHORIZED');

      state.set(sha256Hex(rawDel), makeTokenRow({ id: delId, ownerBusinessId: 'biz_del', revokedAt: new Date() }));
      await call(
        authRouter.accounts.delete,
        { params: { businessId: 'biz_del' } },
        { context: makeCtx(db, undefined, adminPrincipal) },
      );
      await expectAppError(() => authApiToken(makeCtx(db, rawDel), 'agents.read'), 'UNAUTHORIZED');
    } finally {
      invalidateApiTokenCache(db, { all: true });
      getSpy.mockRestore();
      revokeSpy.mockRestore();
      rotateSpy.mockRestore();
      statusSpy.mockRestore();
      deleteSpy.mockRestore();
      auditSpy.mockRestore();
      restore();
    }
  });

  test('in-flight DB lookup does not repopulate cache after concurrent invalidateApiTokenCache', async () => {
    const db = {} as Database;
    const raw = 'atk_toctou_1';
    const hash = sha256Hex(raw);
    let resolveFirst!: (row: ApiTokenAuthRow | null) => void;
    let calls = 0;

    const getSpy = spyOn(repo.security, 'getApiTokenByHash').mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(makeTokenRow({ id: 'atk_toctou', tokenHash: hash, revokedAt: new Date() }));
    });
    const restore = stubAuthUser();
    try {
      const pending = authApiToken(makeCtx(db, raw), 'agents.read');
      invalidateApiTokenCache(db, { tokenId: 'atk_toctou' });
      resolveFirst(makeTokenRow({ id: 'atk_toctou', tokenHash: hash }));
      await pending;

      await expectAppError(() => authApiToken(makeCtx(db, raw), 'agents.read'), 'UNAUTHORIZED');
      expect(getSpy).toHaveBeenCalledTimes(2);
    } finally {
      invalidateApiTokenCache(db, { all: true });
      getSpy.mockRestore();
      restore();
    }
  });

  test('evicts cached previousTokenHash when previousTokenExpiresAt elapses while keeping new tokenHash valid', async () => {
    const db = {} as Database;
    const rawPrev = 'atk_prev_grace';
    const rawNew = 'atk_new_active';
    const hashPrev = sha256Hex(rawPrev);
    const hashNew = sha256Hex(rawNew);
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;

    const graceExpiry = new Date(fakeNow + 2_000);
    const tokenExpiry = new Date(fakeNow + 60_000);
    const row = makeTokenRow({
      id: 'atk_rot_grace',
      tokenHash: hashNew,
      previousTokenHash: hashPrev,
      previousTokenExpiresAt: graceExpiry,
      expiresAt: tokenExpiry,
    });
    const getSpy = spyOn(repo.security, 'getApiTokenByHash').mockImplementation(async (_db, hash) => {
      if (hash === hashNew || hash === hashPrev) return row;
      return null;
    });
    const restore = stubAuthUser();
    try {
      expect((await authApiToken(makeCtx(db, rawPrev), 'agents.read')).id).toBe('atk_rot_grace');
      expect((await authApiToken(makeCtx(db, rawNew), 'agents.read')).id).toBe('atk_rot_grace');
      expect(getSpy).toHaveBeenCalledTimes(2);

      // Advance past previousTokenExpiresAt but before expiresAt.
      fakeNow = graceExpiry.getTime() + 1;
      await expectAppError(() => authApiToken(makeCtx(db, rawPrev), 'agents.read'), 'UNAUTHORIZED');
      expect((await authApiToken(makeCtx(db, rawNew), 'agents.read')).id).toBe('atk_rot_grace');
      expect(getSpy).toHaveBeenCalledTimes(2);

      // If DB somehow returns an already-expired previousTokenHash row, reject without caching.
      await expectAppError(() => authApiToken(makeCtx(db, rawPrev), 'agents.read'), 'UNAUTHORIZED');
      expect(getSpy).toHaveBeenCalledTimes(3);
    } finally {
      Date.now = realNow;
      invalidateApiTokenCache(db, { all: true });
      getSpy.mockRestore();
      restore();
    }
  });
});
