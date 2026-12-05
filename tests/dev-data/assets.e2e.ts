import { rm } from 'node:fs/promises';

import { type Browser, test } from '@e2e-dev/web';
import { type App, expect, type Locator, type Screen } from 'e2e';

import {
  api,
  apiAllPages,
  DATASET_ID,
  enc,
  manifestExists,
  poll,
  readManifest,
  writeManifest,
  writePluginZip,
} from '../support/business-dataset.js';
import { resolveOwnership } from '../support/dataset-ownership.js';

const DISPLAY = '【青禾演示】';
const ID_SCHEMA = '{"type":"object","properties":{"id":{"type":"integer"}},"required":["id"]}';
const PLUGIN_SLUG = `${DATASET_ID}-plugin`;
const DEMO_PW = 'QingheDemo-2026';

const SERVERS = [
  {
    name: `${DATASET_ID}-users-api`,
    kind: 'generated' as const,
    desc: `${DISPLAY}采购公开只读查询（jsonplaceholder）`,
    url: 'https://jsonplaceholder.typicode.com',
    ok: true,
  },
  {
    name: `${DATASET_ID}-legacy-mcp`,
    kind: 'http' as const,
    desc: `${DISPLAY}故意失效的旧 CRM MCP（演示失败态）`,
    url: 'https://jsonplaceholder.typicode.com/legacy-mcp',
    ok: false,
  },
] as const;

const TOOLS = [
  {
    name: `${DATASET_ID}-get-user`,
    desc: `${DISPLAY}按 ID 查询采购联系人`,
    path: '/users/{id}',
    approval: 'allow' as const,
    enabled: true,
  },
  {
    name: `${DATASET_ID}-get-todo`,
    desc: `${DISPLAY}按 ID 查询采购待办，需人工批准`,
    path: '/todos/{id}',
    approval: 'ask' as const,
    enabled: true,
  },
  {
    name: `${DATASET_ID}-get-album`,
    desc: `${DISPLAY}已停用的附件查询示例`,
    path: '/albums/{id}',
    approval: 'allow' as const,
    enabled: false,
  },
] as const;

const SKILLS = [
  {
    slug: `${DATASET_ID}-sourcing`,
    name: `${DISPLAY}采购询价助手`,
    desc: '按采购单整理供应商报价、交期与包装要求，输出可比价清单。',
    body: '# 采购询价\n\n采购单 QH-PO-2026-001，供应商云杉包装，物料竹纤维随行杯。\n1. 读取采购单的物料、数量、交期与包装要求。\n2. 对每家供应商分别列出单价、起订量、交期和含税口径。\n3. 缺少报价或条款不一致的供应商单独标注，不做推测。\n4. 输出按总成本排序的比价表，并附上使用的假设。',
    files: [
      {
        path: 'references/procurement-checklist.md',
        content:
          '# 采购核对清单\n\n- 采购单号、物料名称、数量与交期齐全。\n- 单价、税率、运费与付款条件口径一致。\n- 包装方式与客户备注一致。\n- 供应商报价有效期未过期。',
      },
    ],
  },
  {
    slug: `${DATASET_ID}-after-sales`,
    name: `${DISPLAY}售后工单助手`,
    desc: '把客户反馈整理成可执行的售后工单，区分补发、退款与上门处理。',
    body: '# 售后工单整理\n\n采购单 QH-PO-2026-001 的竹纤维随行杯售后反馈：\n1. 提取订单号、商品、问题现象与期望处理方式。\n2. 按补发、退款、维修三类给出建议，并写明依据。\n3. 信息不足时列出必须补充的问题，不替客户做决定。\n4. 输出给客服可直接粘贴的工单摘要。',
    files: [],
  },
] as const;

