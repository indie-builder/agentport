import { spawn } from 'node:child_process';
import { expect } from 'e2e';
import * as bs from './business-specs.js';
import {
  type AgentRef,
  type Ctx,
  DATASET_ID,
  enc,
  fillForm,
  must,
  pickSel,
  poll2s,
  pollUntil,
  type ScheduleItem,
  tapBtn,
  vis,
} from './lib.js';

export async function runEvalSchedulesAndMemory(
  ctx: Ctx,
  m: bs.BusinessManifest,
  origin: string | null,
  main: AgentRef,
  sub: AgentRef,
  purchaseConversationId: string,
  gaps: Set<string>,
) {
  const { app, screen, browser, client } = ctx;
  const save = () => bs.saveBusinessManifest(m);
  type EvalCaseItem = { id: string; name: string; prompt: string; expectation: string };

  const cases = await client.pages<EvalCaseItem>(`/api/eval/cases?agentId=${main.id}`);
  for (const spec of bs.EVAL_SPECS) {
    const existing = cases.filter((i) => i.name === spec.name);
    if (
      existing.length > 1 ||
      existing.some((i) => i.prompt !== spec.prompt || i.expectation !== spec.expectation)
    )
      bs.conflict(`评估用例 ${spec.name} 已变化`);
    if (existing.length === 0) {
      await app.open(`/eval?agent=${enc(main.id)}`);
      await screen.getByRole('tab', '用例集').tap();
      await screen.getByRole('button', '新建用例', { exact: true }).first().tap();
      await fillForm(browser, {
        '#eval-name': spec.name,
        '#eval-prompt': spec.prompt,
        '#eval-expectation': spec.expectation,
      });
      await tapBtn(screen, '保存');
      await vis(screen.getByText(spec.name, { exact: true }));
    }
  }
  const exactCases = await client.pages<EvalCaseItem>(`/api/eval/cases?agentId=${main.id}`);
  m.eval.caseIds = exactCases
    .filter((i) => bs.EVAL_SPECS.some((s) => s.name === i.name))
    .map((i) => i.id);
  save();
  if (exactCases.length !== 2 || m.eval.caseIds.length !== 2)
    bs.conflict('评估用例集合不再恰好是两个固定用例');

  if (!m.eval.runId) {
    const before = await client.items<{ id: string }>(
      `/api/eval/runs?agentId=${main.id}&limit=100`,
    );
    if (before.length > 1) bs.conflict('已有多个评估批次，未发起新批次');
    if (before[0]) m.eval.runId = before[0].id;
    else {
      if (m.eval.status !== 'pending') bs.conflict('评估发起后未找到批次，不自动重试');
      await app.open(`/eval?agent=${enc(main.id)}`);
      const runBtn = screen.getByRole('button', '运行评估');
      await expect(runBtn).toBeEnabled({ timeout: 30_000 });
      m.eval.status = 'starting';
      save();
      await runBtn.tap();
      const latest = await poll2s(
        '评估批次创建',
        () => client.items<{ id: string }>(`/api/eval/runs?agentId=${main.id}&limit=100`),
        (items) => items.length > 0,
      );
      m.eval.runId = must(latest[0]?.id, '评估批次未创建');
    }
    m.eval.status = 'recorded';
    save();
  }
  const evalTerm = await pollUntil(
    '评估批次结束',
    () => client.get<bs.EvalRunDetail>(`/api/eval/runs/${m.eval.runId}`),
    (d) => d.evalRun.status !== 'running',
    { timeoutMs: 20 * 60_000, intervalMs: 5_000 },
  );
  if (
    evalTerm.evalRun.status !== 'failed' ||
    evalTerm.evalRun.passed !== 1 ||
    evalTerm.evalRun.total !== 2
  )
    gaps.add(
      `评估结果不符合预期：status=${evalTerm.evalRun.status} passed=${evalTerm.evalRun.passed}/${evalTerm.evalRun.total}`,
    );

  for (const [idx, spec] of bs.SCHEDULE_SPECS.entries()) {
    const marker = `[${DATASET_ID}:schedule-${idx}]`;
    const prompt = `${spec.prompt}\n\n${marker}`;
    const matching = (await client.get<ScheduleItem[]>('/api/schedules')).filter(
      (i) => i.name === spec.name,
    );
    if (matching.length > 1) bs.conflict(`定时任务 ${spec.name} 重复`);
    if (!matching[0]) {
      await app.open('/schedules');
      await tapBtn(screen, '新建定时任务', false);
      await fillForm(browser, { '#schedule-name': spec.name, '#schedule-prompt': prompt });
      await pickSel(browser, '#schedule-agent', main.name);
      await pickSel(browser, '#schedule-frequency', '自定义');
      await browser.locator('#schedule-cron').fill('* * * * *');
      await browser.locator('#schedule-enabled').focus();
      await browser.keyboard.press('Space');
      await expect(screen.getByRole('switch', '启用')).toBeChecked({ checked: false });
      await tapBtn(screen, '创建任务', false);
      await vis(screen.getByText(spec.name, { exact: true }));
    }
    const schedule = must(
      (await client.get<ScheduleItem[]>('/api/schedules')).find((i) => i.name === spec.name),
      `任务 ${spec.name} 不存在`,
    );
    if (schedule.agentId !== main.id || schedule.prompt !== prompt || schedule.cron !== '* * * * *')
      bs.conflict(`定时任务 ${spec.name} 内容已变化`);
    let rec = m.schedules.find((i) => i.marker === marker);
    if (rec && rec.id !== schedule.id) bs.conflict(`定时任务 ${spec.name} ID 已变化`);
    if (!rec) {
      rec = { id: schedule.id, marker, runId: null };
      m.schedules.push(rec);
      save();
    }
    try {
      const found = await bs.findConversationByMarker(client, main.id, marker);
      if (found) {
        if (!found.runId) bs.conflict(`定时任务 ${spec.name} 已有消息但没有运行`);
        rec.runId = found.runId;
        save();
      }
      if (!rec.runId) {
        if (schedule.lastRunAt) bs.conflict(`定时任务 ${spec.name} 已触发但标记无法恢复`);
        const host = new URL(must(origin, '缺少 origin')).hostname;
        const cookie = (await browser.cookies())
          .filter((i) => {
            const d = i.domain?.replace(/^\./, '') ?? host;
            return host === d || host.endsWith(`.${d}`);
          })
          .map((i) => `${i.name}=${i.value}`)
          .join('; ');
        const guard = spawn(
          process.execPath,
          ['--use-system-ca', '--input-type=module', '-e', bs.SCHEDULE_PAUSE_GUARD],
          {
            detached: true,
            stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
          },
        );
        await new Promise<void>((resG, rejG) => {
          guard.once('error', rejG);
          guard.once('exit', (code) => rejG(new Error(`调度暂停守护提前退出 ${code}`)));
          guard.once('message', () => resG());
          guard.send({ origin, cookie, id: schedule.id, lastRunAt: schedule.lastRunAt });
        });
        guard.unref();
        guard.channel?.unref();
        try {
          await client.patch(`/api/schedules/${schedule.id}`, { enabled: true });
          const trig = await pollUntil(
            `${spec.name} 真实 cron 触发`,
            () => bs.findConversationByMarker(client, main.id, marker),
            (v) => Boolean(v?.runId),
            { timeoutMs: 75_000 },
          );
          rec.runId = must(trig?.runId, `任务 ${spec.name} 没有关联运行`);
          save();
        } finally {
          await client.patch(`/api/schedules/${schedule.id}`, { enabled: false });
          if (guard.connected) guard.disconnect();
        }
      }
    } finally {
      await client.patch(`/api/schedules/${schedule.id}`, { enabled: false });
    }
    const term = await bs.waitForTerminalRun(client, must(rec.runId, `任务 ${spec.name} 缺少运行`));
    if (
      term.run.trigger !== 'schedule' ||
      term.run.agentId !== main.id ||
      term.run.status !== 'succeeded'
    )
      gaps.add(
        `定时任务 ${spec.name} 运行不符：${term.run.id} ${term.run.trigger}/${term.run.status}`,
      );
  }

  const startAndPollReview = async (
    key: string,
    existingRunId: string | null,
    target: Record<string, unknown>,
    instruction: string,
    label: string,
    onRunId: (id: string) => void,
  ) => {
    const runId =
      existingRunId ??
      (
        await client.post<{ runId: string }>(
          '/api/memory-reviews',
          {
            modelAgentId: sub.id,
            target,
            sources: [{ conversationId: purchaseConversationId }],
            instruction,
          },
          undefined,
          { 'idempotency-key': key },
        )
      ).runId;
    onRunId(runId);
    save();
    return {
      runId,
      done: await pollUntil(
        label,
        () => client.get<bs.MemoryReviewDetail>(`/api/memory-reviews/${runId}`),
        (d) => d.status !== 'queued' && d.status !== 'running',
        { timeoutMs: 15 * 60_000, intervalMs: 3_000 },
      ),
    };
  };

  const reviewTarget = { kind: 'agent_memory', agentId: main.id, name: 'procurement-strategy.md' };
  const reusable = (
    await client.items<{ runId: string; target: unknown }>(
      `/api/memory-reviews?agentId=${enc(main.id)}&limit=50`,
    )
  ).find((i) => JSON.stringify(i.target) === JSON.stringify(reviewTarget));
  m.memoryReview ??= { key: crypto.randomUUID(), runId: null, appliedChangeId: null };
  const agentRev = await startAndPollReview(
    m.memoryReview.key,
    m.memoryReview.runId ?? reusable?.runId ?? null,
    reviewTarget,
    '把这次采购评审里可复用的结论整理成主题记忆条目：交期、抽检比例、违约金与售后追溯，保持简短。',
    '记忆审核运行结束',
    (id) => {
      if (m.memoryReview) m.memoryReview.runId = id;
    },
  );
  if (agentRev.done.status !== 'succeeded') gaps.add(`记忆审核未成功：${agentRev.done.status}`);
  else if (agentRev.done.decision !== 'applied')
    m.memoryReview.appliedChangeId = (
      await client.post<{ id: string }>(`/api/memory-reviews/${agentRev.runId}/apply`)
    ).id;
  else m.memoryReview.appliedChangeId = agentRev.done.appliedChangeId;
  if (m.memoryReview.appliedChangeId && !m.memoryReview.appliedContent)
    m.memoryReview.appliedContent = (
      await client.get<{ content: string }>(`/api/agents/${main.id}/memory/procurement-strategy.md`)
    ).content;
  save();

  const personal = await client.get<{ content: string; revision: number }>('/api/me/memory');
  if (personal.content !== '' && personal.content !== bs.PERSONAL_MEMORY_CONTENT)
    bs.conflict('个人记忆已被修改，未覆盖');
  let personalChangeId: string | null = null;
  if (personal.content === bs.PERSONAL_MEMORY_CONTENT) {
    personalChangeId =
      (
        await bs.findMemoryVersion(
          client,
          (i) => i.target.kind === 'personal' && i.after.content === bs.PERSONAL_MEMORY_CONTENT,
        )
      )?.id ?? null;
    if (personalChangeId === null) gaps.add('个人记忆正文存在但缺少变更账本');
  } else {
    personalChangeId = (
      await client.put<{ changeId: string }>('/api/me/memory', {
        content: bs.PERSONAL_MEMORY_CONTENT,
        expectedRevision: personal.revision,
      })
    ).changeId;
  }
  m.personalMemory ??= { changeId: null, reviewKey: crypto.randomUUID(), reviewRunId: null };
  m.personalMemory.changeId = personalChangeId;
  const pRev = await startAndPollReview(
    m.personalMemory.reviewKey,
    m.personalMemory.reviewRunId,
    { kind: 'personal' },
    '整理一条可复用的个人偏好：采购金额口径、结论优先与只使用虚构演示数据；与现有内容合并，保持简短。',
    '个人记忆审核运行结束',
    (id) => {
      if (m.personalMemory) m.personalMemory.reviewRunId = id;
    },
  );
  if (
    pRev.done.modelAgentId !== sub.id ||
    pRev.done.target.kind !== 'personal' ||
    pRev.done.before.content !== bs.PERSONAL_MEMORY_CONTENT ||
    !pRev.done.sources.some((s) => s.conversationId === purchaseConversationId)
  )
    bs.conflict('个人记忆审核与数据集标识不一致');
  if (pRev.done.status !== 'succeeded' || pRev.done.decision !== 'pending')
    gaps.add(`个人记忆审核异常：${pRev.done.status}/${pRev.done.decision}`);
}
