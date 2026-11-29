import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { requireExecutionStack } from './support/execution-stack.js';
import { adminLogin, apiClient, assertOk, login, uniqueSuffix } from './support/fixture.js';

await requireExecutionStack();

type RoleMatrix = {
  revision: number;
  roles: Array<{
    id: string;
    name: string;
    systemKey: string | null;
    grants: Array<{ permissionId: string; scope: string }>;
  }>;
};
type Alerts = {
  runFailures: { enabled: boolean; threshold: number; windowMinutes: number };
  queueFailed: { enabled: boolean; threshold: number };
  queueWaiting: { enabled: boolean; threshold: number };
};

const CUSTOM_GRANTS = [
  'skills.read:own_data',
  'skills.read:authorized_resources',
  'skills.create:own_data',
  'skills.update:own_data',
  'skills.delete:own_data',
  'knowledge.read:own_data',
  'knowledge.create:own_data',
  'knowledge.update:own_data',
  'knowledge.delete:own_data',
  'knowledge.content.manage:own_data',
  'data_domains.read:own_data',
].map((s) => {
  const [permissionId, scope] = s.split(':');
  return { permissionId, scope };
});

const bestEffort = async (label: string, run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (e) {
    console.log(`[治理 E2E 清理跳过] ${label}：${String(e)}`);
  }
};

test('governance 对象授权、预算拦截与离职交接', { session: 'admin', timeout: 300_000 }, async ({
  app,
  browser,
}) => {
  await app.open('/');
  const c = apiClient(browser);
  const suffix = uniqueSuffix();
  const accounts: Array<{ businessId: string; username: string; password: string }> = [];
  const budgetIds: string[] = [];
  let skillId: string | undefined;
  let deptId: string | undefined;
  let customRoleName: string | undefined;

  const asUser = async <T>(acc: { username: string; password: string }, fn: () => Promise<T>) => {
    await login(browser, acc);
    return fn();
  };
  const asAdmin = async <T>(fn: () => Promise<T>) => {
    await adminLogin(browser);
    return fn();
  };
  const createAcc = async (tag: string, roleIds: string[]) => {
    const t = uniqueSuffix();
    const acc = {
      businessId: `e2e-gov-${tag}-${t}`,
      username: `e2e_gov_${tag}_${t}`,
      password: `E2e-gov-${t}-pass`,
    };
    await c.post('/api/accounts', { ...acc, name: `E2E 治理 ${tag} ${t}`, roleIds }, 201);
    accounts.push(acc);
    return acc;
  };
  const checkBudget = (acc: { username: string; password: string }, label: string) =>
    asUser(acc, async () => {
      const res = await c.post<{ code?: string }>(
        '/api/chat',
        { message: `治理 E2E ${label}预算拦截` },
        409,
      );
      assertOk(res.code === 'BUDGET_EXCEEDED', `${label} 预算错误码异常：${JSON.stringify(res)}`);
    });

  try {
    const matrix = await c.get<RoleMatrix>('/api/roles', 200);
    const userRole = matrix.roles.find((r) => r.systemKey === 'user');
    assertOk(userRole, '角色矩阵缺少系统「用户」角色');
    customRoleName = `E2E 治理协作者 ${suffix}`;
    const baseRoles = matrix.roles.map(({ id, name, grants }) => ({ id, name, grants }));
    const replaced = await c.put<RoleMatrix>(
      '/api/roles',
      {
        expectedRevision: matrix.revision,
        roles: [
          ...baseRoles,
          { name: customRoleName, grants: [...userRole.grants, ...CUSTOM_GRANTS] },
        ],
      },
      200,
    );
    const customRole = replaced.roles.find((r) => r.name === customRoleName);
    assertOk(customRole, '自定义角色未出现在角色矩阵');
    const [alice, bob, charlie] = await Promise.all([
      createAcc('alice', [customRole.id]),
      createAcc('bob', [customRole.id]),
      createAcc('charlie', [userRole.id]),
    ]);

    const skill = await asUser(alice, () =>
      c.post<{ id: string }>(
        '/api/skills',
        {
          slug: `e2e-gov-${suffix}`,
          name: `E2E 治理技能 ${suffix}`,
          description: '治理 E2E 技能',
          body: '# 治理 E2E',
        },
        201,
      ),
    );
    skillId = skill.id;
    assertOk(
      (await c.get<Array<{ id: string }>>('/api/skills', 200)).some((r) => r.id === skill.id),
      'alice 缺技能',
    );
    await asUser(bob, async () => {
      assertOk(
        !(await c.get<Array<{ id: string }>>('/api/skills', 200)).some((r) => r.id === skill.id),
        'bob 不应见技能',
      );
      await c.get(`/api/skills/${skill.id}`, 404);
    });
    await asUser(charlie, () => c.get('/api/skills', 403));

    const grant = {
      resourceKind: 'skill',
      resourceId: skill.id,
      businessId: bob.businessId,
      canUse: true,
      canManage: false,
    };
    await asAdmin(() => c.put('/api/governance/resource-grants', grant, 200));
    await asUser(bob, () => c.get(`/api/skills/${skill.id}`, 200));

    const delUrl = `/api/governance/resource-grants?resourceKind=skill&resourceId=${encodeURIComponent(skill.id)}&businessId=${encodeURIComponent(bob.businessId)}`;
    await asAdmin(() => c.del(delUrl, 204));
    await asUser(bob, () => c.get(`/api/skills/${skill.id}`, 404));

    const putBudget = (scopeKind: string, scopeId: string) =>
      c.put<{ id: string }>(
        '/api/governance/budgets',
        {
          scopeKind,
          scopeId,
          metric: 'cost_usd_month',
          limitValue: 0,
          alertRatio: 0.8,
          enabled: true,
        },
        200,
      );
    const aliceBudget = await asAdmin(() => putBudget('user', alice.businessId));
    budgetIds.push(aliceBudget.id);
    await checkBudget(alice, 'alice');

    const dept = await asAdmin(() =>
      c.post<{ id: string }>(
        '/api/governance/departments',
        { name: `E2E 治理部门 ${suffix}` },
        201,
      ),
    );
    deptId = dept.id;
    await c.put(
      `/api/governance/departments/${dept.id}/members`,
      { members: [{ businessId: bob.businessId, isManager: false }] },
      200,
    );
    const deptBudget = await putBudget('department', dept.id);
    budgetIds.push(deptBudget.id);
    await checkBudget(bob, 'bob');

    await asAdmin(async () => {
      await c.del(`/api/governance/budgets/${aliceBudget.id}`, 204);
      await c.del(`/api/governance/budgets/${deptBudget.id}`, 204);
      budgetIds.length = 0;
    });

    const checklist = await c.get<{
      counts: { skills: number };
      items: { skills: Array<{ id: string }> };
    }>(`/api/governance/handover/${alice.businessId}`, 200);
    assertOk(
      checklist.counts.skills >= 1 && checklist.items.skills.some((i) => i.id === skill.id),
      '交接清单缺技能',
    );
    const transfer = (from: string, to: string) =>
      c.post<{ total: number }>(
        `/api/governance/handover/${from}/transfer`,
        { toBusinessId: to },
        200,
      );
    assertOk((await transfer(alice.businessId, bob.businessId)).total >= 1, '正向转交总数应 >= 1');
    await asUser(bob, () => c.get(`/api/skills/${skill.id}`, 200));
    await asUser(alice, () => c.get(`/api/skills/${skill.id}`, 404));
    assertOk(
      (await asAdmin(() => transfer(bob.businessId, alice.businessId))).total >= 1,
      '反向转交总数应 >= 1',
    );
    await asUser(alice, () => c.get(`/api/skills/${skill.id}`, 200));
  } finally {
    await bestEffort('管理员重新登录', () => adminLogin(browser));
    for (const [label, path, code] of [
      ...budgetIds.map((id) => [`删除预算 ${id}`, `/api/governance/budgets/${id}`, 204] as const),
      ...(deptId
        ? [[`删除部门 ${deptId}`, `/api/governance/departments/${deptId}`, 204] as const]
        : []),
      ...(skillId ? [[`删除技能 ${skillId}`, `/api/skills/${skillId}`, 204] as const] : []),
      ...accounts.map(
        (a) => [`删除账户 ${a.businessId}`, `/api/accounts/${a.businessId}`, 200] as const,
      ),
    ])
      await bestEffort(label, () => c.del(path, code));
    if (customRoleName) {
      await bestEffort('移除自定义角色', async () => {
        const cur = await c.get<RoleMatrix>('/api/roles', 200);
        const t = cur.roles.find((r) => r.name === customRoleName);
        if (!t) return;
        const roles = cur.roles
          .filter((r) => r.id !== t.id)
          .map(({ id, name, grants }) => ({ id, name, grants }));
        await c.put('/api/roles', { expectedRevision: cur.revision, roles }, 200);
      });
    }
  }
});

