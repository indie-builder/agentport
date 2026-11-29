import { isDeepStrictEqual } from 'node:util';
import type { Browser } from '@e2e-dev/web';
import type { App } from 'e2e';
import * as bs from './business-specs.js';
import {
  type AgentDetail,
  type AgentSummary,
  type Client,
  type ConversationDetail,
  createVerifier,
  DATASET_ID,
  datasetPath,
  enc,
  type FilesInfo,
  must,
  originOf,
  type RunDetail,
  readJsonSync,
  type ScheduleItem,
} from './lib.js';

export async function verifyBusinessDataset(
  app: App,
  client: Client,
  browser: Browser,
): Promise<void> {
  const m = must(bs.readBusinessManifest(), `缺少 ${datasetPath('business')}；先运行构建`);
  const v = createVerifier('业务数据验收失败', m.gaps);
  const c = v.check;
  const g = client.get;
  c(
    m.datasetId === DATASET_ID && originOf(app.baseUrl) === m.origin,
    'manifest datasetId 或 origin 不一致',
  );

  await app.open('/agents');
  const me = await g<{ authenticated: boolean; user?: { businessId: string } }>('/api/auth/me');
  c(
    me.authenticated && me.user?.businessId === m.actor.businessId,
    '管理员会话或主体与 manifest 不一致',
  );

  const summaries = await client.pages<AgentSummary>('/api/agents');
  const byKey = new Map<bs.AgentKey, AgentDetail>();
  for (const key of Object.keys(bs.AGENT_DEFS) as bs.AgentKey[]) {
    const def = bs.AGENT_DEFS[key];
    const recId = m.entities.agents[key]?.id;
    let agent = recId ? await bs.agentDetail(client, recId) : null;
    if (!agent) {
      for (const s of summaries.filter((i) => i.name === def.name)) {
        const d = await bs.agentDetail(client, s.id);
        if (d.slug === def.slug) agent = d;
      }
    }
    c(agent, `缺少专家 ${def.slug}`);
    if (!agent) continue;
    byKey.set(key, agent);
    const s = summaries.find((i) => i.id === agent.id);
    const attrOk =
      agent.slug === def.slug &&
      agent.name === def.name &&
      agent.enabled === def.enabled &&
      agent.model === def.model &&
      recId === agent.id;
    const sumOk =
      s?.slug === agent.slug &&
      s.role === agent.role &&
      s.model === agent.model &&
      s.uiFormat === agent.uiFormat &&
      s.createdAt === agent.createdAt;
    c(attrOk && sumOk, `专家 ${def.slug} 属性、ID 或列表摘要异常`);
  }
  const main = must(byKey.get('main'), '缺主专家');
  const sub = must(byKey.get('sub'), '缺子专家');
  const openui = must(byKey.get('openui'), '缺 OpenUI 专家');
  const runtime = must(m.entities.runtimeEnvironment, '缺少专用运行环境');
  const rtM = readJsonSync<{
    dataset: string;
    runtimeEnvironmentId: string;
    publishedVersionId: string | null;
  }>(datasetPath('runtime'));
  const mainUrl = `/api/agents/${main.id}`;
  const [env, ver, rules, styles, memory, workflows, hooks, members, files, accItems] =
    await Promise.all([
      g<{ onlineVersionId: string | null }>(`/api/runtime-environments/${runtime.id}`),
      g<{ status: string }>(
        `/api/runtime-environments/${runtime.id}/versions/${must(runtime.onlineVersionId, '缺线上版本')}`,
      ),
      g<Array<{ slug: string }>>(`${mainUrl}/rules`),
      g<Array<{ slug: string; isSelected: boolean; body: string }>>(`${mainUrl}/output-styles`),
      g<{ files: Array<{ name: string }> }>(`${mainUrl}/memory`),
      g<Array<{ id: string; agentId: string; slug: string; name: string; content: string }>>(
        `${mainUrl}/workflows`,
      ),
      g<bs.HooksInfo>(`${mainUrl}/hooks`),
      g<bs.MembersInfo>(`${mainUrl}/members`),
      g<FilesInfo>(`${mainUrl}/files`),
      client.items<{ businessId: string; name: string; status: 'active' | 'disabled' }>(
        `/api/accounts?q=${enc(bs.MEMBER_BUSINESS_ID)}&limit=100&offset=0`,
      ),
    ]);

  const ent = m.entities;
  const wf = workflows.find((i) => i.slug === bs.WORKFLOW_SLUG);
  const hf = hooks.files.find((i) => i.path === bs.HOOK_FILE_PATH);
  const mem = members.members.find((i) => i.businessId === bs.MEMBER_BUSINESS_ID);
  const acc = accItems.find((i) => i.businessId === bs.MEMBER_BUSINESS_ID);
  const hasSlug = (arr: Array<{ slug: string }>, slug: string) => arr.some((i) => i.slug === slug);
  c(
    summaries.find((i) => i.id === main.id)?.parentId === null &&
      summaries.find((i) => i.id === sub.id)?.parentId === main.id,
    '主/子专家 parentId 关系异常',
  );
  c(
    main.subAgentIds.includes(sub.id) &&
      main.skillIds.length >= 2 &&
      main.pluginBindings.length >= 1,
    '主专家绑定不足',
  );
  c(
    ent.readOnlyConnector !== null && main.serverIds.includes(ent.readOnlyConnector.id),
    '主专家未绑定只读连接器',
  );
  c(
    ent.knowledge?.serverId && main.serverIds.includes(ent.knowledge.serverId),
    '主专家未绑定知识库 server',
  );
  const rtOk =
    rtM?.dataset === DATASET_ID &&
    rtM.runtimeEnvironmentId === runtime.id &&
    rtM.publishedVersionId === runtime.onlineVersionId &&
    env.onlineVersionId === runtime.onlineVersionId &&
    ver.status === 'ready';
  c(rtOk, '专用环境线上指针或状态异常');
  c(
    !m.timeoutOverride?.dirty &&
      openui.uiFormat === 'openui' &&
      byKey.get('disabled')?.enabled === false,
    'timeout、OpenUI 或停用专家状态异常',
  );
  c(hasSlug(rules, 'procurement-guard'), '主专家缺少采购规则');
  c(
    styles.filter((i) => i.isSelected).length === 1 &&
      styles.some(
        (i) => i.slug === 'procurement-brief' && i.isSelected && i.body === bs.STYLE_BODY,
      ),
    '输出风格异常',
  );
  c(
    memory.files.some((i) => i.name === 'MEMORY.md') &&
      memory.files.some((i) => i.name === 'procurement-strategy.md'),
    '记忆文件缺失',
  );
  c(
    wf &&
      wf.id === ent.workflow?.id &&
      wf.agentId === main.id &&
      wf.name === bs.WORKFLOW_NAME &&
      wf.content === bs.WORKFLOW_CONTENT,
    '主专家工作流异常',
  );
  c(
    hooks.enabled &&
      isDeepStrictEqual(hooks.config, bs.HOOKS_CONFIG) &&
      hf &&
      hf.id === ent.hookFile?.id &&
      hf.agentId === main.id &&
      hf.content === bs.HOOK_FILE_CONTENT &&
      hf.executable,
    '主专家 hooks 异常',
  );
  c(
    members.ownerBusinessId === m.actor.businessId &&
      mem?.businessId === ent.member?.businessId &&
      mem?.name === acc?.name &&
      mem?.accountActive === (acc?.status === 'active') &&
      mem?.canUse &&
      !mem.canMaintain,
    '主专家成员缺失或权限异常',
  );
  const wsFilesOk =
    files.mcpJson.includes(ent.readOnlyConnector?.name ?? '\u0000') &&
    hasSlug(files.subAgents, bs.AGENT_DEFS.sub.slug) &&
    hasSlug(files.rules, 'procurement-guard') &&
    hasSlug(files.outputStyles, 'procurement-brief') &&
    files.selectedOutputStyle === 'procurement-brief' &&
    files.plugins.length >= 1 &&
    files.workflows.some((i) => i.slug === bs.WORKFLOW_SLUG && i.content === bs.WORKFLOW_CONTENT) &&
    files.hookFiles.some(
      (i) => i.path === bs.HOOK_FILE_PATH && i.content === bs.HOOK_FILE_CONTENT && i.executable,
    );
  c(wsFilesOk, '主专家工作区文件完整性校验失败');
  for (const key of ['main', 'sub', 'openui', 'fault'] as const) {
    const a = must(byKey.get(key), `缺少 ${key} 专家`);
    c(a.runtimeEnvironmentId === runtime.id, `${key} 专家未绑定专用环境`);
    if (key === 'sub')
      c(
        Boolean(ent.approvalConnector && a.serverIds.includes(ent.approvalConnector.id)),
        '审批专家未绑定审批连接器',
      );
  }

  const runs = new Map<bs.ScenarioKey, RunDetail>();
  for (const [key, status] of [
    ['purchase-success', 'succeeded'],
    ['openui-board', 'succeeded'],
    ['approval-approved', 'succeeded'],
    ['approval-cancel', 'cancelled'],
    ['stop', 'cancelled'],
    ['timeout', 'timeout'],
    ['failed', 'failed'],
  ] as const) {
    const runId = m.scenarios[key]?.runId;
    if (!runId) {
      v.problems.push(`场景 ${key} 缺少运行 ID`);
      continue;
    }
    try {
      const run = await g<RunDetail>(`/api/runs/${runId}`);
      c(run.run.status === status, `场景 ${key} 运行状态是 ${run.run.status}，期望 ${status}`);
      runs.set(key, run);
    } catch {
      v.problems.push(`场景 ${key} 的运行 ${runId} 无法读取`);
    }
  }

  const purchase = runs.get('purchase-success');
  if (purchase) {
    const cid = must(m.scenarios['purchase-success']?.conversationId, '采购会话缺失');
    const [conv, outputs] = await Promise.all([
      g<ConversationDetail>(`/api/conversations/${cid}`),
      client.items<{ runId: string; path: string }>(`/api/conversations/${cid}/outputs?limit=50`),
    ]);
    c(
      conv.messages.some((msg) => JSON.stringify(msg.content).includes('QH-PO-2026-001-采购单.md')),
      '采购运行缺少 Markdown 附件',
    );
    const art = outputs.find((i) => i.runId === purchase.run.id && i.path.endsWith('.md'));
    c(art, '采购运行没有 Markdown 成果');
    if (art) {
      const out = await g<{ content: string }>(
        `/api/conversations/${cid}/outputs/${art.runId}/content?path=${enc(art.path)}`,
      );
      c(
        out.content.includes('QH-PO-2026-001') || out.content.includes('云杉'),
        '采购成果未引用采购单或供应商',
      );
    }
  }
  const boardConvId = m.scenarios['openui-board']?.conversationId;
  if (!boardConvId) v.problems.push('看板场景缺少会话 ID');
  else {
    const msg = (await g<ConversationDetail>(`/api/conversations/${boardConvId}`)).messages.find(
      (x) => x.role === 'assistant',
    );
    const boardOk =
      msg?.uiFormat === 'openui' &&
      (Boolean(msg?.uiProgram) || JSON.stringify(msg?.content ?? '').includes('root')) &&
      JSON.stringify(msg ?? {}).includes('售后处理看板');
    c(boardOk, '看板回复格式或内容异常');
  }
  const appApproved = runs.get('approval-approved');
  if (appApproved) {
    const apps = await client.items<{ approvedAt: string | null }>(
      `/api/runs/${appApproved.run.id}/approvals`,
    );
    c(
      apps.some((i) => i.approvedAt !== null),
      '缺少已批准审批记录',
    );
  }
  const appCancel = runs.get('approval-cancel');
  if (appCancel) {
    const apps = await client.items<{ approvedAt: string | null; waiting: boolean }>(
      `/api/runs/${appCancel.run.id}/approvals`,
    );
    c(apps.length > 0 && !apps.some((i) => i.waiting || i.approvedAt !== null), '取消审批记录异常');
  }
  const failedRun = runs.get('failed');
  if (failedRun) c(Boolean(failedRun.run.error), '失败运行没有错误信息');

  const schedules = await client.pages<ScheduleItem>('/api/schedules');
  c(m.schedules.length === 2, 'manifest 必须记录两个定时任务');
  for (let i = 0; i < 2; i += 1) {
    const marker = `[${DATASET_ID}:schedule-${i}]`;
    const rec = m.schedules.find((s) => s.marker === marker);
    if (!rec) {
      v.problems.push(`缺少任务 ${marker}`);
      continue;
    }
    const s = schedules.find((item) => item.id === rec.id);
    const found = await bs.findConversationByMarker(client, main.id, marker);
    c(
      s && !s.enabled && s.agentId === main.id && s.prompt.includes(marker) && s.lastRunAt,
      `任务 ${marker} 状态或触发异常`,
    );
    c(rec.runId && found?.runId === rec.runId, `任务 ${marker} 消息与运行归属不符`);
    if (rec.runId) {
      const run = await g<RunDetail>(`/api/runs/${rec.runId}`);
      c(
        run.run.trigger === 'schedule' &&
          run.run.agentId === main.id &&
          run.run.status === 'succeeded',
        `任务 ${marker} 运行异常`,
      );
    }
  }

  const evalDetail = await g<bs.EvalRunDetail>(
    `/api/eval/runs/${must(m.eval.runId, '缺少评估批次 ID')}`,
  );
  const evalOk =
    evalDetail.evalRun.status === 'failed' &&
    evalDetail.evalRun.total === bs.EVAL_SPECS.length &&
    evalDetail.evalRun.passed === 1 &&
    evalDetail.results.length === bs.EVAL_SPECS.length &&
    evalDetail.results.filter((r) => r.passed).length === 1;
  c(evalOk, '评估结果不符合预期');
  for (const res of evalDetail.results) {
    if (!res.runId) v.problems.push(`评估用例「${res.name}」缺少运行 ID`);
    else
      c(
        (await g<RunDetail>(`/api/runs/${res.runId}`)).run.status === 'succeeded',
        `评估运行 ${res.runId} 非 succeeded`,
      );
  }

  const { conversationId: sConv, runId: sRun, path: sPath } = m.shares;
  c(Boolean(sConv && sRun && sPath), '缺少成果分享定位信息');
  if (sConv && sRun && sPath) {
    const shares = await client.items<{ id: string; revokedAt: string | null; urlPath: string }>(
      `/api/conversations/${sConv}/output-shares?runId=${sRun}&path=${enc(sPath)}`,
    );
    const active = shares.filter((i) => i.revokedAt === null);
    c(
      active.length >= 1 && shares.some((i) => i.revokedAt !== null),
      '分享状态缺少有效或已撤销记录',
    );
    if (active[0]) {
      const token = active[0].urlPath.split('#')[1] ?? '';
      const pub = (await browser.evaluate(
        `(async () => { const res = await fetch('/api/public/output-shares/${active[0].id}', { headers: { authorization: 'Bearer ' + ${JSON.stringify(token)} } }); return { status: res.status, body: await res.json().catch(() => null) }; })()`,
      )) as { status: number; body: unknown };
      c(
        pub.status === 200 && JSON.stringify(pub.body).includes('QH-PO-2026-001'),
        '有效分享公开读取异常',
      );
    }
  }

  const review = must(m.memoryReview, '缺少记忆审核记录');
  const personal = must(m.personalMemory, '缺少个人记忆记录');
  const [rev, myMem, pVer, pRev] = await Promise.all([
    g<bs.MemoryReviewDetail>(`/api/memory-reviews/${must(review.runId, '缺少记忆审核运行')}`),
    g<{ content: string; revision: number }>('/api/me/memory'),
    bs.findMemoryVersion(
      client,
      (i) =>
        i.id === personal.changeId &&
        i.target.kind === 'personal' &&
        i.after.content === bs.PERSONAL_MEMORY_CONTENT,
    ),
    g<bs.MemoryReviewDetail>(
      `/api/memory-reviews/${must(personal.reviewRunId, '缺少个人记忆审核运行')}`,
    ),
  ]);
  c(
    rev.status === 'succeeded' &&
      rev.decision === 'applied' &&
      Boolean(rev.proposal) &&
      Boolean(rev.appliedChangeId),
    '专家记忆审核异常',
  );
  c(myMem.content === bs.PERSONAL_MEMORY_CONTENT && myMem.revision >= 1, '个人记忆正文或版本异常');
  c(pVer !== null, '个人记忆缺少变更账本记录');
  const pRevOk =
    pRev.target.kind === 'personal' &&
    pRev.modelAgentId === sub.id &&
    pRev.status === 'succeeded' &&
    pRev.decision === 'pending' &&
    Boolean(pRev.proposal) &&
    pRev.before.content === bs.PERSONAL_MEMORY_CONTENT &&
    pRev.sources.some((s) => s.conversationId === m.scenarios['purchase-success']?.conversationId);
  c(pRevOk, '个人记忆审核异常');
  v.failIfAny();
}
