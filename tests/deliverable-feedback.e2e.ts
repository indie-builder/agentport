import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import {
  FEEDBACK_BAD_MARKER,
  FEEDBACK_GOOD_MARKER,
  OUTPUT_WRITE_MARKER,
} from './support/execution-stack.js';
import {
  apiClient,
  assertOk,
  browserFetch,
  createAgent,
  createShot,
  fixture,
  pollNonNull,
  TERMINAL_RUNS,
  uniqueSuffix,
  vis,
} from './support/fixture.js';

const created: { agentIds: string[] } = { agentIds: [] };

test.afterEach(async () => {
  await fixture('deliverable-feedback', 'cleanup', { agentIds: created.agentIds });
  created.agentIds.length = 0;
});

test('rejects, accepts and converts a delivered run into an evaluation case', {
  session: 'admin',
  timeout: 600_000,
}, async ({ app, screen, browser }) => {
  const suffix = uniqueSuffix();
  const c = apiClient(browser);
  const shot = createShot(app, join('/tmp/deliverable-feedback-shots', suffix));

  await app.open('/agents');
  const me = await c.get<{ authenticated: boolean; user?: { businessId: string } }>(
    '/api/auth/me',
    200,
  );
  const businessId = me.user?.businessId;
  assertOk(
    me.authenticated && typeof businessId === 'string' && businessId.length > 0,
    '当前账户异常',
  );

  const { id: agentId } = await createAgent(browser, {
    slug: `e2e-deliverable-feedback-${suffix}`,
    name: `E2E 交付反馈 ${suffix}`,
    systemPrompt: '你是交付反馈验证智能体。收到消息后写入成果并直接回复内容。',
  });
  created.agentIds.push(agentId);

  const sendMsg = async (url: string, text: string, label: string, excludeId?: string) => {
    await app.open(url);
    await screen.getByRole('textbox', '消息').fill(text);
    await screen.getByRole('button', { name: '发送消息' }).tap();
    const run = await pollNonNull(
      label,
      () => fixture('deliverable-feedback', 'latestRun', agentId),
      (r) => r.id !== excludeId && TERMINAL_RUNS.has(r.status),
      { timeoutMs: 180_000, intervalMs: 500 },
    );
    expect(run.status).toBe('succeeded');
    return run;
  };
  const pollFb = (runId: string, decision: 'accepted' | 'rejected', label: string) =>
    pollNonNull(
      label,
      async () =>
        (await fixture('deliverable-feedback', 'listFeedback', runId)).find(
          (r) => r.decision === decision,
        ) ?? null,
      () => true,
      { timeoutMs: 30_000, intervalMs: 500 },
    );

  const run1 = await sendMsg(
    `/chat?agent=${agentId}`,
    `${FEEDBACK_BAD_MARKER} ${OUTPUT_WRITE_MARKER} 反馈缺陷 ${suffix}`,
    'run1 终态',
  );
  const output1 = await pollNonNull(
    '初版成果已发布',
    async () => {
      const r = await browserFetch(
        browser,
        'GET',
        `/api/conversations/${run1.conversation_id}/outputs`,
      );
      if (r.status !== 200) return null;
      const items = (
        JSON.parse(r.text) as {
          items: Array<{ runId: string; path: string; sha256: string; size: number }>;
        }
      ).items;
      return items.find((i) => i.runId === run1.id && i.path === 'feedback-report.md') ?? null;
    },
    () => true,
    { timeoutMs: 60_000, intervalMs: 500 },
  );
  expect(output1.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(output1.size).toBeGreaterThan(0);

  const answer1 = (await fixture('deliverable-feedback', 'runMessages', run1.id))
    .map((m) => m.text ?? '')
    .join('\n');
  expect(answer1).toContain('初版结果：39');
  expect(answer1).not.toContain('42');

  await app.open(`/runs/${run1.id}`);
  await vis(screen.getByText('交付验收', { exact: true }));
  await vis(screen.getByText('尚未验收', { exact: true }));
  await screen.getByRole('button', { name: '退回', exact: true }).tap();
  const rejectDlg = screen.getByRole('dialog', '退回本次成果');
  await vis(rejectDlg, 15_000);
  await rejectDlg.getByRole('button', { name: '2 星' }).tap();
  await rejectDlg.getByLabel('评论').fill('请修正');
  await rejectDlg.getByLabel(/退回原因/).fill('结果数字不正确');
  await sleep(400);
  await shot('deliverable-feedback-reject-dialog', '退回弹层截图未生成');
  await rejectDlg.getByRole('button', { name: '退回', exact: true }).tap();

  const rejected = await pollFb(run1.id, 'rejected', '退回记录落库');
  expect(rejected).toMatchObject({
    output_path: 'feedback-report.md',
    rating: 2,
    reason: '结果数字不正确',
    comment: '请修正',
    created_by: businessId,
  });
  expect(rejected.output_sha256).toBe(output1.sha256);
  await vis(screen.getByText('已退回', { exact: true }).first());
  await expect(rejectDlg).toHaveCount(0);
  await shot('deliverable-feedback-rejected', '退回截图未生成');

  const run2 = await sendMsg(
    `/chat?agent=${agentId}&conversation=${run1.conversation_id}`,
    `${FEEDBACK_GOOD_MARKER} ${OUTPUT_WRITE_MARKER} 已修正 ${suffix}`,
    'run2 终态',
    run1.id,
  );
  const messages2 = await fixture('deliverable-feedback', 'runMessages', run2.id);
  expect(messages2.map((m) => m.text ?? '').join('\n')).toContain('修正结果：42');

  await app.open(`/runs/${run2.id}`);
  await vis(screen.getByText('尚未验收', { exact: true }));
  await screen.getByRole('button', { name: '采纳', exact: true }).tap();
  const acceptDlg = screen.getByRole('dialog', '采纳本次成果');
  await vis(acceptDlg, 15_000);
  await acceptDlg.getByRole('button', { name: '5 星' }).tap();
  await sleep(400);
  await shot('deliverable-feedback-accept-dialog', '采纳弹层截图未生成');
  await acceptDlg.getByRole('button', { name: '采纳', exact: true }).tap();

  expect(await pollFb(run2.id, 'accepted', '采纳记录落库')).toMatchObject({
    output_path: 'feedback-report.md',
    rating: 5,
    created_by: businessId,
  });
  const run1Rows = await fixture('deliverable-feedback', 'listFeedback', run1.id);
  expect(run1Rows.filter((r) => r.decision === 'rejected')).toHaveLength(1);
  expect(run1Rows.some((r) => r.id === rejected.id)).toBe(true);
  await expect(acceptDlg).toHaveCount(0);

  await app.open(`/runs/${run1.id}`);
  const convert = screen.getByRole('button', { name: '转为评测用例' });
  await vis(convert);
  await convert.tap();
  const evalDlg = screen.getByRole('dialog', '新建评估用例');
  await vis(evalDlg, 15_000);
  await evalDlg.getByRole('button', { name: '创建', exact: true }).tap();
  await vis(evalDlg.getByText('期望答案需要人工填写。', { exact: true }), 15_000);
  expect(await fixture('deliverable-feedback', 'evalCaseForFeedback', rejected.id)).toBeNull();

  await evalDlg.getByLabel(/^期望答案/).fill('42');
  await evalDlg.getByLabel(/我已人工核对期望答案/).tap();
  await sleep(400);
  await shot('deliverable-feedback-eval-dialog', '转评测截图未生成');
  await evalDlg.getByRole('button', { name: '创建', exact: true }).tap();

  const evalCase = await pollNonNull(
    '评估用例创建',
    () => fixture('deliverable-feedback', 'evalCaseForFeedback', rejected.id),
    () => true,
    { timeoutMs: 30_000, intervalMs: 500 },
  );
  expect([
    evalCase.expectation,
    evalCase.expectation.includes('39'),
    evalCase.prompt.includes(FEEDBACK_BAD_MARKER),
  ]).toEqual(['42', false, true]);
  const linked = (await fixture('deliverable-feedback', 'listFeedback', run1.id)).find(
    (r) => r.id === rejected.id,
  );
  assertOk(linked !== undefined, '退回记录消失');
  expect(linked.eval_case_id).toBe(evalCase.id);
  await expect(evalDlg).toHaveCount(0);

  await c.post('/api/eval/runs', { agentId }, 202);
  const evalRun = await pollNonNull(
    '评估运行进入终态',
    () => fixture('deliverable-feedback', 'latestEvalRun', agentId),
    (r) => TERMINAL_RUNS.has(r.status),
    { timeoutMs: 240_000, intervalMs: 500 },
  );
  expect(evalRun).toMatchObject({ status: 'succeeded', total: 1, passed: 1 });
  const results = await fixture('deliverable-feedback', 'evalResults', evalRun.id);
  expect(results).toHaveLength(1);
  expect(results[0]?.passed).toBe(true);
  expect(results[0]?.output).toContain('42');

  const origin = (await browser.evaluate(() => location.origin)) as string;
  const unauthRes = await fetch(`${origin}/api/runs/${run1.id}/feedback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'accepted' }),
  });
  expect(unauthRes.status).toBe(401);

  const foreignMsg = messages2.at(-1)?.id;
  assertOk(foreignMsg !== undefined, 'run2 缺少 assistant 消息');
  for (const [path, body] of [
    [`/api/runs/${run1.id}/feedback`, { decision: 'rejected', rating: 2 }],
    [`/api/runs/${run1.id}/feedback`, { decision: 'accepted', messageId: foreignMsg }],
    [`/api/runs/${run1.id}/feedback`, { decision: 'accepted', outputPath: 'missing-report.md' }],
    ['/api/eval/cases/from-run', { runId: run1.id, expectation: answer1, confirmed: true }],
  ] as const) {
    const res = await browserFetch(browser, 'POST', path, body);
    expect(res.status).toBe(400);
    expect(res.text).toContain('INVALID_INPUT');
  }

  const fb2 = await c.post<{ id: string }>(
    `/api/runs/${run1.id}/feedback`,
    { decision: 'rejected', rating: 2, reason: '并发转用例校验' },
    201,
  );
  const body = { runId: run1.id, expectation: '42', confirmed: true, feedbackId: fb2.id };
  const [c1, c2] = await Promise.all([
    browserFetch(browser, 'POST', '/api/eval/cases/from-run', body),
    browserFetch(browser, 'POST', '/api/eval/cases/from-run', body),
  ]);
  expect([c1.status, c2.status].sort((a, b) => a - b)).toEqual([201, 409]);
  expect(await fixture('deliverable-feedback', 'evalCaseForFeedback', fb2.id)).not.toBeNull();
  expect(await fixture('deliverable-feedback', 'countEvalCases', agentId)).toBe(2);

  await browser.setViewport({ width: 1200, height: 900 });
  await app.open(`/runs/${run1.id}`);
  await vis(screen.getByText('交付验收', { exact: true }));
  await vis(screen.getByText('已退回', { exact: true }).first());
  await shot('deliverable-feedback-rejected-1200', '窄视口退回截图未生成');
});
