import type { Browser } from '@e2e-dev/web';
import { test } from '@e2e-dev/web';
import { expect, type Screen } from 'e2e';
import { apiClient, createAgent, fixture as runFixture, uniqueSuffix } from './support/fixture.js';

const created: { channels: string[]; agents: string[] } = { channels: [], agents: [] };

test.afterEach(async () => {
  await runFixture('channels', 'cleanup', created);
  created.channels.length = 0;
  created.agents.length = 0;
});

async function seedChannelAndAgent(browser: Browser, tag: string) {
  const s = uniqueSuffix();
  const c = apiClient(browser);
  const agentName = `E2E 智能体 ${tag} ${s}`;
  const agent = await createAgent(browser, {
    slug: `e2e-channel-${tag}-${s}`,
    name: agentName,
    systemPrompt: '你是频道验证智能体。收到消息后直接回复内容。',
  });
  created.agents.push(agent.id);
  const channel = await c.post<{ id: string }>(
    '/api/channels',
    { name: `E2E 频道 ${tag} ${s}` },
    201,
  );
  created.channels.push(channel.id);
  await c.post(`/api/channels/${channel.id}/agents`, { agentId: agent.id }, 201);
  return { channelId: channel.id, agentName };
}

async function sendMention(screen: Screen, agentName: string, text: string) {
  const composer = screen.getByRole('textbox', '消息');
  await composer.fill('@');
  await screen.getByRole('listbox', '提及智能体').getByRole('option', { name: agentName }).tap();
  await composer.focus();
  await composer.press('End');
  await composer.pressSequentially(text);
  await expect(composer).toHaveValue(`@${agentName} ${text}`);
  await screen.getByRole('button', '发送消息').tap();
}

test('creates a channel from the list and binds an agent in its detail', {
  session: 'admin',
}, async ({ app, screen, browser }) => {
  await app.open('/channels');
  const s = uniqueSuffix();
  const agentName = `E2E 智能体 bind ${s}`;
  const agent = await createAgent(browser, {
    slug: `e2e-channel-bind-${s}`,
    name: agentName,
    systemPrompt: '你是频道验证智能体。收到消息后直接回复内容。',
  });
  created.agents.push(agent.id);
  const name = `E2E 建频道 ${uniqueSuffix()}`;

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
  await screen.getByRole('option', { name: agentName, exact: false }).tap();
  await settings.getByRole('button', '绑定智能体').tap();
  await expect(screen.getByText('智能体已绑定')).toBeVisible();
  await settings.getByRole('button', '关闭').tap();
  await expect(settings).toBeHidden();

  const sidebar = screen.getByRole('complementary');
  await expect(sidebar.getByText(agentName, { visible: true })).toBeVisible();
  await expect(sidebar.getByText('空闲', { visible: true })).toBeVisible();
  expect((await runFixture('channels', 'bindingCount', channelId, agent.id))[0]?.count).toBe('1');
});

test('a message without @ does not wake an agent', { session: 'admin' }, async ({
  app,
  screen,
  browser,
}) => {
  await app.open('/channels');
  const { channelId } = await seedChannelAndAgent(browser, 'no-wake');
  await app.open(`/channels/${channelId}`);
  const body = `E2E 无唤醒消息 ${uniqueSuffix()}`;
  await screen.getByRole('textbox', '消息').fill(body);
  await screen.getByRole('button', '发送消息').tap();

  await expect(screen.getByText(body)).toBeVisible();
  await new Promise((r) => setTimeout(r, 3_000));
  expect((await runFixture('channels', 'runCount', channelId))[0]?.count).toBe('0');
  await expect(screen.getByText('运行中')).toHaveCount(0);
});

test('@ mentions an agent, streams a reply and returns to idle', { session: 'admin' }, async ({
  app,
  screen,
  browser,
}) => {
  await app.open('/channels');
  const { channelId, agentName } = await seedChannelAndAgent(browser, 'mention');
  await app.open(`/channels/${channelId}`);
  const text = `E2E-CHANNEL-SLOW E2E 主路径 ${uniqueSuffix()}`;
  await sendMention(screen, agentName, text);

  await expect(screen.getByText('运行中', { visible: true })).toBeVisible({ timeout: 60_000 });
  const reply = browser
    .locator('[data-message-id]')
    .filter({ hasText: 'E2E-CHANNEL-REPLY' })
    .filter({ hasText: `@${agentName} ${text}` });
  await expect(reply).toHaveCount(1, { timeout: 120_000 });
  await expect(reply).toBeVisible({ timeout: 120_000 });
  await expect(screen.getByText('空闲', { visible: true })).toBeVisible({ timeout: 60_000 });
});
