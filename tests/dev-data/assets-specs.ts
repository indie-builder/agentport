import { expect } from 'e2e';
import {
  type Client,
  DATASET_ID,
  DISPLAY,
  enc,
  failer,
  manifestExists,
  must,
  one,
  readManifest,
  sameSchema,
} from './lib.js';

export const PLUGIN_SLUG = 'devdata-qinghe-v1-plugin';
export const DEMO_PASSWORD = 'QingheDemo-2026';
const ID_SCHEMA = '{"type":"object","properties":{"id":{"type":"integer"}},"required":["id"]}';

export const ASSET_SERVERS = [
  {
    name: 'devdata-qinghe-v1-users-api',
    kind: 'generated' as const,
    description: `${DISPLAY}采购公开只读查询（jsonplaceholder）`,
    url: 'https://jsonplaceholder.typicode.com',
    expectedOk: true,
  },
  {
    name: 'devdata-qinghe-v1-legacy-mcp',
    kind: 'http' as const,
    description: `${DISPLAY}故意失效的旧 CRM MCP（演示失败态）`,
    url: 'https://jsonplaceholder.typicode.com/legacy-mcp',
    expectedOk: false,
  },
] as const;

export const ASSET_TOOLS = (
  [
    ['get-user', `${DISPLAY}按 ID 查询采购联系人`, '/users/{id}', 'allow', true],
    ['get-todo', `${DISPLAY}按 ID 查询采购待办，需人工批准`, '/todos/{id}', 'ask', true],
    ['get-album', `${DISPLAY}已停用的附件查询示例`, '/albums/{id}', 'allow', false],
  ] as const
).map(([suffix, description, pathTemplate, approvalMode, enabled]) => ({
  name: `${DATASET_ID}-${suffix}`,
  description,
  method: 'GET',
  pathTemplate,
  paramsIn: 'query',
  schema: ID_SCHEMA,
  approvalMode,
  enabled,
}));

export const ASSET_SKILLS = [
  {
    slug: 'devdata-qinghe-v1-sourcing',
    name: `${DISPLAY}采购询价助手`,
    description: '按采购单整理供应商报价、交期与包装要求，输出可比价清单。',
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
    slug: 'devdata-qinghe-v1-after-sales',
    name: `${DISPLAY}售后工单助手`,
    description: '把客户反馈整理成可执行的售后工单，区分补发、退款与上门处理。',
    body: '# 售后工单整理\n\n采购单 QH-PO-2026-001 的竹纤维随行杯售后反馈：\n1. 提取订单号、商品、问题现象与期望处理方式。\n2. 按补发、退款、维修三类给出建议，并写明依据。\n3. 信息不足时列出必须补充的问题，不替客户做决定。\n4. 输出给客服可直接粘贴的工单摘要。',
    files: [],
  },
] as const;

