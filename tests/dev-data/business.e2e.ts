import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { type Browser, test } from '@e2e-dev/web';
import { expect } from 'e2e';

import {
  apiClient,
  DATASET_ID,
  datasetPath,
  enc,
  must,
  poll,
  readManifest,
  sameIds,
  writeManifest,
} from '../support/business-dataset.js';

type AgentKey = 'main' | 'sub' | 'openui' | 'disabled' | 'fault';
type ScenarioKey =
  | 'purchase-success'
  | 'openui-board'
  | 'approval-approved'
  | 'approval-cancel'
  | 'stop'
  | 'timeout'
  | 'failed'
  | 'schedule-trigger';
type AgentRef = { id: string; slug: string; name: string };
type AgentSummary = AgentRef & {
  description: string;
  enabled: boolean;
  createdBy: string;
  ownerBusinessId: string;
  role: string;
  model: string;
  uiFormat: 'markdown' | 'openui';
  parentId: string | null;
  createdAt: string;
};
type AgentDetail = AgentSummary & {
  systemPrompt: string;
  runtimeEnvironmentId: string | null;
  serverIds: string[];
  skillIds: string[];
  subAgentIds: string[];
  pluginBindings: { pluginId: string }[];
  timeoutMs: number;
};
type ConnectorRef = {
  id: string;
  name: string;
  tools: {
    name: string;
    method: string;
    approvalMode: 'allow' | 'ask' | 'deny';
    enabled: boolean;
  }[];
};
type ScenarioState = {
  status: 'pending' | 'starting' | 'running' | 'done' | 'failed' | 'blocked';
  marker: string;
  agentId?: string;
  conversationId?: string;
  runId?: string;
  messageId?: string;
  detail?: string;
};
type RunDetail = {
  run: {
    id: string;
    agentId: string;
    status: string;
    trigger: string;
    error: string | null;
    errorKind: string | null;
  };
  conversation: { id: string } | null;
};
type ConvDetail = {
  conversation: { id: string; agentId: string; title: string };
  messages: {
    id: string;
    role: string;
    content: unknown;
    runId: string | null;
    uiFormat: 'markdown' | 'openui';
    uiProgram: string | null;
  }[];
};
type ApprovalItem = { id: string; approvedAt: string | null; waiting: boolean };
type OutputFile = { runId: string; path: string };
type ScheduleItem = {
  id: string;
  agentId: string;
  name: string;
  cron: string;
  prompt: string;
  enabled: boolean;
  lastRunAt: string | null;
};
type ShareItem = {
  id: string;
  runId: string;
  path: string;
  revokedAt: string | null;
  urlPath: string;
};
type EvalCase = { id: string; agentId: string; name: string; prompt: string; expectation: string };
type EvalRun = {
  evalRun: {
    id: string;
    agentId: string;
    status: string;
    total: number;
    passed: number;
    error: string | null;
  };
  results: {
    name: string;
    prompt: string;
    expectation: string;
    passed: boolean;
    output: string;
    runId: string | null;
  }[];
};
type ReviewDetail = {
  runId: string;
  modelAgentId: string;
  target: Record<string, unknown>;
  status: string;
  decision: 'pending' | 'applied' | 'rejected';
  proposal: unknown;
  appliedChangeId: string | null;
  error: string | null;
  before: { content: string | null };
  sources: { conversationId: string }[];
};
type MemVer = { id: string; target: { kind: string }; after: { content: string | null } };
type BusinessManifest = {
  datasetId: string;
  version: 1;
  origin: string | null;
  actor: { businessId: string | null; username: string | null };
  models: Record<'main' | 'sub' | 'openui' | 'fault', string> & { gatewayVerified: boolean };
  entities: {
    agents: Partial<Record<AgentKey, AgentRef>>;
    skills: AgentRef[];
    plugin: AgentRef | null;
    readOnlyConnector: ConnectorRef | null;
    approvalConnector: ConnectorRef | null;
    knowledge: { baseId: string; slug: string; serverId: string | null } | null;
    runtimeEnvironment: { id: string; name: string; onlineVersionId: string | null } | null;
    workflow: { id: string; slug: string; agentId: string } | null;
    hookFile: { id: string; path: string; agentId: string } | null;
    member: { businessId: string; agentId: string; canUse: boolean; canMaintain: boolean } | null;
  };
  relations: {
    mainSubAgentIds: string[];
    mainSkillIds: string[];
    mainPluginIds: string[];
    mainServerIds: string[];
    mainRuntimeEnvironmentId: string | null;
    mainRules: string[];
    mainOutputStyles: string[];
    mainMemoryFiles: string[];
  };
  initialization: Partial<Record<AgentKey, { status: 'creating' | 'configuring' | 'complete'; id?: string }>>;
  timeoutOverride: { agentId: string; original: number; dirty: boolean } | null;
  schedules: { id: string; marker: string; runId: string | null }[];
  scenarios: Partial<Record<ScenarioKey, ScenarioState>>;
  eval: {
    status: 'pending' | 'starting' | 'recorded';
    caseIds: string[];
    runId: string | null;
    expectedStatus: 'failed';
    expectedPassed: 1;
    expectedTotal: 2;
  };
  memoryReview: {
    key: string;
    runId: string | null;
    appliedChangeId: string | null;
    appliedContent?: string;
  } | null;
  personalMemory: { changeId: string | null; reviewKey: string; reviewRunId: string | null } | null;
  shares: { conversationId: string | null; runId: string | null; path: string | null };
  gaps: string[];
  status: 'partial' | 'complete';
  updatedAt: string;
};

const AGENT_DEFS = {
  main: {
    slug: `${DATASET_ID}-main`,
    name: '【青禾演示】采购主专家',
    role: '通用助手',
    model: 'group/sonnet',
    prompt:
      '你是青禾商贸的采购主专家。围绕虚构采购单 QH-PO-2026-001（云杉包装、竹纤维随行杯）做采购评审、交付跟踪和售后协作。需要查下游联系人时调用已绑定的只读工具；交付结论写入 /mnt/outputs/ 下的 Markdown 文件。只处理虚构演示数据。',
    enabled: true,
  },
  sub: {
    slug: `${DATASET_ID}-supplier-analyst`,
    name: '【青禾演示】供应商分析子专家',
    role: '数据分析师',
    model: 'group/sonnet',
    prompt: '你是供应商分析子专家。比较云杉包装的报价、交期与质量约定，输出简短、可核对的结论。不要编造真实公司信息。',
    enabled: true,
  },
  openui: {
    slug: `${DATASET_ID}-openui-board`,
    name: '【青禾演示】OpenUI 售后看板',
    role: '数据分析师',
    model: 'group/sonnet',
    prompt: '你负责生成售后处理看板。使用 OpenUI Lang 输出一个包含指标卡和表格的看板，标题固定为「售后处理看板」。',
    enabled: true,
  },
  disabled: {
    slug: `${DATASET_ID}-legacy-service`,
    name: '【青禾演示】旧客服（已停用）',
    role: '群聊答疑专员',
    model: 'group/sonnet',
    prompt: '这是已停用的旧客服专家，只作为停用状态演示。',
    enabled: false,
  },
  fault: {
    slug: `${DATASET_ID}-fault-drill`,
    name: '【青禾演示】故障演练',
    role: '测试工程师',
    model: 'devdata-qinghe-v1-invalid-model',
    prompt: '故障演练专家；配置了不存在的模型，用于验证真实失败结果。',
    enabled: true,
  },
} as const;
const AGENT_KEYS = Object.keys(AGENT_DEFS) as AgentKey[];

const PURCHASE_ATTACHMENT = 'tests/fixtures/dev-data/业务附件/QH-PO-2026-001-采购单.md';
const MEMORY_INDEX =
  '# 青禾采购主专家记忆索引\n\n- [采购策略](procurement-strategy.md)：虚构采购单 QH-PO-2026-001 的验收、交付与售后要点。\n';
const MEMORY_THEME =
  '# 采购策略\n\n- 供应商：云杉包装（虚构）。\n- 物料：竹纤维随行杯、杯垫、牛皮纸外箱。\n- 首件样品 2026-03-12 前确认；大货分两批，间隔 2 天。\n- 抽检 5%，密封性与容量偏差超 3% 整批退回。\n- 延迟交付按未交付金额每日 0.5% 计违约金，上限 10%。\n';
const RULE_CONTENT =
  '# 采购评审规则\n\n- 所有金额、数量与交期必须能追溯到采购单 QH-PO-2026-001 或附件。\n- 不得引入真实公司、真实联系人或真实报价。\n- 交付结论必须给出下一步责任人和时间点。\n';
const STYLE_BODY =
  '采购简报输出风格：\n\n- 先给一句结论，再列风险与下一步。\n- 数字保留两位小数，金额使用人民币。\n- 不写客套话，不复述附件全文。\n';
const WORKFLOW_SLUG = `${DATASET_ID}-procurement-review`;
const WORKFLOW_NAME = '【青禾演示】采购评审工作流';
const WORKFLOW_CONTENT = `export const meta = {\n  name: '${WORKFLOW_NAME}',\n  description: '对虚构采购单 QH-PO-2026-001 做评审、交期跟踪与售后追溯。',\n  phases: [\n    { title: '收集证据', detail: '读取采购单与附件，核对金额、交期与验收条款。' },\n    { title: '输出简报', detail: '把结论写入简报并列出下一步。' },\n  ],\n}\n\nphase('收集证据')\nconst evidence = await agent('阅读虚构采购单 QH-PO-2026-001 与附件，列出金额、交期、验收与售后要点。只返回要点列表。')\nphase('输出简报')\nreturn evidence\n`;
const HOOK_FILE_PATH = 'devdata-dataset-notice.sh';
const HOOK_FILE_CONTENT = '#!/bin/sh\nexit 0\n';
const HOOKS_CONFIG = {
  PreToolUse: [
    {
      matcher: 'Bash',
      hooks: [{ type: 'command', command: `bash .claude/hooks/${HOOK_FILE_PATH}` }],
    },
  ],
};
const MEMBER_ID = `${DATASET_ID}-buyer`;
const PERSONAL_MEM =
  '# 青禾演示个人偏好\n\n- 采购金额统一用人民币，保留两位小数。\n- 汇报先给结论，再列风险、责任人和下一步时间点。\n- 只处理虚构演示数据，不引入真实公司、联系人或报价。\n';
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timeout']);

