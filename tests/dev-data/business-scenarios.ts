import { setTimeout as sleep } from 'node:timers/promises';
import { expect } from 'e2e';
import * as bs from './business-specs.js';
import {
  type AgentRef,
  type Ctx,
  DATASET_ID,
  dlgBtn,
  enc,
  must,
  pollNonNull,
  pollUntil,
  type RunDetail,
  TERMINAL_RUNS,
  tapBtn,
  vis,
} from './lib.js';

export async function runBusinessScenarios(
  ctx: Ctx,
  m: bs.BusinessManifest,
  agents: Record<'main' | 'sub' | 'openui' | 'fault', AgentRef>,
  gaps: Set<string>,
  restoreTimeout: () => Promise<void>,
): Promise<{ purchaseConversationId: string }> {
  const { app, screen, browser, client } = ctx;
  const save = () => bs.saveBusinessManifest(m);
  const scenario = (key: bs.ScenarioKey): bs.ScenarioState =>
    (m.scenarios[key] ??= { status: 'pending', marker: `[${DATASET_ID}:${key}]` });

  const waitApprovalOrTerminal = async (runId: string) => {
    for (let deadline = Date.now() + 8 * 60_000; Date.now() < deadline; ) {
      const run = await client.get<RunDetail>(`/api/runs/${runId}`);
      if (TERMINAL_RUNS.has(run.run.status)) return { kind: 'terminal' as const, run };
      const items = await client.items<{ id: string; approvedAt: string | null }>(
        `/api/runs/${runId}/approvals`,
      );
      if (items.some((i) => i.approvedAt === null)) return { kind: 'approval' as const };
      await sleep(2_000);
    }
    throw new Error(`运行 ${runId} 既没有进入终态，也没有产生审批请求`);
  };

  const ensureScenario = async (opts: {
    key: bs.ScenarioKey;
    agent: AgentRef;
    message: string;
    expected: string[];
    mode: 'ui' | 'api';
    attachment?: string;
    interaction?:
      | 'approve-optional'
      | 'approve-required'
      | 'cancel-at-approval'
      | 'stop-after-start';
  }): Promise<bs.ScenarioState> => {
    const state = scenario(opts.key);
    if (state.agentId && state.agentId !== opts.agent.id)
      bs.conflict(`场景 ${opts.key} 的专家已变化`);
    let detail: RunDetail | null = state.runId
      ? await client.get<RunDetail>(`/api/runs/${state.runId}`)
      : null;
    if (!detail) {
      const found = await bs.findConversationByMarker(client, opts.agent.id, state.marker);
      if (found) {
        state.conversationId = found.conversationId;
        state.status = found.runId ? 'running' : 'failed';
        if (found.runId) {
          state.runId = found.runId;
          detail = await client.get<RunDetail>(`/api/runs/${found.runId}`);
        } else delete state.runId;
        save();
      }
    }
    if (!detail) {
      if (state.status !== 'pending')
        throw new Error(`场景 ${opts.key} 已标记失败，不自动重试：${state.detail ?? ''}`);
      Object.assign(state, { agentId: opts.agent.id, status: 'starting' });
      save();
      const bodyMsg = `${opts.message}\n\n${state.marker}`;
      if (opts.mode === 'api') {
        const c = await client.post<{ runId: string; conversationId: string }>('/api/chat', {
          agentId: opts.agent.id,
          message: bodyMsg,
        });
        Object.assign(state, {
          conversationId: c.conversationId,
          runId: c.runId,
          status: 'running',
        });
      } else {
        await app.open(`/chat?agent=${enc(opts.agent.id)}`);
        const box = screen.getByRole('textbox', '消息');
        await box.waitFor();
        await box.fill(bodyMsg);
        if (opts.attachment) {
          await browser.locator('input[aria-label="选择资料文件"]').setInputFiles(opts.attachment);
          await expect(
            screen.getByText('QH-PO-2026-001-采购单.md', { exact: false }),
          ).toBeVisible();
        }
        const send = screen.getByRole('button', '发送消息');
        await expect(send).toBeEnabled({ timeout: 30_000 });
        await send.tap();
        const hit = await pollNonNull(
          `${state.marker} 会话落库`,
          () => bs.findConversationByMarker(client, opts.agent.id, state.marker),
          () => true,
          { timeoutMs: 90_000, intervalMs: 2_000 },
        );
        if (!hit.runId) throw new Error(`${state.marker} 的会话没有关联运行`);
        Object.assign(state, {
          conversationId: hit.conversationId,
          runId: hit.runId,
          status: 'running',
        });
      }
      save();
      detail = await client.get<RunDetail>(`/api/runs/${must(state.runId, '缺少 runId')}`);
    }

    if (opts.interaction && !TERMINAL_RUNS.has(detail.run.status)) {
      if (state.conversationId) await app.open(`/chat?conversation=${enc(state.conversationId)}`);
      if (opts.interaction === 'stop-after-start') {
        await vis(screen.getByRole('button', '停止运行'), 60_000);
        await tapBtn(screen, '停止运行', false);
      } else {
        const out = await waitApprovalOrTerminal(detail.run.id);
        if (opts.interaction === 'cancel-at-approval') {
          if (out.kind === 'terminal')
            throw new Error(`场景 ${opts.key} 在出现审批前已进入 ${out.run.run.status}`);
          await vis(screen.getByRole('button', '停止运行'));
          await tapBtn(screen, '停止运行', false);
        } else if (out.kind === 'approval') {
          const btn = browser.locator('[aria-label^="批准 "]').first();
          await vis(btn);
          await btn.click();
          await vis(screen.getByText('已批准', { exact: false }));
        } else if (opts.interaction === 'approve-required') {
          throw new Error(`场景 ${opts.key} 没有产生审批请求就结束了：${out.run.run.status}`);
        }
      }
    }

    const term = TERMINAL_RUNS.has(detail.run.status)
      ? detail
      : await bs.waitForTerminalRun(client, detail.run.id, 12 * 60_000);
    if (!opts.expected.includes(term.run.status)) {
      const msg = `运行 ${term.run.id} 终态为 ${term.run.status}，期望 ${opts.expected.join('/')}：${term.run.error ?? ''}`;
      Object.assign(state, { status: 'failed', detail: msg });
      save();
      throw new Error(msg);
    }
    state.status = 'done';
    save();
    return state;
  };

  const { readOnlyConnector, approvalConnector } = m.entities;
  const readTool = must(
    readOnlyConnector?.tools.find(
      (t) => t.enabled && t.approvalMode === 'allow' && t.method === 'GET',
    ),
    '缺少普通 GET 工具',
  );
  const approvalTool = must(
    approvalConnector?.tools.find(
      (t) => t.enabled && t.approvalMode === 'ask' && t.method === 'GET',
    ),
    '缺少审批 GET 工具',
  );

  const purchase = await ensureScenario({
    key: 'purchase-success',
    agent: agents.main,
    expected: ['succeeded'],
    mode: 'ui',
    attachment: bs.PURCHASE_ATTACHMENT,
    interaction: 'approve-optional',
    message: `请阅读附件采购单，核对云杉包装的竹纤维随行杯数量、单价、交期与验收条款；调用连接器「${readOnlyConnector?.name}」工具 ${readTool.name} 一次，参数为 {"id":1}（整数）。然后把采购结论写入 /mnt/outputs/QH-PO-2026-001-采购评审.md，包含金额、分两批交付、抽检与售后风险，并在回复中用一段话总结。`,
  });
  const purchaseConversationId = must(purchase.conversationId, '采购成功场景缺少会话 ID');
  const purchaseRunId = must(purchase.runId, '采购成功场景缺少运行 ID');
  const outputs = await pollUntil(
    '采购 Markdown 成果发布',
    () =>
      client.items<{ runId: string; path: string }>(
        `/api/conversations/${purchaseConversationId}/outputs?limit=50`,
      ),
    (items) => items.some((i) => i.runId === purchaseRunId && i.path.endsWith('.md')),
    { timeoutMs: 3 * 60_000, intervalMs: 3_000 },
  );
  const purchaseOutput = must(
    outputs.find((i) => i.runId === purchaseRunId && i.path.endsWith('.md')),
    '采购运行没有 Markdown 成果',
  );
  const purchaseContent = await client.get<{ content: string }>(
    `/api/conversations/${purchaseConversationId}/outputs/${purchaseRunId}/content?path=${enc(purchaseOutput.path)}`,
  );
  if (
    !purchaseContent.content.includes('QH-PO-2026-001') &&
    !purchaseContent.content.includes('云杉')
  )
    gaps.add('采购成果内容未引用采购单或供应商');
  m.shares = {
    conversationId: purchaseConversationId,
    runId: purchaseRunId,
    path: purchaseOutput.path,
  };
  save();

  await ensureScenario({
    key: 'openui-board',
    agent: agents.openui,
    expected: ['succeeded'],
    mode: 'ui',
    message:
      '请用 OpenUI Lang 生成「售后处理看板」：顶部 3 个指标卡（待处理、处理中、已解决），下方一张表格列出 3 条虚构售后单（含采购单号 QH-PO-2026-001）。只输出看板。',
  });

  for (const [key, expected, interaction, msg] of [
    [
      'approval-approved',
      ['succeeded'],
      'approve-required',
      `请调用连接器「${approvalConnector?.name}」的 GET 工具 ${approvalTool.name} 一次，需要人工审批，参数为 {"id":1}（整数），然后复述工具返回结果。`,
    ],
    [
      'approval-cancel',
      ['cancelled'],
      'cancel-at-approval',
      `请再次调用连接器「${approvalConnector?.name}」的 GET 工具 ${approvalTool.name}，参数为 {"id":1}（整数），需要人工审批，然后等待批准。`,
    ],
  ] as const) {
    if (approvalConnector)
      await ensureScenario({
        key,
        agent: agents.sub,
        message: msg,
        expected: [...expected],
        mode: 'api',
        interaction,
      });
    else {
      Object.assign(scenario(key), { status: 'blocked', detail: '缺少需要审批的工具' });
      save();
    }
  }

  await ensureScenario({
    key: 'stop',
    agent: agents.main,
    expected: ['cancelled'],
    mode: 'ui',
    interaction: 'stop-after-start',
    message:
      '请写一份 3000 字的采购交付分析，逐段展开供应商产能、物流排期、抽检方案和售后追溯，不要提前结束。',
  });

  const runTimeout = () =>
    ensureScenario({
      key: 'timeout',
      agent: agents.main,
      message: '请统计采购单 QH-PO-2026-001 的全部金额构成。',
      expected: ['timeout'],
      mode: 'api',
    });
  if (scenario('timeout').status === 'pending') {
    const before = await client.get<{ timeoutMs: number }>(`/api/agents/${agents.main.id}`);
    if (before.timeoutMs === 1) bs.conflict('主专家 timeoutMs 已是 1，不能认领开发者配置');
    m.timeoutOverride = { agentId: agents.main.id, original: before.timeoutMs, dirty: true };
    save();
    try {
      await client.patch(`/api/agents/${agents.main.id}`, { timeoutMs: 1 });
      await runTimeout();
    } finally {
      await restoreTimeout();
    }
  } else await runTimeout();

  await ensureScenario({
    key: 'failed',
    agent: agents.fault,
    message: '请汇报采购单 QH-PO-2026-001 的状态。',
    expected: ['failed'],
    mode: 'api',
  });

  const shareUrl = `/chat?conversation=${purchaseConversationId}&outputRun=${purchaseRunId}&outputPath=${enc(purchaseOutput.path)}&outputMode=read`;
  const listShares = () =>
    client.items<{ id: string; revokedAt: string | null; urlPath: string }>(
      `/api/conversations/${purchaseConversationId}/output-shares?runId=${purchaseRunId}&path=${enc(purchaseOutput.path)}`,
    );
  const runShareStep = async (act: () => Promise<void>, expectedText: string) => {
    await app.open(shareUrl);
    await tapBtn(screen, '分享');
    await act();
    await vis(screen.getByText(expectedText, { exact: true }));
    await dlgBtn(screen, '关闭').catch(() => tapBtn(screen, '关闭'));
    return listShares();
  };
  let shares = await listShares();
  if (!shares.some((i) => i.revokedAt === null))
    shares = await runShareStep(() => tapBtn(screen, '创建分享链接', false), '有效');
  if (!shares.some((i) => i.revokedAt !== null))
    shares = await runShareStep(
      () => browser.locator('[aria-label^="撤销 "][aria-label$=" 的链接"]').first().click(),
      '已撤销',
    );
  if (!shares.some((i) => i.revokedAt === null))
    await runShareStep(() => tapBtn(screen, '创建分享链接', false), '有效');

  return { purchaseConversationId };
}
