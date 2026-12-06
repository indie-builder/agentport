import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { newId, repo } from '@agentport/db';
import { ACCESS_SCOPES, type AccessScope, type PermissionId, PERMISSIONS, type Role } from '@agentport/shared';

import { loadConfig } from '../src/config.js';
import { createPasswordCrypto } from '../src/modules/auth/password.js';
import { AUTH_COOKIE } from '../src/modules/auth/types.js';
import { type IdObj, type Items, startSuite, T, type TestSuite } from './helpers.js';

const ready = await T.ready;
type RoleMatrix = { revision: number; roles: Role[] };
type Grant = { permissionId: PermissionId; scope: AccessScope };
type Draft = { id?: string; name: string; grants: Grant[] };

describe.skipIf(!ready)('auth, rbac, accounts, personal scope and audit', () => {
  let s: TestSuite;
  beforeAll(async () => {
    s = await startSuite();
  });
  afterAll(() => s.close());

  async function mutateMatrix(fn: (m: RoleMatrix) => Draft[]) {
    for (let i = 0; i < 20; i += 1) {
      const m = await s.get<RoleMatrix>('roles');
      const res = await s.raw('PUT', 'roles', { expectedRevision: m.revision, roles: fn(m) });
      if (res.statusCode === 409) continue;
      expect(res.statusCode, res.body).toBe(200);
      return res.json<RoleMatrix>();
    }
    throw new Error('role matrix stayed stale after retries');
  }

  it('1. 登录、会话鉴权（GET /api/auth/me）、登出清 Cookie 及未登录 401', async () => {
    expect(await s.anon.get('auth/me')).toEqual({ authenticated: false });
    await s.anon.prob('GET', 'accounts', 'UNAUTHORIZED');
    const creds = (password: string) => ({ username: s.cfg.ADMIN_USER, password });
    const bad = await s.anon.raw('POST', 'auth/login', creds('wrong-password'), 401);
    expect(bad.cookies.find((c) => c.name === AUTH_COOKIE)).toBeUndefined();
    const login = await s.anon.raw('POST', 'auth/login', creds(s.cfg.ADMIN_PASSWORD), 200);
    expect(login.json()).toEqual({ ok: true });
    const sc = login.cookies.find((c) => c.name === AUTH_COOKIE);
    const cookie = `${AUTH_COOKIE}=${sc?.value ?? ''}`;
    expect(sc).toMatchObject({ value: T.ne, httpOnly: true, sameSite: 'Lax' });
    const authed = s.anon.with({ cookie });
    const user = { businessId: 'bootstrap-admin', username: s.cfg.ADMIN_USER };
    const want = { authenticated: true, user, roles: [{ systemKey: 'admin' }] };
    const me = await T.has(authed.get<{ grants: Array<{ scope: string }> }>('auth/me'), want);
    expect(me.grants).toHaveLength(PERMISSIONS.length);
    expect(me.grants.every((g) => g.scope === 'platform')).toBe(true);
    const logout = await authed.raw('POST', 'auth/logout', undefined, 200);
    expect(logout.json()).toEqual({ ok: true });
    expect(logout.cookies.find((c) => c.name === AUTH_COOKIE)?.value).toBe('');
    await authed.prob('GET', 'accounts', 'UNAUTHORIZED');
  });

  it('2. 账户创建、停用（旧会话立即失效）与同 businessId 重建恢复业务归属/角色', async () => {
    const acc = await s.account(undefined, '待停用用户');
    const u = `accounts/${T.enc(acc.businessId)}`;
    await T.has(acc.api.get('auth/me'), { authenticated: true });
    await T.has(s.patch(`${u}/status`, { status: 'disabled' }), { status: 'disabled' });
    await acc.api.prob('GET', 'me/memory', 'UNAUTHORIZED');
    const badLogin = { username: acc.username, password: acc.password };
    await s.anon.raw('POST', 'auth/login', badLogin, 401);
    const note = 'preserved-personal-note';
    const qPref = 'insert into user_preferences (business_id, content, revision) values ($1, $2, 0)';
    await s.sql(qPref, [acc.businessId, note]);
    expect(await s.del(u, 200)).toEqual({ ok: true });
    const mk = (restore: boolean, username: string, name: string) => {
      const base = { businessId: acc.businessId, username, name };
      return { ...base, password: 'new-password-123', restore };
    };
    await s.prob('POST', 'accounts', 'CONFLICT', mk(false, T.u('norestore'), '未开启恢复'));
    const rName = T.u('restored');
    const role = { id: T.s, name: '用户', systemKey: 'user' };
    await T.has(s.post('accounts', mk(true, rName, '重建恢复用户')), { roles: [role] });
    const rApi = await s.login(rName, 'new-password-123');
    await T.has(rApi.get('me/memory'), { content: note });
    await acc.api.prob('GET', 'me/memory', 'UNAUTHORIZED');
  });

  it('3. 角色功能权限矩阵与系统管理员不可降权保护', async () => {
    const m = await s.get<RoleMatrix>('roles');
    const sysKeys = m.roles.map((r) => r.systemKey).filter((k) => k !== null);
    expect(sysKeys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(['admin', 'maintainer', 'owner', 'user']);
    const cat = await s.get<{ permissions: IdObj[]; scopes: unknown[] }>('permissions');
    expect(cat.permissions.map((p) => p.id)).toEqual(PERMISSIONS.map((p) => p.id));
    expect(cat.scopes).toEqual([...ACCESS_SCOPES]);
    const d = ({ id, name, grants }: Role) => ({ id, name, grants });
    const stale = { expectedRevision: m.revision + 999, roles: m.roles.map(d) };
    await s.prob('PUT', 'roles', 'CONFLICT', stale);
    const rn = T.u('custom-role');
    const grants: Grant[] = [{ permissionId: 'overview.read', scope: 'own_data' }];
    const created = await mutateMatrix((cur) => [...cur.roles.map(d), { name: rn, grants }]);
    const custom = created.roles.find((r) => r.name === rn);
    expect(custom).toMatchObject({ systemKey: null, grants });
    const fix = (r: Role) => (r.systemKey === 'admin' ? { id: r.id, name: '平台管理员', grants: [] } : d(r));
    const t = await mutateMatrix((cur) => cur.roles.filter((r) => r.id !== custom?.id).map(fix));
    const admGrants = t.roles.find((r) => r.systemKey === 'admin')?.grants;
    expect(admGrants).toHaveLength(PERMISSIONS.length);
    const userRole = t.roles.find((r) => r.systemKey === 'user');
    await s.prob('PATCH', 'accounts/bootstrap-admin/status', 'CONFLICT', { status: 'disabled' });
    await s.prob('PUT', 'accounts/bootstrap-admin/roles', 'CONFLICT', { roleIds: [userRole?.id] });
  });

  it('4. 对象级范围隔离（普通用户看不到他人私有会话/未授权专家，负责人可分配/维护本人专家，管理员跨用户读留审计）', async () => {
    const [owner, a, b] = await Promise.all([s.account('owner'), s.account('user'), s.account('user')]);
    const ag = await s.agent({ name: '负责人专家', systemPrompt: 'Initial prompt' }, owner.api);
    const memUrl = `agents/${ag.id}/members/${T.enc(a.businessId)}`;
    await owner.api.put(memUrl, { canUse: true, canMaintain: false });
    await owner.api.patch(`agents/${ag.id}`, { name: '负责人更新后的专家' });
    expect((await a.api.get<Items>('agents')).items.some((x) => x.id === ag.id)).toBe(true);
    expect((await b.api.get<Items>('agents')).items.some((x) => x.id === ag.id)).toBe(false);
    const chatReq = { agentId: ag.id, message: 'unauthorized chat' };
    await b.api.prob('POST', 'chat', 'NOT_FOUND', chatReq);
    const { runId: rA, conversationId: cA } = await s.run(ag.id, { biz: a.businessId });
    const { conversationId: cB } = await s.run(ag.id, { biz: b.businessId });
    const idsA = (await a.api.get<Items>('conversations')).items.map((r) => r.id);
    expect(idsA).toContain(cA);
    expect(idsA).not.toContain(cB);
    await b.api.prob('GET', `conversations/${cA}`, 'NOT_FOUND');
    await b.api.prob('GET', `runs/${rA}`, 'NOT_FOUND', undefined, 'run');
    await s.get(`runs/${rA}`);
    s.tr.audit.push(rA);
    const qAud =
      "select actor, actor_kind, subject_business_id from audit_log where action='access.cross_user.runs.read' and target=$1";
    const want = {
      actor: 'bootstrap-admin',
      actor_kind: 'user',
      subject_business_id: a.businessId,
    };
    expect(await s.sql(qAud, [rA])).toContainEqual(want);
  });

  it('5. 个人模块隔离（个人资料、个人记忆、本人使用记录仅限当前 businessId）', async () => {
    const [al, bo] = await Promise.all([s.account('user', 'Alice 初始'), s.account('user', 'Bob 初始')]);
    const ag = await s.agent({ name: '个人数据专家', systemPrompt: 'help' });
    await T.has(al.api.patch('me/profile', { name: 'Alice 已修改' }), { name: 'Alice 已修改' });
    await T.has(bo.api.get('auth/me'), { user: { name: 'Bob 初始' } });
    await al.api.put('me/memory', { content: 'Alice 专属偏好', expectedRevision: 0 });
    await T.has(al.api.get('me/memory'), { content: 'Alice 专属偏好' });
    await T.has(bo.api.get('me/memory'), { content: '' });
    const seed = (biz: string, inputTokens: number, outputTokens: number, costUsd: string) =>
      s.run(ag.id, { biz, status: 'succeeded', inputTokens, outputTokens, costUsd });
    const { runId: aRun } = await seed(al.businessId, 120, 80, '0.05');
    const { runId: bRun } = await seed(bo.businessId, 500, 300, '0.25');
    expect((await al.api.get<Items>('me/runs')).items.map((r) => r.id)).toEqual([aRun]);
    expect((await bo.api.get<Items>('me/runs')).items.map((r) => r.id)).toEqual([bRun]);
    const usage = { runCount: 1, inputTokens: 120, outputTokens: 80 };
    await T.has(al.api.get('me/usage?days=7'), usage);
  });

  it('6. 审计日志写入与导出', async () => {
    const [tgt, oth] = [T.u('audit-target'), T.u('audit-other')];
    s.tr.audit.push(tgt, oth);
    const reqId = newId('run');
    const base = { actor: 'bootstrap-admin', action: 'agent.updated', status: 'ok' as const };
    const extra = {
      target: tgt,
      input: { secretNote: 'hashed-only' },
      durationMs: 18,
      requestId: reqId,
    };
    await repo.audit.writeAudit(s.app.db, s.app.log, { ...base, ...extra });
    await repo.audit.writeAudit(s.app.db, s.app.log, { ...base, target: oth });
    await s.anon.prob('GET', 'audit/export', 'UNAUTHORIZED');
    const q = `target=${T.enc(tgt)}`;
    const listed = await s.get<Items<unknown>>(`audit?${q}`);
    expect(listed.items).toEqual([expect.objectContaining({ target: tgt, action: 'agent.updated' })]);
    const exp = await s.raw('GET', `audit/export?${q}`, undefined, 200);
    const h = ['cache-control', 'x-content-type-options', 'content-disposition'];
    const wantH = ['no-store', 'nosniff', expect.stringContaining('audit.json')];
    expect(h.map((k) => exp.headers.get(k))).toEqual(wantH);
    const body = exp.json<{ format: string; exportedAt: string; items: unknown[] }>();
    const item = { target: tgt, action: 'agent.updated', requestId: reqId, inputDigest: T.ne };
    expect(body).toMatchObject({ format: 'agentport/audit@1', items: [item] });
    expect(body.items).toHaveLength(1);
    expect(Number.isNaN(Date.parse(body.exportedAt))).toBe(false);
    expect(exp.body).not.toContain('hashed-only');
  });
});

describe('password crypto and production fast-hash guard', () => {
  it('enforces scrypt in production and strictly validates fast$ hashes in test mode', async () => {
    const prodCfg = loadConfig({ ...process.env, NODE_ENV: 'production', AGENTPORT_BACKEND_TEST: '1' });
    expect(prodCfg.FAST_TEST_PASSWORD_HASH).toBe(false);

    const std = createPasswordCrypto(false);
    const fast = createPasswordCrypto(true);
    expect(createPasswordCrypto(false)).toBe(std);
    expect(createPasswordCrypto(true)).toBe(fast);
    expect(Object.isFrozen(std)).toBe(true);
    expect(Object.isFrozen(fast)).toBe(true);

    const pw = 'correct-horse-battery-staple';
    const stdHash = await std.hash(pw);
    expect(stdHash.startsWith('fast$')).toBe(false);
    expect(await std.verify({ hash: stdHash, password: pw })).toBe(true);
    expect(await std.verify({ hash: stdHash, password: 'wrong-password' })).toBe(false);

    const fastHash = await fast.hash(pw);
    expect(fastHash).toMatch(/^fast\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(await fast.verify({ hash: fastHash, password: pw })).toBe(true);
    expect(await fast.verify({ hash: fastHash, password: 'wrong-password' })).toBe(false);
    expect(await std.verify({ hash: fastHash, password: pw }).catch(() => false)).toBe(false);

    const validSalt = 'a'.repeat(32);
    const validDigest = 'b'.repeat(64);
    const malformed = [
      'fast$',
      `fast$${validSalt}`,
      `fast$${validSalt}$${validDigest}$extra`,
      `fast$${'g'.repeat(32)}$${validDigest}`,
      `fast$${'A'.repeat(32)}$${validDigest}`,
      `fast$${'a'.repeat(31)}$${validDigest}`,
      `fast$${validSalt}$${'z'.repeat(64)}`,
      `fast$${validSalt}$${'B'.repeat(64)}`,
      `fast$${validSalt}$${'b'.repeat(63)}`,
    ];
    for (const bad of malformed) {
      expect(await fast.verify({ hash: bad, password: pw })).toBe(false);
    }
  });
});