test('governance 告警回读、成本汇总与页面冒烟', { session: 'admin', timeout: 180_000 }, async ({
  app,
  screen,
  browser,
}) => {
  await app.open('/');
  await adminLogin(browser);
  const c = apiClient(browser);
  const before = await c.get<Alerts>('/api/governance/alerts', 200);
  const next = before.runFailures.threshold === 1 ? 2 : 1;
  const putAlerts = (threshold: number) =>
    c.put<Alerts>(
      '/api/governance/alerts',
      { ...before, runFailures: { ...before.runFailures, threshold } },
      200,
    );
  assertOk((await putAlerts(next)).runFailures.threshold === next, 'PUT 告警阈值未立即生效');
  assertOk(
    (await c.get<Alerts>('/api/governance/alerts', 200)).runFailures.threshold === next,
    'GET 回读不符',
  );
  await putAlerts(before.runFailures.threshold);
  assertOk(
    (await c.get<Alerts>('/api/governance/alerts', 200)).runFailures.threshold ===
      before.runFailures.threshold,
    '未恢复',
  );

  for (const groupBy of ['user', 'department', 'model'] as const) {
    const s = await c.get<{ groupBy: string; groups: unknown[] }>(
      `/api/governance/cost-summary?days=7&groupBy=${groupBy}`,
      200,
    );
    assertOk(Array.isArray(s.groups) && s.groupBy === groupBy, `成本汇总（${groupBy}）异常`);
  }

  await app.open('/governance');
  await expect(screen.getByRole('heading', { level: 1 })).toHaveCount(1, { timeout: 60_000 });
  await expect(screen.getByRole('heading', { name: '治理', level: 1 })).toBeVisible({
    timeout: 60_000,
  });
  for (const [tab, loc] of [
    ['成本', () => screen.getByRole('radio', { name: '按人', exact: true })],
    ['预算', () => screen.getByRole('button', { name: '新建预算', exact: true })],
    ['部门', () => screen.getByRole('button', { name: '新建部门', exact: true })],
    ['授权', () => screen.getByText('先选择一个资源', { exact: true })],
    ['交接', () => screen.getByText('1. 选择离职账户', { exact: true })],
    ['告警', () => screen.getByRole('button', { name: '保存设置', exact: true })],
  ] as const) {
    await screen.getByRole('tab', { name: tab, exact: true }).tap();
    await expect(loc()).toBeVisible({ timeout: 30_000 });
  }
  const overflow = (await browser.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )) as number;
  assertOk(overflow <= 1, `/governance 在 1440px 出现 ${overflow}px 横向溢出`);
});
