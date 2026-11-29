import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import {
  api,
  browserFetch,
  createAgent,
  dlgBtn,
  fillForm,
  pollUntil,
  TERMINAL_RUNS,
  tapBtn,
  uniqueSuffix,
  vis,
} from './support/fixture.js';

test('smoke: generated server, tool, connection test, agent files', { session: 'admin' }, async ({
  app,
  screen,
  browser,
}) => {
  const run = uniqueSuffix();
  const serverName = `e2e-srv-${run}`;
  const agentName = `E2E Agent ${run}`;
  let serverId: string | undefined;
  let agentId: string | undefined;
  let pending: Promise<void> | undefined;
  const errors: unknown[] = [];
  const captureId = (re: RegExp, set: (id: string) => void) =>
    browser.waitForResponse(re).then(async (res) => {
      if (res.status === 201) set((await res.json<{ id: string }>()).id);
    });
  try {
    await app.open('/servers');
    await screen.getByRole('button', '新建连接器').first().tap();
    await tapBtn(screen, 'HTTP API 转 MCP', false);
    await fillForm(browser, {
      '#server-name': serverName,
      '#server-url': 'https://jsonplaceholder.typicode.com',
    });
    pending = captureId(/\/api\/servers$/, (id) => {
      serverId = id;
    });
    await Promise.all([tapBtn(screen, '创建', false), pending]);
    await vis(screen.getByText(serverName, { exact: false }).first());

    await fillForm(browser, {
      'input[id^="tool-name-"]': 'get-user',
      'input[id^="tool-path-"]': '/users/{id}',
      'input[id^="tool-desc-"]': 'fetch a user by id',
    });
    const schema = screen.getByLabel('inputSchema (JSON)');
    await schema.focus();
    await schema.press('ControlOrMeta+a');
    await schema.pressSequentially(
      '{"type":"object","properties":{"id":{"type":"integer"}},"required":["id"]}',
    );
    await tapBtn(screen, '添加', false);
    await vis(screen.getByText('工具已添加'));

    const editor = screen.getByRole('dialog', `工具定义「${serverName}」`);
    await dlgBtn(screen, '关闭');
    await editor.waitFor({ state: 'detached' });

    const actions = screen.getByRole('button', { name: `操作 ${serverName}`, exact: true });
    await actions.tap();
    const tested = browser.waitForResponse(new RegExp(`/api/servers/${serverId}/test$`));
    await screen.getByRole('menuitem', '测试连接').tap();
    const result = await (await tested).json<{ ok: boolean; tools: Array<{ name: string }> }>();
    expect(result.ok).toBe(true);
    expect(result.tools.map((t) => t.name)).toContain('get-user');

    await actions.tap();
    await screen.getByRole('menuitem', '工具与测试', { exact: true }).tap();
    const catalog = screen.getByRole('dialog', `工具与试连「${serverName}」`);
    await expect(catalog).toContainText('properties');
    await expect(catalog).toContainText('integer');
    await dlgBtn(screen, '关闭');

    await app.open('/agents');
    await screen.getByRole('button', '新建专家').first().tap();
    await tapBtn(screen, '高级设置');
    await fillForm(browser, {
      '#new-agent-slug': `e2e-agent-${run}`,
      '#new-agent-name': agentName,
      '#new-agent-prompt': ' You help test Agentport.',
    });
    pending = captureId(/\/api\/agents$/, (id) => {
      agentId = id;
    });
    await Promise.all([tapBtn(screen, '创建', false), pending]);

    await tapBtn(screen, '能力', false);
    await screen.getByRole('combobox', 'MCP Server').tap();
    await browser.locator('[role="option"]').filter({ hasText: serverName }).first().click();
    await browser.keyboard.press('Escape');
    await screen.getByRole('button', '保存草稿').first().tap();
    await vis(screen.getByText('草稿已保存'));

    await tapBtn(screen, '.mcp.json 与 frontmatter 草稿');
    await vis(screen.getByText('"mcpServers"', { exact: false }).first());
    await screen.getByRole('tab', '文件与版本', { exact: true }).tap();
    await tapBtn(screen, '.mcp.json');
    await vis(screen.getByText('"mcpServers"', { exact: false }).first());

    await screen.getByRole('tab', '配置', { exact: true }).tap();
    await tapBtn(screen, '行为', false);
    const prompt = browser.locator('#agent-prompt');
    await prompt.fill('Unsaved expert draft');
    await tapBtn(screen, '返回列表');
    const discard = screen.getByRole('dialog', '放弃未保存的更改？');
    await vis(screen.getByRole('heading', '放弃未保存的更改？'));
    await dlgBtn(screen, '取消');
    await discard.waitFor({ state: 'detached' });
    await expect(prompt).toHaveValue('Unsaved expert draft');
    await tapBtn(screen, '返回列表');
    await discard.getByRole('button', '放弃并离开').tap();
    await vis(screen.getByRole('link', { name: agentName, exact: true }));
  } catch (e) {
    errors.push(e);
  } finally {
    await pending?.catch((e) => {
      if (!errors.includes(e)) errors.push(e);
    });
    for (const [resource, id] of [
      ['agents', agentId],
      ['servers', serverId],
    ] as const) {
      if (!id) continue;
      try {
        await api(browser, `/api/${resource}/${id}`, { method: 'DELETE', expected: [204, 404] });
      } catch (e) {
        errors.push(e);
      }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'smoke 资产清理失败');
});

test('smoke: chat runs to a successful terminal state', { session: 'admin' }, async ({
  app,
  screen,
  browser,
  agent,
}) => {
  test.skip(process.env.E2E_FULL !== '1', '需要 worker 与模型凭据，设置 E2E_FULL=1 才跑');
  await app.open('/agents');
  const run = uniqueSuffix();
  const created = await createAgent(browser, {
    slug: `e2e-chat-${run}`,
    name: `E2E 对话 ${run}`,
    model: process.env.E2E_CHAT_MODEL ?? 'group/haiku',
  });

  let failure: unknown;
  try {
    await app.open(`/chat?agent=${created.id}`);
    await screen.getByRole('textbox', '消息').fill('hello');
    await tapBtn(screen, '发送消息', false);
    await agent.waitFor('the chat run has finished and is no longer streaming', {
      timeout: 90_000,
      interval: 3_000,
    });
    const latest = await pollUntil(
      '聊天运行终态',
      async () =>
        (
          await api<{ items: Array<{ status: string; error: string | null }> }>(
            browser,
            `/api/runs?agentId=${created.id}&limit=1`,
          )
        ).items[0],
      (item) => item !== undefined && TERMINAL_RUNS.has(item.status),
      { timeoutMs: 20_000 },
    );
    if (latest?.status !== 'succeeded')
      throw new Error(
        `聊天运行未成功：status=${latest?.status ?? 'missing'} error=${latest?.error ?? ''}`,
      );
  } catch (e) {
    failure = e;
  }

  const deleted = await browserFetch(browser, 'DELETE', `/api/agents/${created.id}`);
  if (deleted.status !== 204) {
    const cleanupError = new Error(`清理临时专家失败 ${deleted.status}：${deleted.text}`);
    if (failure !== undefined)
      throw new AggregateError([failure, cleanupError], '对话用例与专家清理均失败');
    throw cleanupError;
  }
  if (failure !== undefined) throw failure;
});
