import { type Browser, test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { apiOk, uid } from './support/browser-api.js';
import { requireExecutionStack } from './support/execution-stack.js';

await requireExecutionStack();

const ADMIN = {
  username: process.env.E2E_ADMIN_USER ?? 'admin',
  password: process.env.E2E_ADMIN_PASSWORD ?? '',
};
type Account = { businessId: string; username: string; password: string; name: string };
type Grant = { permissionId: string; scope: string };
type RoleMatrix = {
  revision: number;
  roles: { id: string; name: string; systemKey: string | null; grants: Grant[] }[];
};
type Alerts = {
  runFailures: { enabled: boolean; threshold: number; windowMinutes: number };
  queueFailed: { enabled: boolean; threshold: number };
  queueWaiting: { enabled: boolean; threshold: number };
  updatedAt: string;
};

const login = (b: Browser, a: { username: string; password: string }) =>
  apiOk(b, 'POST', '/api/auth/login', a, 200);

async function createAccount(b: Browser, tag: string, roleIds: string[]): Promise<Account> {
  const t = uid();
  const a: Account = {
    businessId: `e2e-gov-${tag}-${t}`,
    username: `e2e_gov_${tag}_${t}`,
    password: `E2e-gov-${t}-pass`,
    name: `E2E 治理 ${tag} ${t}`,
  };
  await apiOk(b, 'POST', '/api/accounts', { ...a, roleIds }, 201);
  return a;
}

const bestEffort = async (label: string, fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    console.log(`[治理 E2E 清理跳过] ${label}：${String(e)}`);
  }
};