const PLUGIN_ENTRIES: Record<string, string> = {
  '.claude-plugin/plugin.json': JSON.stringify(
    { name: PLUGIN_SLUG, version: '1.0.0', description: `${DISPLAY}采购协作插件` },
    null,
    2,
  ),
  'skills/devdata-qinghe-v1-procurement-notes/SKILL.md':
    '---\nname: devdata-qinghe-v1-procurement-notes\ndescription: 青禾演示采购备注模板。\n---\n\n# 采购备注\n\n统一记录采购单 QH-PO-2026-001、供应商云杉包装、物料竹纤维随行杯、承诺交期与下一次跟进时间。',
  'commands/devdata-qinghe-v1-brief.md':
    '# 采购简报\n\n汇总采购单 QH-PO-2026-001（云杉包装 / 竹纤维随行杯）的待确认事项、供应商回复和风险。',
};

const ACCOUNTS = [
  { id: `${DATASET_ID}-buyer`, name: `${DISPLAY}采购专员`, status: 'active' as const },
  { id: `${DATASET_ID}-support`, name: `${DISPLAY}售后专员`, status: 'disabled' as const },
] as const;

type ApiServer = {
  id: string;
  name: string;
  kind: string;
  description: string;
  baseUrl?: string;
  url?: string;
  lastTestOk?: boolean | null;
};
type ApiTool = {
  id: string;
  name: string;
  description: string;
  method: string;
  pathTemplate: string;
  paramsIn: string;
  inputSchema: Record<string, unknown>;
  approvalMode: 'allow' | 'ask' | 'deny';
  enabled: boolean;
};
type ApiSkill = { id: string; slug: string; name: string; description: string; body: string };
type ApiPlugin = {
  id: string;
  slug: string;
  name: string;
  version: string;
  capabilities: { skills: string[] };
  files: { path: string; content: string }[];
};
type ApiAccount = {
  businessId: string;
  username: string;
  name: string;
  status: 'active' | 'disabled';
};
type AssetsManifest = {
  dataset: string;
  section: 'assets';
  servers: { name: string; id: string; kind: string; ready: boolean }[];
  tools: { server: string; name: string; id: string; ready: boolean }[];
  skills: { slug: string; id: string; files: string[]; ready: boolean }[];
  plugin: { slug: string; id: string; ready: boolean } | null;
  accounts: { businessId: string; status: 'active' | 'disabled'; ready: boolean }[];
};
type Ctx = { app: App; screen: Screen; browser: Browser };

const EMPTY: AssetsManifest = {
  dataset: DATASET_ID,
  section: 'assets',
  servers: [],
  tools: [],
  skills: [],
  plugin: null,
  accounts: [],
};
function fail(msg: string): never {
  throw new Error(`${msg}；不会覆盖现有数据`);
}
const canonical = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(',')}]`
    : v && typeof v === 'object'
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
          .join(',')}}`
      : JSON.stringify(v);
const sameSchema = (actual: Record<string, unknown>, text: string) => canonical(actual) === canonical(JSON.parse(text));
const readAccounts = (b: Browser, id?: string) =>
  api<{ items: ApiAccount[] }>(b, `/api/accounts?${id ? `q=${enc(id)}&` : ''}limit=100&offset=0`).then((r) => r.items);

async function loadManifest() {
  const m = await readManifest<AssetsManifest>('assets', structuredClone(EMPTY));
  if (m.dataset !== DATASET_ID || m.section !== 'assets') throw new Error(`assets.json 不属于 ${DATASET_ID}`);
  return m;
}
const save = (m: AssetsManifest) => writeManifest('assets', m);

const single = <T>(rows: readonly T[], pred: (x: T) => boolean, label: string): T => {
  const m = rows.filter(pred);
  if (m.length !== 1 || m[0] === undefined) throw new Error(`${label} 在 manifest 中应恰好一条`);
  return m[0];
};

