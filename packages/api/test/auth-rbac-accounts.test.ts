import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { newId, repo } from '@agentport/db';
import {
  ACCESS_SCOPES,
  type AccessScope,
  type Account,
  type Agent,
  PERMISSIONS,
  type PermissionId,
  type Role,
} from '@agentport/shared';
import { AUTH_COOKIE } from '../src/modules/auth/types.js';
import {
  cleanup,
  createTestAccount,
  expectProblem,
  infraReady,
  loginAs,
  loginCookie,
  request,
  seedRun,
  setAgentMember,
  startApp,
  type TestApp,
  testConfig,
  unique,
} from './helpers.js';

const ready = await infraReady;

interface RoleMatrix {
  revision: number;
  roles: Role[];
}

describe.skipIf(!ready)('auth, rbac, accounts, personal scope and audit', () => {
  const config = testConfig();
  let app: TestApp;
  let adminCookie: string;
  const createdAgents: string[] = [];
  const createdBusinessIds: string[] = [];
  const createdAuditTargets: string[] = [];

  beforeAll(async () => {
    app = await startApp();
    adminCookie = await loginCookie(app);
  });

  afterAll(async () => {
    await cleanup(app, { agentSlugs: createdAgents });
    if (createdAuditTargets.length > 0) {
      await app.client.unsafe('delete from audit_log where target = any($1::text[])', [
        app.client.array(createdAuditTargets, 'TEXT'),
      ]);
    }
    if (createdBusinessIds.length > 0) {
      const ids = app.client.array(createdBusinessIds, 'TEXT');
      await app.client.unsafe('delete from memory_changes where business_id = any($1::text[])', [
        ids,
      ]);
      await app.client.unsafe('delete from user_preferences where business_id = any($1::text[])', [
        ids,
      ]);
      await app.client.unsafe('delete from user_roles where business_id = any($1::text[])', [ids]);
      await app.client.unsafe('delete from "user" where business_id = any($1::text[])', [ids]);
    }
    await app.close();
  });

  const mutateMatrix = async (
    transform: (current: RoleMatrix) => Array<{
      id?: string;
      name: string;
      grants: Array<{ permissionId: PermissionId; scope: AccessScope }>;
    }>,
  ): Promise<RoleMatrix> => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const current = await request(app, {
        method: 'GET',
        url: '/api/roles',
        headers: { cookie: adminCookie },
      });
      expect(current.statusCode, current.body).toBe(200);
      const matrix = current.json<RoleMatrix>();
      const res = await request(app, {
        method: 'PUT',
        url: '/api/roles',
        headers: { cookie: adminCookie },
        payload: { expectedRevision: matrix.revision, roles: transform(matrix) },
      });
      if (res.statusCode === 409) continue;
      expect(res.statusCode, res.body).toBe(200);
      return res.json<RoleMatrix>();
    }
    throw new Error('role matrix stayed stale after retries');
  };

  it('1. 登录、会话鉴权（GET /api/auth/me）、登出清 Cookie 及未登录 401', async () => {
    const anonMe = await request(app, { method: 'GET', url: '/api/auth/me' });
    expect(anonMe.statusCode).toBe(200);
    expect(anonMe.json()).toEqual({ authenticated: false });

    const anonProtected = await request(app, { method: 'GET', url: '/api/accounts' });
    expectProblem(anonProtected, 'UNAUTHORIZED');

    const badLogin = await request(app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: config.ADMIN_USER, password: 'wrong-password' },
    });
    expect(badLogin.statusCode).toBe(401);
    expect(badLogin.cookies.find((c) => c.name === AUTH_COOKIE)).toBeUndefined();

    const loginRes = await request(app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: config.ADMIN_USER, password: config.ADMIN_PASSWORD },
    });
    expect(loginRes.statusCode, loginRes.body).toBe(200);
    expect(loginRes.json()).toEqual({ ok: true });
    const sessionCookie = loginRes.cookies.find((c) => c.name === AUTH_COOKIE);
    expect(sessionCookie?.value).toBeTruthy();
    expect(sessionCookie?.httpOnly).toBe(true);
    expect(sessionCookie?.sameSite).toBe('Lax');

    const cookieHeader = `${AUTH_COOKIE}=${sessionCookie?.value ?? ''}`;
    const me = await request(app, {
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieHeader },
    });
    expect(me.statusCode, me.body).toBe(200);
    const meBody = me.json<{
      authenticated: boolean;
      user: { businessId: string; username: string };
      roles: Array<{ systemKey: string | null }>;
      grants: Array<{ scope: string }>;
    }>();
    expect(meBody).toMatchObject({
      authenticated: true,
      user: { businessId: 'bootstrap-admin', username: config.ADMIN_USER },
      roles: [{ systemKey: 'admin' }],
    });
    expect(meBody.grants).toHaveLength(PERMISSIONS.length);
    expect(meBody.grants.every((grant) => grant.scope === 'platform')).toBe(true);

    const logout = await request(app, {
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: cookieHeader },
    });
    expect(logout.statusCode, logout.body).toBe(200);
    expect(logout.json()).toEqual({ ok: true });
    expect(logout.cookies.find((c) => c.name === AUTH_COOKIE)?.value).toBe('');

    const afterLogout = await request(app, {
      method: 'GET',
      url: '/api/accounts',
      headers: { cookie: cookieHeader },
    });
    expectProblem(afterLogout, 'UNAUTHORIZED');
  });

  it('2. 账户创建、停用（旧会话立即失效）与同 businessId 重建恢复业务归属/角色', async () => {
    const account = await createTestAccount(app, adminCookie, { name: '待停用用户' });
    createdBusinessIds.push(account.businessId);

    const meBefore = await request(app, {
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: account.cookie },
    });
    expect(meBefore.json<{ authenticated: boolean }>().authenticated).toBe(true);

    const disableRes = await request(app, {
      method: 'PATCH',
      url: `/api/accounts/${encodeURIComponent(account.businessId)}/status`,
      headers: { cookie: adminCookie },
      payload: { status: 'disabled' },
    });
    expect(disableRes.statusCode, disableRes.body).toBe(200);
    expect(disableRes.json<Account>().status).toBe('disabled');

    const oldSessionAfterDisable = await request(app, {
      method: 'GET',
      url: '/api/me/memory',
      headers: { cookie: account.cookie },
    });
    expectProblem(oldSessionAfterDisable, 'UNAUTHORIZED');

    const deniedLogin = await request(app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: account.username, password: account.password },
    });
    expect(deniedLogin.statusCode).toBe(401);

    await app.client.unsafe(
      'insert into user_preferences (business_id, content, revision) values ($1, $2, 0)',
      [account.businessId, 'preserved-personal-note'],
    );

    const deleted = await request(app, {
      method: 'DELETE',
      url: `/api/accounts/${encodeURIComponent(account.businessId)}`,
      headers: { cookie: adminCookie },
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json()).toEqual({ ok: true });

    const conflictWithoutRestore = await request(app, {
      method: 'POST',
      url: '/api/accounts',
      headers: { cookie: adminCookie },
      payload: {
        businessId: account.businessId,
        username: unique('norestore'),
        name: '未开启恢复',
        password: 'new-password-123',
        restore: false,
      },
    });
    expectProblem(conflictWithoutRestore, 'CONFLICT');

    const restoredUsername = unique('restored');
    const restored = await request(app, {
      method: 'POST',
      url: '/api/accounts',
      headers: { cookie: adminCookie },
      payload: {
        businessId: account.businessId,
        username: restoredUsername,
        name: '重建恢复用户',
        password: 'new-password-123',
        restore: true,
      },
    });
    expect(restored.statusCode, restored.body).toBe(201);
    expect(restored.json<Account>().roles).toEqual([
      { id: expect.any(String), name: '用户', systemKey: 'user' },
    ]);

    const restoredCookie = await loginAs(app, restoredUsername, 'new-password-123');
    const restoredMemory = await request(app, {
      method: 'GET',
      url: '/api/me/memory',
      headers: { cookie: restoredCookie },
    });
    expect(restoredMemory.statusCode, restoredMemory.body).toBe(200);
    expect(restoredMemory.json<{ content: string }>().content).toBe('preserved-personal-note');
    expectProblem(
      await request(app, {
        method: 'GET',
        url: '/api/me/memory',
        headers: { cookie: account.cookie },
      }),
      'UNAUTHORIZED',
    );
  });

  it('3. 角色功能权限矩阵与系统管理员不可降权保护', async () => {
    const rolesRes = await request(app, {
      method: 'GET',
      url: '/api/roles',
      headers: { cookie: adminCookie },
    });
    expect(rolesRes.statusCode, rolesRes.body).toBe(200);
    const matrix = rolesRes.json<RoleMatrix>();
    expect(
      matrix.roles
        .map((role) => role.systemKey)
        .filter((key) => key !== null)
        .sort(),
    ).toEqual(['admin', 'maintainer', 'owner', 'user']);

    const permRes = await request(app, {
      method: 'GET',
      url: '/api/permissions',
      headers: { cookie: adminCookie },
    });
    expect(permRes.statusCode, permRes.body).toBe(200);
    const catalog = permRes.json<{
      permissions: Array<{ id: string }>;
      scopes: Array<{ id: string; label: string }>;
    }>();
    expect(catalog.permissions.map((p) => p.id)).toEqual(PERMISSIONS.map((p) => p.id));
    expect(catalog.scopes).toEqual([...ACCESS_SCOPES]);

    const stale = await request(app, {
      method: 'PUT',
      url: '/api/roles',
      headers: { cookie: adminCookie },
      payload: {
        expectedRevision: matrix.revision + 999,
        roles: matrix.roles.map((r) => ({ id: r.id, name: r.name, grants: r.grants })),
      },
    });
    expectProblem(stale, 'CONFLICT');

    const roleName = unique('custom-role');
    const createdMatrix = await mutateMatrix((current) => [
      ...current.roles.map((r) => ({ id: r.id, name: r.name, grants: r.grants })),
      {
        name: roleName,
        grants: [{ permissionId: 'overview.read', scope: 'own_data' }],
      },
    ]);
    const createdRole = createdMatrix.roles.find((r) => r.name === roleName);
    expect(createdRole?.systemKey).toBeNull();
    expect(createdRole?.grants).toEqual([{ permissionId: 'overview.read', scope: 'own_data' }]);

    const tampered = await mutateMatrix((current) =>
      current.roles
        .filter((r) => r.id !== createdRole?.id)
        .map((r) =>
          r.systemKey === 'admin'
            ? { id: r.id, name: '平台管理员', grants: [] }
            : { id: r.id, name: r.name, grants: r.grants },
        ),
    );
    const adminRole = tampered.roles.find((r) => r.systemKey === 'admin');
    expect(adminRole?.grants).toHaveLength(PERMISSIONS.length);

    expectProblem(
      await request(app, {
        method: 'PATCH',
        url: '/api/accounts/bootstrap-admin/status',
        headers: { cookie: adminCookie },
        payload: { status: 'disabled' },
      }),
      'CONFLICT',
    );

    const userRole = tampered.roles.find((r) => r.systemKey === 'user');
    expectProblem(
      await request(app, {
        method: 'PUT',
        url: '/api/accounts/bootstrap-admin/roles',
        headers: { cookie: adminCookie },
        payload: { roleIds: [userRole?.id] },
      }),
      'CONFLICT',
    );
  });

  it('4. 对象级范围隔离（普通用户看不到他人私有会话/未授权专家，负责人可分配/维护本人专家，管理员跨用户读留审计）', async () => {
    const owner = await createTestAccount(app, adminCookie, { systemKeys: ['owner'] });
    const userA = await createTestAccount(app, adminCookie, { systemKeys: ['user'] });
    const userB = await createTestAccount(app, adminCookie, { systemKeys: ['user'] });
    createdBusinessIds.push(owner.businessId, userA.businessId, userB.businessId);

    const ownedSlug = unique('owned-agent');
    createdAgents.push(ownedSlug);
    const createOwned = await request(app, {
      method: 'POST',
      url: '/api/agents',
      headers: { cookie: owner.cookie },
      payload: { slug: ownedSlug, name: '负责人专家', systemPrompt: 'Initial prompt' },
    });
    expect(createOwned.statusCode, createOwned.body).toBe(201);
    const ownedAgent = createOwned.json<Agent>();

    await setAgentMember(app, owner.cookie, ownedAgent.id, userA.businessId, {
      canUse: true,
      canMaintain: false,
    });
    const patchedByOwner = await request(app, {
      method: 'PATCH',
      url: `/api/agents/${ownedAgent.id}`,
      headers: { cookie: owner.cookie },
      payload: { name: '负责人更新后的专家' },
    });
    expect(patchedByOwner.statusCode, patchedByOwner.body).toBe(200);

    const agentsForA = await request(app, {
      method: 'GET',
      url: '/api/agents',
      headers: { cookie: userA.cookie },
    });
    expect(agentsForA.statusCode, agentsForA.body).toBe(200);
    expect(
      agentsForA.json<{ items: Array<{ id: string }> }>().items.some((a) => a.id === ownedAgent.id),
    ).toBe(true);

    const agentsForB = await request(app, {
      method: 'GET',
      url: '/api/agents',
      headers: { cookie: userB.cookie },
    });
    expect(agentsForB.statusCode, agentsForB.body).toBe(200);
    expect(
      agentsForB.json<{ items: Array<{ id: string }> }>().items.some((a) => a.id === ownedAgent.id),
    ).toBe(false);
    expectProblem(
      await request(app, {
        method: 'POST',
        url: '/api/chat',
        headers: { cookie: userB.cookie },
        payload: { agentId: ownedAgent.id, message: 'unauthorized chat' },
      }),
      'NOT_FOUND',
    );

    const { runId: runA, conversationId: convA } = await seedRun(app, ownedAgent.id, {
      subject: { kind: 'user', businessId: userA.businessId },
    });
    const { conversationId: convB } = await seedRun(app, ownedAgent.id, {
      subject: { kind: 'user', businessId: userB.businessId },
    });

    const listA = await request(app, {
      method: 'GET',
      url: '/api/conversations',
      headers: { cookie: userA.cookie },
    });
    const idsForA = listA.json<{ items: Array<{ id: string }> }>().items.map((row) => row.id);
    expect(idsForA).toContain(convA);
    expect(idsForA).not.toContain(convB);

    expectProblem(
      await request(app, {
        method: 'GET',
        url: `/api/conversations/${convA}`,
        headers: { cookie: userB.cookie },
      }),
      'NOT_FOUND',
    );
    expectProblem(
      await request(app, {
        method: 'GET',
        url: `/api/runs/${runA}`,
        headers: { cookie: userB.cookie },
      }),
      'NOT_FOUND',
      'run',
    );

    const adminRead = await request(app, {
      method: 'GET',
      url: `/api/runs/${runA}`,
      headers: { cookie: adminCookie },
    });
    expect(adminRead.statusCode, adminRead.body).toBe(200);
    createdAuditTargets.push(runA);

    const auditRows = await app.client.unsafe<
      Array<{ actor: string; actor_kind: string; subject_business_id: string | null }>
    >(
      `select actor, actor_kind, subject_business_id from audit_log
        where action = 'access.cross_user.runs.read' and target = $1`,
      [runA],
    );
    expect(
      auditRows.some(
        (row) =>
          row.actor === 'bootstrap-admin' &&
          row.actor_kind === 'user' &&
          row.subject_business_id === userA.businessId,
      ),
    ).toBe(true);
  });

  it('5. 个人模块隔离（个人资料、个人记忆、本人使用记录仅限当前 businessId）', async () => {
    const alice = await createTestAccount(app, adminCookie, {
      name: 'Alice 初始',
      systemKeys: ['user'],
    });
    const bob = await createTestAccount(app, adminCookie, {
      name: 'Bob 初始',
      systemKeys: ['user'],
    });
    createdBusinessIds.push(alice.businessId, bob.businessId);

    const slug = unique('personal-agent');
    createdAgents.push(slug);
    const agentRes = await request(app, {
      method: 'POST',
      url: '/api/agents',
      headers: { cookie: adminCookie },
      payload: { slug, name: '个人数据专家', systemPrompt: 'help' },
    });
    const agentId = agentRes.json<{ id: string }>().id;

    const profileRes = await request(app, {
      method: 'PATCH',
      url: '/api/me/profile',
      headers: { cookie: alice.cookie },
      payload: { name: 'Alice 已修改' },
    });
    expect(profileRes.statusCode, profileRes.body).toBe(200);
    expect(profileRes.json<{ name: string }>().name).toBe('Alice 已修改');

    const bobMe = await request(app, {
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: bob.cookie },
    });
    expect(bobMe.json<{ user: { name: string } }>().user.name).toBe('Bob 初始');

    const writeAliceMemory = await request(app, {
      method: 'PUT',
      url: '/api/me/memory',
      headers: { cookie: alice.cookie },
      payload: { content: 'Alice 专属偏好', expectedRevision: 0 },
    });
    expect(writeAliceMemory.statusCode, writeAliceMemory.body).toBe(200);

    const readAliceMemory = await request(app, {
      method: 'GET',
      url: '/api/me/memory',
      headers: { cookie: alice.cookie },
    });
    expect(readAliceMemory.json<{ content: string }>().content).toBe('Alice 专属偏好');

    const readBobMemory = await request(app, {
      method: 'GET',
      url: '/api/me/memory',
      headers: { cookie: bob.cookie },
    });
    expect(readBobMemory.json<{ content: string }>().content).toBe('');

    const { runId: aliceRun } = await seedRun(app, agentId, {
      subject: { kind: 'user', businessId: alice.businessId },
    });
    const { runId: bobRun } = await seedRun(app, agentId, {
      subject: { kind: 'user', businessId: bob.businessId },
    });
    await app.client.unsafe(
      "update agent_runs set status = 'succeeded', input_tokens = 120, output_tokens = 80, cost_usd = '0.05' where id = $1",
      [aliceRun],
    );
    await app.client.unsafe(
      "update agent_runs set status = 'succeeded', input_tokens = 500, output_tokens = 300, cost_usd = '0.25' where id = $1",
      [bobRun],
    );

    const aliceRuns = await request(app, {
      method: 'GET',
      url: '/api/me/runs',
      headers: { cookie: alice.cookie },
    });
    expect(aliceRuns.statusCode, aliceRuns.body).toBe(200);
    expect(aliceRuns.json<{ items: Array<{ id: string }> }>().items.map((r) => r.id)).toEqual([
      aliceRun,
    ]);

    const bobRuns = await request(app, {
      method: 'GET',
      url: '/api/me/runs',
      headers: { cookie: bob.cookie },
    });
    expect(bobRuns.statusCode, bobRuns.body).toBe(200);
    expect(bobRuns.json<{ items: Array<{ id: string }> }>().items.map((r) => r.id)).toEqual([
      bobRun,
    ]);

    const aliceUsage = await request(app, {
      method: 'GET',
      url: '/api/me/usage?days=7',
      headers: { cookie: alice.cookie },
    });
    expect(aliceUsage.statusCode, aliceUsage.body).toBe(200);
    expect(
      aliceUsage.json<{ runCount: number; inputTokens: number; outputTokens: number }>(),
    ).toMatchObject({
      runCount: 1,
      inputTokens: 120,
      outputTokens: 80,
    });
  });

  it('6. 审计日志写入与导出', async () => {
    const target = unique('audit-target');
    const otherTarget = unique('audit-other');
    createdAuditTargets.push(target, otherTarget);

    const requestId = newId('run');
    await repo.audit.writeAudit(app.db, app.log, {
      actor: 'bootstrap-admin',
      action: 'agent.updated',
      target,
      input: { secretNote: 'hashed-only' },
      status: 'ok',
      durationMs: 18,
      requestId,
    });
    await repo.audit.writeAudit(app.db, app.log, {
      actor: 'bootstrap-admin',
      action: 'agent.updated',
      target: otherTarget,
      status: 'ok',
    });

    expectProblem(await request(app, { method: 'GET', url: '/api/audit/export' }), 'UNAUTHORIZED');

    const listed = await request(app, {
      method: 'GET',
      url: `/api/audit?target=${encodeURIComponent(target)}`,
      headers: { cookie: adminCookie },
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const listItems = listed.json<{ items: Array<{ target: string; action: string }> }>().items;
    expect(listItems).toHaveLength(1);
    expect(listItems[0]).toMatchObject({ target, action: 'agent.updated' });

    const exported = await request(app, {
      method: 'GET',
      url: `/api/audit/export?target=${encodeURIComponent(target)}`,
      headers: { cookie: adminCookie },
    });
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.headers.get('cache-control')).toBe('no-store');
    expect(exported.headers.get('x-content-type-options')).toBe('nosniff');
    expect(exported.headers.get('content-disposition')).toContain('audit.json');
    const body = exported.json<{
      format: string;
      exportedAt: string;
      items: Array<{
        target: string;
        action: string;
        requestId: string | null;
        inputDigest: string | null;
      }>;
    }>();
    expect(body.format).toBe('agentport/audit@1');
    expect(Number.isNaN(Date.parse(body.exportedAt))).toBe(false);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      target,
      action: 'agent.updated',
      requestId,
    });
    expect(body.items[0]?.inputDigest).toBeTruthy();
    expect(exported.body).not.toContain('hashed-only');
  });
});
