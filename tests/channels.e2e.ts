import type { Browser } from '@e2e-dev/web';
import { test } from '@e2e-dev/web';
import { expect, type Screen } from 'e2e';
import { browserFetch } from './support/browser-api.js';
import { fixture as runFixture } from './support/fixture.js';

const REPLY_PREFIX = 'E2E-CHANNEL-REPLY';
const SLOW_MARKER = 'E2E-CHANNEL-SLOW';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${crypto.randomUUID().slice(0, 4)}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface Created {
  channels: string[];
  agents: string[];
}

const created: Created = { channels: [], agents: [] };

test.afterEach(async () => {
  await runFixture('channels', 'cleanup', created);
  created.channels.length = 0;
  created.agents.length = 0;
});

async function apiJson<T>(
  browser: Browser,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: T | null }> {
  const response = await browserFetch(browser, method, path, body);
  let json: T | null = null;
  try {
    json = response.text === '' ? null : (JSON.parse(response.text) as T);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

async function createChannel(browser: Browser, tag: string): Promise<{ id: string; name: string }> {
  const name = `E2E 频道 ${tag} ${uniqueSuffix()}`;
  const result = await apiJson<{ id: string }>(browser, 'POST', '/api/channels', { name });
  assert(result.status === 201 && result.json !== null, `创建频道失败：${result.status}`);
  created.channels.push(result.json.id);
  return { id: result.json.id, name };
}

async function createAgent(browser: Browser, tag: string): Promise<{ id: string; name: string }> {
  const suffix = uniqueSuffix();
  const name = `E2E 智能体 ${tag} ${suffix}`;
  const result = await apiJson<{ id: string }>(browser, 'POST', '/api/agents', {
    slug: `e2e-channel-${tag}-${suffix}`,
    name,
    systemPrompt: '你是频道验证智能体。收到消息后直接回复内容。',
  });
  assert(result.status === 201 && result.json !== null, `创建智能体失败：${result.status}`);
  created.agents.push(result.json.id);
  return { id: result.json.id, name };
}

async function bindAgent(browser: Browser, channelId: string, agentId: string): Promise<void> {
  const result = await apiJson(browser, 'POST', `/api/channels/${channelId}/agents`, { agentId });
  assert(result.status === 201, `绑定智能体失败：${result.status}`);
}

function channelIdFromUrl(url: string): string {
  const id = new URL(url).pathname.split('/').filter(Boolean).at(-1);
  if (!id) throw new Error(`URL 里没有频道 ID：${url}`);
  return id;
}

async function sendMention(screen: Screen, agentName: string, text: string): Promise<void> {
  const composer = screen.getByRole('textbox', '消息');
  await composer.fill('@');
  await screen.getByRole('listbox', '提及智能体').getByRole('option', { name: agentName }).tap();
  await composer.focus();
  await composer.press('End');
  await composer.pressSequentially(text);
  await expect(composer).toHaveValue(`@${agentName} ${text}`);
  await screen.getByRole('button', '发送消息').tap();
}

async function waitForReply(screen: Screen, browser: Browser, promptLine: string): Promise<void> {
  const reply = browser
    .locator('[data-message-id]')
    .filter({ hasText: REPLY_PREFIX })
    .filter({ hasText: promptLine });
  await expect(reply).toHaveCount(1, { timeout: 120_000 });
  await expect(reply).toBeVisible({ timeout: 120_000 });
  await expect(screen.getByText('空闲', { visible: true })).toBeVisible({ timeout: 60_000 });
}

test('creates a channel from the list and binds an agent in its detail', {
  session: 'admin',
}, async ({ app, screen, browser }) => {
  await app.open('/channels');
  const agent = await createAgent(browser, 'bind');
  const name = `E2E 建频道 ${uniqueSuffix()}`;

  await screen.getByRole('button', '新建频道').first().tap();
  await screen.getByLabel('名称').fill(name);
  await screen.getByRole('button', '创建频道').tap();

  await expect(screen.getByRole('heading', { name, level: 1 })).toBeVisible();
  const channelId = channelIdFromUrl(await browser.url());
  created.channels.push(channelId);

  await app.open('/channels');
  const row = screen.getByRole('link', { name: new RegExp(escapeRegExp(name)) });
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
  const rows = await runFixture('channels', 'bindingCount', channelId, agent.id);
  expect(rows[0]?.count).toBe('1');
});

test('a message without @ does not wake an agent', { session: 'admin' }, async ({
  app,
  screen,
  browser,
}) => {
  await app.open('/channels');
  const agent = await createAgent(browser, 'no-wake');
  const channel = await createChannel(browser, 'no-wake');
  await bindAgent(browser, channel.id, agent.id);

  await app.open(`/channels/${channel.id}`);
  const body = `E2E 无唤醒消息 ${uniqueSuffix()}`;
  await screen.getByRole('textbox', '消息').fill(body);
  await screen.getByRole('button', '发送消息').tap();

  await expect(screen.getByText(body)).toBeVisible();
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const rows = await runFixture('channels', 'runCount', channel.id);
  expect(rows[0]?.count).toBe('0');
  await expect(screen.getByText('运行中')).toHaveCount(0);
});

test('@ mentions an agent, streams a reply and returns to idle', { session: 'admin' }, async ({
  app,
  screen,
  browser,
}) => {
  await app.open('/channels');
  const agent = await createAgent(browser, 'mention');
  const channel = await createChannel(browser, 'mention');
  await bindAgent(browser, channel.id, agent.id);

  await app.open(`/channels/${channel.id}`);
  const text = `${SLOW_MARKER} E2E 主路径 ${uniqueSuffix()}`;
  await sendMention(screen, agent.name, text);

  await expect(screen.getByText('运行中', { visible: true })).toBeVisible({ timeout: 60_000 });
  await waitForReply(screen, browser, `@${agent.name} ${text}`);
});