test('assets verify: read-only dataset check', { session: 'admin', tags: ['verify'] }, async ({ app, browser }) => {
  test.skip(process.env.E2E_DEV_DATA !== '1', '仅由 bun run dev:data:verify 启用');
  await app.open('/');
  expect(await manifestExists('assets')).toBe(true);
  const m = await loadManifest();

  const servers = await apiAllPages<ApiServer>(browser, '/api/servers');
  for (const s of SERVERS) {
    const rec = single(m.servers, (x) => x.name === s.name, `连接器 ${s.name}`);
    expect(rec.ready).toBe(true);
    const hits = servers.filter((x) => x.name === s.name);
    expect(hits).toHaveLength(1);
    const cur = hits[0] as ApiServer;
    expect(cur.id).toBe(rec.id);
    expect(cur.kind).toBe(s.kind);
    expect(cur.kind === 'generated' ? cur.baseUrl : cur.url).toBe(s.url);
    expect(cur.description).toBe(s.desc);
    expect(cur.lastTestOk).toBe(s.ok);
  }

  const usersSrv = single(m.servers, (x) => x.name === SERVERS[0].name, 'users server');
  const toolRows = await api<ApiTool[]>(browser, `/api/servers/${usersSrv.id}/tools`);
  expect(toolRows).toHaveLength(TOOLS.length);
  for (const t of TOOLS) {
    const rec = single(m.tools, (x) => x.server === SERVERS[0].name && x.name === t.name, `工具 ${t.name}`);
    expect(rec.ready).toBe(true);
    const cur = single(toolRows, (x) => x.name === t.name, `工具行 ${t.name}`);
    expect(cur.id).toBe(rec.id);
    expect([cur.method, cur.pathTemplate, cur.paramsIn, cur.description, cur.approvalMode, cur.enabled]).toEqual([
      'GET',
      t.path,
      'query',
      t.desc,
      t.approval,
      t.enabled,
    ]);
    expect(sameSchema(cur.inputSchema, ID_SCHEMA)).toBe(true);
  }

  const skillRows = await apiAllPages<ApiSkill>(browser, '/api/skills');
  for (const s of SKILLS) {
    const rec = single(m.skills, (x) => x.slug === s.slug, `技能 ${s.slug}`);
    expect(rec.ready).toBe(true);
    expect(single(skillRows, (x) => x.slug === s.slug, s.slug).id).toBe(rec.id);
    const sk = await api<ApiSkill>(browser, `/api/skills/${rec.id}`);
    expect([sk.slug, sk.name, sk.description, sk.body]).toEqual([s.slug, s.name, s.desc, s.body]);
    const files = await api<{ path: string; content: string }[]>(browser, `/api/skills/${rec.id}/files`);
    expect(files).toHaveLength(s.files.length);
    expect([...rec.files].sort()).toEqual(s.files.map((f) => f.path).sort());
    for (const f of s.files) expect(single(files, (x) => x.path === f.path, f.path).content).toBe(f.content);
  }

  if (!m.plugin) throw new Error('插件 manifest 记录缺失');
  expect(m.plugin.ready).toBe(true);
  const plugins = await apiAllPages<ApiPlugin>(browser, '/api/plugins');
  expect(single(plugins, (x) => x.slug === PLUGIN_SLUG, PLUGIN_SLUG).id).toBe(m.plugin.id);
  const pl = await api<ApiPlugin>(browser, `/api/plugins/${m.plugin.id}`);
  expect([pl.name, pl.version, pl.capabilities.skills.length, pl.files.length]).toEqual([
    PLUGIN_SLUG,
    '1.0.0',
    1,
    Object.keys(PLUGIN_ENTRIES).length,
  ]);
  for (const [p, c] of Object.entries(PLUGIN_ENTRIES)) expect(pl.files.find((f) => f.path === p)?.content).toBe(c);

  for (const a of ACCOUNTS) {
    const rec = single(m.accounts, (x) => x.businessId === a.id, `账户 ${a.id}`);
    expect([rec.ready, rec.status]).toEqual([true, a.status]);
    const row = single(await readAccounts(browser, a.id), (x) => x.businessId === a.id, a.id);
    expect([row.username, row.name, row.status]).toEqual([a.id, a.name, a.status]);
  }
});

