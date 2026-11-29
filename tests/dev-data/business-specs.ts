import {
  type AgentDetail,
  type AgentRef,
  type AgentSummary,
  type Client,
  type ConversationDetail,
  DATASET_ID,
  datasetPath,
  enc,
  failer,
  nowIso,
  pollUntil,
  type RunDetail,
  readJsonSync,
  TERMINAL_RUNS,
  writeManifest,
} from './lib.js';

export type AgentKey = 'main' | 'sub' | 'openui' | 'disabled' | 'fault';
export type ScenarioKey =
  | 'purchase-success'
  | 'openui-board'
  | 'approval-approved'
  | 'approval-cancel'
  | 'stop'
  | 'timeout'
  | 'failed';
export type ConnectorRef = {
  id: string;
  name: string;
  tools: Array<{
    name: string;
    method: string;
    approvalMode: 'allow' | 'ask' | 'deny';
    enabled: boolean;
  }>;
};
export type ScenarioState = {
  status: 'pending' | 'starting' | 'running' | 'done' | 'failed' | 'blocked';
  marker: string;
  agentId?: string;
  conversationId?: string;
  runId?: string;
  detail?: string;
};
export type EvalRunDetail = {
  evalRun: { id: string; status: string; total: number; passed: number };
  results: Array<{ name: string; passed: boolean; runId: string | null }>;
};
export type MemoryReviewDetail = {
  runId: string;
  modelAgentId: string;
  target: Record<string, unknown>;
  status: string;
  decision: 'pending' | 'applied' | 'rejected';
  proposal: unknown;
  appliedChangeId: string | null;
  before: { content: string | null };
  sources: Array<{ conversationId: string }>;
};
export type HooksInfo = {
  enabled: boolean;
  config: Record<string, unknown> | null;
  files: Array<{ id: string; agentId: string; path: string; content: string; executable: boolean }>;
};
export type MembersInfo = {
  ownerBusinessId: string;
  members: Array<{
    businessId: string;
    name: string;
    accountActive: boolean;
    canUse: boolean;
    canMaintain: boolean;
  }>;
};

const mkDef = (
  slug: string,
  name: string,
  role: string,
  prompt: string,
  enabled = true,
  model = 'group/sonnet',
) => ({
  slug: `${DATASET_ID}-${slug}`,
  name: `【青禾演示】${name}`,
  role,
  model,
  enabled,
  prompt,
});
export const AGENT_DEFS: Record<AgentKey, ReturnType<typeof mkDef>> = {
  main: mkDef(
    'main',
    '采购主专家',
    '通用助手',
    '你是青禾商贸的采购主专家。围绕虚构采购单 QH-PO-2026-001（云杉包装、竹纤维随行杯）做采购评审、交付跟踪和售后协作。需要查下游联系人时调用已绑定的只读工具；交付结论写入 /mnt/outputs/ 下的 Markdown 文件。只处理虚构演示数据。',
  ),
  sub: mkDef(
    'supplier-analyst',
    '供应商分析子专家',
    '数据分析师',
    '你是供应商分析子专家。比较云杉包装的报价、交期与质量约定，输出简短、可核对的结论。不要编造真实公司信息。',
  ),
  openui: mkDef(
    'openui-board',
    'OpenUI 售后看板',
    '数据分析师',
    '你负责生成售后处理看板。使用 OpenUI Lang 输出一个包含指标卡和表格的看板，标题固定为「售后处理看板」。',
  ),
  disabled: mkDef(
    'legacy-service',
    '旧客服（已停用）',
    '群聊答疑专员',
    '这是已停用的旧客服专家，只作为停用状态演示。',
    false,
  ),
  fault: mkDef(
    'fault-drill',
    '故障演练',
    '测试工程师',
    '故障演练专家；配置了不存在的模型，用于验证真实失败结果。',
    true,
    'devdata-qinghe-v1-invalid-model',
  ),
};

export const PURCHASE_ATTACHMENT = 'tests/fixtures/dev-data/业务附件/QH-PO-2026-001-采购单.md';
export const MEMORY_INDEX =
  '# 青禾采购主专家记忆索引\n\n- [采购策略](procurement-strategy.md)：虚构采购单 QH-PO-2026-001 的验收、交付与售后要点。\n';
export const MEMORY_THEME =
  '# 采购策略\n\n- 供应商：云杉包装（虚构）。\n- 物料：竹纤维随行杯、杯垫、牛皮纸外箱。\n- 首件样品 2026-03-12 前确认；大货分两批，间隔 2 天。\n- 抽检 5%，密封性与容量偏差超 3% 整批退回。\n- 延迟交付按未交付金额每日 0.5% 计违约金，上限 10%。\n';