export const PLUGIN_ENTRIES = {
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

export const ASSET_ACCOUNTS = [
  {
    businessId: 'devdata-qinghe-v1-buyer',
    username: 'devdata-qinghe-v1-buyer',
    name: `${DISPLAY}采购专员`,
    status: 'active' as const,
  },
  {
    businessId: 'devdata-qinghe-v1-support',
    username: 'devdata-qinghe-v1-support',
    name: `${DISPLAY}售后专员`,
    status: 'disabled' as const,
  },
] as const;

export type ApiServer = {
  id: string;
  name: string;
  kind: string;
  description: string;
  baseUrl?: string;
  url?: string;
  lastTestOk?: boolean | null;
};
export type ApiTool = {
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
export type ApiSkill = {
  id: string;
  slug: string;
  name: string;
  description: string;
  body: string;
};
export type ApiPlugin = {
  id: string;
  slug: string;
  name: string;
  version: string;
  capabilities: { skills: string[] };
  files: Array<{ path: string; content: string }>;
};
export type ApiAccount = {
  businessId: string;
  username: string;
  name: string;
  status: 'active' | 'disabled';
};
export type AssetsManifest = {
  dataset: string;
  section: 'assets';
  servers: Array<{ name: string; id: string; kind: string; ready: boolean }>;
  tools: Array<{ server: string; name: string; id: string; ready: boolean }>;
  skills: Array<{ slug: string; id: string; files: string[]; ready: boolean }>;
  plugin: { slug: string; id: string; ready: boolean } | null;
  accounts: Array<{ businessId: string; status: 'active' | 'disabled'; ready: boolean }>;
};

const baseFail = failer('');
export const failAsset: (m: string) => never = (m) => baseFail(`${m}；不会覆盖现有数据`);

export async function loadAssetsManifest(): Promise<AssetsManifest> {
  const m = await readManifest<AssetsManifest>('assets', {
    dataset: DATASET_ID,
    section: 'assets',
    servers: [],
    tools: [],
    skills: [],
    plugin: null,
    accounts: [],
  });
  if (m.dataset !== DATASET_ID || m.section !== 'assets')
    throw new Error(`assets.json 不属于 ${DATASET_ID}`);
  return m;
}

export const assertToolSpec = (t: ApiTool, s: (typeof ASSET_TOOLS)[number]) => {
  const ok =
    t.description === s.description &&
    t.method === s.method &&
    t.pathTemplate === s.pathTemplate &&
    t.paramsIn === s.paramsIn &&
    sameSchema(t.inputSchema, s.schema);
  if (!ok) failAsset(`工具 ${t.name} 的内容与数据集定义不一致`);
};
export const assertServerSpec = (srv: ApiServer, s: (typeof ASSET_SERVERS)[number]) => {
  const url = srv.kind === 'generated' ? srv.baseUrl : srv.url;
  if (srv.kind !== s.kind || url !== s.url || srv.description !== s.description)
    failAsset(`连接器 ${srv.name} 内容不一致`);
};

export async function verifyAssetsDataset(client: Client) {
  expect(await manifestExists('assets')).toBe(true);
  const m = await loadAssetsManifest();
  const [servers, skillRows, pluginRows] = await Promise.all([
    client.pages<ApiServer>('/api/servers'),
    client.pages<ApiSkill>('/api/skills'),
    client.pages<ApiPlugin>('/api/plugins'),
  ]);
  for (const spec of ASSET_SERVERS) {
    const rec = one(m.servers, (i) => i.name === spec.name, `manifest ${spec.name}`);
    const srv = one(servers, (s) => s.name === spec.name, spec.name);
    expect([rec.ready, srv.id, srv.lastTestOk]).toEqual([true, rec.id, spec.expectedOk]);
    assertServerSpec(srv, spec);
  }
  const usersRec = one(m.servers, (i) => i.name === ASSET_SERVERS[0].name, 'users-api');
  const toolRows = await client.get<ApiTool[]>(`/api/servers/${usersRec.id}/tools`);
  expect(toolRows).toHaveLength(ASSET_TOOLS.length);
  for (const s of ASSET_TOOLS) {
    const rec = one(m.tools, (i) => i.server === usersRec.name && i.name === s.name, s.name);
    const t = one(toolRows, (x) => x.name === s.name, s.name);
    assertToolSpec(t, s);
    expect([rec.ready, t.id, t.approvalMode, t.enabled]).toEqual([
      true,
      rec.id,
      s.approvalMode,
      s.enabled,
    ]);
  }
  for (const s of ASSET_SKILLS) {
    const rec = one(m.skills, (i) => i.slug === s.slug, s.slug);
    const row = one(skillRows, (x) => x.slug === s.slug, s.slug);
    expect([rec.ready, row.id]).toEqual([true, rec.id]);
    const [d, files] = await Promise.all([
      client.get<ApiSkill>(`/api/skills/${rec.id}`),
      client.get<Array<{ path: string; content: string }>>(`/api/skills/${rec.id}/files`),
    ]);
    if (
      d.slug !== s.slug ||
      d.name !== s.name ||
      d.description !== s.description ||
      d.body !== s.body
    )
      failAsset(`技能 ${s.slug} 内容不一致`);
    expect(files).toHaveLength(s.files.length);
    expect([...rec.files].sort()).toEqual(s.files.map((f) => f.path).sort());
    for (const f of s.files)
      expect(one(files, (i) => i.path === f.path, f.path).content).toBe(f.content);
  }
  const pRec = must(m.plugin, '插件 manifest 记录缺失');
  const pRow = one(pluginRows, (p) => p.slug === PLUGIN_SLUG, PLUGIN_SLUG);
  expect([pRec.ready, pRow.id]).toEqual([true, pRec.id]);
  const p = await client.get<ApiPlugin>(`/api/plugins/${pRec.id}`);
  const filesLen = Object.keys(PLUGIN_ENTRIES).length;
  if (
    p.name !== PLUGIN_SLUG ||
    p.version !== '1.0.0' ||
    p.capabilities.skills.length !== 1 ||
    p.files.length !== filesLen
  )
    failAsset(`插件 ${PLUGIN_SLUG} 元数据或文件数量异常`);
  for (const [fp, content] of Object.entries(PLUGIN_ENTRIES))
    if (p.files.find((f) => f.path === fp)?.content !== content) failAsset(`插件文件 ${fp} 异常`);
  for (const s of ASSET_ACCOUNTS) {
    const rec = one(m.accounts, (i) => i.businessId === s.businessId, s.businessId);
    expect([rec.ready, rec.status]).toEqual([true, s.status]);
    const items = await client.items<ApiAccount>(
      `/api/accounts?q=${enc(s.businessId)}&limit=100&offset=0`,
    );
    const acc = one(items, (a) => a.businessId === s.businessId, s.businessId);
    expect([acc.username, acc.name, acc.status]).toEqual([s.username, s.name, s.status]);
  }
}