async function ensureServer(ctx: Ctx, m: AssetsManifest, spec: (typeof SERVERS)[number]) {
  const list = await apiAllPages<ApiServer>(ctx.browser, '/api/servers');
  const rec = m.servers.find((x) => x.name === spec.name);
  const dec = resolveOwnership({
    dataset: DATASET_ID,
    label: `连接器 ${spec.name}`,
    hasRecord: Boolean(rec),
    owned: rec ? list.find((s) => s.id === rec.id) : undefined,
    named: list.find((s) => s.name === spec.name),
    expectedName: spec.name,
    nameOf: (s) => s.name,
  });
  if (dec.kind === 'conflict') fail(dec.message);
  let srv: ApiServer;
  let created = false;
  if (dec.kind === 'reuse') {
    const u = dec.entity.kind === 'generated' ? dec.entity.baseUrl : dec.entity.url;
    if (dec.entity.kind !== spec.kind || u !== spec.url || dec.entity.description !== spec.desc)
      fail(`连接器 ${spec.name} 内容不一致`);
    srv = dec.entity;
  } else {
    await ctx.app.open('/servers');
    await ctx.screen.getByRole('button', '新建连接器').first().tap();
    await ctx.screen
      .getByRole('button', spec.kind === 'generated' ? 'HTTP API 转 MCP' : '远程 MCP', {
        exact: false,
      })
      .tap();
    await ctx.browser.locator('#server-name').fill(spec.name);
    await ctx.browser.locator('#server-desc').fill(spec.desc);
    await ctx.browser.locator('#server-url').fill(spec.url);
    await ctx.screen.getByRole('button', '创建', { exact: true }).tap();
    const rows = await poll(
      () => apiAllPages<ApiServer>(ctx.browser, '/api/servers'),
      (r) => r.some((s) => s.name === spec.name),
      `连接器 ${spec.name} 创建`,
    );
    srv = rows.find((s) => s.name === spec.name) as ApiServer;
    m.servers.push({ name: spec.name, id: srv.id, kind: srv.kind, ready: false });
    save(m);
    created = true;
  }
  return { server: srv, created };
}

async function ensureConnection(ctx: Ctx, m: AssetsManifest, spec: (typeof SERVERS)[number]) {
  const rec = single(m.servers, (x) => x.name === spec.name, spec.name);
  const cur = (await apiAllPages<ApiServer>(ctx.browser, '/api/servers')).find((s) => s.id === rec.id);
  if (!cur) fail(`连接器 ${spec.name} 已被删除`);
  if (cur.lastTestOk === spec.ok) {
    if (!rec.ready) {
      rec.ready = true;
      save(m);
    }
    return;
  }
  if (cur.lastTestOk != null || rec.ready) fail(`连接器 ${spec.name} 试连状态冲突`);
  await ctx.app.open('/servers?view=table');
  const row = ctx.browser.locator('tr').filter({ hasText: spec.name }).first();
  await row.getByRole('button', { name: `操作 ${spec.name}` }).tap();
  await ctx.screen.getByRole('menuitem', '测试连接').tap();
  await expect(
    spec.ok ? row.getByText('试连成功') : ctx.screen.getByText(`没有连上 ${spec.name}`, { exact: false }),
  ).toBeVisible({ timeout: 30_000 });
  await poll(
    () => apiAllPages<ApiServer>(ctx.browser, '/api/servers'),
    (r) => r.find((s) => s.id === rec.id)?.lastTestOk === spec.ok,
    `连接器 ${spec.name} 试连`,
    30_000,
  );
  rec.ready = true;
  save(m);
}

