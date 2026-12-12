import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

import { addUserRole, browserApi, type RoleMatrix, ui, uid } from './support/browser-api.js';
import { requireExecutionStack } from './support/execution-stack.js';

await requireExecutionStack();
const ADMIN = { username: process.env.E2E_ADMIN_USER ?? 'admin', password: process.env.E2E_ADMIN_PASSWORD ?? '' };
const G = '/api/governance';
type Account = Record<'businessId' | 'username' | 'password' | 'name', string>;
type AlertItem = { enabled: boolean; threshold: number };
type Alerts = {
  runFailures: AlertItem & { windowMinutes: number };
  queueFailed: AlertItem;
  queueWaiting: AlertItem;
  updatedAt: string;
};
const best = (l: string, fn: () => Promise<unknown>) =>
  fn().catch((e) => console.log(`[治理 E2E 清理跳过] ${l}：${String(e)}`));
const OWN_P =
  'skills.read skills.create skills.update skills.delete knowledge.read knowledge.create knowledge.update knowledge.delete knowledge.content.manage data_domains.read';
const OWN_G = OWN_P.split(' ').map((p) => [p, 'own_data'] as const);
const EXTRA_GRANTS: ReadonlyArray<readonly [string, string]> = [['skills.read', 'authorized_resources'], ...OWN_G];

test('governance 对象授权、预算拦截与离职交接', { session: 'admin', timeout: 300_000 }, async ({ app, browser }) => {
  await app.open('/');
  const [api, s, accounts, budgetIds] = [browserApi(browser), uid(), [] as Account[], [] as string[]];
  const login = (a: { username: string; password: string }) => api.post('/api/auth/login', a, 200);
  const as = async <T>(a: { username: string; password: string }, fn: () => Promise<T>) => (await login(a), fn());
  const mkAcc = async (tag: string, roleIds: string[]) => {
    const t = uid();
    const base = { businessId: `e2e-gov-${tag}-${t}`, username: `e2e_gov_${tag}_${t}` };
    const a: Account = { ...base, password: `E2e-gov-${t}-pass`, name: `E2E 治理 ${tag} ${t}` };
    await api.post('/api/accounts', { ...a, roleIds }, 201);
    accounts.push(a);
    return a;
  };
  let [skillId, deptId, roleName]: [string?, string?, string?] = [];
  try {
    roleName = `E2E 治理协作者 ${s}`;
    const { userRole, created: customRole } = await addUserRole(api, roleName, EXTRA_GRANTS);
    expect(userRole).toBeDefined();
    const alice = await mkAcc('alice', [customRole.id]);
    const bob = await mkAcc('bob', [customRole.id]);
    const charlie = await mkAcc('charlie', [userRole.id]);
    const skBody = {
      slug: `e2e-gov-${s}`,
      name: `E2E 治理技能 ${s}`,
      description: '治理 E2E 技能',
      body: '# 治理 E2E',
    };
    const skill = await as(alice, () => api.post<{ id: string }>('/api/skills', skBody, 201));
    skillId = skill.id;
    const skUrl = `/api/skills/${skill.id}`;
    expect((await api.get<{ items: { id: string }[] }>('/api/skills', 200)).items.some((r) => r.id === skill.id)).toBe(
      true,
    );
    await as(bob, async () => {
      expect(
        (await api.get<{ items: { id: string }[] }>('/api/skills', 200)).items.some((r) => r.id === skill.id),
      ).toBe(false);
      await api.get(skUrl, 404);
    });
    await as(charlie, () => api.get('/api/skills', 403));
    const gBase = { resourceKind: 'skill', resourceId: skill.id, businessId: bob.businessId };
    await as(ADMIN, () => api.put(`${G}/resource-grants`, { ...gBase, canUse: true, canManage: false }, 200));
    await as(bob, () => api.get(skUrl, 200));
    const qs = `resourceKind=skill&resourceId=${encodeURIComponent(skill.id)}&businessId=${encodeURIComponent(bob.businessId)}`;
    await as(ADMIN, () => api.del(`${G}/resource-grants?${qs}`, 204));
    await as(bob, () => api.get(skUrl, 404));
    await login(ADMIN);
    const zeroBudget = async (scopeKind: string, scopeId: string) => {
      const bBody = { scopeKind, scopeId, metric: 'cost_usd_month', limitValue: 0, alertRatio: 0.8, enabled: true };
      const b = await api.put<{ id: string }>(`${G}/budgets`, bBody, 200);
      budgetIds.push(b.id);
      return b.id;
    };
    const b1 = await zeroBudget('user', alice.businessId);
    await as(alice, () => api.bad('POST', '/api/chat', 409, 'BUDGET_EXCEEDED', { message: '治理 E2E 用户预算拦截' }));
    await login(ADMIN);
    const dept = await api.post<{ id: string }>(`${G}/departments`, { name: `E2E 治理部门 ${s}` }, 201);
    deptId = dept.id;
    const mem = { members: [{ businessId: bob.businessId, isManager: false }] };
    await api.put(`${G}/departments/${dept.id}/members`, mem, 200);
    const b2 = await zeroBudget('department', dept.id);
    await as(bob, () => api.bad('POST', '/api/chat', 409, 'BUDGET_EXCEEDED', { message: '治理 E2E 部门预算拦截' }));
    await login(ADMIN);
    for (const id of [b1, b2]) await api.del(`${G}/budgets/${id}`, 204);
    budgetIds.length = 0;
    type HO = { counts: { skills: number }; items: { skills: { id: string }[] } };
    const list = await api.get<HO>(`${G}/handover/${alice.businessId}`, 200);
    expect(list.counts.skills >= 1 && list.items.skills.some((x) => x.id === skill.id)).toBe(true);
    const xfer = (from: string, to: string) =>
      api.post<{ total: number }>(`${G}/handover/${from}/transfer`, { toBusinessId: to }, 200);
    expect((await xfer(alice.businessId, bob.businessId)).total).toBeGreaterThanOrEqual(1);
    await as(bob, () => api.get(skUrl, 200));
    await as(alice, () => api.get(skUrl, 404));
    expect((await as(ADMIN, () => xfer(bob.businessId, alice.businessId))).total).toBeGreaterThanOrEqual(1);
    await as(alice, () => api.get(skUrl, 200));
  } finally {
    await best('管理员登录', () => login(ADMIN));
    for (const id of budgetIds) await best(`删预算 ${id}`, () => api.del(`${G}/budgets/${id}`, 204));
    if (deptId) await best(`删部门 ${deptId}`, () => api.del(`${G}/departments/${deptId}`, 204));
    if (skillId) await best(`删技能 ${skillId}`, () => api.del(`/api/skills/${skillId}`, 204));
    for (const a of accounts) await best(`删账户 ${a.businessId}`, () => api.del(`/api/accounts/${a.businessId}`, 200));
    if (roleName) {
      await best('移除自定义角色', async () => {
        const cur = await api.get<RoleMatrix>('/api/roles', 200);
        const tgt = cur.roles.find((r) => r.name === roleName);
        if (!tgt) return;
        const roles = cur.roles.filter((r) => r.id !== tgt.id).map(({ id, name, grants }) => ({ id, name, grants }));
        await api.put('/api/roles', { expectedRevision: cur.revision, roles }, 200);
      });
    }
  }
});