test('governance 对象授权、预算拦截与离职交接', { session: 'admin', timeout: 300_000 }, async ({
  app,
  browser,
}) => {
  await app.open('/');
  const suffix = uid();
  const accounts: Account[] = [];
  const budgetIds: string[] = [];
  let skillId: string | undefined;
  let deptId: string | undefined;
  let customRoleName: string | undefined;

  try {
    const matrix = await apiOk<RoleMatrix>(browser, 'GET', '/api/roles', undefined, 200);
    const userRole = matrix.roles.find((r) => r.systemKey === 'user');
    expect(userRole).toBeDefined();
    if (!userRole) throw new Error('角色矩阵缺少用户角色');
    customRoleName = `E2E 治理协作者 ${suffix}`;
    const extraGrants: Grant[] = [
      ['skills.read', 'own_data'],
      ['skills.read', 'authorized_resources'],
      ['skills.create', 'own_data'],
      ['skills.update', 'own_data'],
      ['skills.delete', 'own_data'],
      ['knowledge.read', 'own_data'],
      ['knowledge.create', 'own_data'],
      ['knowledge.update', 'own_data'],
      ['knowledge.delete', 'own_data'],
      ['knowledge.content.manage', 'own_data'],
      ['data_domains.read', 'own_data'],
    ].map(([permissionId, scope]) => ({ permissionId: permissionId!, scope: scope! }));
    const replaced = await apiOk<RoleMatrix>(
      browser,
      'PUT',
      '/api/roles',
      {
        expectedRevision: matrix.revision,
        roles: [
          ...matrix.roles.map(({ id, name, grants }) => ({ id, name, grants })),
          { name: customRoleName, grants: [...userRole.grants, ...extraGrants] },
        ],
      },
      200,
    );
    const customRole = replaced.roles.find((r) => r.name === customRoleName);
    if (!customRole) throw new Error('自定义角色未出现');

    const alice = await createAccount(browser, 'alice', [customRole.id]);
    const bob = await createAccount(browser, 'bob', [customRole.id]);
    const charlie = await createAccount(browser, 'charlie', [userRole.id]);
    accounts.push(alice, bob, charlie);

    await login(browser, alice);
    const skill = await apiOk<{ id: string }>(
      browser,
      'POST',
      '/api/skills',
      {
        slug: `e2e-gov-${suffix}`,
        name: `E2E 治理技能 ${suffix}`,
        description: '治理 E2E 技能',
        body: '# 治理 E2E',
      },
      201,
    );
    skillId = skill.id;
    expect(
      (await apiOk<{ id: string }[]>(browser, 'GET', '/api/skills', undefined, 200)).some(
        (r) => r.id === skill.id,
      ),
    ).toBe(true);

    await login(browser, bob);
    expect(
      (await apiOk<{ id: string }[]>(browser, 'GET', '/api/skills', undefined, 200)).some(
        (r) => r.id === skill.id,
      ),
    ).toBe(false);
    await apiOk(browser, 'GET', `/api/skills/${skill.id}`, undefined, 404);

    await login(browser, charlie);
    await apiOk(browser, 'GET', '/api/skills', undefined, 403);

    await login(browser, ADMIN);
    await apiOk(
      browser,
      'PUT',
      '/api/governance/resource-grants',
      {
        resourceKind: 'skill',
        resourceId: skill.id,
        businessId: bob.businessId,
        canUse: true,
        canManage: false,
      },
      200,
    );
    await login(browser, bob);
    await apiOk(browser, 'GET', `/api/skills/${skill.id}`, undefined, 200);
    await login(browser, ADMIN);
    await apiOk(
      browser,
      'DELETE',
      `/api/governance/resource-grants?resourceKind=skill&resourceId=${encodeURIComponent(skill.id)}&businessId=${encodeURIComponent(bob.businessId)}`,
      undefined,
      204,
    );
    await login(browser, bob);
    await apiOk(browser, 'GET', `/api/skills/${skill.id}`, undefined, 404);

    await login(browser, ADMIN);
    const aliceBudget = await apiOk<{ id: string }>(
      browser,
      'PUT',
      '/api/governance/budgets',
      {
        scopeKind: 'user',
        scopeId: alice.businessId,
        metric: 'cost_usd_month',
        limitValue: 0,
        alertRatio: 0.8,
        enabled: true,
      },
      200,
    );
    budgetIds.push(aliceBudget.id);
    await login(browser, alice);
    expect(
      (
        await apiOk<{ code?: string }>(
          browser,
          'POST',
          '/api/chat',
          { message: '治理 E2E 用户预算拦截' },
          409,
        )
      )?.code,
    ).toBe('BUDGET_EXCEEDED');

    await login(browser, ADMIN);
    const dept = await apiOk<{ id: string }>(
      browser,
      'POST',
      '/api/governance/departments',
      { name: `E2E 治理部门 ${suffix}` },
      201,
    );
    deptId = dept.id;
    await apiOk(
      browser,
      'PUT',
      `/api/governance/departments/${dept.id}/members`,
      { members: [{ businessId: bob.businessId, isManager: false }] },
      200,
    );
    const deptBudget = await apiOk<{ id: string }>(
      browser,
      'PUT',
      '/api/governance/budgets',
      {
        scopeKind: 'department',
        scopeId: dept.id,
        metric: 'cost_usd_month',
        limitValue: 0,
        alertRatio: 0.8,
        enabled: true,
      },
      200,
    );
    budgetIds.push(deptBudget.id);
    await login(browser, bob);
    expect(
      (
        await apiOk<{ code?: string }>(
          browser,
          'POST',
          '/api/chat',
          { message: '治理 E2E 部门预算拦截' },
          409,
        )
      )?.code,
    ).toBe('BUDGET_EXCEEDED');

    await login(browser, ADMIN);
    for (const id of [aliceBudget.id, deptBudget.id])
      await apiOk(browser, 'DELETE', `/api/governance/budgets/${id}`, undefined, 204);
    budgetIds.length = 0;

    const checklist = await apiOk<{
      counts: { skills: number };
      items: { skills: { id: string }[] };
    }>(browser, 'GET', `/api/governance/handover/${alice.businessId}`, undefined, 200);
    expect(checklist.counts.skills).toBeGreaterThanOrEqual(1);
    expect(checklist.items.skills.some((x) => x.id === skill.id)).toBe(true);
    expect(
      (
        await apiOk<{ total: number }>(
          browser,
          'POST',
          `/api/governance/handover/${alice.businessId}/transfer`,
          { toBusinessId: bob.businessId },
          200,
        )
      ).total,
    ).toBeGreaterThanOrEqual(1);
    await login(browser, bob);
    await apiOk(browser, 'GET', `/api/skills/${skill.id}`, undefined, 200);
    await login(browser, alice);
    await apiOk(browser, 'GET', `/api/skills/${skill.id}`, undefined, 404);
    await login(browser, ADMIN);
    expect(
      (
        await apiOk<{ total: number }>(
          browser,
          'POST',
          `/api/governance/handover/${bob.businessId}/transfer`,
          { toBusinessId: alice.businessId },
          200,
        )
      ).total,
    ).toBeGreaterThanOrEqual(1);
    await login(browser, alice);
    await apiOk(browser, 'GET', `/api/skills/${skill.id}`, undefined, 200);
  } finally {
    await bestEffort('管理员登录', () => login(browser, ADMIN));
    for (const id of budgetIds)
      await bestEffort(`删预算 ${id}`, () =>
        apiOk(browser, 'DELETE', `/api/governance/budgets/${id}`, undefined, 204),
      );
    if (deptId)
      await bestEffort(`删部门 ${deptId}`, () =>
        apiOk(browser, 'DELETE', `/api/governance/departments/${deptId}`, undefined, 204),
      );
    if (skillId)
      await bestEffort(`删技能 ${skillId}`, () =>
        apiOk(browser, 'DELETE', `/api/skills/${skillId}`, undefined, 204),
      );
    for (const a of accounts)
      await bestEffort(`删账户 ${a.businessId}`, () =>
        apiOk(browser, 'DELETE', `/api/accounts/${a.businessId}`, undefined, 200),
      );
    if (customRoleName) {
      await bestEffort('移除自定义角色', async () => {
        const cur = await apiOk<RoleMatrix>(browser, 'GET', '/api/roles', undefined, 200);
        const target = cur.roles.find((r) => r.name === customRoleName);
        if (!target) return;
        await apiOk(
          browser,
          'PUT',
          '/api/roles',
          {
            expectedRevision: cur.revision,
            roles: cur.roles
              .filter((r) => r.id !== target.id)
              .map(({ id, name, grants }) => ({ id, name, grants })),
          },
          200,
        );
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
  await login(browser, ADMIN);
  const before = await apiOk<Alerts>(browser, 'GET', '/api/governance/alerts', undefined, 200);
  const next = before.runFailures.threshold === 1 ? 2 : 1;
  const changed = await apiOk<Alerts>(
    browser,
    'PUT',
    '/api/governance/alerts',
    { ...before, runFailures: { ...before.runFailures, threshold: next } },
    200,
  );
  expect(changed.runFailures.threshold).toBe(next);
  const reread = await apiOk<Alerts>(browser, 'GET', '/api/governance/alerts', undefined, 200);
  expect(reread.runFailures.threshold).toBe(next);
  await apiOk(
    browser,
    'PUT',
    '/api/governance/alerts',
    { ...reread, runFailures: { ...reread.runFailures, threshold: before.runFailures.threshold } },
    200,
  );
  expect(
    (await apiOk<Alerts>(browser, 'GET', '/api/governance/alerts', undefined, 200)).runFailures
      .threshold,
  ).toBe(before.runFailures.threshold);

  for (const groupBy of ['user', 'department', 'model'] as const) {
    const s = await apiOk<{ groupBy: string; groups: unknown[] }>(
      browser,
      'GET',
      `/api/governance/cost-summary?days=7&groupBy=${groupBy}`,
      undefined,
      200,
    );
    expect(Array.isArray(s.groups)).toBe(true);
    expect(s.groupBy).toBe(groupBy);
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
  expect(overflow).toBeLessThanOrEqual(1);
});
