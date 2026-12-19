import { describe, expect, spyOn, test } from 'bun:test';
import { tmpdir } from 'node:os';

import { AppError, INVALID_CURSOR_MESSAGE } from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, repo, schema, type Transaction } from '@agentport/db';
import { decodeCursor, encodeCursor, type PermissionGrant, type Principal } from '@agentport/shared';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  accessFilter,
  agentAccess,
  authorize,
  authorizeObject,
  authorizeResourceAccess,
  getCachedUserAccess,
  hasPermission,
  invalidateUserAccessCache,
  principalOf,
  requirePermission,
  requireResource,
  requireUser,
  resourceAccessFilter,
} from '../src/http/access.js';
import { loadPrincipal } from '../src/http/api-token.js';
import { auditedMutation } from '../src/http/audit.js';
import type { AuthService } from '../src/http/auth.js';
import type { RequestContext } from '../src/http/context.js';
import {
  ACCOUNT_DISABLED_MESSAGE,
  errorProblem,
  FORBIDDEN_MESSAGE,
  NOT_LOGGED_IN_MESSAGE,
  OBJECT_MISSING_MESSAGE,
} from '../src/http/errors.js';
import {
  collectPages,
  cursorOption,
  invalidCursor,
  mapPage,
  pageOptions,
  requireCursorPage,
} from '../src/http/pagination.js';
import { authenticate } from '../src/modules/auth/session.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const dialect = new PgDialect();
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });

async function captureError(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected promise to reject');
}

function captureSyncError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected function to throw');
}

interface FakeAccessDbState {
  agents?: Array<{
    id: string;
    isDefault: boolean;
    ownerBusinessId: string | null;
    visibility: string;
    publishedVersion: number | null;
    enabled: boolean;
    archivedAt: Date | null;
    deletedAt: Date | null;
  }>;
  agentMembers?: Array<{
    agentId: string;
    businessId: string;
    canUse: boolean;
    canMaintain: boolean;
  }>;
  resourceGrants?: Array<{
    resourceKind: string;
    resourceId: string;
    businessId: string;
    canUse: boolean;
    canManage: boolean;
  }>;
  userRoles?: Array<{
    businessId: string;
    roleId: string;
    name: string;
    systemKey: 'admin' | 'user' | 'owner' | 'maintainer' | null;
    permissionId: string | null;
    scope: string | null;
  }>;
  authUsers?: Array<{
    id: string;
    businessId: string;
    username: string | null;
    name: string;
    disabled: boolean;
  }>;
  audits?: Array<Record<string, unknown>>;
  revokedSessionUserIds?: string[];
  userAccessSelectCalls?: number;
  resourceGrantSelectCalls?: number;
}

function makeAccessFakeDb(state: FakeAccessDbState): Database {
  const dbObj: object = {
    select: (cols?: Record<string, unknown>) => {
      let table: unknown = null;
      let whereSql: SQL | undefined;
      const run = async (): Promise<Array<Record<string, unknown>>> => {
        const q = whereSql ? dialect.sqlToQuery(whereSql) : { sql: '', params: [] as unknown[] };
        if (table === schema.agents) {
          const agentId = q.params[0];
          return (state.agents ?? []).filter((a) => a.id === agentId);
        }
        if (table === schema.agentMembers) {
          const [agentId, biz] = q.params;
          return (state.agentMembers ?? []).filter((m) => m.agentId === agentId && m.businessId === biz);
        }
        if (table === schema.resourceGrants) {
          state.resourceGrantSelectCalls = (state.resourceGrantSelectCalls ?? 0) + 1;
          const [kind, p1, p2] = q.params;
          const matched = (state.resourceGrants ?? []).filter((g) => {
            if (g.resourceKind !== kind) return false;
            if (q.sql.includes('"resource_id"')) return g.resourceId === p1 && g.businessId === p2;
            if (q.sql.includes('"can_manage"') && !q.sql.includes('"can_use"'))
              return g.businessId === p1 && g.canManage;
            return g.businessId === p1 && (g.canUse || g.canManage);
          });
          return cols && 'v' in cols ? matched.map((g) => ({ v: g.resourceId })) : matched;
        }
        if (table === schema.userRoles) {
          state.userAccessSelectCalls = (state.userAccessSelectCalls ?? 0) + 1;
          const biz = q.params[0];
          return (state.userRoles ?? []).filter((r) => r.businessId === biz);
        }
        if (table === schema.authUsers) {
          const biz = q.params[0];
          return (state.authUsers ?? []).filter((u) => u.businessId === biz);
        }
        if (table === schema.auditLog) {
          return [];
        }
        return [];
      };
      const chain = Object.assign(
        Promise.resolve().then(() => run()),
        {
          from: (t: unknown) => ((table = t), chain),
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: (w: SQL | undefined) => ((whereSql = w), chain),
          orderBy: () => chain,
          limit: () => chain,
        },
      );
      return chain;
    },
    insert: (table: unknown) => ({
      values: (vals: Record<string, unknown> | Array<Record<string, unknown>>) => {
        const rows = Array.isArray(vals) ? vals : [vals];
        if (table === schema.auditLog) {
          state.audits ??= [];
          state.audits.push(...rows);
        }
        const p = Promise.resolve(rows);
        return Object.assign(p, { returning: () => p });
      },
    }),
    delete: (table: unknown) => ({
      where: async (w: SQL | undefined) => {
        const q = w ? dialect.sqlToQuery(w) : { sql: '', params: [] as unknown[] };
        if (table === schema.authSessions && typeof q.params[0] === 'string') {
          state.revokedSessionUserIds ??= [];
          state.revokedSessionUserIds.push(q.params[0]);
        }
        return { count: 1 };
      },
    }),
    execute: async () => [],
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };
  const db = dbObj as Database;
  return db;
}