const OPT2 = { session: 'admin' as const, timeout: 180_000 };
test('governance 告警回读、成本汇总与页面冒烟', OPT2, async ({ app, screen, browser }) => {
  const [api, u] = [browserApi(browser), ui(screen, browser, 30_000)];
  await app.open('/');
  await api.post('/api/auth/login', ADMIN, 200);
  const before = await api.get<Alerts>(`${G}/alerts`, 200);
  const next = before.runFailures.threshold === 1 ? 2 : 1;
  const setTh = (b: Alerts, threshold: number) =>
    api.put<Alerts>(`${G}/alerts`, { ...b, runFailures: { ...b.runFailures, threshold } }, 200);
  expect((await setTh(before, next)).runFailures.threshold).toBe(next);
  const reread = await api.get<Alerts>(`${G}/alerts`, 200);
  expect(reread.runFailures.threshold).toBe(next);
  await setTh(reread, before.runFailures.threshold);
  expect((await api.get<Alerts>(`${G}/alerts`, 200)).runFailures.threshold).toBe(before.runFailures.threshold);
  for (const gb of ['user', 'department', 'model'] as const) {
    const s = await api.get<{ groupBy: string; groups: unknown[] }>(`${G}/cost-summary?days=7&groupBy=${gb}`, 200);
    expect(Array.isArray(s.groups) && s.groupBy === gb).toBe(true);
  }
  await app.open('/governance');
  await expect(u.h1()).toHaveCount(1, { timeout: 60_000 });
  await u.vis(u.h1('治理'), 60_000);
  const tabs = [
    ['成本', () => screen.getByRole('radio', { name: '按人', exact: true })],
    ['预算', () => u.btn('新建预算', true).first()],
    ['部门', () => u.btn('新建部门', true).first()],
    ['授权', () => u.txt('先选择一个资源', true)],
    ['交接', () => u.txt('1. 选择离职账户', true)],
    ['告警', () => u.btn('保存设置', true)],
  ] as const;
  for (const [tab, loc] of tabs) {
    await u.tapTab(tab);
    await u.vis(loc());
  }
  const ov = (await browser.evaluate(
    'document.documentElement.scrollWidth - document.documentElement.clientWidth',
  )) as number;
  expect(ov).toBeLessThanOrEqual(1);
});