export const RULE_CONTENT =
  '# 采购评审规则\n\n- 所有金额、数量与交期必须能追溯到采购单 QH-PO-2026-001 或附件。\n- 不得引入真实公司、真实联系人或真实报价。\n- 交付结论必须给出下一步责任人和时间点。\n';
export const STYLE_BODY =
  '采购简报输出风格：\n\n- 先给一句结论，再列风险与下一步。\n- 数字保留两位小数，金额使用人民币。\n- 不写客套话，不复述附件全文。\n';
export const WORKFLOW_SLUG = `${DATASET_ID}-procurement-review`;
export const WORKFLOW_NAME = '【青禾演示】采购评审工作流';
export const WORKFLOW_CONTENT = `export const meta = {\n  name: '${WORKFLOW_NAME}',\n  description: '对虚构采购单 QH-PO-2026-001 做评审、交期跟踪与售后追溯。',\n  phases: [\n    { title: '收集证据', detail: '读取采购单与附件，核对金额、交期与验收条款。' },\n    { title: '输出简报', detail: '把结论写入简报并列出下一步。' },\n  ],\n}\n\nphase('收集证据')\nconst evidence = await agent('阅读虚构采购单 QH-PO-2026-001 与附件，列出金额、交期、验收与售后要点。只返回要点列表。')\nphase('输出简报')\nreturn evidence\n`;
export const HOOK_FILE_PATH = 'devdata-dataset-notice.sh';
export const HOOK_FILE_CONTENT = '#!/bin/sh\nexit 0\n';
export const HOOKS_CONFIG = {
  PreToolUse: [
    {
      matcher: 'Bash',
      hooks: [{ type: 'command', command: `bash .claude/hooks/${HOOK_FILE_PATH}` }],
    },
  ],
};
export const MEMBER_BUSINESS_ID = `${DATASET_ID}-buyer`;
export const PERSONAL_MEMORY_CONTENT =
  '# 青禾演示个人偏好\n\n- 采购金额统一用人民币，保留两位小数。\n- 汇报先给结论，再列风险、责任人和下一步时间点。\n- 只处理虚构演示数据，不引入真实公司、联系人或报价。\n';
export const EVAL_SPECS = [
  {
    name: '【青禾演示】评估通过-短语',
    prompt: '只回复这六个字：青禾采购评估通过。',
    expectation: '青禾采购评估通过',
  },
  {
    name: '【青禾演示】评估失败-哨兵',
    prompt: '只回复这六个字：青禾采购评估通过。',
    expectation: '青禾演示-永不出现在输出中的哨兵-9F3A',
  },
] as const;
export const SCHEDULE_SPECS = [
  { name: '【青禾演示】采购状态巡检', prompt: '用一句话汇报采购单 QH-PO-2026-001 当前状态。' },
  {
    name: '【青禾演示】供应商交期提醒',
    prompt: '用一句话提醒云杉包装下一批竹纤维随行杯的交付时间。',
  },
] as const;

// 仅在付费调度前启动；IPC 断开也会执行，避免测试进程被杀后持续触发。
export const SCHEDULE_PAUSE_GUARD = `let stopping=false;process.on('disconnect',()=>{stopping=true});process.on('message',async(i)=>{if(i.stop){stopping=true;return}const{origin,cookie,id,lastRunAt}=i,dl=Date.now()+75000,req=async(p,o={})=>{const r=await fetch(origin+p,{...o,headers:{cookie,'content-type':'application/json'},signal:AbortSignal.timeout(10000)});if(!r.ok)throw new Error('调度暂停守护 HTTP '+r.status);return r.json()};let ready=false;for(;;){try{const it=(await req('/api/schedules')).find(e=>e.id===id);if(!it)throw new Error('调度暂停守护找不到任务');if(!ready){process.send?.({ready:true});ready=true}if(stopping||Date.now()>=dl||it.lastRunAt!==lastRunAt){stopping=true;await req('/api/schedules/'+id,{method:'PATCH',body:JSON.stringify({enabled:false})});const c=(await req('/api/schedules')).find(e=>e.id===id);if(c&&!c.enabled)process.exit(0)}}catch(e){console.error(String(e));if(!ready)process.exit(1);stopping=true}await new Promise(r=>setTimeout(r,1000))}});`;

