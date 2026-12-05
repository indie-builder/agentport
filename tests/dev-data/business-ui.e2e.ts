import { readFileSync } from 'node:fs';

import { test } from '@e2e-dev/web';
import { type App, expect, type Screen } from 'e2e';

import { api, apiAllPages, datasetPath, enc, must, poll } from '../support/business-dataset.js';

type AgentRef = { id: string; slug: string; name: string };
type Manifest = {
  entities: { agents: Record<'main' | 'sub' | 'openui' | 'disabled' | 'fault', AgentRef> };
  scenarios: Partial<Record<'openui-board', { conversationId?: string }>>;
};
type AgentSummary = AgentRef & {
  role: string;
  model: string;
  uiFormat: 'markdown' | 'openui';
  parentId: string | null;
  createdAt: string;
};
type AgentDetail = AgentSummary & { subAgentIds: string[]; updatedAt: string };

const manifestOf = () => JSON.parse(readFileSync(datasetPath('business'), 'utf8')) as Manifest;

async function openCapabilityTab(app: App, screen: Screen, agent: AgentRef) {
  await app.open(`/agents/${agent.id}`);
  await screen.getByRole('heading', { level: 1, name: agent.name }).waitFor();
  await screen.getByRole('button', '能力', { exact: false }).tap();
}

test(
  'business UI verify: sub-agent relationship and OpenUI rendering',
  {
    session: 'admin',
    timeout: 5 * 60_000,
    tags: ['verify'],
  },
  async ({ app, screen, browser }) => {
    test.skip(process.env.E2E_DEV_DATA !== '1', '专用数据验收：设置 E2E_DEV_DATA=1 才运行');
    const m = manifestOf();
    const main = must(m.entities.agents.main, 'manifest 缺少主专家');
    const sub = must(m.entities.agents.sub, 'manifest 缺少子专家');

    await app.open('/agents');
    const list = await apiAllPages<AgentSummary>(browser, '/api/agents');
    const mainSum = must(
      list.find((x) => x.id === main.id),
      '列表缺少主专家',
    );
    const subSum = must(
      list.find((x) => x.id === sub.id),
      '列表缺少子专家',
    );
    expect(mainSum.parentId).toBeNull();
    expect(subSum.parentId).toBe(main.id);
    for (const s of [mainSum, subSum]) {
      expect(s.slug.length).toBeGreaterThan(0);
      expect(s.role.length).toBeGreaterThan(0);
      expect(s.model.length).toBeGreaterThan(0);
      expect(['markdown', 'openui']).toContain(s.uiFormat);
      expect(new Date(s.createdAt).toISOString()).toBe(s.createdAt);
      for (const k of ['systemPrompt', 'serverIds', 'subAgentIds']) expect(s).not.toHaveProperty(k);
    }

    await openCapabilityTab(app, screen, main);
    await expect(screen.getByRole('combobox', '子智能体')).toBeVisible();
    await expect(screen.getByRole('button', { name: `移除 ${sub.name}` })).toBeVisible();
    await app.screenshot('sub-agent-picker');

    const convId = must(m.scenarios['openui-board']?.conversationId, 'manifest 缺少 OpenUI 会话');
    await app.open(`/chat?conversation=${enc(convId)}`);
    await expect(screen.getByText('售后处理看板', { exact: true }).first()).toBeVisible({
      timeout: 30_000,
    });
    for (const label of ['采购单号', 'QH-PO-2026-001', '待处理', '处理中', '已解决', '12 单', '7 单', '36 单']) {
      await expect(screen.getByText(label, { exact: true }).first()).toBeVisible();
    }
    expect(await browser.locator('table').count()).toBeGreaterThanOrEqual(1);
    expect(await browser.locator('table tbody tr').count()).toBe(3);
    await app.screenshot('openui-board');
  },
);

test(
  'business UI acceptance: unbind and rebind the sub-agent through the picker',
  {
    session: 'admin',
    timeout: 5 * 60_000,
  },
  async ({ app, screen, browser }) => {
    test.skip(process.env.E2E_DEV_DATA !== '1', '专用数据验收：设置 E2E_DEV_DATA=1 才运行');
    test.skip(process.env.E2E_DEV_DATA_UI_WRITE !== '1', '仅在显式 E2E_DEV_DATA_UI_WRITE=1 时运行');

    const m = manifestOf();
    const main = must(m.entities.agents.main, 'manifest 缺少主专家');
    const sub = must(m.entities.agents.sub, 'manifest 缺少子专家');
    const detail = () => api<AgentDetail>(browser, `/api/agents/${main.id}`);
    const child = () => api<AgentDetail>(browser, `/api/agents/${sub.id}`);

    await app.open('/agents');
    const before = await detail();
    if (!before.subAgentIds.includes(sub.id)) throw new Error('前置条件：主专家当前未绑定子专家');

    const save = async (accept: (v: AgentDetail) => boolean) => {
      const btn = screen.getByRole('button', '保存更改').first();
      await expect(btn).toBeEnabled();
      await btn.tap();
      await poll(detail, accept, '保存后详情未达到预期', 30_000, 250);
    };

    const errors: unknown[] = [];
    try {
      await openCapabilityTab(app, screen, main);
      const removeBtn = screen.getByRole('button', { name: `移除 ${sub.name}` });
      await expect(removeBtn).toBeVisible();
      await removeBtn.tap();
      await save((v) => !v.subAgentIds.includes(sub.id));
      expect((await detail()).subAgentIds).not.toContain(sub.id);
      expect((await child()).parentId).toBeNull();
      await app.screenshot('sub-agent-unbound');

      await screen.getByRole('combobox', '子智能体').tap();
      await browser.locator('[role="option"]').filter({ hasText: sub.name }).first().click();
      await browser.keyboard.press('Escape');
      await save((v) => v.subAgentIds.includes(sub.id));
      expect((await detail()).subAgentIds.toSorted()).toEqual(before.subAgentIds.toSorted());
      expect((await child()).parentId).toBe(main.id);
      const files = await api<{ subAgents: { slug: string }[] }>(browser, `/api/agents/${main.id}/files`);
      expect(files.subAgents.map((x) => x.slug)).toContain(sub.slug);
      await expect(removeBtn).toBeVisible();
      await app.screenshot('sub-agent-rebound');
    } catch (e) {
      errors.push(e);
    } finally {
      try {
        const cur = await detail();
        if (JSON.stringify(cur.subAgentIds.toSorted()) !== JSON.stringify(before.subAgentIds.toSorted())) {
          await api(browser, `/api/agents/${main.id}`, {
            method: 'PATCH',
            body: { subAgentIds: before.subAgentIds, expectedUpdatedAt: cur.updatedAt },
          });
        }
      } catch (e) {
        errors.push(e);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, '子专家解绑验收与关系恢复均失败');
  },
);
