import { type Browser, test } from '@e2e-dev/web';
import { type App, expect, type Screen } from 'e2e';

import { browserApi, fixtureFor, mkAgent, sleep, ui, uid } from './support/browser-api.js';

const [fx, ADM] = [fixtureFor('channels'), { session: 'admin' as const }];
const created = { channels: [] as string[], agents: [] as string[] };
test.afterEach(() => fx('cleanup', created).then(() => void (created.channels.length = created.agents.length = 0)));
async function mk(app: App, s: Screen, b: Browser, tag: string, bind = false) {
  await app.open('/channels');
  const [api, id, u] = [browserApi(b), uid(), ui(s)];
  const name = `E2E 智能体 ${tag} ${id}`;
  const sp = '你是频道验证智能体。收到消息后直接回复内容。';
  const ag = { id: (await mkAgent(api, `e2e-channel-${tag}-${id}`, name, { systemPrompt: sp })).id, name };
  created.agents.push(ag.id);
  let cid = '';
  if (bind) {
    cid = (await api.post<{ id: string }>('/api/channels', { name: `E2E 频道 ${tag} ${uid()}` }, 201)).id;
    created.channels.push(cid);
    await api.post(`/api/channels/${cid}/agents`, { agentId: ag.id }, 201);
    await app.open(`/channels/${cid}`);
  }
  return { ag, cid, u };
}
test('creates a channel from the list and binds an agent in its detail', ADM, async ({ app, screen, browser }) => {
  const [{ ag, u }, name] = [await mk(app, screen, browser, 'bind'), `E2E 建频道 ${uid()}`];
  await u.tap1('新建频道');
  await screen.getByLabel('名称').fill(name);
  await u.tap('创建频道');
  await u.vis(u.h1(name));
  const cid = new URL(await browser.url()).pathname.split('/').filter(Boolean).at(-1);
  if (!cid) throw new Error('URL 里没有频道 ID');
  created.channels.push(cid);
  await app.open('/channels');
  const row = u.link(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), false);
  await u.vis(row);
  await row.tap();
  await u.visAll([u.h1(name), screen.getByRole('heading', { name: /智能体\s*0/ })]);
  const dlg = await u.openDlg('频道设置', '频道设置');
  await dlg.getByLabel('选择要绑定的智能体').tap();
  await screen.getByRole('option', { name: ag.name, exact: false }).tap();
  await dlg.getByRole('button', '绑定智能体').tap();
  await u.see('智能体已绑定');
  await u.closeDlg(dlg, '关闭', 'hidden');
  const sb = screen.getByRole('complementary');
  await u.visAll([sb.getByText(ag.name, { visible: true }), sb.getByText('空闲', { visible: true })]);
  expect((await fx('bindingCount', cid, ag.id))[0]?.count).toBe('1');
});
test('a message without @ does not wake an agent', ADM, async ({ app, screen, browser }) => {
  const [{ cid, u }, body] = [await mk(app, screen, browser, 'no-wake', true), `E2E 无唤醒消息 ${uid()}`];
  await u.sendMsg(body);
  await u.see(body);
  await sleep(3_000);
  expect((await fx('runCount', cid))[0]?.count).toBe('0');
  await expect(u.txt('运行中')).toHaveCount(0);
});
test('@ mentions an agent, streams a reply and returns to idle', ADM, async ({ app, screen, browser }) => {
  const [{ ag, u }, text] = [await mk(app, screen, browser, 'mention', true), `E2E-CHANNEL-SLOW E2E 主路径 ${uid()}`];
  const box = screen.getByRole('textbox', '消息');
  await box.fill('@');
  await screen.getByRole('listbox', '提及智能体').getByRole('option', { name: ag.name }).tap();
  await box.focus();
  await box.press('End');
  await box.pressSequentially(text);
  await expect(box).toHaveValue(`@${ag.name} ${text}`);
  await u.tap('发送消息');
  const visTxt = (t: string) => u.vis(screen.getByText(t, { visible: true }), 60_000);
  await visTxt('运行中');
  const msg = browser.locator('[data-message-id]').filter({ hasText: 'E2E-CHANNEL-REPLY' });
  const reply = msg.filter({ hasText: `@${ag.name} ${text}` });
  await expect(reply).toHaveCount(1, { timeout: 120_000 });
  await u.vis(reply, 120_000);
  await visTxt('空闲');
});
