import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

import * as B from './support/browser-api.js';

const ADM = { session: 'admin' as const };
type CreateSpec = [string, string, () => Promise<void>, Record<string, string>, RegExp];

test('smoke: generated server, tool, connection test, agent files', ADM, async ({ app, screen, browser }) => {
  const run = Date.now().toString(36);
  const [srv, ag, api, u] = [`e2e-srv-${run}`, `E2E Agent ${run}`, B.browserApi(browser), B.ui(screen, browser)];
  let serverId: string | undefined;
  let agentId: string | undefined;
  let creation: Promise<void> | undefined;
  const errors: unknown[] = [];
  const createUi = async ([path, btn, prep, f, re]: CreateSpec) => {
    await app.open(path);
    await u.tap1(btn);
    await prep();
    await u.fill(f);
    let id = '';
    const wait = browser.waitForResponse(re).then(async (r) => {
      if (r.status === 201) id = (await r.json<{ id: string }>()).id;
    });
    await Promise.all([u.tap('创建'), (creation = wait)]);
    return id;
  };
  try {
    const sf = { '#server-name': srv, '#server-url': 'https://jsonplaceholder.typicode.com' };
    serverId = await createUi(['/servers', '新建连接器', () => u.tap('HTTP API 转 MCP', false), sf, /\/api\/servers$/]);
    await u.see1(srv, false);
    const tf = { 'input[id^="tool-name-"]': 'get-user', 'input[id^="tool-path-"]': '/users/{id}' };
    await u.fill({ ...tf, 'input[id^="tool-desc-"]': 'fetch a user by id' });
    const schema = screen.getByLabel('inputSchema (JSON)');
    await schema.focus();
    await schema.press('ControlOrMeta+a');
    await schema.pressSequentially('{"type":"object","properties":{"id":{"type":"integer"}},"required":["id"]}');
    await u.tapSee('添加', '工具已添加');
    await u.closeDlg(u.dlg(`工具定义「${srv}」`));
    const acts = u.btn(`操作 ${srv}`, true);
    const menu = async (n: string, ex?: boolean) => {
      await acts.tap();
      await (ex ? screen.getByRole('menuitem', n, { exact: true }) : screen.getByRole('menuitem', n)).tap();
    };
    const tested = browser.waitForResponse(new RegExp(`/api/servers/${serverId}/test$`));
    await menu('测试连接');
    const res = await (await tested).json<{ ok: boolean; tools: { name: string }[] }>();
    expect(res.ok && res.tools.map((t) => t.name).includes('get-user')).toBe(true);
    await menu('工具与测试', true);
    const cat = u.dlg(`工具与试连「${srv}」`);
    for (const t of ['properties', 'integer']) await expect(cat).toContainText(t);
    await cat.getByRole('button', '关闭', { exact: true }).tap();
    const fillAgent = async () => {
      const dlg = u.dlg('新建专家');
      await dlg.getByLabel(/^名称/).fill(ag);
      await dlg.getByLabel('职责与工作方式').fill('You help test Agentport.');
      await u.tap('高级设置', true);
      await dlg.getByLabel('标识（可选）').fill(`e2e-agent-${run}`);
    };
    agentId = await createUi(['/agents', '新建专家', fillAgent, {}, /\/api\/agents$/]);
    await u.tapTab('配置');
    await u.tap('能力', true);
    await screen.getByRole('combobox', 'MCP Server').tap();
    await browser.locator('[role="option"]').filter({ hasText: srv }).first().click();
    await browser.keyboard.press('Escape');
    await u.tap1('保存草稿');
    await u.see('草稿已保存');
    const mcpSteps: ReadonlyArray<readonly [string | null, string]> = [
      [null, '.mcp.json 与 frontmatter 草稿'],
      ['文件与版本', '.mcp.json'],
    ];
    for (const [tab, b] of mcpSteps) {
      if (tab) await u.tapTab(tab);
      await u.tap(b, true);
      await u.see1('"mcpServers"', false);
    }
    await u.tapTab('配置');
    await u.tap('行为', false);
    const prompt = screen.getByLabel('系统提示词');
    await prompt.fill('Unsaved expert draft');
    await u.tap('返回列表', true);
    await u.vis(screen.getByRole('heading', '放弃未保存的更改？'));
    const disc = screen.getByRole('alertdialog', '放弃未保存的更改？');
    await u.closeDlg(disc, '取消');
    await expect(prompt).toHaveValue('Unsaved expert draft');
    await u.tap('返回列表', true);
    await disc.getByRole('button', '确认放弃并离开').tap();
    await u.vis(u.link(ag));
  } catch (e) {
    errors.push(e);
  } finally {
    await creation?.catch((e) => !errors.includes(e) && errors.push(e));
    const dels: B.CleanItem[] = [];
    if (agentId) dels.push(['DELETE', `/api/agents/${agentId}`, `agents/${agentId}`, [204, 404]]);
    if (serverId) dels.push(['DELETE', `/api/servers/${serverId}`, `servers/${serverId}`, [204, 404]]);
    await B.cleanAll(api, dels, errors);
  }
  B.throwCollected(errors, 'smoke 资产清理失败');
});

test('smoke: chat runs to a successful terminal state', ADM, async ({ app, screen, browser, agent }) => {
  test.skip(process.env.E2E_FULL !== '1', '需要 worker 与模型凭据，设置 E2E_FULL=1 才跑');
  const [api, run, errors] = [B.browserApi(browser), Date.now().toString(36), [] as unknown[]];
  await app.open('/agents');
  const model = process.env.E2E_CHAT_MODEL ?? 'group/haiku';
  const { id } = await B.mkAgent(api, `e2e-chat-${run}`, `E2E 对话 ${run}`, { model });
  try {
    await app.open(`/chat?agent=${id}`);
    await B.ui(screen).sendMsg('hello');
    await agent.waitFor('the chat run has finished and is no longer streaming', { timeout: 90_000, interval: 3_000 });
    type Item = { status: string; error: string | null };
    const read = async () => {
      const r = (await api.get<{ items: Item[] }>(`/api/runs?agentId=${id}&limit=1`)).items[0];
      return r && !['queued', 'running'].includes(r.status) ? r : null;
    };
    const latest = await B.waitUntil('聊天运行结束', 20_000, read);
    if (latest.status !== 'succeeded') throw new Error(`聊天运行未成功：${latest.status} ${latest.error ?? ''}`);
  } catch (e) {
    errors.push(e);
  }
  await B.cleanAll(api, [['DELETE', `/api/agents/${id}`, '临时专家', [204]]], errors);
  B.throwCollected(errors, '对话用例与专家清理均失败');
});