function makeUserPrincipal(
  businessId: string,
  grants: PermissionGrant[],
  overrides: Partial<Extract<Principal, { kind: 'user' }>> = {},
): Extract<Principal, { kind: 'user' }> {
  return {
    kind: 'user',
    authUserId: `auth_${businessId}`,
    businessId,
    username: businessId,
    name: businessId,
    roles: [{ id: 'role_1', name: 'Role', systemKey: null }],
    grants,
    ...overrides,
  };
}

function makeContext(
  db: Database,
  principal: Principal | null,
  overrides: Partial<RequestContext> = {},
): RequestContext {
  return {
    db,
    client: {} as RequestContext['client'],
    config: {
      WORKSPACES_DIR: tmpdir(),
      KNOWLEDGE_DIR: tmpdir(),
      APP_SECRET_KEY,
      NODE_ENV: 'test',
    } as RequestContext['config'],
    log: silentLogger,
    auth: {} as RequestContext['auth'],
    authenticate: async () => undefined,
    principal,
    requestId: 'req_access_1',
    request: new Request('http://127.0.0.1/api/test'),
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: 0,
    limit: async () => undefined,
    limitGlobal: async () => undefined,
    ...overrides,
  };
}

describe('http pagination helpers', () => {
  test('valid cursor roundtrips through encodeCursor/decodeCursor and requireCursorPage', () => {
    const cursor = encodeCursor(['2026-01-01T00:00:00.000Z', 'doc_123']);
    const decoded = decodeCursor(cursor, 2);
    expect(decoded).toEqual(['2026-01-01T00:00:00.000Z', 'doc_123']);

    const page = requireCursorPage(decoded ? { items: ['a', 'b'], nextCursor: cursor } : null);
    expect(page).toEqual({ items: ['a', 'b'], nextCursor: cursor });
  });

  test('malformed, tampered, or wrong-arity cursors produce AppError INVALID_INPUT at /cursor', () => {
    const validCursor = encodeCursor(['sort', 'id_1']);
    const badInputs = [
      '',
      'not-base64!!!',
      `${validCursor}=`,
      Buffer.from('{"not":"array"}').toString('base64url'),
      encodeCursor(['only-one']),
      encodeCursor(['one', 'two', 'three']),
      Buffer.from(JSON.stringify([123, 'id_1'])).toString('base64url'),
    ];

    for (const bad of badInputs) {
      const decoded = decodeCursor(bad, 2);
      expect(decoded).toBeNull();
      const err = captureSyncError(() => requireCursorPage(decoded ? { items: [], nextCursor: null } : null));
      expect(err).toBeInstanceOf(AppError);
      expect(err).toMatchObject({
        code: 'INVALID_INPUT',
        status: 400,
        path: '/cursor',
        message: INVALID_CURSOR_MESSAGE,
      });
      expect(errorProblem('req_cur_1', err)).toMatchObject({
        code: 'INVALID_INPUT',
        status: 400,
        path: '/cursor',
        requestId: 'req_cur_1',
      });
    }

    expect(captureSyncError(() => invalidCursor())).toMatchObject({
      code: 'INVALID_INPUT',
      status: 400,
      path: '/cursor',
    });
  });

  test('mapPage, cursorOption, and pageOptions handle defined, empty, and null inputs', () => {
    expect(mapPage({ items: [1, 2], nextCursor: 'c2' }, (n) => n * 10)).toEqual({
      items: [10, 20],
      nextCursor: 'c2',
    });
    expect(captureSyncError(() => mapPage(null, (x) => x))).toMatchObject({
      code: 'INVALID_INPUT',
      status: 400,
      path: '/cursor',
    });

    expect(cursorOption(undefined)).toEqual({});
    expect(cursorOption('')).toEqual({ cursor: '' });
    expect(cursorOption('c1')).toEqual({ cursor: 'c1' });

    expect(pageOptions({})).toEqual({});
    expect(pageOptions({ cursor: undefined, limit: undefined })).toEqual({});
    expect(pageOptions({ cursor: '', limit: 0 })).toEqual({ cursor: '', limit: 0 });
    expect(pageOptions({ cursor: 'next', limit: 50 })).toEqual({ cursor: 'next', limit: 50 });
  });

  test('collectPages aggregates pages, guards non-advancing cursors, and fails on null page', async () => {
    const seenCalls: Array<{ cursor?: string; limit?: number }> = [];
    const items = await collectPages(async (opts) => {
      seenCalls.push(opts);
      if (opts.cursor === undefined) return { items: ['p1-a', 'p1-b'], nextCursor: 'c2' };
      if (opts.cursor === 'c2') return { items: ['p2-a'], nextCursor: null };
      return null;
    });
    expect(items).toEqual(['p1-a', 'p1-b', 'p2-a']);
    expect(seenCalls).toEqual([{ limit: 200 }, { limit: 200, cursor: 'c2' }]);

    let repeatCalls = 0;
    const bounded = await collectPages(async (opts) => {
      repeatCalls += 1;
      if (opts.cursor === undefined) return { items: [1], nextCursor: 'stuck' };
      return { items: [2], nextCursor: 'stuck' };
    }, 25);
    expect(bounded).toEqual([1, 2]);
    expect(repeatCalls).toBe(2);

    expect(
      await captureError(
        collectPages(async (opts) => (opts.cursor === undefined ? { items: [1], nextCursor: 'bad' } : null)),
      ),
    ).toMatchObject({ code: 'INVALID_INPUT', status: 400, path: '/cursor' });
  });
});

