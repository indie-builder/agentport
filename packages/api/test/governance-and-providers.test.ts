import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { decryptSecrets } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import type { ModelProvider, Role, Schedule } from '@agentport/shared';
import { eq } from 'drizzle-orm';

import { closeProducer, getQueue } from '../src/queue/producer.js';
import { type IdObj, type Items, startSuite, T, type TestSuite } from './helpers.js';

const ready = (await T.ready) && (await T.idle);

describe.skipIf(!ready)('governance budgets, handover, resource grants and model providers', () => {
  let s: TestSuite;
  const deptIds: string[] = [];
  const budgetIds: string[] = [];
  const scheduleIds: string[] = [];
  const providerIds: string[] = [];
  const customRoleIds: string[] = [];

  beforeAll(async () => {
    s = await startSuite({
      NODE_ENV: 'test',
      MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST: '',
      RATE_LIMIT_DISABLED: '1',
    });
  });

  afterAll(async () => {
    await T.rmJobs(getQueue(), s.tr.runs);
    for (const id of scheduleIds) await s.del(`schedules/${id}`).catch(() => undefined);
    if (budgetIds.length > 0) {
      const arr = s.app.client.array(budgetIds, 'TEXT');
      await s.sql('delete from budget_limits where id = any($1::text[])', [arr]).catch(() => undefined);
    }
    if (deptIds.length > 0) {
      const arr = s.app.client.array(deptIds, 'TEXT');
      await s.sql('delete from departments where id = any($1::text[])', [arr]).catch(() => undefined);
    }
    if (providerIds.length > 0) {
      const arr = s.app.client.array(providerIds, 'TEXT');
      await s
        .sql('delete from provider_request_logs where provider_id = any($1::text[])', [arr])
        .catch(() => undefined);
      await s
        .sql('delete from agent_runs where provider_id = any($1::text[]) or served_provider_id = any($1::text[])', [
          arr,
        ])
        .catch(() => undefined);
      await s.sql('delete from model_providers where id = any($1::text[])', [arr]).catch(() => undefined);
    }
    await s.close();
    if (customRoleIds.length > 0) {
      // s.close() already deleted test accounts; clean up custom roles directly from roles table.
      const s2 = await startSuite({ RATE_LIMIT_DISABLED: '1' });
      try {
        const arr = s2.app.client.array(customRoleIds, 'TEXT');
        await s2.sql('delete from roles where id = any($1::text[])', [arr]);
      } finally {
        await s2.close();
      }
    }
  });

  async function mutateRoles(fn: (roles: Role[]) => Array<{ id?: string; name: string; grants: Role['grants'] }>) {
    for (let i = 0; i < 20; i += 1) {
      const m = await s.get<{ revision: number; roles: Role[] }>('roles');
      const res = await s.raw('PUT', 'roles', { expectedRevision: m.revision, roles: fn(m.roles) });
      if (res.statusCode === 409) continue;
      expect(res.statusCode, res.body).toBe(200);
      return res.json<{ revision: number; roles: Role[] }>();
    }
    throw new Error('role matrix stayed stale after retries');
  }

  it('1. 治理预算（用户与部门月度上限）门禁放行/超限拦截及 budgets.list 批量用量汇总', async () => {
    const [u1, u2] = await Promise.all([s.account('user', '预算员工A'), s.account('user', '预算员工B')]);
    const dept = await s.post<{ id: string; name: string }>('governance/departments', {
      name: T.u('gov-budget-dept'),
    });
    deptIds.push(dept.id);
    await s.put(`governance/departments/${dept.id}/members`, {
      members: [
        { businessId: u1.businessId, isManager: true },
        { businessId: u2.businessId, isManager: false },
      ],
    });

    const ag = await s.agent({ name: '预算控制专家' });
    await Promise.all([
      s.put(`agents/${ag.id}/members/${T.enc(u1.businessId)}`, { canUse: true, canMaintain: false }),
      s.put(`agents/${ag.id}/members/${T.enc(u2.businessId)}`, { canUse: true, canMaintain: false }),
    ]);

    // Reject mismatched scope/metric or missing scope entity.
    await s.prob('PUT', 'governance/budgets', 'INVALID_INPUT', {
      scopeKind: 'user',
      scopeId: u1.businessId,
      metric: 'documents',
      limitValue: 5,
      alertRatio: 0.8,
      enabled: true,
    });
    await s.prob('PUT', 'governance/budgets', 'INVALID_INPUT', {
      scopeKind: 'department',
      scopeId: 'missing-dept-id',
      metric: 'cost_usd_month',
      limitValue: 10,
      alertRatio: 0.8,
      enabled: true,
    });

    const userBudget = await s.put<{ id: string; scopeName: string; limitValue: number; used: number }>(
      'governance/budgets',
      {
        scopeKind: 'user',
        scopeId: u1.businessId,
        metric: 'cost_usd_month',
        limitValue: 5,
        alertRatio: 0.8,
        enabled: true,
      },
    );
    budgetIds.push(userBudget.id);
    expect(userBudget).toMatchObject({ scopeName: '预算员工A', limitValue: 5, used: 0 });

    const deptBudget = await s.put<{ id: string; scopeName: string; limitValue: number; used: number }>(
      'governance/budgets',
      {
        scopeKind: 'department',
        scopeId: dept.id,
        metric: 'cost_usd_month',
        limitValue: 10,
        alertRatio: 0.8,
        enabled: true,
      },
    );
    budgetIds.push(deptBudget.id);
    expect(deptBudget).toMatchObject({ scopeName: dept.name, limitValue: 10, used: 0 });

    // Under-budget run admission succeeds and records user's departmentId.
    const admitted = await u1.api.post<{ runId: string; conversationId: string }>(
      'chat',
      { agentId: ag.id, message: 'under budget run' },
      202,
    );
    s.tr.runs.push(admitted.runId);
    expect(await s.val('select department_id from agent_runs where id = $1', [admitted.runId])).toBe(dept.id);

    // Seed settled cost exceeding u1's monthly user limit ($6 >= $5) while remaining under department limit ($6 < $10).
    await s.run(ag.id, {
      biz: u1.businessId,
      departmentId: dept.id,
      status: 'succeeded',
      startedAt: new Date(),
      endedAt: new Date(),
      costUsd: '6.0000',
    });

    const userBlocked = await u1.api.prob('POST', 'chat', 'BUDGET_EXCEEDED', {
      agentId: ag.id,
      message: 'over user budget',
    });
    expect(userBlocked.message).toContain('用户本月预算已用尽');

    // u2 in same department still has $0 personal spend and department spend $6 < $10, so admission succeeds.
    const admittedU2 = await u2.api.post<{ runId: string; conversationId: string }>(
      'chat',
      { agentId: ag.id, message: 'u2 under dept budget' },
      202,
    );
    s.tr.runs.push(admittedU2.runId);

    // Seed u2 spend pushing department total to $10.50 >= $10.00.
    await s.run(ag.id, {
      biz: u2.businessId,
      departmentId: dept.id,
      status: 'succeeded',
      startedAt: new Date(),
      endedAt: new Date(),
      costUsd: '4.5000',
    });

    const deptBlocked = await u2.api.prob('POST', 'chat', 'BUDGET_EXCEEDED', {
      agentId: ag.id,
      message: 'over dept budget',
    });
    expect(deptBlocked.message).toContain('部门本月预算已用尽');

    // Verify budgets.list accurately batches scope names and current-month spent totals.
    const listed: Array<{ id: string; scopeName: string; used: number; limitValue: number }> = [];
    let cursor: string | undefined;
    do {
      const q = cursor ? `governance/budgets?limit=200&cursor=${T.enc(cursor)}` : 'governance/budgets?limit=200';
      const page = await s.get<{ items: typeof listed; nextCursor: string | null }>(q);
      listed.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    const byId = new Map(listed.map((b) => [b.id, b]));
    expect(byId.get(userBudget.id)).toMatchObject({ scopeName: '预算员工A', limitValue: 5, used: 6 });
    expect(byId.get(deptBudget.id)).toMatchObject({ scopeName: dept.name, limitValue: 10, used: 10.5 });

    await s.del(`governance/budgets/${userBudget.id}`);
    await s.prob('DELETE', `governance/budgets/${userBudget.id}`, 'NOT_FOUND');
  });

  it('2. 治理工作交接（handover.transfer）原子转移专家与定时任务执行人，异常目标完整回滚', async () => {
    const [src, dst, noPerm, disabledDst] = await Promise.all([
      s.account('owner', '交接原负责人'),
      s.account('owner', '交接接收人'),
      s.account('user', '无权限接收人'),
      s.account('owner', '已停用接收人'),
    ]);
    const allRoles = (await s.get<{ roles: Role[] }>('roles')).roles;
    const srcRoleIds = allRoles.filter((r) => r.systemKey === 'owner' || r.systemKey === 'maintainer').map((r) => r.id);
    await s.put(`accounts/${T.enc(src.businessId)}/roles`, { roleIds: srcRoleIds });
    await s.patch(`accounts/${T.enc(disabledDst.businessId)}/status`, { status: 'disabled' });

    const ag = await s.agent({ name: '交接归属专家' }, src.api);
    const sch = await src.api.post<Schedule>('schedules', {
      agentId: ag.id,
      name: T.u('handover-sched'),
      cron: '0 9 * * *',
      prompt: 'daily handover check',
      enabled: true,
    });
    scheduleIds.push(sch.id);
    s.tr.schedules.push(sch.id);

    // Also attach a schedule created by src on an admin-owned agent where src is maintainer (dst is not).
    // This guarantees target permission check on schedules fails AFTER agent transfer check passes, proving rollback.
    const foreignAg = await s.agent({ name: '他人专家' });
    await s.put(`agents/${foreignAg.id}/members/${T.enc(src.businessId)}`, { canUse: true, canMaintain: true });
    const foreignSch = await src.api.post<Schedule>('schedules', {
      agentId: foreignAg.id,
      name: T.u('foreign-sched'),
      cron: '0 10 * * *',
      prompt: 'foreign check',
      enabled: false,
    });
    scheduleIds.push(foreignSch.id);
    s.tr.schedules.push(foreignSch.id);

    const checklistBefore = await s.get<{
      counts: { agents: number; schedules: number };
      items: { agents: IdObj[]; schedules: Array<{ id: string; agentId: string }> };
    }>(`governance/handover/${T.enc(src.businessId)}`);
    expect(checklistBefore.counts).toMatchObject({ agents: 1, schedules: 2 });
    expect(checklistBefore.items.agents.map((a) => a.id)).toEqual([ag.id]);
    expect(checklistBefore.items.schedules.map((x) => x.id).sort()).toEqual([foreignSch.id, sch.id].sort());

    const assertUntouched = async () => {
      expect(await s.val('select owner_business_id from agents where id = $1', [ag.id])).toBe(src.businessId);
      expect(await s.val('select execute_as_business_id from agent_schedules where id = $1', [sch.id])).toBe(
        src.businessId,
      );
      await dst.api.prob('GET', `agents/${ag.id}`, 'NOT_FOUND');
    };

    // Failure cases: self, missing user, disabled user, insufficient permissions, and partial-schedule permission failure.
    for (const badTarget of [
      src.businessId,
      'missing-biz-target',
      disabledDst.businessId,
      noPerm.businessId,
      dst.businessId,
    ]) {
      await s.prob('POST', `governance/handover/${T.enc(src.businessId)}/transfer`, 'INVALID_INPUT', {
        toBusinessId: badTarget,
      });
      await assertUntouched();
    }

    // Remove blocking foreign schedule, then transfer succeeds atomically for ag + sch.
    await src.api.del(`schedules/${foreignSch.id}`);

    const res = await s.post<{ total: number; transferred: Array<{ resourceKind: string; count: number }> }>(
      `governance/handover/${T.enc(src.businessId)}/transfer`,
      { toBusinessId: dst.businessId },
      200,
    );
    expect(res.total).toBe(2);
    expect(res.transferred).toEqual(
      expect.arrayContaining([
        { resourceKind: 'agent', count: 1 },
        { resourceKind: 'schedule', count: 1 },
      ]),
    );

    expect(await s.val('select owner_business_id from agents where id = $1', [ag.id])).toBe(dst.businessId);
    expect(await s.val('select execute_as_business_id from agent_schedules where id = $1', [sch.id])).toBe(
      dst.businessId,
    );

    // After transfer, src has no remaining owned agents or active executeAs schedules.
    const checklistAfterSrc = await s.get<{
      counts: { agents: number; schedules: number };
      items: { agents: IdObj[]; schedules: Array<{ id: string }> };
    }>(`governance/handover/${T.enc(src.businessId)}`);
    expect(checklistAfterSrc.counts).toMatchObject({ agents: 0, schedules: 0 });
    expect(checklistAfterSrc.items.schedules).toEqual([]);

    const checklistAfterDst = await s.get<{
      counts: { agents: number; schedules: number };
      items: { agents: IdObj[]; schedules: Array<{ id: string }> };
    }>(`governance/handover/${T.enc(dst.businessId)}`);
    expect(checklistAfterDst.counts).toMatchObject({ agents: 1, schedules: 1 });
    expect(checklistAfterDst.items.agents.map((a) => a.id)).toEqual([ag.id]);
    expect(checklistAfterDst.items.schedules.map((x) => x.id)).toEqual([sch.id]);

    // Verify transferred API permissions for dst and loss of ownership for src.
    await T.has(dst.api.patch(`agents/${ag.id}`, { name: '交接后已改名' }), { agent: { name: '交接后已改名' } });
    expect((await dst.api.get<Items>('schedules')).items.some((x) => x.id === sch.id)).toBe(true);
    await src.api.prob('PATCH', `agents/${ag.id}`, 'NOT_FOUND', { name: '原负责人不可改' });
  });

  it('3. 对象级资源授权（resourceGrants）授予/升级/撤销真实改变非所有者 API 访问权限', async () => {
    const roleName = T.u('resource-reader');
    const matrix = await mutateRoles((roles) => [
      ...roles.map(({ id, name, grants }) => ({ id, name, grants })),
      {
        name: roleName,
        grants: [
          { permissionId: 'skills.read', scope: 'authorized_resources' },
          { permissionId: 'skills.update', scope: 'authorized_resources' },
        ],
      },
    ]);
    const customRole = matrix.roles.find((r) => r.name === roleName)!;
    customRoleIds.push(customRole.id);

    const password = 'test-password-123';
    const granteeBiz = T.u('grantee');
    const granteeUser = T.u('grantee-u');
    await s.post('accounts', {
      businessId: granteeBiz,
      username: granteeUser,
      name: '资源被授权用户',
      password,
      roleIds: [customRole.id],
      restore: false,
    });
    s.tr.biz.push(granteeBiz);
    const granteeApi = await s.login(granteeUser, password);

    const sk = await s.skill({ name: '授权测试技能', description: 'initial desc' });

    // 1. Before any grant: invisible in list, 404 on read and update.
    expect((await granteeApi.get<Items>('skills')).items.some((x) => x.id === sk.id)).toBe(false);
    await granteeApi.prob('GET', `skills/${sk.id}`, 'NOT_FOUND');
    await granteeApi.prob('PATCH', `skills/${sk.id}`, 'NOT_FOUND', { description: 'denied' });

    // Validation checks on upsert.
    await s.prob('PUT', 'governance/resource-grants', 'INVALID_INPUT', {
      resourceKind: 'skill',
      resourceId: sk.id,
      businessId: granteeBiz,
      canUse: false,
      canManage: false,
    });
    await s.prob('PUT', 'governance/resource-grants', 'NOT_FOUND', {
      resourceKind: 'skill',
      resourceId: 'skl_missing',
      businessId: granteeBiz,
      canUse: true,
      canManage: false,
    });

    // 2. Grant read-only (canUse=true, canManage=false): list & GET succeed, PATCH still denied.
    const readGrant = await s.put<{ businessId: string; canUse: boolean; canManage: boolean }>(
      'governance/resource-grants',
      {
        resourceKind: 'skill',
        resourceId: sk.id,
        businessId: granteeBiz,
        canUse: true,
        canManage: false,
      },
    );
    expect(readGrant).toMatchObject({ businessId: granteeBiz, canUse: true, canManage: false });
    expect(
      await s.get<Array<{ businessId: string }>>(
        `governance/resource-grants?resourceKind=skill&resourceId=${T.enc(sk.id)}`,
      ),
    ).toMatchObject([{ businessId: granteeBiz, canUse: true, canManage: false }]);

    expect((await granteeApi.get<Items>('skills')).items.some((x) => x.id === sk.id)).toBe(true);
    await T.has(granteeApi.get(`skills/${sk.id}`), { id: sk.id, description: 'initial desc' });
    await granteeApi.prob('PATCH', `skills/${sk.id}`, 'NOT_FOUND', { description: 'read-only blocked' });

    // 3. Upgrade to manage (canManage=true): PATCH succeeds.
    await s.put('governance/resource-grants', {
      resourceKind: 'skill',
      resourceId: sk.id,
      businessId: granteeBiz,
      canUse: true,
      canManage: true,
    });
    await T.has(granteeApi.patch(`skills/${sk.id}`, { description: 'authorized manage update' }), {
      description: 'authorized manage update',
    });

    // 4. Revoke grant: access removed immediately.
    await s.del(
      `governance/resource-grants?resourceKind=skill&resourceId=${T.enc(sk.id)}&businessId=${T.enc(granteeBiz)}`,
    );
    expect(await s.get<unknown[]>(`governance/resource-grants?resourceKind=skill&resourceId=${T.enc(sk.id)}`)).toEqual(
      [],
    );
    expect((await granteeApi.get<Items>('skills')).items.some((x) => x.id === sk.id)).toBe(false);
    await granteeApi.prob('GET', `skills/${sk.id}`, 'NOT_FOUND');
    await granteeApi.prob('PATCH', `skills/${sk.id}`, 'NOT_FOUND', { description: 'revoked' });
  });

  it('4. 模型供应商 CRUD、落库加密防明文泄露、SSRF 校验及引用删除保护', async () => {
    const secret1 = 'sk-ant-test-secret-first-0001';
    const secret2 = 'sk-ant-test-secret-rotated-0002';

    const createRes = await s.raw(
      'POST',
      'model-providers',
      {
        name: T.u('prov-crud'),
        protocol: 'anthropic',
        baseUrl: 'https://93.184.216.34/v1',
        credential: secret1,
        models: ['claude-sonnet-4-5'],
        priority: 10,
        enabled: true,
        monthlyBudgetUsd: 120,
        alertRatio: 0.85,
      },
      201,
    );
    expect(createRes.body).not.toContain(secret1);
    expect(createRes.body).not.toContain('credentialEncrypted');
    const created = createRes.json<ModelProvider>();
    providerIds.push(created.id);
    expect(created).toMatchObject({
      name: T.ne,
      protocol: 'anthropic',
      baseUrl: 'https://93.184.216.34/v1',
      models: ['claude-sonnet-4-5'],
      priority: 10,
      enabled: true,
      monthlyBudgetUsd: 120,
      alertRatio: 0.85,
      hasCredential: true,
      health: { state: 'unknown' },
    });

    // Verify encrypted at rest in DB and decryptable with APP_SECRET_KEY.
    const encrypted1 = await s.val<string>('select credential_encrypted from model_providers where id = $1', [
      created.id,
    ]);
    expect(encrypted1).toBeTruthy();
    expect(encrypted1).not.toContain(secret1);
    expect(await decryptSecrets(encrypted1!, s.cfg.APP_SECRET_KEY)).toEqual({ credential: secret1 });

    // List and usage responses never leak plaintext credentials.
    const listRes = await s.raw('GET', 'model-providers', undefined, 200);
    expect(listRes.body).not.toContain(secret1);
    expect(listRes.body).not.toContain('credentialEncrypted');
    const listed = listRes.json<ModelProvider[]>().find((p) => p.id === created.id);
    expect(listed).toMatchObject({ id: created.id, hasCredential: true });

    const usageList = await s.get<Array<{ providerId: string; budgetUsd: number | null }>>('model-providers/usage');
    expect(usageList.find((u) => u.providerId === created.id)).toMatchObject({
      providerId: created.id,
      budgetUsd: 120,
    });

    // Update rotates credential cleanly without exposing secret.
    const patchRes = await s.raw(
      'PATCH',
      `model-providers/${created.id}`,
      {
        priority: 5,
        models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
        credential: secret2,
      },
      200,
    );
    expect(patchRes.body).not.toContain(secret1);
    expect(patchRes.body).not.toContain(secret2);
    const encrypted2 = await s.val<string>('select credential_encrypted from model_providers where id = $1', [
      created.id,
    ]);
    expect(encrypted2).not.toContain(secret2);
    expect(await decryptSecrets(encrypted2!, s.cfg.APP_SECRET_KEY)).toEqual({ credential: secret2 });

    // SSRF / URL validation rejects loopback, private IPv4/IPv6, link-local metadata, credentials in URL, and non-HTTP.
    const disallowedUrls = [
      'http://127.0.0.1:8080/v1',
      'http://localhost:8080/v1',
      'http://[::1]:8080/v1',
      'http://10.0.0.1/v1',
      'http://172.16.0.10/v1',
      'http://192.168.1.10/v1',
      'http://169.254.169.254/latest/meta-data',
      'http://user:pass@93.184.216.34/v1',
      'ftp://93.184.216.34/v1',
    ];
    for (const badUrl of disallowedUrls) {
      await s.prob('POST', 'model-providers', 'INVALID_URL', {
        name: T.u('prov-ssrf'),
        protocol: 'anthropic',
        baseUrl: badUrl,
        credential: 'sk-ant-ssrf-check',
        models: ['claude-sonnet-4-5'],
      });
      await s.prob('PATCH', `model-providers/${created.id}`, 'INVALID_URL', { baseUrl: badUrl });
    }

    // Referenced provider cannot be deleted (409 CONFLICT), while unreferenced provider deletes (204).
    const ag = await s.agent({ name: '供应商引用专家' });
    await s.run(ag.id, { servedProviderId: created.id, status: 'succeeded' });
    await s.prob('DELETE', `model-providers/${created.id}`, 'CONFLICT');
    expect(await s.val('select id from model_providers where id = $1', [created.id])).toBe(created.id);

    const unused = await s.post<ModelProvider>('model-providers', {
      name: T.u('prov-unused'),
      protocol: 'anthropic',
      baseUrl: 'https://93.184.216.34/unused',
      credential: 'sk-ant-unused-delete',
      models: ['claude-haiku-4-5'],
    });
    providerIds.push(unused.id);
    await s.del(`model-providers/${unused.id}`);
    expect(await s.val('select id from model_providers where id = $1', [unused.id])).toBeUndefined();
    await s.prob('DELETE', `model-providers/${unused.id}`, 'NOT_FOUND');
  });
});

describe.skipIf(!ready)('model provider connection test and request-log delete guard', () => {
  let sAllow: TestSuite;
  const providerIds: string[] = [];

  beforeAll(async () => {
    sAllow = await startSuite({
      NODE_ENV: 'test',
      MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST: '127.0.0.1',
      RATE_LIMIT_DISABLED: '1',
    });
  });

  afterAll(async () => {
    if (providerIds.length > 0) {
      const arr = sAllow.app.client.array(providerIds, 'TEXT');
      await sAllow
        .sql('delete from provider_request_logs where provider_id = any($1::text[])', [arr])
        .catch(() => undefined);
      await sAllow.sql('delete from model_providers where id = any($1::text[])', [arr]).catch(() => undefined);
    }
    await sAllow.close();
    await closeProducer();
  });

  it('测试连接记录请求日志、更新健康状态并阻止删除已被请求日志引用的供应商', async () => {
    let mode: 'ok' | 'fail' = 'ok';
    let seenHeaders: Record<string, string | null> = {};
    const mockBase = sAllow.mock('/v1/models', (req) => {
      seenHeaders = {
        xApiKey: req.headers.get('x-api-key'),
        authorization: req.headers.get('authorization'),
      };
      if (mode === 'fail') return new Response('upstream unavailable', { status: 503 });
      return Response.json({ data: [{ id: 'claude-sonnet-4-5' }] });
    });

    const p = await sAllow.post<ModelProvider>('model-providers', {
      name: T.u('prov-test'),
      protocol: 'anthropic',
      baseUrl: mockBase,
      credential: 'sk-ant-live-probe-key',
      models: ['claude-sonnet-4-5'],
    });
    providerIds.push(p.id);

    const okRes = await sAllow.post<{ ok: boolean; models: string[] }>(`model-providers/${p.id}/test`, undefined, 200);
    expect(okRes).toMatchObject({ ok: true, models: ['claude-sonnet-4-5'] });
    expect(seenHeaders).toEqual({
      xApiKey: 'sk-ant-live-probe-key',
      authorization: 'Bearer sk-ant-live-probe-key',
    });

    const healthy = (await sAllow.get<ModelProvider[]>('model-providers')).find((x) => x.id === p.id);
    expect(healthy?.health.state).toBe('healthy');

    mode = 'fail';
    const failRes = await sAllow.post<{ ok: boolean; models: string[] }>(
      `model-providers/${p.id}/test`,
      undefined,
      200,
    );
    expect(failRes).toMatchObject({ ok: false, models: [] });

    const unhealthy = (await sAllow.get<ModelProvider[]>('model-providers')).find((x) => x.id === p.id);
    expect(unhealthy?.health.state).toBe('unhealthy');
    expect(unhealthy?.health.message).toBe('HTTP 503');

    // Request log references prevent deletion.
    await sAllow.prob('DELETE', `model-providers/${p.id}`, 'CONFLICT');
    const [row] = await sAllow.app.db
      .select({ id: schema.modelProviders.id })
      .from(schema.modelProviders)
      .where(eq(schema.modelProviders.id, p.id));
    expect(row?.id).toBe(p.id);

    // Unused repo helper check not needed; test covers delete guard end-to-end.
    expect(await repo.platform.deleteModelProvider(sAllow.app.db, p.id)).toBe('in_use');
  });
});
