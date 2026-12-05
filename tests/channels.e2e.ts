import { type Browser, test } from '@e2e-dev/web';
import { expect } from 'e2e';

import { apiOk, uid } from './support/browser-api.js';
import { fixture } from './support/fixture.js';

const created = { channels: [] as string[], agents: [] as string[] };
test.afterEach(async () => {
  await fixture('channels', 'cleanup', created);
  created.channels.length = 0;
  created.agents.length = 0;
});

async function mkAgent(b: Browser, tag: string) {
  const s = uid();
  const name = `E2E 智能体 ${tag} ${s}`;
  const r = await apiOk<{ id: string }>(
    b,
    'POST',
    '/api/agents',
    {
      slug: `e2e-channel-${tag}-${s}`,
      name,
      systemPrompt: '你是频道验证智能体。收到消息后直接回复内容。',
    },
    201,
  );
  created.agents.push(r.id);
  return { id: r.id, name };
}

async function mkChannel(b: Browser, tag: string) {
  const name = `E2E 频道 ${tag} ${uid()}`;
  const r = await apiOk<{ id: string }>(b, 'POST', '/api/channels', { name }, 201);
  created.channels.push(r.id);
  return { id: r.id, name };
}

test(
  'creates a channel from the list and binds an agent in its detail',
  {
    session: 'admin',
  },
  async ({ app, screen, browser }) => {
    await app.open('/channels');
    const agent = await mkAgent(browser, 'bind');
    const name = `E2E 建频道 ${uid()}`;

    await screen.getByRole('button', '新建频道').first().tap();
    await screen.getByLabel('名称').fill(name);
    await screen.getByRole('button', '创建频道').tap();

    await expect(screen.getByRole('heading', { name, level: 1 })).toBeVisible();
    const channelId = new URL(await browser.url()).pathname.split('/').filter(Boolean).at(-1);
    if (!channelId) throw new Error('URL 里没有频道 ID');
    created.channels.push(channelId);

    await app.open('/channels');
    const row = screen.getByRole('link', {
      name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    });
    await expect(row).toBeVisible();
    await row.tap();
    await expect(screen.getByRole('heading', { name, level: 1 })).toBeVisible();
    await expect(screen.getByRole('heading', { name: /智能体\s*0/ })).toBeVisible();

    await screen.getByRole('button', '频道设置').tap();
    const settings = screen.getByRole('dialog', '频道设置');
    await expect(settings).toBeVisible();
    await settings.getByLabel('选择要绑定的智能体').tap();
    await screen.getByRole('option', { name: agent.name, exact: false }).tap();
    await settings.getByRole('button', '绑定智能体').tap();
    await expect(screen.getByText('智能体已绑定')).toBeVisible();
    await settings.getByRole('button', '关闭').tap();
    await expect(settings).toBeHidden();

    const sidebar = screen.getByRole('complementary');
    await expect(sidebar.getByText(agent.name, { visible: true })).toBeVisible();
    await expect(sidebar.getByText('空闲', { visible: true })).toBeVisible();
    expect((await fixture('channels', 'bindingCount', channelId, agent.id))[0]?.count).toBe('1');
  },
);

test('a message without @ does not wake an agent', { session: 'admin' }, async ({ app, screen, browser }) => {
  await app.open('/channels');
  const agent = await mkAgent(browser, 'no-wake');
  const channel = await mkChannel(browser, 'no-wake');
  await apiOk(browser, 'POST', `/api/channels/${channel.id}/agents`, { agentId: agent.id }, 201);

  await app.open(`/channels/${channel.id}`);
  const body = `E2E 无唤醒消息 ${uid()}`;
  await screen.getByRole('textbox', '消息').fill(body);
  await screen.getByRole('button', '发送消息').tap();

  await expect(screen.getByText(body)).toBeVisible();
  await Bun.sleep(3_000);
  expect((await fixture('channels', 'runCount', channel.id))[0]?.count).toBe('0');
  await expect(screen.getByText('运行中')).toHaveCount(0);
});

test(
  '@ mentions an agent, streams a reply and returns to idle',
  { session: 'admin' },
  async ({ app, screen, browser }) => {
    await app.open('/channels');
    const agent = await mkAgent(browser, 'mention');
    const channel = await mkChannel(browser, 'mention');
    await apiOk(browser, 'POST', `/api/channels/${channel.id}/agents`, { agentId: agent.id }, 201);

    await app.open(`/channels/${channel.id}`);
    const text = `E2E-CHANNEL-SLOW E2E 主路径 ${uid()}`;
    const composer = screen.getByRole('textbox', '消息');
    await composer.fill('@');
    await screen.getByRole('listbox', '提及智能体').getByRole('option', { name: agent.name }).tap();
    await composer.focus();
    await composer.press('End');
    await composer.pressSequentially(text);
    await expect(composer).toHaveValue(`@${agent.name} ${text}`);
    await screen.getByRole('button', '发送消息').tap();

    await expect(screen.getByText('运行中', { visible: true })).toBeVisible({ timeout: 60_000 });
    const reply = browser
      .locator('[data-message-id]')
      .filter({ hasText: 'E2E-CHANNEL-REPLY' })
      .filter({ hasText: `@${agent.name} ${text}` });
    await expect(reply).toHaveCount(1, { timeout: 120_000 });
    await expect(reply).toBeVisible({ timeout: 120_000 });
    await expect(screen.getByText('空闲', { visible: true })).toBeVisible({ timeout: 60_000 });
  },
);