async function ensureTools(ctx: Ctx, m: AssetsManifest, srv: ApiServer, alreadyOpen: boolean) {
  const readT = () => api<ApiTool[]>(ctx.browser, `/api/servers/${srv.id}/tools`);
  let list = await readT();
  let dlg: Locator | null = alreadyOpen ? ctx.browser.locator('[role="dialog"]') : null;
  let open = alreadyOpen;
  const openDlg = async () => {
    if (dlg) return dlg;
    await ctx.app.open('/servers?view=table');
    const row = ctx.browser.locator('tr').filter({ hasText: srv.name }).first();
    await row.getByRole('button', { name: `操作 ${srv.name}` }).tap();
    await ctx.screen.getByRole('menuitem', '工具定义').tap();
    dlg = ctx.browser.locator('[role="dialog"]');
    await dlg.getByRole('heading', { name: `工具定义「${srv.name}」` }).waitFor();
    open = true;
    return dlg;
  };
  const chkTool = (t: ApiTool, s: (typeof TOOLS)[number]) => {
    if (
      t.description !== s.desc ||
      t.method !== 'GET' ||
      t.pathTemplate !== s.path ||
      t.paramsIn !== 'query' ||
      !sameSchema(t.inputSchema, ID_SCHEMA)
    )
      fail(`工具 ${t.name} 内容不一致`);
  };
  const recOf = (name: string) => m.tools.find((x) => x.server === srv.name && x.name === name);

  for (const s of TOOLS) {
    const rec = recOf(s.name);
    const dec = resolveOwnership({
      dataset: DATASET_ID,
      label: `工具 ${s.name}`,
      hasRecord: Boolean(rec),
      owned: rec ? list.find((t) => t.id === rec.id) : undefined,
      named: list.find((t) => t.name === s.name),
      expectedName: s.name,
      nameOf: (t) => t.name,
    });
    if (dec.kind === 'conflict') fail(dec.message);
    if (dec.kind === 'reuse') {
      chkTool(dec.entity, s);
      continue;
    }
    const d = await openDlg();
    await ctx.browser.locator('input[id^="tool-name-"]').fill(s.name);
    await ctx.browser.locator('input[id^="tool-path-"]').fill(s.path);
    await ctx.browser.locator('input[id^="tool-desc-"]').fill(s.desc);
    const sc = d.getByLabel('inputSchema (JSON)');
    await sc.focus();
    await sc.press('ControlOrMeta+a');
    await sc.pressSequentially(ID_SCHEMA);
    await d.getByRole('button', { name: '添加', exact: true }).tap();
    await expect(d.getByRole('checkbox', `启用工具 ${s.name}`, { exact: true })).toBeVisible();
    list = await poll(readT, (r) => r.some((t) => t.name === s.name), `工具 ${s.name} 创建`);
    m.tools.push({
      server: srv.name,
      name: s.name,
      id: (list.find((t) => t.name === s.name) as ApiTool).id,
      ready: false,
    });
    save(m);
  }

  list = await readT();
  for (const s of TOOLS) {
    const rec = recOf(s.name);
    if (!rec || rec.ready) continue;
    const d = await openDlg();
    const cur = list.find((t) => t.id === rec.id);
    if (!cur) fail(`工具 ${s.name} 已被删除`);
    chkTool(cur, s);
    if (cur.approvalMode !== s.approval) {
      await ctx.screen.getByRole('combobox', `审批策略 ${s.name}`).tap();
      await ctx.browser
        .locator('[role="option"]')
        .filter({ hasText: s.approval === 'ask' ? '需要审批' : '允许' })
        .first()
        .click();
      await ctx.browser.keyboard.press('Escape');
      await poll(readT, (r) => r.find((t) => t.id === rec.id)?.approvalMode === s.approval, `工具 ${s.name} 审批`);
    }
    if (cur.enabled !== s.enabled) {
      await d.getByRole('checkbox', `启用工具 ${s.name}`, { exact: true }).tap();
      await poll(readT, (r) => r.find((t) => t.id === rec.id)?.enabled === s.enabled, `工具 ${s.name} 开关`);
    }
    rec.ready = true;
    save(m);
  }
  if (open && dlg) await dlg.getByRole('button', { name: '关闭', exact: true }).tap();
  list = await readT();
  for (const s of TOOLS) {
    const t = single(list, (x) => x.name === s.name, `工具 ${s.name}`);
    const rec = recOf(s.name);
    chkTool(t, s);
    if (!rec?.ready || t.id !== rec.id || t.approvalMode !== s.approval || t.enabled !== s.enabled)
      fail(`工具 ${s.name} 状态不一致`);
  }
}

