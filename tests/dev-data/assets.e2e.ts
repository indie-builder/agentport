import { rm } from 'node:fs/promises';
import { test } from '@e2e-dev/web';
import { expect, type Locator } from 'e2e';
import * as as from './assets-specs.js';
import {
  apiClient,
  type Ctx,
  dlgBtn,
  enc,
  fillForm,
  must,
  one,
  ownBy,
  pickOption,
  pollFast,
  rowMenu,
  tapBtn,
  uiCreate,
  vis,
  writeManifest,
  writePluginZip,
} from './lib.js';

const save = (m: as.AssetsManifest) => writeManifest('assets', m);

test('assets verify: read-only dataset check', { session: 'admin', tags: ['verify'] }, async ({
  app,
  browser,
}) => {
  test.skip(process.env.E2E_DEV_DATA !== '1', '仅由 bun run dev:data:verify 启用');
  await app.open('/');
  await as.verifyAssetsDataset(apiClient(browser));
});

test('assets build: connectors, tools, skills, plugin, accounts', {
  session: 'admin',
  tags: ['build'],
}, async ({ app, screen, browser }) => {
  test.skip(process.env.E2E_DEV_DATA !== '1', '仅由 bun run dev:data 启用');
  await app.open('/');
  const client = apiClient(browser);
  const ctx: Ctx = { app, screen, browser, client };
  const m = await as.loadAssetsManifest();
  const [usersSpec, legacySpec] = as.ASSET_SERVERS;

  const ensureServer = async (spec: (typeof as.ASSET_SERVERS)[number]) => {
    const read = () => client.pages<as.ApiServer>('/api/servers');
    const rec = m.servers.find((i) => i.name === spec.name);
    const ex = ownBy(await read(), rec?.id, 'name', spec.name, `连接器 ${spec.name}`, as.failAsset);
    if (ex) {
      as.assertServerSpec(ex, spec);
      return { server: ex, created: false };
    }
    await app.open('/servers');
    await screen.getByRole('button', '新建连接器').first().tap();
    await tapBtn(screen, spec.kind === 'generated' ? 'HTTP API 转 MCP' : '远程 MCP', false);
    await fillForm(browser, {
      '#server-name': spec.name,
      '#server-desc': spec.description,
      '#server-url': spec.url,
    });
    await tapBtn(screen, '创建');
    const created = one(
      await pollFast(`连接器 ${spec.name}`, read, (l) => l.some((s) => s.name === spec.name)),
      (s) => s.name === spec.name,
      spec.name,
    );
    m.servers.push({ name: spec.name, id: created.id, kind: created.kind, ready: false });
    save(m);
    return { server: created, created: true };
  };

  const ensureTools = async (server: as.ApiServer, alreadyOpen: boolean) => {
    const readTools = () => client.get<as.ApiTool[]>(`/api/servers/${server.id}/tools`);
    let list = await readTools();
    let dialog: Locator | null = alreadyOpen ? browser.locator('[role="dialog"]') : null;
    const openDlg = async () => {
      if (dialog) return dialog;
      await app.open('/servers?view=table');
      await rowMenu(screen, browser, server.name, `操作 ${server.name}`, '工具定义');
      dialog = browser.locator('[role="dialog"]');
      await dialog.getByRole('heading', { name: `工具定义「${server.name}」` }).waitFor();
      return dialog;
    };
    for (const s of as.ASSET_TOOLS) {
      let rec = m.tools.find((i) => i.server === server.name && i.name === s.name);
      let t = ownBy(list, rec?.id, 'name', s.name, `工具 ${s.name}`, as.failAsset);
      if (t) as.assertToolSpec(t, s);
      else {
        const active = await openDlg();
        await fillForm(browser, {
          'input[id^="tool-name-"]': s.name,
          'input[id^="tool-path-"]': s.pathTemplate,
          'input[id^="tool-desc-"]': s.description,
        });
        const schema = active.getByLabel('inputSchema (JSON)');
        await schema.focus();
        await schema.press('ControlOrMeta+a');
        await schema.pressSequentially(s.schema);
        await active.getByRole('button', { name: '添加', exact: true }).tap();
        await expect(
          active.getByRole('checkbox', `启用工具 ${s.name}`, { exact: true }),
        ).toBeVisible();
        list = await pollFast(`工具 ${s.name}`, readTools, (r) => r.some((x) => x.name === s.name));
        t = one(list, (x) => x.name === s.name, s.name);
        rec = { server: server.name, name: s.name, id: t.id, ready: false };
        m.tools.push(rec);
        save(m);
      }
      const toolRec = must(rec, s.name);
      if (toolRec.ready) continue;
      const active = await openDlg();
      if (t.approvalMode !== s.approvalMode) {
        await pickOption(
          screen,
          browser,
          `审批策略 ${s.name}`,
          s.approvalMode === 'ask' ? '需要审批' : '允许',
        );
        await pollFast(
          `工具 ${s.name} 审批`,
          readTools,
          (r) => r.find((i) => i.id === toolRec.id)?.approvalMode === s.approvalMode,
        );
      }
      if (t.enabled !== s.enabled) {
        await active.getByRole('checkbox', `启用工具 ${s.name}`, { exact: true }).tap();
        await pollFast(
          `工具 ${s.name} 启用`,
          readTools,
          (r) => r.find((i) => i.id === toolRec.id)?.enabled === s.enabled,
        );
      }
      toolRec.ready = true;
      save(m);
    }
    if (dialog) await dlgBtn(screen, '关闭');
  };

  const ensureConn = async (name: string, expected: boolean) => {
    const rec = must(
      m.servers.find((i) => i.name === name),
      `连接器 ${name} 缺少 manifest 记录`,
    );
    const read = () => client.pages<as.ApiServer>('/api/servers');
    const cur =
      (await read()).find((s) => s.id === rec.id) ?? as.failAsset(`连接器 ${name} 已被删除`);
    if (cur.lastTestOk === expected) {
      if (!rec.ready) {
        rec.ready = true;
        save(m);
      }
      return;
    }
    if (cur.lastTestOk !== null && cur.lastTestOk !== undefined)
      as.failAsset(`连接器 ${name} 试连结果已被修改`);
    if (rec.ready) as.failAsset(`连接器 ${name} 已标记完成但缺少试连结果`);
    await app.open('/servers?view=table');
    const row = await rowMenu(screen, browser, name, `操作 ${name}`, '测试连接');
    await vis(
      expected ? row.getByText('试连成功') : screen.getByText(`没有连上 ${name}`, { exact: false }),
    );
    await pollFast(
      `连接器 ${name} 试连`,
      read,
      (rows) => rows.find((s) => s.id === rec.id)?.lastTestOk === expected,
      30_000,
    );
    rec.ready = true;
    save(m);
  };

  const ensureSkill = async (s: (typeof as.ASSET_SKILLS)[number]) => {
    const readSkills = () => client.pages<as.ApiSkill>('/api/skills');
    let rec = m.skills.find((i) => i.slug === s.slug);
    if (!ownBy(await readSkills(), rec?.id, 'slug', s.slug, `技能 ${s.slug}`, as.failAsset)) {
      await app.open('/skills');
      await screen.getByRole('button', '新建技能').first().tap();
      await fillForm(browser, {
        '#skill-name': s.name,
        '#skill-slug': s.slug,
        '#skill-desc': s.description,
      });
      await screen.getByLabel('步骤').fill(s.body);
      await dlgBtn(screen, '保存');
      const created = one(
        await pollFast(`技能 ${s.slug}`, readSkills, (l) => l.some((x) => x.slug === s.slug)),
        (x) => x.slug === s.slug,
        s.slug,
      );
      rec = { slug: s.slug, id: created.id, files: [], ready: false };
      m.skills.push(rec);
      save(m);
    }
    const skillRec = must(rec, `技能 ${s.slug} 缺少 manifest 记录`);
    const readFiles = () =>
      client.get<Array<{ id: string; path: string; content: string }>>(
        `/api/skills/${skillRec.id}/files`,
      );
    const files = await readFiles();
    for (const f of files)
      if (s.files.find((i) => i.path === f.path)?.content !== f.content)
        as.failAsset(`技能 ${s.slug} 文件 ${f.path} 异常`);
    const missing = s.files.filter((f) => !files.some((x) => x.path === f.path));
    if (missing.length > 0) {
      if (skillRec.ready) as.failAsset(`技能 ${s.slug} 缺少支持文件`);
      await app.open('/skills');
      await tapBtn(screen, `操作 ${s.name}`);
      await screen.getByRole('menuitem', '编辑', { exact: true }).tap();
      for (const file of missing) {
        await browser.locator('#skill-file-path').fill(file.path);
        await screen.getByLabel('文件内容').fill(file.content);
        await dlgBtn(screen, '添加文件');
        await expect(screen.getByText('已添加支持文件')).toBeVisible();
      }
      await dlgBtn(screen, '关闭');
      await pollFast(`技能 ${s.slug} 文件`, readFiles, (stored) =>
        missing.every((f) => stored.some((i) => i.path === f.path)),
      );
    }
    skillRec.files = s.files.map((f) => f.path);
    skillRec.ready = true;
    save(m);
  };

  const users = await ensureServer(usersSpec);
  await ensureTools(users.server, users.created);
  await ensureConn(usersSpec.name, usersSpec.expectedOk);
  await ensureServer(legacySpec);
  await ensureConn(legacySpec.name, legacySpec.expectedOk);
  for (const spec of as.ASSET_SKILLS) await ensureSkill(spec);

  const readPlugins = () => client.pages<as.ApiPlugin>('/api/plugins');
  if (
    !ownBy(
      await readPlugins(),
      m.plugin?.id,
      'slug',
      as.PLUGIN_SLUG,
      `插件 ${as.PLUGIN_SLUG}`,
      as.failAsset,
    )
  ) {
    const zip = await writePluginZip(as.PLUGIN_ENTRIES);
    try {
      await app.open('/plugins');
      await browser.locator('input[type="file"]').setInputFiles(zip.file);
      const created = one(
        await pollFast(
          `插件 ${as.PLUGIN_SLUG}`,
          readPlugins,
          (l) => l.some((p) => p.slug === as.PLUGIN_SLUG),
          30_000,
        ),
        (p) => p.slug === as.PLUGIN_SLUG,
        as.PLUGIN_SLUG,
      );
      m.plugin = { slug: as.PLUGIN_SLUG, id: created.id, ready: true };
      save(m);
    } finally {
      await rm(zip.dir, { recursive: true, force: true });
    }
  }

  for (const spec of as.ASSET_ACCOUNTS) {
    const find = () =>
      client.items<as.ApiAccount>(`/api/accounts?q=${enc(spec.businessId)}&limit=100&offset=0`);
    let ex = (await find()).find((a) => a.businessId === spec.businessId);
    let rec = m.accounts.find((i) => i.businessId === spec.businessId);
    if (!ex) {
      if (rec) as.failAsset(`账户 ${spec.businessId} 已被删除`);
      await uiCreate(
        ctx,
        '/accounts',
        '新建账户',
        {
          '#account-business-id': spec.businessId,
          '#account-username': spec.username,
          '#account-name': spec.name,
          '#account-password': as.DEMO_PASSWORD,
        },
        '创建账户',
      );
      ex = one(
        await pollFast(`账户 ${spec.businessId}`, find, (l) =>
          l.some((a) => a.businessId === spec.businessId),
        ),
        (a) => a.businessId === spec.businessId,
        spec.businessId,
      );
      rec = { businessId: spec.businessId, status: 'active', ready: false };
      m.accounts.push(rec);
      save(m);
    }
    const accRec = must(rec, `账户 ${spec.businessId} 缺少 manifest 记录`);
    if (ex.username !== spec.username || ex.name !== spec.name)
      as.failAsset(`账户 ${spec.businessId} 属性异常`);
    if (accRec.ready) {
      if (ex.status !== spec.status) as.failAsset(`账户 ${spec.businessId} 状态已被修改`);
      continue;
    }
    if (ex.status !== spec.status) {
      await app.open('/accounts?view=table');
      await rowMenu(
        screen,
        browser,
        spec.businessId,
        `操作 ${spec.name}`,
        spec.status === 'disabled' ? '停用' : '启用',
      );
      if (spec.status === 'disabled') await dlgBtn(screen, '停用');
      await pollFast(
        `账户 ${spec.businessId} 状态`,
        find,
        (l) => l.find((a) => a.businessId === spec.businessId)?.status === spec.status,
      );
    }
    accRec.status = spec.status;
    accRec.ready = true;
    save(m);
  }
  await as.verifyAssetsDataset(client);
});
