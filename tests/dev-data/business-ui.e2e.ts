import { test } from '@e2e-dev/web';
import { type App, expect, type Screen } from 'e2e';
import { readBusinessManifest } from './business-specs.js';
import {
  type AgentDetail,
  type AgentRef,
  type AgentSummary,
  apiClient,
  must,
  pickOption,
  pollUntil,
  tapBtn,
  vis,
} from './lib.js';

async function openCapabilityTab(app: App, screen: Screen, agent: AgentRef) {
  await app.open(`/agents/${agent.id}`);
  await screen.getByRole('heading', { level: 1, name: agent.name }).waitFor();
  await tapBtn(screen, '能力', false);
}

test('business UI verify: sub-agent relationship and OpenUI rendering', {
  session: 'admin',
  timeout: 5 * 60_000,
  tags: ['verify'],
}, async ({ app, screen, browser }) => {
  test.skip(process.env.E2E_DEV_DATA !== '1', '专用数据验收：设置 E2E_DEV_DATA=1 才运行');
  const m = must(readBusinessManifest(), '缺少 business manifest');
  const main = must(m.entities.agents.main, 'manifest 缺少主专家');
  const sub = must(m.entities.agents.sub, 'manifest 缺少子专家');
  const client = apiClient(browser);

  await app.open('/agents');
  const summaries = await client.pages<AgentSummary>('/api/agents');
  const mainSum = must(
    summaries.find((i) => i.id === main.id),
    '列表缺少主专家',
  );
  const subSum = must(
    summaries.find((i) => i.id === sub.id),
    '列表缺少子专家',
  );
  expect([mainSum.parentId, subSum.parentId]).toEqual([null, main.id]);
  for (const s of [mainSum, subSum]) {
    expect([
      s.slug.length > 0,
      s.role.length > 0,
      s.model.length > 0,
      ['markdown', 'openui'].includes(s.uiFormat),
      new Date(s.createdAt).toISOString() === s.createdAt,
    ]).toEqual([true, true, true, true, true]);
    for (const key of ['systemPrompt', 'serverIds', 'subAgentIds'])
      expect(s).not.toHaveProperty(key);
  }

  await openCapabilityTab(app, screen, main);
  await expect(screen.getByRole('combobox', '子智能体')).toBeVisible();
  await expect(screen.getByRole('button', { name: `移除 ${sub.name}` })).toBeVisible();
  await app.screenshot('sub-agent-picker');

  const convId = must(m.scenarios['openui-board']?.conversationId, 'manifest 缺少 OpenUI 会话');
  await app.open(`/chat?conversation=${encodeURIComponent(convId)}`);
  await vis(screen.getByText('售后处理看板', { exact: true }).first());
  for (const label of [
    '采购单号',
    'QH-PO-2026-001',
    '待处理',
    '处理中',
    '已解决',
    '12 单',
    '7 单',
    '36 单',
  ])
    await expect(screen.getByText(label, { exact: true }).first()).toBeVisible();
  expect(await browser.locator('table').count()).toBeGreaterThanOrEqual(1);
  expect(await browser.locator('table tbody tr').count()).toBe(3);
  await app.screenshot('openui-board');
});

test('business UI acceptance: unbind and rebind the sub-agent through the picker', {
  session: 'admin',
  timeout: 5 * 60_000,
}, async ({ app, screen, browser }) => {
  test.skip(process.env.E2E_DEV_DATA !== '1', '专用数据验收：设置 E2E_DEV_DATA=1 才运行');
  test.skip(
    process.env.E2E_DEV_DATA_UI_WRITE !== '1',
    '解绑是写操作：仅在显式 E2E_DEV_DATA_UI_WRITE=1 时运行一次',
  );

  const m = must(readBusinessManifest(), '缺少 business manifest');
  const main = must(m.entities.agents.main, 'manifest 缺少主专家');
  const sub = must(m.entities.agents.sub, 'manifest 缺少子专家');
  const client = apiClient(browser);
  const detail = () => client.get<AgentDetail>(`/api/agents/${main.id}`);
  const child = () => client.get<AgentDetail>(`/api/agents/${sub.id}`);

  await app.open('/agents');
  const before = await detail();
  if (!before.subAgentIds.includes(sub.id)) throw new Error('前置条件：主专家当前未绑定子专家');

  const save = async (accept: (v: AgentDetail) => boolean) => {
    const btn = screen.getByRole('button', '保存更改').first();
    await expect(btn).toBeEnabled();
    await btn.tap();
    await pollUntil('保存后详情达到预期', detail, accept, { timeoutMs: 30_000, intervalMs: 250 });
  };

  const errors: unknown[] = [];
  try {
    await openCapabilityTab(app, screen, main);
    await expect(screen.getByRole('button', { name: `移除 ${sub.name}` })).toBeVisible();
    await tapBtn(screen, `移除 ${sub.name}`);
    await save((v) => !v.subAgentIds.includes(sub.id));
    expect((await detail()).subAgentIds).not.toContain(sub.id);
    expect((await child()).parentId).toBeNull();
    await app.screenshot('sub-agent-unbound');

    await pickOption(screen, browser, '子智能体', sub.name);
    await save((v) => v.subAgentIds.includes(sub.id));
    expect((await detail()).subAgentIds.toSorted()).toEqual(before.subAgentIds.toSorted());
    expect((await child()).parentId).toBe(main.id);
    const files = await client.get<{ subAgents: Array<{ slug: string }> }>(
      `/api/agents/${main.id}/files`,
    );
    expect(files.subAgents.map((i) => i.slug)).toContain(sub.slug);
    await expect(screen.getByRole('button', { name: `移除 ${sub.name}` })).toBeVisible();
    await app.screenshot('sub-agent-rebound');
  } catch (e) {
    errors.push(e);
  } finally {
    try {
      const cur = await detail();
      if (
        JSON.stringify(cur.subAgentIds.toSorted()) !== JSON.stringify(before.subAgentIds.toSorted())
      )
        await client.patch(`/api/agents/${main.id}`, {
          subAgentIds: before.subAgentIds,
          expectedUpdatedAt: cur.updatedAt,
        });
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, '子专家解绑验收与关系恢复均失败');
});