test(
  'assets build: connectors, tools, skills, plugin, accounts',
  {
    session: 'admin',
    tags: ['build'],
  },
  async ({ app, screen, browser }) => {
    test.skip(process.env.E2E_DEV_DATA !== '1', '仅由 bun run dev:data 启用');
    await app.open('/');
    const ctx: Ctx = { app, screen, browser };
    const m = await loadManifest();

    const users = await ensureServer(ctx, m, SERVERS[0]);
    await ensureTools(ctx, m, users.server, users.created);
    await ensureConnection(ctx, m, SERVERS[0]);
    await ensureServer(ctx, m, SERVERS[1]);
    await ensureConnection(ctx, m, SERVERS[1]);

    for (const s of SKILLS) {
      const rows = await apiAllPages<ApiSkill>(browser, '/api/skills');
      let rec = m.skills.find((x) => x.slug === s.slug);
      const dec = resolveOwnership({
        dataset: DATASET_ID,
        label: `技能 ${s.slug}`,
        hasRecord: Boolean(rec),
        owned: rec ? rows.find((x) => x.id === rec?.id) : undefined,
        named: rows.find((x) => x.slug === s.slug),
        expectedName: s.slug,
        nameOf: (x) => x.slug,
      });
      if (dec.kind === 'conflict') fail(dec.message);
      if (dec.kind === 'create') {
        await app.open('/skills');
        await screen.getByRole('button', '新建技能').first().tap();
        await browser.locator('#skill-name').fill(s.name);
        await browser.locator('#skill-slug').fill(s.slug);
        await browser.locator('#skill-desc').fill(s.desc);
        await screen.getByLabel('步骤').fill(s.body);
        await browser.locator('[role="dialog"]').getByRole('button', { name: '保存', exact: true }).tap();
        const created = (
          await poll(
            () => apiAllPages<ApiSkill>(browser, '/api/skills'),
            (r) => r.some((x) => x.slug === s.slug),
            `技能 ${s.slug}`,
          )
        ).find((x) => x.slug === s.slug) as ApiSkill;
        rec = { slug: s.slug, id: created.id, files: [], ready: false };
        m.skills.push(rec);
        save(m);
      }
      if (!rec) throw new Error(`技能 ${s.slug} 缺少 manifest`);
      const det = await api<ApiSkill>(browser, `/api/skills/${rec.id}`);
      if (det.slug !== s.slug || det.name !== s.name || det.description !== s.desc || det.body !== s.body)
        fail(`技能 ${s.slug} 内容不一致`);
      const files = await api<{ path: string; content: string }[]>(browser, `/api/skills/${rec.id}/files`);
      const expPaths = s.files.map((f) => f.path);
      for (const f of files) {
        const exp = s.files.find((x) => x.path === f.path);
        if (!exp || f.content !== exp.content) fail(`技能 ${s.slug} 支持文件 ${f.path} 异常`);
      }
      const missing = s.files.filter((f) => !files.some((x) => x.path === f.path));
      if (missing.length) {
        if (rec.ready) fail(`技能 ${s.slug} 缺少支持文件`);
        await app.open('/skills');
        await screen.getByRole('button', { name: `操作 ${s.name}`, exact: true }).tap();
        await screen.getByRole('menuitem', '编辑', { exact: true }).tap();
        const d = browser.locator('[role="dialog"]');
        for (const f of missing) {
          await browser.locator('#skill-file-path').fill(f.path);
          await screen.getByLabel('文件内容').fill(f.content);
          await d.getByRole('button', { name: '添加文件', exact: true }).tap();
          await expect(screen.getByText('已添加支持文件')).toBeVisible();
        }
        await d.getByRole('button', { name: '关闭', exact: true }).tap();
        await poll(
          () => api<{ path: string }[]>(browser, `/api/skills/${rec.id}/files`),
          (st) => missing.every((f) => st.some((x) => x.path === f.path)),
          `技能 ${s.slug} 支持文件`,
        );
      }
      rec.files = expPaths;
      rec.ready = true;
      save(m);
    }

    const plugins = await apiAllPages<ApiPlugin>(browser, '/api/plugins');
    let pRec = m.plugin;
    const pDec = resolveOwnership({
      dataset: DATASET_ID,
      label: `插件 ${PLUGIN_SLUG}`,
      hasRecord: Boolean(pRec),
      owned: pRec ? plugins.find((p) => p.id === pRec?.id) : undefined,
      named: plugins.find((p) => p.slug === PLUGIN_SLUG),
      expectedName: PLUGIN_SLUG,
      nameOf: (p) => p.slug,
    });
    if (pDec.kind === 'conflict') fail(pDec.message);
    if (pDec.kind === 'create') {
      const zip = await writePluginZip(PLUGIN_ENTRIES);
      try {
        await app.open('/plugins');
        await browser.locator('input[type="file"]').setInputFiles(zip.file);
        const created = (
          await poll(
            () => apiAllPages<ApiPlugin>(browser, '/api/plugins'),
            (r) => r.some((p) => p.slug === PLUGIN_SLUG),
            `插件 ${PLUGIN_SLUG}`,
            30_000,
          )
        ).find((p) => p.slug === PLUGIN_SLUG) as ApiPlugin;
        pRec = { slug: PLUGIN_SLUG, id: created.id, ready: true };
        m.plugin = pRec;
        save(m);
      } finally {
        await rm(zip.dir, { recursive: true, force: true });
      }
    }
    if (!pRec) throw new Error('插件 manifest 缺失');
    const pDet = await api<ApiPlugin>(browser, `/api/plugins/${pRec.id}`);
    if (
      pDet.name !== PLUGIN_SLUG ||
      pDet.version !== '1.0.0' ||
      pDet.capabilities.skills.length !== 1 ||
      pDet.files.length !== Object.keys(PLUGIN_ENTRIES).length
    )
      fail('插件元数据不一致');
    for (const [fp, content] of Object.entries(PLUGIN_ENTRIES)) {
      if (pDet.files.find((f) => f.path === fp)?.content !== content) fail(`插件文件 ${fp} 异常`);
    }

    for (const a of ACCOUNTS) {
      let rows = await readAccounts(browser, a.id);
      let cur = rows.find((x) => x.businessId === a.id);
      let rec = m.accounts.find((x) => x.businessId === a.id);
      if (!cur) {
        if (rec) fail(`账户 ${a.id} 已被删除`);
        await app.open('/accounts');
        await screen.getByRole('button', '新建账户').first().tap();
        await browser.locator('#account-business-id').fill(a.id);
        await browser.locator('#account-username').fill(a.id);
        await browser.locator('#account-name').fill(a.name);
        await browser.locator('#account-password').fill(DEMO_PW);
        await screen.getByRole('button', { name: '创建账户', exact: true }).tap();
        rows = await poll(
          () => readAccounts(browser, a.id),
          (r) => r.some((x) => x.businessId === a.id),
          `账户 ${a.id}`,
        );
        cur = rows.find((x) => x.businessId === a.id) as ApiAccount;
        rec = { businessId: a.id, status: 'active', ready: false };
        m.accounts.push(rec);
        save(m);
      }
      if (!rec) throw new Error(`账户 ${a.id} 缺少 manifest`);
      if (cur.username !== a.id || cur.name !== a.name) fail(`账户 ${a.id} 信息不一致`);
      if (rec.ready) {
        if (cur.status !== a.status) fail(`账户 ${a.id} 状态已被修改`);
        continue;
      }
      if (cur.status !== a.status) {
        await app.open('/accounts?view=table');
        const row = browser.locator('tr').filter({ hasText: a.id }).first();
        await row.getByRole('button', { name: `操作 ${a.name}`, exact: true }).tap();
        await screen.getByRole('menuitem', a.status === 'disabled' ? '停用' : '启用', { exact: true }).tap();
        if (a.status === 'disabled')
          await browser.locator('[role="dialog"]').getByRole('button', { name: '停用', exact: true }).tap();
        await poll(
          () => readAccounts(browser, a.id),
          (r) => r.find((x) => x.businessId === a.id)?.status === a.status,
          `账户 ${a.id} 状态`,
        );
      }
      rec.status = a.status;
      rec.ready = true;
      save(m);
    }
  },
);