describe('http access & auth boundary behavior', () => {
  test('requireUser rejects missing principal and service principal, and returns user principal', () => {
    const db = makeAccessFakeDb({});

    expect(captureSyncError(() => requireUser(makeContext(db, null)))).toMatchObject({
      code: 'UNAUTHORIZED',
      status: 401,
      message: NOT_LOGGED_IN_MESSAGE,
    });

    expect(captureSyncError(() => requireUser(makeContext(db, { kind: 'service', serviceId: 'mcp' })))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    const user = makeUserPrincipal('biz_u1', []);
    expect(requireUser(makeContext(db, user))).toBe(user);
  });

  test('authenticate & loadPrincipal reject missing sessions and disabled accounts while revoking sessions', async () => {
    const state: FakeAccessDbState = {
      authUsers: [
        { id: 'auth_disabled', businessId: 'biz_disabled', username: 'd1', name: 'Disabled', disabled: true },
        { id: 'auth_active', businessId: 'biz_active', username: 'a1', name: 'Active', disabled: false },
      ],
      userRoles: [
        {
          businessId: 'biz_active',
          roleId: 'role_user',
          name: 'User',
          systemKey: 'user',
          permissionId: 'agents.read',
          scope: 'authorized_agents',
        },
      ],
    };
    const db = makeAccessFakeDb(state);

    const makeAuthCtx = (sessionResponse: unknown) => {
      const authStub: object = {
        api: {
          getSession: async () => ({ response: sessionResponse, headers: new Headers() }),
        },
      };
      return makeContext(db, null, {
        auth: authStub as AuthService,
      });
    };

    const missingCtx = makeAuthCtx(null);
    expect(await captureError(authenticate(missingCtx))).toMatchObject({
      code: 'UNAUTHORIZED',
      status: 401,
      message: NOT_LOGGED_IN_MESSAGE,
    });
    expect(missingCtx.principal).toBeNull();

    const disabledCtx = makeAuthCtx({
      session: { id: 'sess_1' },
      user: { id: 'auth_disabled', businessId: 'biz_disabled', username: 'd1', name: 'Disabled', disabled: true },
    });
    expect(await captureError(authenticate(disabledCtx))).toMatchObject({
      code: 'UNAUTHORIZED',
      status: 401,
      message: ACCOUNT_DISABLED_MESSAGE,
    });
    expect(disabledCtx.principal).toBeNull();
    expect(state.revokedSessionUserIds).toEqual(['auth_disabled']);

    const activeCtx = makeAuthCtx({
      session: { id: 'sess_2' },
      user: { id: 'auth_active', businessId: 'biz_active', username: 'a1', name: 'Active', disabled: false },
    });
    await authenticate(activeCtx);
    expect(activeCtx.principal).toMatchObject({
      kind: 'user',
      businessId: 'biz_active',
      grants: [{ permissionId: 'agents.read', scope: 'authorized_agents' }],
    });

    expect(
      await captureError(loadPrincipal(makeContext(db, null), 'biz_disabled', 'API token 所属账户不可用')),
    ).toMatchObject({
      code: 'UNAUTHORIZED',
      status: 401,
      message: 'API token 所属账户不可用',
    });
    expect(
      await captureError(loadPrincipal(makeContext(db, null), 'biz_missing', 'API token 所属账户不可用')),
    ).toMatchObject({
      code: 'UNAUTHORIZED',
      status: 401,
      message: 'API token 所属账户不可用',
    });
  });

  test('hasPermission and requirePermission enforce permission grants', async () => {
    const db = makeAccessFakeDb({});
    const grantedCtx = makeContext(
      db,
      makeUserPrincipal('biz_1', [{ permissionId: 'skills.read', scope: 'own_data' }]),
    );
    const emptyCtx = makeContext(db, makeUserPrincipal('biz_1', []));

    expect(hasPermission(grantedCtx, 'skills.read')).toBe(true);
    expect(hasPermission(grantedCtx, 'skills.delete')).toBe(false);
    expect(await requirePermission(grantedCtx, 'skills.read')).toBeUndefined();
    expect(await captureError(requirePermission(emptyCtx, 'skills.read'))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
      message: FORBIDDEN_MESSAGE,
    });
  });

  test('authorize enforces collection-level scopes and resource object scopes without disclosing existence', async () => {
    const state: FakeAccessDbState = {
      resourceGrants: [
        { resourceKind: 'knowledge_base', resourceId: 'kb_read', businessId: 'biz_u1', canUse: true, canManage: false },
        { resourceKind: 'knowledge_base', resourceId: 'kb_mgr', businessId: 'biz_u1', canUse: false, canManage: true },
      ],
    };
    const db = makeAccessFakeDb(state);

    // Without resource: allows platform/own_data, denies resource-scoped-only grant
    expect(
      await authorize(
        makeContext(db, makeUserPrincipal('biz_u1', [{ permissionId: 'skills.read', scope: 'own_data' }])),
        'skills.read',
      ),
    ).toBeUndefined();
    expect(
      await captureError(
        authorize(
          makeContext(
            db,
            makeUserPrincipal('biz_u1', [{ permissionId: 'skills.read', scope: 'authorized_resources' }]),
          ),
          'skills.read',
        ),
      ),
    ).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // own_data: allows owner, denies non-owner with 404 NOT_FOUND
    const ownCtx = makeContext(
      db,
      makeUserPrincipal('biz_u1', [{ permissionId: 'knowledge.update', scope: 'own_data' }]),
    );
    expect(
      await authorize(ownCtx, 'knowledge.update', {
        objectId: 'kb_own',
        resource: { kind: 'knowledge_base', ownerBusinessId: 'biz_u1', level: 'manage' },
      }),
    ).toBeUndefined();
    expect(
      await captureError(
        authorize(ownCtx, 'knowledge.update', {
          objectId: 'kb_other',
          resource: { kind: 'knowledge_base', ownerBusinessId: 'biz_other', level: 'manage' },
        }),
      ),
    ).toMatchObject({ code: 'NOT_FOUND', status: 404, message: OBJECT_MISSING_MESSAGE });

    // authorized_resources: read allows canUse|canManage; manage requires canManage
    const grantedCtx = makeContext(
      db,
      makeUserPrincipal('biz_u1', [
        { permissionId: 'knowledge.read', scope: 'authorized_resources' },
        { permissionId: 'knowledge.update', scope: 'authorized_resources' },
      ]),
    );
    expect(
      await authorize(grantedCtx, 'knowledge.read', {
        objectId: 'kb_read',
        resource: { kind: 'knowledge_base', ownerBusinessId: 'biz_other', level: 'read' },
      }),
    ).toBeUndefined();
    expect(
      await captureError(
        authorize(grantedCtx, 'knowledge.update', {
          objectId: 'kb_read',
          resource: { kind: 'knowledge_base', ownerBusinessId: 'biz_other', level: 'manage' },
        }),
      ),
    ).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(
      await authorize(grantedCtx, 'knowledge.update', {
        objectId: 'kb_mgr',
        resource: { kind: 'knowledge_base', ownerBusinessId: 'biz_other', level: 'manage' },
      }),
    ).toBeUndefined();
    expect(
      await captureError(
        authorize(grantedCtx, 'knowledge.read', {
          resource: { kind: 'knowledge_base', ownerBusinessId: 'biz_other', level: 'read' },
        }),
      ),
    ).toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // platform: writes cross-user audit only when ownerBusinessId differs from actor
    const adminCtx = makeContext(
      db,
      makeUserPrincipal('biz_admin', [{ permissionId: 'knowledge.read', scope: 'platform' }]),
    );
    await authorize(adminCtx, 'knowledge.read', {
      objectId: 'kb_own_admin',
      resource: { kind: 'knowledge_base', ownerBusinessId: 'biz_admin', level: 'read' },
    });
    expect(state.audits ?? []).toHaveLength(0);

    await authorize(adminCtx, 'knowledge.read', {
      objectId: 'kb_user2',
      resource: { kind: 'knowledge_base', ownerBusinessId: 'biz_u2', level: 'read' },
    });
    expect(state.audits).toHaveLength(1);
    expect(state.audits?.[0]).toMatchObject({
      actor: 'biz_admin',
      actorKind: 'user',
      subjectBusinessId: 'biz_u2',
      action: 'access.cross_user.knowledge.read',
      target: 'kb_user2',
      status: 'ok',
      requestId: 'req_access_1',
    });
  });

  test('authorize enforces agent scopes (owned/maintained/authorized/platform), default & inactive agents, and privateContent', async () => {
    const state: FakeAccessDbState = {
      agents: [
        {
          id: 'ag_owned',
          isDefault: false,
          ownerBusinessId: 'biz_owner',
          visibility: 'private',
          publishedVersion: 1,
          enabled: true,
          archivedAt: null,
          deletedAt: null,
        },
        {
          id: 'ag_inactive',
          isDefault: false,
          ownerBusinessId: 'biz_owner',
          visibility: 'organization',
          publishedVersion: 1,
          enabled: true,
          archivedAt: new Date(),
          deletedAt: null,
        },
        {
          id: 'ag_org',
          isDefault: false,
          ownerBusinessId: 'biz_owner',
          visibility: 'organization',
          publishedVersion: 1,
          enabled: true,
          archivedAt: null,
          deletedAt: null,
        },
        {
          id: 'ag_default',
          isDefault: true,
          ownerBusinessId: null,
          visibility: 'organization',
          publishedVersion: 1,
          enabled: true,
          archivedAt: null,
          deletedAt: null,
        },
      ],
      agentMembers: [
        { agentId: 'ag_owned', businessId: 'biz_maint', canUse: false, canMaintain: true },
        { agentId: 'ag_owned', businessId: 'biz_user', canUse: true, canMaintain: false },
      ],
    };
    const db = makeAccessFakeDb(state);

    // Missing agent returns 404 even for platform admin
    const adminCtx = makeContext(
      db,
      makeUserPrincipal('biz_admin', [
        { permissionId: 'agents.use', scope: 'platform' },
        { permissionId: 'agents.config.update', scope: 'platform' },
        { permissionId: 'conversations.read', scope: 'platform' },
      ]),
    );
    expect(await captureError(authorize(adminCtx, 'agents.use', { agentId: 'ag_missing' }))).toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });

    // Inactive agent cannot be used with agents.use even by platform admin, though config update is allowed
    expect(await captureError(authorize(adminCtx, 'agents.use', { agentId: 'ag_inactive' }))).toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    await authorize(adminCtx, 'agents.config.update', { agentId: 'ag_inactive' });
    expect(state.audits).toHaveLength(1);
    expect(state.audits?.[0]).toMatchObject({
      actor: 'biz_admin',
      subjectBusinessId: 'biz_owner',
      action: 'access.cross_user.agents.config.update',
      target: 'ag_inactive',
    });

    // owned_agents vs maintained_agents vs authorized_agents
    const maintCtx = makeContext(
      db,
      makeUserPrincipal('biz_maint', [
        { permissionId: 'agents.delete', scope: 'owned_agents' },
        { permissionId: 'agents.config.update', scope: 'maintained_agents' },
      ]),
    );
    expect(await captureError(authorize(maintCtx, 'agents.delete', { agentId: 'ag_owned' }))).toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    expect(await authorize(maintCtx, 'agents.config.update', { agentId: 'ag_owned' })).toBeUndefined();

    const userCtx = makeContext(
      db,
      makeUserPrincipal('biz_user', [
        { permissionId: 'agents.use', scope: 'authorized_agents' },
        { permissionId: 'agents.config.update', scope: 'maintained_agents' },
      ]),
    );
    expect(await authorize(userCtx, 'agents.use', { agentId: 'ag_owned' })).toBeUndefined();
    expect(await authorize(userCtx, 'agents.use', { agentId: 'ag_org' })).toBeUndefined();
    expect(await captureError(authorize(userCtx, 'agents.config.update', { agentId: 'ag_owned' }))).toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });

    // Default agent grants read & use without explicit grant, but blocks config update
    const guestCtx = makeContext(db, makeUserPrincipal('biz_guest', []));
    expect(await authorize(guestCtx, 'agents.read', { agentId: 'ag_default' })).toBeUndefined();
    expect(await authorize(guestCtx, 'agents.use', { agentId: 'ag_default' })).toBeUndefined();
    expect(await captureError(authorize(guestCtx, 'agents.config.update', { agentId: 'ag_default' }))).toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });

    // privateContent checks createdBy via own_data or platform (ignoring agent relation)
    const convCtx = makeContext(
      db,
      makeUserPrincipal('biz_user', [{ permissionId: 'conversations.read', scope: 'own_data' }]),
    );
    expect(
      await authorize(convCtx, 'conversations.read', {
        agentId: 'ag_missing',
        createdBy: 'biz_user',
        privateContent: true,
      }),
    ).toBeUndefined();
    expect(
      await captureError(
        authorize(convCtx, 'conversations.read', {
          agentId: 'ag_owned',
          createdBy: 'biz_owner',
          privateContent: true,
        }),
      ),
    ).toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await authorize(adminCtx, 'conversations.read', {
      objectId: 'conv_1',
      agentId: 'ag_owned',
      createdBy: 'biz_user',
      privateContent: true,
    });
    expect(state.audits?.[1]).toMatchObject({
      actor: 'biz_admin',
      subjectBusinessId: 'biz_user',
      action: 'access.cross_user.conversations.read',
      target: 'conv_1',
    });
  });

  test('authorizeObject, authorizeResourceAccess, and requireResource mask existence gaps as 404', async () => {
    const db = makeAccessFakeDb({});
    const noPermCtx = makeContext(db, makeUserPrincipal('biz_1', []));
    const ownCtx = makeContext(db, makeUserPrincipal('biz_1', [{ permissionId: 'skills.read', scope: 'own_data' }]));

    // authorizeObject collapses FORBIDDEN and NOT_FOUND into custom 404
    expect(
      await captureError(
        authorizeObject(
          noPermCtx,
          'skills.read',
          { objectId: 'sk_1', resource: { kind: 'skill', ownerBusinessId: 'biz_2', level: 'read' } },
          '技能不存在',
          'skill',
        ),
      ),
    ).toMatchObject({ code: 'NOT_FOUND', status: 404, message: '技能不存在', resource: 'skill' });

    expect(
      await captureError(
        authorizeObject(
          ownCtx,
          'skills.read',
          { objectId: 'sk_1', resource: { kind: 'skill', ownerBusinessId: 'biz_2', level: 'read' } },
          '技能不存在',
          'skill',
        ),
      ),
    ).toMatchObject({ code: 'NOT_FOUND', status: 404, message: '技能不存在', resource: 'skill' });

    // authorizeObject rethrows UNAUTHORIZED without masking
    expect(
      await captureError(
        authorizeObject(
          makeContext(db, null),
          'skills.read',
          { objectId: 'sk_1', resource: { kind: 'skill', ownerBusinessId: 'biz_2', level: 'read' } },
          '技能不存在',
        ),
      ),
    ).toMatchObject({ code: 'UNAUTHORIZED', status: 401 });

    // authorizeResourceAccess checks permission first (403), then object scope (404)
    expect(
      await captureError(
        authorizeResourceAccess(
          noPermCtx,
          'skills.read',
          { kind: 'skill', resourceId: 'sk_1', ownerBusinessId: 'biz_2', level: 'read' },
          '技能不存在',
          'skill',
        ),
      ),
    ).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    expect(
      await captureError(
        authorizeResourceAccess(
          ownCtx,
          'skills.read',
          { kind: 'skill', resourceId: 'sk_1', ownerBusinessId: 'biz_2', level: 'read' },
          '技能不存在',
          'skill',
        ),
      ),
    ).toMatchObject({ code: 'NOT_FOUND', status: 404, message: '技能不存在', resource: 'skill' });

    // requireResource handles null row and returns authorized row
    expect(
      await captureError(requireResource(ownCtx, null, 'skills.read', 'skill', 'read', '技能不存在', 'skill')),
    ).toMatchObject({ code: 'NOT_FOUND', status: 404, message: '技能不存在', resource: 'skill' });

    const row = { id: 'sk_own', ownerBusinessId: 'biz_1', name: 'my-skill' };
    expect(await requireResource(ownCtx, row, 'skills.read', 'skill', 'read', '技能不存在', 'skill')).toBe(row);
  });

  test('accessFilter, resourceAccessFilter, and agentAccess compute effective scopes and permissions', async () => {
    const state: FakeAccessDbState = {
      agents: [
        {
          id: 'ag_default',
          isDefault: true,
          ownerBusinessId: null,
          visibility: 'organization',
          publishedVersion: 1,
          enabled: true,
          archivedAt: null,
          deletedAt: null,
        },
        {
          id: 'ag_inactive',
          isDefault: false,
          ownerBusinessId: 'biz_1',
          visibility: 'private',
          publishedVersion: 1,
          enabled: true,
          archivedAt: null,
          deletedAt: new Date(),
        },
      ],
      resourceGrants: [
        { resourceKind: 'knowledge_base', resourceId: 'kb_use', businessId: 'biz_1', canUse: true, canManage: false },
        { resourceKind: 'knowledge_base', resourceId: 'kb_mgr', businessId: 'biz_1', canUse: false, canManage: true },
      ],
    };
    const db = makeAccessFakeDb(state);

    const ctx = makeContext(
      db,
      makeUserPrincipal('biz_1', [
        { permissionId: 'knowledge.read', scope: 'own_data' },
        { permissionId: 'knowledge.read', scope: 'authorized_resources' },
        { permissionId: 'knowledge.read', scope: 'own_data' },
        { permissionId: 'agents.read', scope: 'owned_agents' },
        { permissionId: 'agents.use', scope: 'owned_agents' },
        { permissionId: 'agents.config.update', scope: 'owned_agents' },
      ]),
    );

    expect(accessFilter(ctx, 'knowledge.read')).toEqual({
      businessId: 'biz_1',
      scopes: ['own_data', 'authorized_resources'],
    });
    expect(captureSyncError(() => accessFilter(ctx, 'skills.read'))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    expect(await resourceAccessFilter(ctx, 'knowledge.read', 'knowledge_base', 'read')).toEqual({
      businessId: 'biz_1',
      platform: false,
      own: true,
      grantedIds: ['kb_use', 'kb_mgr'],
    });

    const callsBeforePlatform = state.resourceGrantSelectCalls ?? 0;
    const platformCtx = makeContext(
      db,
      makeUserPrincipal('biz_1', [{ permissionId: 'knowledge.read', scope: 'platform' }]),
    );
    expect(await resourceAccessFilter(platformCtx, 'knowledge.read', 'knowledge_base', 'read')).toEqual({
      businessId: 'biz_1',
      platform: true,
      own: false,
      grantedIds: [],
    });
    expect(state.resourceGrantSelectCalls ?? 0).toBe(callsBeforePlatform);

    expect(await agentAccess(ctx, 'ag_default')).toEqual({
      agentId: 'ag_default',
      permissionIds: ['agents.read', 'agents.use'],
    });
    expect(await agentAccess(ctx, 'ag_inactive')).toEqual({
      agentId: 'ag_inactive',
      permissionIds: ['agents.read', 'agents.config.update'],
    });
  });

  test('getCachedUserAccess, invalidateUserAccessCache, and principalOf cache and refresh user access', async () => {
    const state: FakeAccessDbState = {
      userRoles: [
        {
          businessId: 'biz_1',
          roleId: 'r_1',
          name: 'User',
          systemKey: 'user',
          permissionId: 'skills.read',
          scope: 'own_data',
        },
        {
          businessId: 'biz_2',
          roleId: 'r_1',
          name: 'User',
          systemKey: 'user',
          permissionId: 'skills.read',
          scope: 'own_data',
        },
      ],
    };
    const db = makeAccessFakeDb(state);

    const first = await getCachedUserAccess(db, 'biz_1');
    const second = await getCachedUserAccess(db, 'biz_1');
    expect(first).toEqual(second);
    expect(state.userAccessSelectCalls).toBe(1);

    invalidateUserAccessCache(db, 'biz_1');
    await getCachedUserAccess(db, 'biz_1');
    expect(state.userAccessSelectCalls).toBe(2);

    await getCachedUserAccess(db, 'biz_2');
    expect(state.userAccessSelectCalls).toBe(3);

    invalidateUserAccessCache(db, undefined, 5);
    await getCachedUserAccess(db, 'biz_1');
    await getCachedUserAccess(db, 'biz_2');
    expect(state.userAccessSelectCalls).toBe(5);

    const principal = await principalOf({ db }, { id: 'auth_1', businessId: 'biz_1', name: 'Alice', username: null });
    expect(principal).toEqual({
      kind: 'user',
      authUserId: 'auth_1',
      businessId: 'biz_1',
      username: '',
      name: 'Alice',
      roles: [{ id: 'r_1', name: 'User', systemKey: 'user' }],
      grants: [{ permissionId: 'skills.read', scope: 'own_data' }],
    });
  });
});