// 仅在付费调度前启动；IPC 断开也会执行，避免测试进程被杀后持续触发。
const SCHEDULE_PAUSE_GUARD = `
let stopping = false;
process.on('disconnect', () => { stopping = true; });
process.on('message', async ({ stop, origin, cookie, id, lastRunAt }) => {
  if (stop) { stopping = true; return; }
  const deadline = Date.now() + 75000;
  const req = async (p, init = {}) => {
    const r = await fetch(origin + p, { ...init, headers: { cookie, 'content-type': 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('调度暂停守护 HTTP ' + r.status);
    return r.json();
  };
  let ready = false;
  for (;;) {
    try {
      const item = (await req('/api/schedules')).find((e) => e.id === id);
      if (!item) throw new Error('调度暂停守护找不到任务');
      if (!ready) { process.send?.({ ready: true }); ready = true; }
      if (stopping || Date.now() >= deadline || item.lastRunAt !== lastRunAt) {
        stopping = true;
        await req('/api/schedules/' + id, { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
        if (!(await req('/api/schedules')).find((e) => e.id === id)?.enabled) process.exit(0);
      }
    } catch (e) { console.error(String(e)); if (!ready) process.exit(1); stopping = true; }
    await new Promise((r) => setTimeout(r, 1000));
  }
});`;

const emptyManifest = (origin: string | null): BusinessManifest => ({
  datasetId: DATASET_ID,
  version: 1,
  origin,
  actor: { businessId: null, username: null },
  models: {
    main: AGENT_DEFS.main.model,
    sub: AGENT_DEFS.sub.model,
    openui: AGENT_DEFS.openui.model,
    fault: AGENT_DEFS.fault.model,
    gatewayVerified: false,
  },
  entities: {
    agents: {},
    skills: [],
    plugin: null,
    readOnlyConnector: null,
    approvalConnector: null,
    knowledge: null,
    runtimeEnvironment: null,
    workflow: null,
    hookFile: null,
    member: null,
  },
  relations: {
    mainSubAgentIds: [],
    mainSkillIds: [],
    mainPluginIds: [],
    mainServerIds: [],
    mainRuntimeEnvironmentId: null,
    mainRules: [],
    mainOutputStyles: [],
    mainMemoryFiles: [],
  },
  initialization: {},
  timeoutOverride: null,
  schedules: [],
  scenarios: {},
  eval: {
    status: 'pending',
    caseIds: [],
    runId: null,
    expectedStatus: 'failed',
    expectedPassed: 1,
    expectedTotal: 2,
  },
  memoryReview: null,
  personalMemory: null,
  shares: { conversationId: null, runId: null, path: null },
  gaps: [],
  status: 'partial',
  updatedAt: new Date().toISOString(),
});

const saveManifest = (m: BusinessManifest) => {
  m.updatedAt = new Date().toISOString();
  writeManifest('business', m);
};
function conflict(msg: string): never {
  throw new Error(`业务数据冲突（未覆盖）：${msg}`);
}
const originOf = (u: string | undefined) => {
  try {
    return u ? new URL(u).origin : null;
  } catch {
    return null;
  }
};
const textOf = (c: unknown) =>
  typeof c === 'string'
    ? c
    : typeof (c as { text?: unknown } | null)?.text === 'string'
      ? (c as { text: string }).text
      : JSON.stringify(c);

type Client = ReturnType<typeof apiClient>;
const waitRun = (c: Client, id: string, ms = 10 * 60_000) =>
  poll(
    () => c.get<RunDetail>(`/api/runs/${id}`),
    (d) => TERMINAL.has(d.run.status),
    `运行 ${id} 终态`,
    ms,
    3_000,
  );
const candidates = async (c: Client, name: string) =>
  Promise.all(
    (await c.all<AgentSummary>('/api/agents'))
      .filter((x) => x.name === name)
      .map((x) => c.get<AgentDetail>(`/api/agents/${x.id}`)),
  );
const findMemVer = async (c: Client, match: (v: MemVer) => boolean) =>
  (await c.all<MemVer>('/api/me/memory/versions?limit=200')).find(match) ?? null;

async function findConvByMarker(c: Client, agentId: string, marker: string) {
  const { items } = await c.get<{ items: { id: string }[] }>(
    `/api/conversations/search?q=${enc(marker)}&agentId=${enc(agentId)}&limit=50`,
  );
  for (const item of items) {
    let cursor: string | undefined;
    for (;;) {
      const d = await c.get<ConvDetail>(
        `/api/conversations/${item.id}?limit=100${cursor ? `&cursor=${enc(cursor)}` : ''}`,
      );
      const msg = d.messages.find((e) => e.role === 'user' && textOf(e.content).includes(marker));
      if (msg) return { conversationId: item.id, messageId: msg.id, runId: msg.runId };
      if (d.messages.length < 100 || !d.messages[0]?.id) break;
      cursor = d.messages[0].id;
    }
  }
  return null;
}