export function emptyBusinessManifest(origin: string | null) {
  return {
    datasetId: DATASET_ID,
    version: 1 as const,
    origin,
    actor: { businessId: null as string | null, username: null as string | null },
    models: { gatewayVerified: false },
    entities: {
      agents: {} as Partial<Record<AgentKey, AgentRef>>,
      skills: [] as Array<{ id: string; slug: string; name: string }>,
      plugin: null as { id: string; slug: string; name: string } | null,
      readOnlyConnector: null as ConnectorRef | null,
      approvalConnector: null as ConnectorRef | null,
      knowledge: null as { baseId: string; slug: string; serverId: string | null } | null,
      runtimeEnvironment: null as {
        id: string;
        name: string;
        onlineVersionId: string | null;
      } | null,
      workflow: null as { id: string; slug: string; agentId: string } | null,
      hookFile: null as { id: string; path: string; agentId: string } | null,
      member: null as {
        businessId: string;
        agentId: string;
        canUse: boolean;
        canMaintain: boolean;
      } | null,
    },
    timeoutOverride: null as { agentId: string; original: number; dirty: boolean } | null,
    schedules: [] as Array<{ id: string; marker: string; runId: string | null }>,
    scenarios: {} as Partial<Record<ScenarioKey, ScenarioState>>,
    eval: {
      status: 'pending' as 'pending' | 'starting' | 'recorded',
      caseIds: [] as string[],
      runId: null as string | null,
    },
    memoryReview: null as {
      key: string;
      runId: string | null;
      appliedChangeId: string | null;
      appliedContent?: string;
    } | null,
    personalMemory: null as {
      changeId: string | null;
      reviewKey: string;
      reviewRunId: string | null;
    } | null,
    shares: {
      conversationId: null as string | null,
      runId: null as string | null,
      path: null as string | null,
    },
    gaps: [] as string[],
    status: 'partial' as 'partial' | 'complete',
    updatedAt: nowIso(),
  };
}

export type BusinessManifest = ReturnType<typeof emptyBusinessManifest>;
export const readBusinessManifest = () => readJsonSync<BusinessManifest>(datasetPath('business'));
export function saveBusinessManifest(m: BusinessManifest) {
  m.updatedAt = nowIso();
  writeManifest('business', m);
}
export const conflict = failer('业务数据冲突（未覆盖）：');
const textOf = (c: unknown) =>
  typeof c === 'string'
    ? c
    : typeof (c as { text?: unknown } | null)?.text === 'string'
      ? (c as { text: string }).text
      : JSON.stringify(c);
export const agentDetail = (client: Client, id: string) =>
  client.get<AgentDetail>(`/api/agents/${id}`);
export const agentCandidates = async (client: Client, name: string): Promise<AgentDetail[]> =>
  Promise.all(
    (await client.pages<AgentSummary>('/api/agents'))
      .filter((s) => s.name === name)
      .map((s) => agentDetail(client, s.id)),
  );
export const waitForTerminalRun = (client: Client, runId: string, timeoutMs = 10 * 60_000) =>
  pollUntil(
    `运行 ${runId} 进入终态`,
    () => client.get<RunDetail>(`/api/runs/${runId}`),
    (d) => TERMINAL_RUNS.has(d.run.status),
    { timeoutMs, intervalMs: 3_000 },
  );

export async function findConversationByMarker(client: Client, agentId: string, marker: string) {
  const items = await client.items<{ id: string }>(
    `/api/conversations/search?q=${enc(marker)}&agentId=${enc(agentId)}&limit=50`,
  );
  for (const item of items) {
    for (let cursor: string | undefined; ; ) {
      const qs = cursor ? `&cursor=${enc(cursor)}` : '';
      const d = await client.get<ConversationDetail>(
        `/api/conversations/${item.id}?limit=100${qs}`,
      );
      const msg = d.messages.find((e) => e.role === 'user' && textOf(e.content).includes(marker));
      if (msg) return { conversationId: item.id, runId: msg.runId };
      if (d.messages.length < 100) break;
      cursor = d.messages[0]?.id;
      if (!cursor) break;
    }
  }
  return null;
}

export async function findMemoryVersion(
  client: Client,
  match: (i: {
    id: string;
    target: { kind: string };
    after: { content: string | null };
  }) => boolean,
) {
  for (let cursor: string | null = null; ; ) {
    const qs = cursor ? `&cursor=${enc(cursor)}` : '';
    const page: {
      items: Array<{ id: string; target: { kind: string }; after: { content: string | null } }>;
      nextCursor: string | null;
    } = await client.get(`/api/me/memory/versions?limit=200${qs}`);
    const found = page.items.find(match);
    if (found) return found;
    if (page.nextCursor === null) return null;
    cursor = page.nextCursor;
  }
}

export async function fetchModels(): Promise<{ ok: boolean; ids: string[] }> {
  const base = process.env.ANTHROPIC_BASE_URL;
  if (!base) return { ok: false, ids: [] };
  try {
    const auth = process.env.ANTHROPIC_AUTH_TOKEN ?? process.env.ANTHROPIC_API_KEY ?? '';
    const res = await fetch(`${base.replace(/\/+$/, '')}/v1/models`, {
      headers: { authorization: `Bearer ${auth}` },
    });
    if (!res.ok) return { ok: false, ids: [] };
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    return { ok: true, ids: (body.data ?? []).flatMap((i) => (i.id ? [i.id] : [])) };
  } catch {
    return { ok: false, ids: [] };
  }
}