describe('auditedMutation transactional atomicity', () => {
  test('passes tx to run and writeAuditInTx on success and returns run result', async () => {
    const fakeTx = { marker: 'tx-1' } as unknown as Transaction;
    const db = {
      transaction: async <T>(fn: (tx: Transaction) => Promise<T>): Promise<T> => fn(fakeTx),
    } as unknown as Database;
    const ctx = makeContext(db, makeUserPrincipal('biz_aud', []), { requestId: 'req_aud_ok' });
    const spy = spyOn(repo.audit, 'writeAuditInTx').mockResolvedValue(undefined);
    const seen: { tx: Transaction | null } = { tx: null };
    try {
      const result = await auditedMutation(
        ctx,
        {
          domain: 'skill',
          action: 'created',
          target: (r: { id: string }) => r.id,
          input: (r: { slug: string }) => ({ slug: r.slug }),
        },
        async (tx) => {
          seen.tx = tx;
          return { id: 'sk_1', slug: 'demo' };
        },
      );
      expect(result).toEqual({ id: 'sk_1', slug: 'demo' });
      expect(seen.tx).toBe(fakeTx);
      expect(seen.tx).not.toBe(db as unknown as Transaction);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).toBe(fakeTx);
      expect(spy.mock.calls[0]?.[1]).toEqual({
        actor: 'biz_aud',
        action: 'skill.created',
        target: 'sk_1',
        input: { slug: 'demo' },
        status: 'ok',
        requestId: 'req_aud_ok',
      });
    } finally {
      spy.mockRestore();
    }
  });

  test('skips writeAuditInTx and propagates business error thrown by run', async () => {
    const fakeTx = { marker: 'tx-2' } as unknown as Transaction;
    const db = {
      transaction: async <T>(fn: (tx: Transaction) => Promise<T>): Promise<T> => fn(fakeTx),
    } as unknown as Database;
    const ctx = makeContext(db, makeUserPrincipal('biz_aud', []), { requestId: 'req_aud_err' });
    const spy = spyOn(repo.audit, 'writeAuditInTx').mockResolvedValue(undefined);
    const bizErr = new AppError('NOT_FOUND', '技能不存在');
    try {
      const caught = await captureError(
        auditedMutation(ctx, { domain: 'skill', action: 'deleted', target: 'sk_missing' }, async () => {
          throw bizErr;
        }),
      );
      expect(caught).toBe(bizErr);
      expect(spy).toHaveBeenCalledTimes(0);
    } finally {
      spy.mockRestore();
    }
  });

  test('skips writeAuditInTx and maps PG 23505 to AppError CONFLICT when conflict is configured', async () => {
    const fakeTx = { marker: 'tx-3' } as unknown as Transaction;
    const db = {
      transaction: async <T>(fn: (tx: Transaction) => Promise<T>): Promise<T> => fn(fakeTx),
    } as unknown as Database;
    const ctx = makeContext(db, makeUserPrincipal('biz_aud', []), { requestId: 'req_aud_dup' });
    const spy = spyOn(repo.audit, 'writeAuditInTx').mockResolvedValue(undefined);
    const uniqueMsg = '该 slug 已被其他技能占用，请换一个';
    try {
      const caught = await captureError(
        auditedMutation(
          ctx,
          { domain: 'skill', action: 'created', target: 'sk_dup', conflict: { unique: uniqueMsg } },
          async () => {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { errno: '23505' });
          },
        ),
      );
      expect(caught).toBeInstanceOf(AppError);
      expect(caught).toMatchObject({ code: 'CONFLICT', status: 409, message: uniqueMsg });
      expect(spy).toHaveBeenCalledTimes(0);
    } finally {
      spy.mockRestore();
    }
  });
});