async function fetchModels() {
  const base = process.env.ANTHROPIC_BASE_URL;
  if (!base) return { ok: false, ids: [] as string[] };
  try {
    const r = await fetch(`${base.replace(/\/+$/, '')}/v1/models`, {
      headers: {
        authorization: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN ?? process.env.ANTHROPIC_API_KEY ?? ''}`,
      },
    });
    if (!r.ok) return { ok: false, ids: [] as string[] };
    const body = (await r.json()) as { data?: { id?: string }[] };
    return { ok: true, ids: (body.data ?? []).flatMap((x) => (x.id ? [x.id] : [])) };
  } catch {
    return { ok: false, ids: [] as string[] };
  }
}

async function idempotentPost<T>(b: Browser, path: string, key: string, body: unknown) {
  const opts = {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify(body),
  };
  return (await b.evaluate(`(async () => {
    const r = await fetch(${JSON.stringify(path)}, ${JSON.stringify(opts)});
    const t = await r.text();
    if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + t.slice(0, 300));
    return t ? JSON.parse(t) : null;
  })()`)) as T;
}

test(
  'business dataset build: five experts, chat/approval/stop/share, eval, schedules, memory review',
  {
    session: 'admin',
    timeout: 40 * 60_000,
  },
  async ({ app, screen, browser }) => {
    test.skip(process.env.E2E_DEV_DATA !== '1', '仅 E2E_DEV_DATA=1 才运行');
    test.skip(process.env.E2E_DEV_DATA_VERIFY === '1', 'E2E_DEV_DATA_VERIFY=1 只做只读验收');

    const c = apiClient(browser);
    const origin = originOf(app.baseUrl);
    const m = (await readManifest<BusinessManifest | null>('business', null)) ?? emptyManifest(origin);
    if (m.datasetId !== DATASET_ID || m.origin !== origin) throw new Error('business manifest 身份或 origin 不一致');
    const gaps = new Set<string>();
    const save = () => saveManifest(m);

    await app.open('/agents');
    const me = await c.get<{
      authenticated: boolean;
      user?: { businessId: string; username: string };
    }>('/api/auth/me');
    if (!me.authenticated || !me.user) throw new Error('E2E 管理员会话未生效');
    if (m.actor.businessId && m.actor.businessId !== me.user.businessId)
      throw new Error('manifest 主体与当前账户不一致');
    m.actor = { businessId: me.user.businessId, username: me.user.username };

    // 暂停残留开启的定时任务 + 恢复 timeout
    const liveScheds = await c.all<ScheduleItem>('/api/schedules');
    for (const rec of m.schedules) {
      const s = liveScheds.find((x) => x.id === rec.id);
      if (!s?.enabled) continue;
      if (!s.prompt.includes(rec.marker) || s.agentId !== m.entities.agents.main?.id)
        throw new Error('中断调度身份冲突');
      await c.patch(`/api/schedules/${s.id}`, { enabled: false });
      if ((await c.all<ScheduleItem>('/api/schedules')).find((x) => x.id === s.id)?.enabled)
        throw new Error('中断调度暂停未确认');
    }
    const restoreTimeout = async () => {
      const ov = m.timeoutOverride;
      if (!ov?.dirty) return;
      const cur = await c.get<{ timeoutMs: number }>(`/api/agents/${ov.agentId}`);
      if (cur.timeoutMs === 1) await c.patch(`/api/agents/${ov.agentId}`, { timeoutMs: ov.original });
      else if (cur.timeoutMs !== ov.original) throw new Error('timeout 临时修改恢复冲突');
      ov.dirty = false;
      save();
    };
    await restoreTimeout();

    const gw = await fetchModels();
    m.models.gatewayVerified =
      gw.ok &&
      [AGENT_DEFS.main.model, AGENT_DEFS.sub.model, AGENT_DEFS.openui.model].every((x) => gw.ids.includes(x)) &&
      !gw.ids.includes(AGENT_DEFS.fault.model);
    if (!m.models.gatewayVerified) {
      gaps.add(`模型网关核对失败：${gw.ok ? gw.ids.join(',') : '无法读取 /v1/models'}`);
      m.status = 'partial';
      m.gaps = [...gaps];
      save();
      throw new Error(`模型网关核对失败：${[...gaps].join('；')}`);
    }
    save();

    // 收集前置资产
    const skills = (await c.all<AgentRef>('/api/skills')).filter((x) => x.slug.startsWith(DATASET_ID)).slice(0, 2);
    const plugins = (await c.all<AgentRef>('/api/plugins')).filter((x) => x.slug.startsWith(DATASET_ID));
    const genServers = (await c.all<{ id: string; name: string; kind: string; slug?: string }>('/api/servers')).filter(
      (s) => s.kind === 'generated' && `${s.name} ${s.slug ?? ''}`.includes(DATASET_ID),
    );
    const kb =
      (await c.all<{ id: string; slug: string; name: string; serverId: string }>('/api/knowledge/bases')).find((x) =>
        x.slug.startsWith(DATASET_ID),
      ) ?? null;
    const profiles = await c.get<{ id: string; kind: string; enabled: boolean }[]>('/api/knowledge/model-profiles');
    const rtEnvs = (
      await c.all<{ id: string; name: string; onlineVersionId: string | null }>('/api/runtime-environments')
    ).filter((x) => x.name.includes(DATASET_ID) || x.name.includes('【青禾演示】'));
    if (skills.length < 2) gaps.add(`缺少 2 个 ${DATASET_ID} 技能`);
    if (plugins.length < 1) gaps.add(`缺少 ${DATASET_ID} 插件`);
    if (genServers.length < 1) gaps.add(`缺少 ${DATASET_ID} 生成连接器`);
    if (!kb) gaps.add(`缺少 ${DATASET_ID} 知识库`);
    if (!profiles.some((x) => x.kind === 'embedding' && x.enabled)) gaps.add('知识链路缺口：无启用 embedding profile');
    if (rtEnvs.length < 1) gaps.add(`缺少 ${DATASET_ID} 专用运行环境`);

    const rtMan = JSON.parse(readFileSync(datasetPath('runtime'), 'utf8')) as {
      dataset: string;
      runtimeEnvironmentId: string;
      publishedVersionId: string | null;
    };
    const onlineEnv = must(
      rtEnvs.find((x) => x.id === rtMan.runtimeEnvironmentId),
      'runtime manifest 专用环境不存在',
    );
    if (
      rtMan.dataset !== DATASET_ID ||
      !rtMan.publishedVersionId ||
      onlineEnv.onlineVersionId !== rtMan.publishedVersionId
    ) {
      throw new Error('runtime manifest 与专用环境线上版本不一致');
    }
    if (
      (
        await c.get<{ status: string }>(
          `/api/runtime-environments/${onlineEnv.id}/versions/${rtMan.publishedVersionId}`,
        )
      ).status !== 'ready'
    ) {
      throw new Error('专用环境线上版本不是 ready');
    }

    let roConn: ConnectorRef | null = null;
    let apConn: ConnectorRef | null = null;
    for (const s of genServers) {
      const tools = await c.get<ConnectorRef['tools']>(`/api/servers/${s.id}/tools`);
      const ref: ConnectorRef = { id: s.id, name: s.name, tools };
      if (tools.some((t) => t.enabled && t.approvalMode === 'ask' && t.method === 'GET')) apConn ??= ref;
      if (tools.some((t) => t.enabled && t.approvalMode === 'allow' && t.method === 'GET')) roConn ??= ref;
    }
    if (!roConn) gaps.add('缺少只读生成连接器工具');
    if (!apConn) gaps.add('缺少审批工具');

    Object.assign(m.entities, {
      skills,
      plugin: plugins[0] ?? null,
      readOnlyConnector: roConn,
      approvalConnector: apConn,
      knowledge: kb ? { baseId: kb.id, slug: kb.slug, serverId: kb.serverId } : null,
      runtimeEnvironment: {
        id: onlineEnv.id,
        name: onlineEnv.name,
        onlineVersionId: onlineEnv.onlineVersionId,
      },
    });
    m.gaps = [...gaps];
    save();
    const missingAssets = [...gaps].filter((g) => !g.includes('知识'));
    if (missingAssets.length) throw new Error(`业务前置资产缺失：${missingAssets.join('；')}`);

    // 初始化主专家（UI）+ 4 个 API 专家
    const mainMatches = (d: AgentDetail) =>
      d.slug === AGENT_DEFS.main.slug &&
      d.name === AGENT_DEFS.main.name &&
      d.model === AGENT_DEFS.main.model &&
      d.systemPrompt === AGENT_DEFS.main.prompt &&
      d.enabled;
    let mainAgent: AgentRef | null = null;
    if (m.entities.agents.main?.id) {
      const rec = await c.get<AgentDetail>(`/api/agents/${m.entities.agents.main.id}`);
      if (!mainMatches(rec)) conflict('主专家身份或内容已变化');
      mainAgent = { id: rec.id, slug: rec.slug, name: rec.name };
    } else {
      const matched = (await candidates(c, AGENT_DEFS.main.name)).filter(mainMatches);
      if (matched.length > 1) conflict('按名称找到多个主专家候选');
      if (matched[0]) {
        mainAgent = { id: matched[0].id, slug: matched[0].slug, name: matched[0].name };
        if (m.initialization.main?.status === 'creating') {
          m.initialization.main = { status: 'configuring', id: matched[0].id };
          save();
        }
      }
    }
    if (!mainAgent) {
      if (m.initialization.main) conflict('主专家初始化已有记录但对象不存在');
      m.initialization.main = { status: 'creating' };
      save();
      await app.open('/agents');
      await screen.getByRole('button', '新建专家').first().tap();
      await browser.locator('#new-agent-name').fill(AGENT_DEFS.main.name);
      await browser.locator('#new-agent-role').click();
      await browser.locator('[role="option"]').filter({ hasText: AGENT_DEFS.main.role }).first().click();
      await browser.locator('#new-agent-prompt').fill(AGENT_DEFS.main.prompt);
      await screen.getByRole('button', '高级设置', { exact: true }).tap();
      await browser.locator('#new-agent-model').fill(AGENT_DEFS.main.model);
      await browser.locator('#new-agent-slug').fill(AGENT_DEFS.main.slug);
      await screen.getByRole('button', '创建', { exact: true }).tap();
      const pathname = await poll(
        () => browser.evaluate<string>('new URL(location.href).pathname'),
        (v) => /^\/agents\/[^/]+$/.test(v),
        '主专家跳转',
        60_000,
        500,
      );
      const created = await c.get<AgentDetail>(
        `/api/agents/${decodeURIComponent(must(pathname.split('/').pop(), '缺 ID'))}`,
      );
      if (!mainMatches(created)) conflict('主专家创建后身份不符');
      mainAgent = { id: created.id, slug: created.slug, name: created.name };
      m.initialization.main = { status: 'configuring', id: created.id };
      save();
    }
    if (m.entities.agents.main?.id && m.entities.agents.main.id !== mainAgent.id) conflict('主专家 ID 已变化');
    const main = mainAgent;
    m.entities.agents.main = main;
    save();

    const ensureApiAgent = async (key: Exclude<AgentKey, 'main'>): Promise<AgentRef> => {
      const def = AGENT_DEFS[key];
      const recId = m.entities.agents[key]?.id ?? m.initialization[key]?.id;
      let found: AgentDetail | null = null;
      if (recId) {
        found = await c.get<AgentDetail>(`/api/agents/${recId}`);
        if (found.slug !== def.slug) conflict(`专家 ${def.slug} ID 已变化`);
      } else {
        const matched = (await candidates(c, def.name)).filter((d) => d.slug === def.slug);
        if (matched.length > 1) conflict(`专家 ${def.slug} 存在多个同名候选`);
        found = matched[0] ?? null;
      }
      const expServers = key === 'sub' && apConn ? [apConn.id] : [];
      if (found) {
        if (
          found.name !== def.name ||
          found.enabled !== def.enabled ||
          found.model !== def.model ||
          found.systemPrompt !== def.prompt ||
          found.runtimeEnvironmentId !== onlineEnv.id ||
          !sameIds(found.serverIds, expServers) ||
          found.uiFormat !== (key === 'openui' ? 'openui' : 'markdown')
        ) {
          conflict(`专家 ${def.slug} 身份、内容或绑定已变化`);
        }
        if (m.initialization[key] && m.initialization[key].status !== 'complete') {
          m.initialization[key] = { status: 'complete', id: found.id };
          save();
        }
        return { id: found.id, slug: found.slug, name: found.name };
      }
      if (m.initialization[key]) conflict(`专家 ${def.slug} 初始化已有记录但对象不存在`);
      m.initialization[key] = { status: 'creating' };
      save();
      const created = await c.post<AgentRef>('/api/agents', {
        slug: def.slug,
        name: def.name,
        role: def.role,
        description: '青禾演示数据集固定 fixture',
        runtimeEnvironmentId: onlineEnv.id,
        serverIds: expServers,
        uiFormat: key === 'openui' ? 'openui' : 'markdown',
        model: def.model,
        systemPrompt: def.prompt,
        enabled: def.enabled,
        maxTurns: 8,
        maxBudgetUsd: 0.5,
        timeoutMs: 120_000,
      });
      m.initialization[key] = { status: 'complete', id: created.id };
      m.entities.agents[key] = created;
      save();
      return created;
    };

    const [sub, openui, disabled, fault] = [
      await ensureApiAgent('sub'),
      await ensureApiAgent('openui'),
      await ensureApiAgent('disabled'),
      await ensureApiAgent('fault'),
    ];
    m.entities.agents = { main, sub, openui, disabled, fault };
    save();

    // 主专家绑定配置（UI）
    const initMain = m.initialization.main?.status === 'configuring' && m.initialization.main.id === main.id;
    const pre = await c.get<AgentDetail>(`/api/agents/${main.id}`);
    if (!mainMatches(pre) || pre.uiFormat !== 'markdown') conflict('主专家身份或内容已变化');
    const expBind = {
      serverIds: [...new Set([...(roConn ? [roConn.id] : []), ...(kb ? [kb.serverId] : [])])],
      skillIds: skills.map((s) => s.id),
      subAgentIds: [sub.id],
      pluginIds: plugins[0] ? [plugins[0].id] : [],
    };
    for (const [act, exp] of [
      [pre.serverIds, expBind.serverIds],
      [pre.skillIds, expBind.skillIds],
      [pre.subAgentIds, expBind.subAgentIds],
      [pre.pluginBindings.map((p) => p.pluginId), expBind.pluginIds],
    ] as const) {
      if (initMain ? act.some((id) => !exp.includes(id)) : !sameIds(act, exp)) conflict('主专家绑定不符');
    }
    if (pre.runtimeEnvironmentId !== onlineEnv.id && !(initMain && pre.runtimeEnvironmentId === null))
      conflict('主专家运行环境已变化');
    if (initMain) {
      await app.open(`/agents/${main.id}`);
      await screen.getByRole('heading', { level: 1, name: main.name }).waitFor();
      await screen.getByRole('button', '能力', { exact: false }).tap();
      const pick = async (label: string, opt: string) => {
        await screen.getByRole('combobox', label).tap();
        await browser.locator('[role="option"]').filter({ hasText: opt }).first().click();
        await browser.keyboard.press('Escape');
      };
      for (const s of skills) if (!pre.skillIds.includes(s.id)) await pick('技能', s.name);
      if (plugins[0] && !pre.pluginBindings.some((p) => p.pluginId === plugins[0]?.id))
        await pick('插件', plugins[0].name);
      await screen.getByRole('combobox', '子智能体').waitFor();
      if (!pre.subAgentIds.includes(sub.id)) await pick('子智能体', sub.name);
      else await screen.getByRole('button', { name: `移除 ${sub.name}` }).waitFor();
      if (roConn && !pre.serverIds.includes(roConn.id)) await pick('MCP Server', roConn.name);
      if (kb && !pre.serverIds.includes(kb.serverId)) await pick('知识库', kb.name);
      if (pre.runtimeEnvironmentId !== onlineEnv.id) {
        await screen.getByRole('button', '运行限制', { exact: true }).tap();
        await browser.locator('#agent-runtime-environment').click();
        await browser.locator('[role="option"]').filter({ hasText: onlineEnv.name }).first().click();
      }
      const saveBtn = screen.getByRole('button', '保存更改').first();
      if (await saveBtn.isEnabled()) {
        await saveBtn.tap();
        await expect(screen.getByText('智能体已保存')).toBeVisible({ timeout: 30_000 });
      }
    }

    // 规则 / 风格 / 记忆 / 工作流 / Hooks / 成员
    const rule = (await c.get<{ slug: string; content: string }[]>(`/api/agents/${main.id}/rules`)).find(
      (x) => x.slug === 'procurement-guard',
    );
    if (!rule) {
      if (!initMain) conflict('采购规则缺失');
      await c.put(`/api/agents/${main.id}/rules/procurement-guard`, {
        content: RULE_CONTENT,
        globs: '**/*.md',
      });
    } else if (rule.content !== RULE_CONTENT) gaps.add('规则 procurement-guard 已被修改');

    const styles = await c.get<{ slug: string; body: string; isSelected: boolean }[]>(
      `/api/agents/${main.id}/output-styles`,
    );
    const style = styles.find((x) => x.slug === 'procurement-brief');
    if (!style) {
      if (!initMain || styles.some((x) => x.isSelected)) conflict('输出风格缺失或已选择其他风格');
      await c.put(`/api/agents/${main.id}/output-styles/procurement-brief`, {
        description: '青禾采购简报',
        keepCodingInstructions: false,
        body: STYLE_BODY,
      });
    } else if (style.body !== STYLE_BODY) gaps.add('输出风格已被修改');
    else if (!style.isSelected) conflict('采购简报风格不再选中');

    const memNames = new Set(
      (await c.get<{ files: { name: string }[] }>(`/api/agents/${main.id}/memory`)).files.map((x) => x.name),
    );
    for (const [name, content] of [
      ['procurement-strategy.md', MEMORY_THEME],
      ['MEMORY.md', MEMORY_INDEX],
    ] as const) {
      if (!memNames.has(name)) {
        if (!initMain) conflict(`专家记忆 ${name} 缺失`);
        await c.put(`/api/agents/${main.id}/memory/${enc(name)}`, { content });
      } else {
        const cur = await c.get<{ content: string }>(`/api/agents/${main.id}/memory/${enc(name)}`);
        const exp = name === 'procurement-strategy.md' ? (m.memoryReview?.appliedContent ?? content) : content;
        if (cur.content !== exp) gaps.add(`专家记忆 ${name} 已被修改`);
      }
    }

    const exWf = (
      await c.get<{ id: string; agentId: string; slug: string; content: string }[]>(`/api/agents/${main.id}/workflows`)
    ).find((x) => x.slug === WORKFLOW_SLUG);
    if (exWf && exWf.content !== WORKFLOW_CONTENT) gaps.add(`工作流 ${WORKFLOW_SLUG} 已被修改`);
    const wf =
      exWf ??
      (await c.post<{ id: string; agentId: string; slug: string }>(`/api/agents/${main.id}/workflows`, {
        slug: WORKFLOW_SLUG,
        content: WORKFLOW_CONTENT,
      }));
    m.entities.workflow = { id: wf.id, slug: wf.slug, agentId: wf.agentId };
    save();

    const getHooks = () =>
      c.get<{
        enabled: boolean;
        config: Record<string, unknown> | null;
        files: { id: string; agentId: string; path: string; content: string; executable: boolean }[];
      }>(`/api/agents/${main.id}/hooks`);
    const hk = await getHooks();
    if (!(hk.enabled && isDeepStrictEqual(hk.config, HOOKS_CONFIG))) {
      if (hk.enabled || hk.config !== null || hk.files.length > 0) conflict('主专家 hooks 设置已被修改');
      await c.put(`/api/agents/${main.id}/hooks/settings`, { enabled: true, config: HOOKS_CONFIG });
    }
    const exHf = (await getHooks()).files.find((x) => x.path === HOOK_FILE_PATH);
    if (exHf && (exHf.content !== HOOK_FILE_CONTENT || !exHf.executable)) conflict('主专家 hooks 脚本已被修改');
    const hf =
      exHf ??
      (await c.put<{ id: string; agentId: string; path: string }>(`/api/agents/${main.id}/hooks/files`, {
        path: HOOK_FILE_PATH,
        content: HOOK_FILE_CONTENT,
        executable: true,
      }));
    m.entities.hookFile = { id: hf.id, path: hf.path, agentId: hf.agentId };
    save();

    if (
      !(
        await c.get<{ items: { businessId: string }[] }>(`/api/accounts?q=${enc(MEMBER_ID)}&limit=100&offset=0`)
      ).items.some((x) => x.businessId === MEMBER_ID)
    ) {
      conflict(`缺少数据集账户 ${MEMBER_ID}`);
    }
    const curMem = await c.get<{
      ownerBusinessId: string;
      members: { businessId: string; canUse: boolean; canMaintain: boolean }[];
    }>(`/api/agents/${main.id}/members`);
    if (curMem.ownerBusinessId !== me.user.businessId) conflict('主专家负责人已变化');
    const mem = curMem.members.find((x) => x.businessId === MEMBER_ID);
    if (!mem)
      await c.put(`/api/agents/${main.id}/members/${enc(MEMBER_ID)}`, {
        canUse: true,
        canMaintain: false,
      });
    else if (!mem.canUse || mem.canMaintain) conflict('主专家成员权限已被修改');
    m.entities.member = { businessId: MEMBER_ID, agentId: main.id, canUse: true, canMaintain: false };
    save();

    const mainDet = await c.get<AgentDetail>(`/api/agents/${main.id}`);
    if (
      !sameIds(mainDet.serverIds, expBind.serverIds) ||
      !sameIds(mainDet.skillIds, expBind.skillIds) ||
      !sameIds(mainDet.subAgentIds, expBind.subAgentIds) ||
      !sameIds(
        mainDet.pluginBindings.map((p) => p.pluginId),
        expBind.pluginIds,
      ) ||
      mainDet.runtimeEnvironmentId !== onlineEnv.id
    ) {
      conflict('主专家保存后绑定未满足契约');
    }
    if (initMain && (gaps.size === 0 || [...gaps].every((g) => g.includes('知识'))))
      m.initialization.main = { status: 'complete', id: main.id };
    m.relations = {
      mainSubAgentIds: mainDet.subAgentIds,
      mainSkillIds: mainDet.skillIds,
      mainPluginIds: mainDet.pluginBindings.map((p) => p.pluginId),
      mainServerIds: mainDet.serverIds,
      mainRuntimeEnvironmentId: mainDet.runtimeEnvironmentId,
      mainRules: ['procurement-guard'],
      mainOutputStyles: ['procurement-brief'],
      mainMemoryFiles: ['MEMORY.md', 'procurement-strategy.md'],
    };
    save();

    // 验证「文件与版本」视图
    await app.open(`/agents/${main.id}`);
    await screen.getByRole('tab', '文件与版本', { exact: true }).tap();
    const files = await c.get<{
      subAgents: { slug: string }[];
      skills: { slug: string }[];
      selectedOutputStyle: string | null;
    }>(`/api/agents/${main.id}/files`);
    await expect(screen.getByRole('navigation', { name: '工作区文件' })).toBeVisible();
    await expect(screen.getByRole('button', { name: '.mcp.json', exact: true })).toBeVisible();
    await expect(screen.getByRole('button', { name: 'agent md', exact: true })).toBeVisible();
    if (files.subAgents[0])
      await expect(
        screen.getByRole('button', { name: `agents/${files.subAgents[0].slug}.md`, exact: true }),
      ).toBeVisible();
    if (files.skills[0])
      await expect(
        screen.getByRole('button', { name: `skills/${files.skills[0].slug}/SKILL.md`, exact: true }),
      ).toBeVisible();
    if (files.selectedOutputStyle)
      await expect(
        screen.getByRole('button', {
          name: `output-styles/${files.selectedOutputStyle}.md`,
          exact: false,
        }),
      ).toBeVisible();

    const blockGaps = [...gaps].filter((g) => !g.includes('知识'));
    if (blockGaps.length > 0) {
      m.status = 'partial';
      m.gaps = [...gaps];
      save();
      throw new Error(`前置资产不完整：\n- ${blockGaps.join('\n- ')}`);
    }

    // 场景执行器
    const getScen = (k: ScenarioKey) => (m.scenarios[k] ??= { status: 'pending', marker: `[${DATASET_ID}:${k}]` });
    const ensureScenario = async (cfg: {
      key: ScenarioKey;
      agent: AgentRef;
      message: string;
      expected: string[];
      mode: 'ui' | 'api';
      attachment?: string;
      interaction?: 'approve-optional' | 'approve-required' | 'cancel-at-approval' | 'stop-after-start';
    }) => {
      const st = getScen(cfg.key);
      if (st.agentId && st.agentId !== cfg.agent.id) conflict(`场景 ${cfg.key} 专家已变化`);
      let detail: RunDetail | null = null;
      if (st.runId) detail = await c.get<RunDetail>(`/api/runs/${st.runId}`);
      else {
        const hit = await findConvByMarker(c, cfg.agent.id, st.marker);
        if (hit) {
          st.conversationId = hit.conversationId;
          st.messageId = hit.messageId;
          st.status = hit.runId ? 'running' : 'failed';
          if (hit.runId) st.runId = hit.runId;
          else delete st.runId;
          save();
          if (hit.runId) detail = await c.get<RunDetail>(`/api/runs/${hit.runId}`);
        }
      }
      if (detail) {
        if (TERMINAL.has(detail.run.status)) {
          if (!cfg.expected.includes(detail.run.status)) {
            st.status = 'failed';
            st.detail = `运行 ${detail.run.id} 终态 ${detail.run.status}，期望 ${cfg.expected.join('/')}`;
            save();
            throw new Error(st.detail);
          }
          st.status = 'done';
          save();
          return st;
        }
      } else {
        if (st.status !== 'pending') throw new Error(`场景 ${cfg.key} 已失败，不自动重试：${st.detail ?? ''}`);
        st.agentId = cfg.agent.id;
        st.status = 'starting';
        save();
        const body = `${cfg.message}\n\n${st.marker}`;
        if (cfg.mode === 'api') {
          const created = await c.post<{ runId: string; conversationId: string }>('/api/chat', {
            agentId: cfg.agent.id,
            message: body,
          });
          Object.assign(st, {
            conversationId: created.conversationId,
            runId: created.runId,
            status: 'running',
          });
          save();
          detail = await c.get<RunDetail>(`/api/runs/${created.runId}`);
        } else {
          await app.open(`/chat?agent=${enc(cfg.agent.id)}`);
          const box = screen.getByRole('textbox', '消息');
          await box.waitFor();
          await box.fill(body);
          if (cfg.attachment) {
            await browser.locator('input[aria-label="选择资料文件"]').setInputFiles(cfg.attachment);
            await expect(screen.getByText('QH-PO-2026-001-采购单.md', { exact: false })).toBeVisible();
          }
          const send = screen.getByRole('button', '发送消息');
          await expect(send).toBeEnabled({ timeout: 30_000 });
          await send.tap();
          const hit = must(
            await poll(
              () => findConvByMarker(c, cfg.agent.id, st.marker),
              (v) => v !== null,
              `${st.marker} 会话`,
              90_000,
              2_000,
            ),
            `${st.marker} 未找到会话`,
          );
          if (!hit.runId) throw new Error(`${st.marker} 无关联运行`);
          Object.assign(st, {
            conversationId: hit.conversationId,
            messageId: hit.messageId,
            runId: hit.runId,
            status: 'running',
          });
          save();
          detail = await c.get<RunDetail>(`/api/runs/${hit.runId}`);
        }
      }
      const resolved = must(detail, `场景 ${cfg.key} 缺运行详情`);
      if (cfg.interaction && !TERMINAL.has(resolved.run.status)) {
        if (st.conversationId) await app.open(`/chat?conversation=${enc(st.conversationId)}`);
        if (cfg.interaction === 'stop-after-start') {
          await expect(screen.getByRole('button', '停止运行')).toBeVisible({ timeout: 60_000 });
          await screen.getByRole('button', '停止运行').tap();
        } else {
          const out = must(
            await poll(
              async () => {
                const r = await c.get<RunDetail>(`/api/runs/${resolved.run.id}`);
                if (TERMINAL.has(r.run.status)) return { kind: 'terminal' as const, run: r };
                const items = (
                  await c.get<{ items: ApprovalItem[] }>(`/api/runs/${resolved.run.id}/approvals`)
                ).items.filter((x) => x.approvedAt === null);
                return items.length > 0 ? { kind: 'approval' as const, items } : null;
              },
              (v) => v !== null,
              `运行 ${resolved.run.id} 审批或终态`,
              8 * 60_000,
              2_000,
            ),
            '缺审批结果',
          );
          if (cfg.interaction === 'cancel-at-approval') {
            if (out.kind === 'terminal') throw new Error(`场景 ${cfg.key} 审批前已终态 ${out.run.run.status}`);
            await expect(screen.getByRole('button', '停止运行')).toBeVisible({ timeout: 30_000 });
            await screen.getByRole('button', '停止运行').tap();
          } else if (out.kind === 'approval') {
            const btn = browser.locator('[aria-label^="批准 "]').first();
            await expect(btn).toBeVisible({ timeout: 30_000 });
            await btn.click();
            await expect(screen.getByText('已批准', { exact: false })).toBeVisible({
              timeout: 30_000,
            });
          } else if (cfg.interaction === 'approve-required') throw new Error(`场景 ${cfg.key} 未产生审批即终态`);
        }
      }
      const term = await waitRun(c, resolved.run.id, 12 * 60_000);
      if (!cfg.expected.includes(term.run.status)) {
        st.status = 'failed';
        st.detail = `运行 ${term.run.id} 终态 ${term.run.status}，期望 ${cfg.expected.join('/')}：${term.run.error ?? ''}`;
        save();
        throw new Error(st.detail);
      }
      st.status = 'done';
      save();
      return st;
    };

    const readTool = must(
      roConn?.tools.find((t) => t.enabled && t.approvalMode === 'allow' && t.method === 'GET'),
      '缺普通 GET 工具',
    );
    const approvalTool = must(
      apConn?.tools.find((t) => t.enabled && t.approvalMode === 'ask' && t.method === 'GET'),
      '缺审批 GET 工具',
    );

    const purchase = await ensureScenario({
      key: 'purchase-success',
      agent: main,
      mode: 'ui',
      expected: ['succeeded'],
      attachment: PURCHASE_ATTACHMENT,
      interaction: 'approve-optional',
      message: `请阅读附件采购单，核对云杉包装的竹纤维随行杯数量、单价、交期与验收条款；调用连接器「${roConn?.name}」工具 ${readTool.name} 一次，参数为 {"id":1}（整数）。然后把采购结论写入 /mnt/outputs/QH-PO-2026-001-采购评审.md，包含金额、分两批交付、抽检与售后风险，并在回复中用一段话总结。`,
    });
    const pConvId = must(purchase.conversationId, '缺会话 ID');
    const pRunId = must(purchase.runId, '缺运行 ID');
    const pOuts = await poll(
      () => c.get<{ items: OutputFile[] }>(`/api/conversations/${pConvId}/outputs?limit=50`),
      (p) => p.items.some((x) => x.runId === pRunId && x.path.endsWith('.md')),
      '采购成果',
      3 * 60_000,
      3_000,
    );
    const pOut = must(
      pOuts.items.find((x) => x.runId === pRunId && x.path.endsWith('.md')),
      '无 Markdown 成果',
    );
    const pContent = await c.get<{ content: string }>(
      `/api/conversations/${pConvId}/outputs/${pRunId}/content?path=${enc(pOut.path)}`,
    );
    if (!pContent.content.includes('QH-PO-2026-001') && !pContent.content.includes('云杉'))
      gaps.add('采购成果内容未引用采购单或供应商');
    m.shares = { conversationId: pConvId, runId: pRunId, path: pOut.path };
    save();

    await ensureScenario({
      key: 'openui-board',
      agent: openui,
      mode: 'ui',
      expected: ['succeeded'],
      message:
        '请用 OpenUI Lang 生成「售后处理看板」：顶部 3 个指标卡（待处理、处理中、已解决），下方一张表格列出 3 条虚构售后单（含采购单号 QH-PO-2026-001）。只输出看板。',
    });
    if (apConn) {
      await ensureScenario({
        key: 'approval-approved',
        agent: sub,
        mode: 'api',
        expected: ['succeeded'],
        interaction: 'approve-required',
        message: `请调用连接器「${apConn.name}」的 GET 工具 ${approvalTool.name} 一次，需要人工审批，参数为 {"id":1}（整数），然后复述工具返回结果。`,
      });
      await ensureScenario({
        key: 'approval-cancel',
        agent: sub,
        mode: 'api',
        expected: ['cancelled'],
        interaction: 'cancel-at-approval',
        message: `请再次调用连接器「${apConn.name}」的 GET 工具 ${approvalTool.name}，参数为 {"id":1}（整数），需要人工审批，然后等待批准。`,
      });
    } else {
      for (const k of ['approval-approved', 'approval-cancel'] as const)
        Object.assign(getScen(k), { status: 'blocked', detail: '缺少审批工具' });
      save();
    }
    await ensureScenario({
      key: 'stop',
      agent: main,
      mode: 'ui',
      expected: ['cancelled'],
      interaction: 'stop-after-start',
      message: '请写一份 3000 字的采购交付分析，逐段展开供应商产能、物流排期、抽检方案和售后追溯，不要提前结束。',
    });
    if (getScen('timeout').status === 'pending') {
      const before = await c.get<{ timeoutMs: number }>(`/api/agents/${main.id}`);
      if (before.timeoutMs === 1) conflict('主专家 timeoutMs 已是 1');
      m.timeoutOverride = { agentId: main.id, original: before.timeoutMs, dirty: true };
      save();
      try {
        await c.patch(`/api/agents/${main.id}`, { timeoutMs: 1 });
        await ensureScenario({
          key: 'timeout',
          agent: main,
          mode: 'api',
          expected: ['timeout'],
          message: '请统计采购单 QH-PO-2026-001 的全部金额构成。',
        });
      } finally {
        await restoreTimeout();
      }
    } else {
      await ensureScenario({
        key: 'timeout',
        agent: main,
        mode: 'api',
        expected: ['timeout'],
        message: '请统计采购单 QH-PO-2026-001 的全部金额构成。',
      });
    }
    await ensureScenario({
      key: 'failed',
      agent: fault,
      mode: 'api',
      expected: ['failed'],
      message: '请汇报采购单 QH-PO-2026-001 的状态。',
    });

    // 成果分享
    const shareUrl = `/chat?conversation=${pConvId}&outputRun=${pRunId}&outputPath=${enc(pOut.path)}&outputMode=read`;
    const listShares = async () =>
      (
        await c.get<{ items: ShareItem[] }>(
          `/api/conversations/${pConvId}/output-shares?runId=${pRunId}&path=${enc(pOut.path)}`,
        )
      ).items;
    const uiShare = async (act: 'create' | 'revoke') => {
      await app.open(shareUrl);
      await screen.getByRole('button', '分享', { exact: true }).tap();
      if (act === 'create') {
        await screen.getByRole('button', '创建分享链接').tap();
        await expect(screen.getByText('有效', { exact: true })).toBeVisible({ timeout: 30_000 });
      } else {
        await browser.locator('[aria-label^="撤销 "][aria-label$=" 的链接"]').first().click();
        await expect(screen.getByText('已撤销', { exact: true })).toBeVisible({ timeout: 30_000 });
      }
      await screen.getByRole('button', '关闭', { exact: true }).tap();
    };
    let shares = await listShares();
    if (!shares.some((x) => x.revokedAt === null)) {
      await uiShare('create');
      shares = await listShares();
    }
    if (!shares.some((x) => x.revokedAt !== null)) {
      await uiShare('revoke');
      shares = await listShares();
    }
    if (!shares.some((x) => x.revokedAt === null)) await uiShare('create');

    // 评估用例与批次
    const evalSpecs = [
      ['【青禾演示】评估通过-短语', '只回复这六个字：青禾采购评估通过。', '青禾采购评估通过'],
      ['【青禾演示】评估失败-哨兵', '只回复这六个字：青禾采购评估通过。', '青禾演示-永不出现在输出中的哨兵-9F3A'],
    ] as const;
    const cases = await c.all<EvalCase>(`/api/eval/cases?agentId=${main.id}`);
    for (const [name, prompt, exp] of evalSpecs) {
      const hit = cases.filter((x) => x.name === name);
      if (hit.length > 1 || hit.some((x) => x.prompt !== prompt || x.expectation !== exp))
        conflict(`评估用例 ${name} 已变化`);
      if (hit.length === 1) continue;
      await app.open(`/eval?agent=${enc(main.id)}`);
      await screen.getByRole('tab', '用例集').tap();
      await screen.getByRole('button', '新建用例', { exact: true }).first().tap();
      await browser.locator('#eval-name').fill(name);
      await browser.locator('#eval-prompt').fill(prompt);
      await browser.locator('#eval-expectation').fill(exp);
      await screen.getByRole('button', '保存', { exact: true }).tap();
      await expect(screen.getByText(name, { exact: true })).toBeVisible({ timeout: 30_000 });
    }
    const exactCases = await c.all<EvalCase>(`/api/eval/cases?agentId=${main.id}`);
    m.eval.caseIds = exactCases.filter((x) => evalSpecs.some(([n]) => n === x.name)).map((x) => x.id);
    save();
    if (
      exactCases.length !== 2 ||
      m.eval.caseIds.length !== 2 ||
      !evalSpecs.every(([n, p, e]) => exactCases.some((x) => x.name === n && x.prompt === p && x.expectation === e))
    ) {
      conflict('评估用例集合不是两个固定用例');
    }
    let evalRunId = m.eval.runId;
    if (!evalRunId) {
      const before = (await c.get<{ items: { id: string }[] }>(`/api/eval/runs?agentId=${main.id}&limit=100`)).items;
      if (before.length > 1) conflict('已有多个评估批次');
      if (before[0]) evalRunId = before[0].id;
      else {
        if (m.eval.status !== 'pending') conflict('评估发起后未找到批次');
        await app.open(`/eval?agent=${enc(main.id)}`);
        const runBtn = screen.getByRole('button', '运行评估');
        await expect(runBtn).toBeEnabled({ timeout: 30_000 });
        if (JSON.stringify(await c.all<EvalCase>(`/api/eval/cases?agentId=${main.id}`)) !== JSON.stringify(exactCases))
          conflict('发起前评估用例已变化');
        m.eval.status = 'starting';
        save();
        await runBtn.tap();
        const latest = await poll(
          () => c.get<{ items: { id: string }[] }>(`/api/eval/runs?agentId=${main.id}&limit=100`),
          (p) => p.items.length > 0,
          '评估批次',
          60_000,
          2_000,
        );
        evalRunId = must(latest.items[0]?.id, '评估批次未创建');
      }
      m.eval.runId = evalRunId;
      m.eval.status = 'recorded';
      save();
    }
    const evalDone = await poll(
      () => c.get<EvalRun>(`/api/eval/runs/${evalRunId}`),
      (d) => d.evalRun.status !== 'running',
      '评估结束',
      20 * 60_000,
      5_000,
    );
    if (
      evalDone.evalRun.agentId !== main.id ||
      evalDone.results.length !== 2 ||
      evalDone.evalRun.status !== 'failed' ||
      evalDone.evalRun.passed !== 1 ||
      evalDone.evalRun.total !== 2
    ) {
      gaps.add(`评估结果不符：${evalDone.evalRun.status} ${evalDone.evalRun.passed}/${evalDone.evalRun.total}`);
    }

    // 2 个定时任务 + 守护暂停
    for (const [idx, [name, basePrompt]] of (
      [
        ['【青禾演示】采购状态巡检', '用一句话汇报采购单 QH-PO-2026-001 当前状态。'],
        ['【青禾演示】供应商交期提醒', '用一句话提醒云杉包装下一批竹纤维随行杯的交付时间。'],
      ] as const
    ).entries()) {
      const marker = `[${DATASET_ID}:schedule-${idx}]`;
      const prompt = `${basePrompt}\n\n${marker}`;
      const match = (await c.get<ScheduleItem[]>('/api/schedules')).filter((x) => x.name === name);
      if (match.length > 1) conflict(`定时任务 ${name} 重复`);
      if (!match[0]) {
        await app.open('/schedules');
        await screen.getByRole('button', '新建定时任务').tap();
        await browser.locator('#schedule-name').fill(name);
        await browser.locator('#schedule-prompt').fill(prompt);
        await browser.locator('#schedule-agent').click();
        await browser.locator('[role="option"]').filter({ hasText: main.name }).first().click();
        await browser.locator('#schedule-frequency').click();
        await browser.locator('[role="option"]').filter({ hasText: '自定义' }).first().click();
        await browser.locator('#schedule-cron').fill('* * * * *');
        await browser.locator('#schedule-enabled').focus();
        await browser.keyboard.press('Space');
        await expect(screen.getByRole('switch', '启用')).toBeChecked({ checked: false });
        await screen.getByRole('button', '创建任务').tap();
        await expect(screen.getByText(name, { exact: true })).toBeVisible({ timeout: 30_000 });
      }
      const sched = must(
        (await c.get<ScheduleItem[]>('/api/schedules')).find((x) => x.name === name),
        `任务 ${name} 不存在`,
      );
      if (sched.agentId !== main.id || sched.prompt !== prompt || sched.cron !== '* * * * *')
        conflict(`定时任务 ${name} 已变化`);
      let rec = m.schedules.find((x) => x.marker === marker);
      if (rec && rec.id !== sched.id) conflict(`定时任务 ${name} ID 已变化`);
      if (!rec) {
        rec = { id: sched.id, marker, runId: null };
        m.schedules.push(rec);
        save();
      }
      try {
        const hit = await findConvByMarker(c, main.id, marker);
        if (hit) {
          if (!hit.runId) conflict(`定时任务 ${name} 已有消息无运行`);
          rec.runId = hit.runId;
          save();
        }
        if (!rec.runId) {
          if (sched.lastRunAt) conflict(`定时任务 ${name} 已触发但无法恢复`);
          const host = new URL(must(origin, '缺 origin')).hostname;
          const cookie = (await browser.cookies())
            .filter((k) => {
              const d = k.domain?.replace(/^\./, '') ?? host;
              return host === d || host.endsWith(`.${d}`);
            })
            .map((k) => `${k.name}=${k.value}`)
            .join('; ');
          const guard = spawn(
            process.execPath,
            ['--use-system-ca', '--input-type=module', '-e', SCHEDULE_PAUSE_GUARD],
            {
              detached: true,
              stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
            },
          );
          await new Promise<void>((res, rej) => {
            guard.once('error', rej);
            guard.once('exit', (code) => rej(new Error(`守护提前退出 ${code}`)));
            guard.once('message', () => res());
            guard.send({ origin, cookie, id: sched.id, lastRunAt: sched.lastRunAt });
          });
          guard.unref();
          guard.channel?.unref();
          try {
            await c.patch(`/api/schedules/${sched.id}`, { enabled: true });
            const trig = await poll(
              () => findConvByMarker(c, main.id, marker),
              (v) => Boolean(v?.runId),
              `${name} 触发`,
              75_000,
              1_000,
            );
            rec.runId = must(trig?.runId, `任务 ${name} 无运行`);
            save();
          } finally {
            await c.patch(`/api/schedules/${sched.id}`, { enabled: false });
            if (guard.connected) guard.disconnect();
          }
        }
      } finally {
        await c.patch(`/api/schedules/${sched.id}`, { enabled: false });
        const paused = must(
          (await c.get<ScheduleItem[]>('/api/schedules')).find((x) => x.id === sched.id),
          '任务暂停后丢失',
        );
        must(!paused.enabled || null, `定时任务 ${name} 暂停失败`);
      }
      const term = await waitRun(c, must(rec.runId, `任务 ${name} 缺运行`));
      if (term.run.trigger !== 'schedule' || term.run.agentId !== main.id || term.run.status !== 'succeeded') {
        gaps.add(`定时任务 ${name} 运行不符：${term.run.trigger}/${term.run.status}`);
      }
    }

    // 专家记忆审核 + 采纳
    const revTarget = {
      kind: 'agent_memory' as const,
      agentId: main.id,
      name: 'procurement-strategy.md',
    };
    const exRevs = (
      await c.get<{ items: { runId: string; target: unknown }[] }>(
        `/api/memory-reviews?agentId=${enc(main.id)}&limit=50`,
      )
    ).items;
    m.memoryReview ??= { key: crypto.randomUUID(), runId: null, appliedChangeId: null };
    const revRunId =
      m.memoryReview.runId ??
      exRevs.find((x) => JSON.stringify(x.target) === JSON.stringify(revTarget))?.runId ??
      (
        await idempotentPost<{ runId: string }>(browser, '/api/memory-reviews', m.memoryReview.key, {
          modelAgentId: sub.id,
          target: revTarget,
          sources: [{ conversationId: pConvId }],
          instruction: '把这次采购评审里可复用的结论整理成主题记忆条目：交期、抽检比例、违约金与售后追溯，保持简短。',
        })
      ).runId;
    m.memoryReview.runId = revRunId;
    save();
    const revDone = await poll(
      () => c.get<ReviewDetail>(`/api/memory-reviews/${revRunId}`),
      (d) => d.status !== 'queued' && d.status !== 'running',
      '记忆审核',
      15 * 60_000,
      3_000,
    );
    if (revDone.status !== 'succeeded') gaps.add(`记忆审核未成功：${revDone.status}`);
    else {
      m.memoryReview.appliedChangeId =
        revDone.decision === 'applied'
          ? revDone.appliedChangeId
          : (await c.post<{ id: string }>(`/api/memory-reviews/${revRunId}/apply`)).id;
      save();
    }
    if (m.memoryReview.appliedChangeId && !m.memoryReview.appliedContent) {
      m.memoryReview.appliedContent = (
        await c.get<{ content: string }>(`/api/agents/${main.id}/memory/procurement-strategy.md`)
      ).content;
      save();
    }

    // 个人记忆 + 待处理审核
    const personal = await c.get<{ content: string; revision: number }>('/api/me/memory');
    if (personal.content !== '' && personal.content !== PERSONAL_MEM) conflict('个人记忆已被修改');
    const pChangeId =
      personal.content === PERSONAL_MEM
        ? ((await findMemVer(c, (v) => v.target.kind === 'personal' && v.after.content === PERSONAL_MEM))?.id ?? null)
        : (
            await c.put<{ changeId: string }>('/api/me/memory', {
              content: PERSONAL_MEM,
              expectedRevision: personal.revision,
            })
          ).changeId;
    if (personal.content === PERSONAL_MEM && !pChangeId) gaps.add('个人记忆缺变更账本');
    m.personalMemory ??= { changeId: null, reviewKey: crypto.randomUUID(), reviewRunId: null };
    m.personalMemory.changeId = pChangeId;
    save();
    const pRevId =
      m.personalMemory.reviewRunId ??
      (
        await idempotentPost<{ runId: string }>(browser, '/api/memory-reviews', m.personalMemory.reviewKey, {
          modelAgentId: sub.id,
          target: { kind: 'personal' },
          sources: [{ conversationId: pConvId }],
          instruction:
            '整理一条可复用的个人偏好：采购金额口径、结论优先与只使用虚构演示数据；与现有内容合并，保持简短。',
        })
      ).runId;
    const pRevDet = await c.get<ReviewDetail>(`/api/memory-reviews/${pRevId}`);
    if (
      pRevDet.modelAgentId !== sub.id ||
      pRevDet.target.kind !== 'personal' ||
      pRevDet.before.content !== PERSONAL_MEM ||
      !pRevDet.sources.some((s) => s.conversationId === pConvId)
    ) {
      conflict('个人记忆审核与数据集标识不一致');
    }
    m.personalMemory.reviewRunId = pRevId;
    save();
    const pRevDone = await poll(
      () => c.get<ReviewDetail>(`/api/memory-reviews/${pRevId}`),
      (d) => d.status !== 'queued' && d.status !== 'running',
      '个人记忆审核',
      15 * 60_000,
      3_000,
    );
    if (pRevDone.status !== 'succeeded') gaps.add(`个人记忆审核未成功：${pRevDone.status}`);
    else if (pRevDone.decision !== 'pending') gaps.add(`个人记忆审核决定不是待处理：${pRevDone.decision}`);

    m.gaps = [...gaps];
    m.status = gaps.size === 0 ? 'complete' : 'partial';
    save();
    if (gaps.size > 0) throw new Error(`业务数据集存在缺口：\n- ${[...gaps].join('\n- ')}`);
  },
);

test(
  'business dataset verify: read-only checks for experts, scenarios, eval, schedules, shares, memory',
  {
    session: 'admin',
    timeout: 10 * 60_000,
  },
  async ({ app, browser }) => {
    test.skip(process.env.E2E_DEV_DATA !== '1', '仅 E2E_DEV_DATA=1 才运行');
    const c = apiClient(browser);
    const m = must(await readManifest<BusinessManifest | null>('business', null), `缺少 ${datasetPath('business')}`);
    const problems = [...m.gaps];
    const check = (ok: unknown, msg: string) => {
      if (!ok) problems.push(msg);
    };

    check(m.datasetId === DATASET_ID && originOf(app.baseUrl) === m.origin, 'manifest datasetId/origin 不一致');
    await app.open('/agents');
    const me = await c.get<{ authenticated: boolean; user?: { businessId: string } }>('/api/auth/me');
    check(me.authenticated && me.user?.businessId === m.actor.businessId, '管理员会话或主体不一致');

    const summaries = await c.all<AgentSummary>('/api/agents');
    const byKey = new Map<AgentKey, AgentDetail>();
    for (const k of AGENT_KEYS) {
      const def = AGENT_DEFS[k];
      const rec = m.entities.agents[k];
      const ag = rec?.id
        ? await c.get<AgentDetail>(`/api/agents/${rec.id}`)
        : ((await candidates(c, def.name)).find((x) => x.slug === def.slug) ?? null);
      check(ag, `缺少专家 ${def.slug}`);
      if (!ag) continue;
      byKey.set(k, ag);
      const sum = summaries.find((x) => x.id === ag.id);
      check(
        ag.slug === def.slug &&
          ag.name === def.name &&
          ag.enabled === def.enabled &&
          ag.model === def.model &&
          rec?.id === ag.id &&
          sum?.slug === ag.slug &&
          sum.role === ag.role &&
          sum.model === ag.model &&
          sum.uiFormat === ag.uiFormat &&
          sum.createdAt === ag.createdAt,
        `专家 ${def.slug} 属性或摘要不一致`,
      );
    }
    const main = must(byKey.get('main'), '缺主专家');
    const sub = must(byKey.get('sub'), '缺子专家');
    const openui = must(byKey.get('openui'), '缺 OpenUI 专家');
    check(
      summaries.find((x) => x.id === main.id)?.parentId === null &&
        summaries.find((x) => x.id === sub.id)?.parentId === main.id,
      '主/子专家 parentId 异常',
    );

    const rt = must(m.entities.runtimeEnvironment, '缺专用运行环境');
    const rtMan = JSON.parse(readFileSync(datasetPath('runtime'), 'utf8')) as {
      dataset: string;
      runtimeEnvironmentId: string;
      publishedVersionId: string | null;
    };
    const env = await c.get<{ onlineVersionId: string | null }>(`/api/runtime-environments/${rt.id}`);
    const rtVer = await c.get<{ status: string }>(
      `/api/runtime-environments/${rt.id}/versions/${must(rt.onlineVersionId, '缺线上版本')}`,
    );
    check(
      rtMan.dataset === DATASET_ID &&
        rtMan.runtimeEnvironmentId === rt.id &&
        rtMan.publishedVersionId === rt.onlineVersionId &&
        env.onlineVersionId === rt.onlineVersionId &&
        rtVer.status === 'ready',
      '专用环境线上版本异常',
    );

    check(
      main.subAgentIds.includes(sub.id) &&
        main.skillIds.length >= 2 &&
        main.pluginBindings.length >= 1 &&
        Boolean(m.entities.readOnlyConnector && main.serverIds.includes(m.entities.readOnlyConnector.id)) &&
        Boolean(m.entities.knowledge?.serverId && main.serverIds.includes(m.entities.knowledge.serverId)) &&
        main.runtimeEnvironmentId === rt.id &&
        !m.timeoutOverride?.dirty &&
        openui.uiFormat === 'openui' &&
        byKey.get('disabled')?.enabled === false,
      '专家绑定/状态异常',
    );
    for (const k of ['main', 'sub', 'openui', 'fault'] as const) {
      const ag = must(byKey.get(k), `缺 ${k}`);
      check(
        ag.runtimeEnvironmentId === rt.id &&
          (k !== 'sub' ||
            Boolean(m.entities.approvalConnector && ag.serverIds.includes(m.entities.approvalConnector.id))),
        `${k} 环境或审批绑定异常`,
      );
    }

    // 规则 / 风格 / 记忆 / 工作流 / Hooks / 成员 / 文件视图
    check(
      (await c.get<{ slug: string }[]>(`/api/agents/${main.id}/rules`)).some((x) => x.slug === 'procurement-guard'),
      '缺采购规则',
    );
    const styles = await c.get<{ slug: string; isSelected: boolean; body: string }[]>(
      `/api/agents/${main.id}/output-styles`,
    );
    check(
      styles.filter((x) => x.isSelected).length === 1 &&
        styles.some((x) => x.slug === 'procurement-brief' && x.isSelected && x.body === STYLE_BODY),
      '输出风格异常',
    );
    const memFiles = (await c.get<{ files: { name: string }[] }>(`/api/agents/${main.id}/memory`)).files;
    check(
      memFiles.some((x) => x.name === 'MEMORY.md') && memFiles.some((x) => x.name === 'procurement-strategy.md'),
      '记忆文件缺失',
    );
    const wfs = (
      await c.get<{ id: string; agentId: string; slug: string; name: string; content: string }[]>(
        `/api/agents/${main.id}/workflows`,
      )
    ).filter((x) => x.slug === WORKFLOW_SLUG);
    check(
      wfs.length === 1 &&
        wfs[0]?.id === m.entities.workflow?.id &&
        wfs[0]?.name === WORKFLOW_NAME &&
        wfs[0]?.content === WORKFLOW_CONTENT,
      '工作流不一致',
    );
    const hk = await c.get<{
      enabled: boolean;
      config: Record<string, unknown> | null;
      files: { id: string; path: string; content: string; executable: boolean }[];
    }>(`/api/agents/${main.id}/hooks`);
    const hf = hk.files.filter((x) => x.path === HOOK_FILE_PATH);
    check(
      hk.enabled &&
        isDeepStrictEqual(hk.config, HOOKS_CONFIG) &&
        hf.length === 1 &&
        hf[0]?.id === m.entities.hookFile?.id &&
        hf[0]?.content === HOOK_FILE_CONTENT &&
        hf[0]?.executable,
      'hooks 不一致',
    );
    const mems = await c.get<{
      ownerBusinessId: string;
      members: {
        businessId: string;
        name: string;
        accountActive: boolean;
        canUse: boolean;
        canMaintain: boolean;
      }[];
    }>(`/api/agents/${main.id}/members`);
    const memRow = mems.members.filter((x) => x.businessId === MEMBER_ID);
    const memAcc = (
      await c.get<{ items: { businessId: string; name: string; status: string }[] }>(
        `/api/accounts?q=${enc(MEMBER_ID)}&limit=100&offset=0`,
      )
    ).items.find((x) => x.businessId === MEMBER_ID);
    check(
      mems.ownerBusinessId === m.actor.businessId &&
        memRow.length === 1 &&
        memRow[0]?.businessId === m.entities.member?.businessId &&
        memRow[0]?.name === memAcc?.name &&
        memRow[0]?.accountActive === (memAcc?.status === 'active') &&
        memRow[0]?.canUse &&
        !memRow[0]?.canMaintain,
      '成员权限不一致',
    );
    const files = await c.get<{
      mcpJson: string;
      subAgents: { slug: string }[];
      workflows: { slug: string; content: string }[];
      hookFiles: { path: string; content: string; executable: boolean }[];
      rules: { slug: string }[];
      outputStyles: { slug: string }[];
      selectedOutputStyle: string | null;
      plugins: { slug: string }[];
    }>(`/api/agents/${main.id}/files`);
    check(
      files.mcpJson.includes(m.entities.readOnlyConnector?.name ?? '\u0000') &&
        files.subAgents.some((x) => x.slug === AGENT_DEFS.sub.slug) &&
        files.rules.some((x) => x.slug === 'procurement-guard') &&
        files.outputStyles.some((x) => x.slug === 'procurement-brief') &&
        files.selectedOutputStyle === 'procurement-brief' &&
        files.plugins.length >= 1 &&
        files.workflows.some((x) => x.slug === WORKFLOW_SLUG && x.content === WORKFLOW_CONTENT) &&
        files.hookFiles.some((x) => x.path === HOOK_FILE_PATH && x.content === HOOK_FILE_CONTENT && x.executable),
      '工作区文件预览缺失项',
    );

    // 7 个核心场景校验
    const expectRun = async (k: ScenarioKey, status: string) => {
      const id = m.scenarios[k]?.runId;
      if (!id) {
        problems.push(`场景 ${k} 缺 runId`);
        return null;
      }
      try {
        const r = await c.get<RunDetail>(`/api/runs/${id}`);
        check(r.run.status === status, `场景 ${k} 状态 ${r.run.status}，期望 ${status}`);
        return r;
      } catch {
        problems.push(`场景 ${k} 运行 ${id} 不可读`);
        return null;
      }
    };
    const pRun = await expectRun('purchase-success', 'succeeded');
    if (pRun) {
      const conv = await c.get<ConvDetail>(
        `/api/conversations/${must(m.scenarios['purchase-success']?.conversationId, '采购会话缺失')}`,
      );
      check(
        conv.messages.some((msg) => JSON.stringify(msg.content).includes('QH-PO-2026-001-采购单.md')),
        '采购运行无 Markdown 附件',
      );
      const art = (
        await c.get<{ items: OutputFile[] }>(`/api/conversations/${conv.conversation.id}/outputs?limit=50`)
      ).items.find((x) => x.runId === pRun.run.id && x.path.endsWith('.md'));
      check(art, '采购运行无 Markdown 成果');
      if (art) {
        const txt = (
          await c.get<{ content: string }>(
            `/api/conversations/${conv.conversation.id}/outputs/${art.runId}/content?path=${enc(art.path)}`,
          )
        ).content;
        check(txt.includes('QH-PO-2026-001') || txt.includes('云杉'), '采购成果内容不符');
      }
    }
    await expectRun('openui-board', 'succeeded');
    const uiConvId = m.scenarios['openui-board']?.conversationId;
    if (!uiConvId) problems.push('看板场景缺会话 ID');
    else {
      const ast = (await c.get<ConvDetail>(`/api/conversations/${uiConvId}`)).messages.find(
        (x) => x.role === 'assistant',
      );
      check(
        ast?.uiFormat === 'openui' &&
          (Boolean(ast.uiProgram) || JSON.stringify(ast.content ?? '').includes('root')) &&
          JSON.stringify(ast).includes('售后处理看板'),
        'OpenUI 看板回复不符',
      );
    }
    const apOk = await expectRun('approval-approved', 'succeeded');
    if (apOk)
      check(
        (await c.get<{ items: ApprovalItem[] }>(`/api/runs/${apOk.run.id}/approvals`)).items.some(
          (x) => x.approvedAt !== null,
        ),
        '无已批准审批记录',
      );
    const apCan = await expectRun('approval-cancel', 'cancelled');
    if (apCan) {
      const aps = (await c.get<{ items: ApprovalItem[] }>(`/api/runs/${apCan.run.id}/approvals`)).items;
      check(
        aps.length > 0 && !aps.some((x) => x.waiting) && !aps.some((x) => x.approvedAt !== null),
        '审批取消记录异常',
      );
    }
    await expectRun('stop', 'cancelled');
    await expectRun('timeout', 'timeout');
    const failRun = await expectRun('failed', 'failed');
    if (failRun) check(Boolean(failRun.run.error), '失败运行无错误信息');

    // 定时任务 / 评估 / 分享 / 记忆审核
    const scheds = await c.all<ScheduleItem>('/api/schedules');
    check(m.schedules.length === 2, 'manifest 须记录两个定时任务');
    for (let i = 0; i < 2; i += 1) {
      const marker = `[${DATASET_ID}:schedule-${i}]`;
      const rec = m.schedules.find((x) => x.marker === marker);
      if (!rec) {
        problems.push(`缺少任务 ${marker}`);
        continue;
      }
      const s = scheds.find((x) => x.id === rec.id);
      const hit = await findConvByMarker(c, main.id, marker);
      check(
        s &&
          !s.enabled &&
          s.agentId === main.id &&
          s.prompt.includes(marker) &&
          s.lastRunAt &&
          rec.runId &&
          hit?.runId === rec.runId,
        `任务 ${marker} 异常`,
      );
      if (rec.runId) {
        const r = await c.get<RunDetail>(`/api/runs/${rec.runId}`);
        check(
          r.run.trigger === 'schedule' && r.run.agentId === main.id && r.run.status === 'succeeded',
          `任务 ${marker} 运行状态不符`,
        );
      }
    }

    const evDet = await c.get<EvalRun>(`/api/eval/runs/${must(m.eval.runId, '缺评估批次 ID')}`);
    check(
      evDet.evalRun.status === 'failed' &&
        evDet.evalRun.total === 2 &&
        evDet.evalRun.passed === 1 &&
        evDet.results.length === 2 &&
        evDet.results.filter((x) => x.passed).length === 1,
      '评估结果不符',
    );
    for (const r of evDet.results) {
      if (!r.runId) problems.push(`评估用例「${r.name}」缺 runId`);
      else check((await c.get<RunDetail>(`/api/runs/${r.runId}`)).run.status === 'succeeded', '评估底层运行失败');
    }

    const { conversationId: sConv, runId: sRun, path: sPath } = m.shares;
    check(Boolean(sConv && sRun && sPath), '缺成果分享定位信息');
    if (sConv && sRun && sPath) {
      const sh = (
        await c.get<{ items: ShareItem[] }>(
          `/api/conversations/${sConv}/output-shares?runId=${sRun}&path=${enc(sPath)}`,
        )
      ).items;
      const active = sh.filter((x) => x.revokedAt === null);
      check(active.length >= 1 && sh.some((x) => x.revokedAt !== null), '分享状态不完整');
      if (active[0]) {
        const tok = active[0].urlPath.split('#')[1] ?? '';
        const pub = (await browser.evaluate(`(async () => {
          const r = await fetch('/api/public/output-shares/${active[0].id}', { headers: { authorization: 'Bearer ' + ${JSON.stringify(tok)} } });
          return { status: r.status, body: await r.json().catch(() => null) };
        })()`)) as { status: number; body: unknown };
        check(pub.status === 200 && JSON.stringify(pub.body).includes('QH-PO-2026-001'), '公开分享校验失败');
      }
    }

    const rev = await c.get<ReviewDetail>(`/api/memory-reviews/${must(m.memoryReview?.runId, '缺记忆审核')}`);
    check(
      rev.status === 'succeeded' && rev.decision === 'applied' && Boolean(rev.proposal) && Boolean(rev.appliedChangeId),
      '记忆审核校验失败',
    );
    const pMem = must(m.personalMemory, '缺个人记忆');
    const myMem = await c.get<{ content: string; revision: number }>('/api/me/memory');
    const pRev = await c.get<ReviewDetail>(`/api/memory-reviews/${must(pMem.reviewRunId, '缺个人记忆审核')}`);
    check(
      myMem.content === PERSONAL_MEM &&
        myMem.revision >= 1 &&
        (await findMemVer(
          c,
          (v) => v.id === pMem.changeId && v.target.kind === 'personal' && v.after.content === PERSONAL_MEM,
        )) !== null &&
        pRev.target.kind === 'personal' &&
        pRev.modelAgentId === sub.id &&
        pRev.status === 'succeeded' &&
        pRev.decision === 'pending' &&
        Boolean(pRev.proposal) &&
        pRev.before.content === PERSONAL_MEM &&
        pRev.sources.some((s) => s.conversationId === m.scenarios['purchase-success']?.conversationId),
      '个人记忆或审核校验失败',
    );

    if (problems.length > 0) throw new Error(`业务数据验收失败：\n- ${[...new Set(problems)].join('\n- ')}`);
  },
);
