import { join } from 'node:path';

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

import { apiOk, browserFetch, saveShot, TERMINAL_RUN, uid, waitUntil } from './support/browser-api.js';
import { FEEDBACK_BAD_MARKER, FEEDBACK_GOOD_MARKER, OUTPUT_WRITE_MARKER } from './support/execution-stack.js';
import { fixture } from './support/fixture.js';

const created: string[] = [];
test.afterEach(async () => {
  await fixture('deliverable-feedback', 'cleanup', { agentIds: created });
  created.length = 0;
});

test(
  'rejects, accepts and converts a delivered run into an evaluation case',
  {
    session: 'admin',
    timeout: 600_000,
  },
  async ({ app, screen, browser }) => {
    const suffix = uid();
    const shots = join('/tmp/deliverable-feedback-shots', suffix);
    await app.open('/agents');
    const me = await apiOk<{ authenticated: boolean; user?: { businessId: string } }>(
      browser,
      'GET',
      '/api/auth/me',
      undefined,
      200,
    );
    const businessId = me.user?.businessId;
    if (!me.authenticated || !businessId) throw new Error('当前账户缺少 businessId');

    const { id: agentId } = await apiOk<{ id: string }>(
      browser,
      'POST',
      '/api/agents',
      {
        slug: `e2e-deliverable-feedback-${suffix}`,
        name: `E2E 交付反馈 ${suffix}`,
        systemPrompt: '你是交付反馈验证智能体。收到消息后写入成果并直接回复内容。',
      },
      201,
    );
    created.push(agentId);

    await app.open(`/chat?agent=${agentId}`);
    await screen.getByRole('textbox', '消息').fill(`${FEEDBACK_BAD_MARKER} ${OUTPUT_WRITE_MARKER} 反馈缺陷 ${suffix}`);
    await screen.getByRole('button', { name: '发送消息' }).tap();

    const run1 = await waitUntil(
      'run1 进入终态',
      180_000,
      async () => {
        const r = await fixture('deliverable-feedback', 'latestRun', agentId);
        return r && TERMINAL_RUN.has(r.status) ? r : null;
      },
      500,
    );
    expect(run1.status).toBe('succeeded');

    const output1 = await waitUntil(
      '初版成果已发布',
      60_000,
      async () => {
        const res = await browserFetch(browser, 'GET', `/api/conversations/${run1.conversation_id}/outputs`);
        if (res.status !== 200) return null;
        const body = JSON.parse(res.text) as {
          items: { runId: string; path: string; sha256: string; size: number }[];
        };
        return body.items.find((x) => x.runId === run1.id && x.path === 'feedback-report.md') ?? null;
      },
      500,
    );
    expect(output1.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(output1.size).toBeGreaterThan(0);

    const answer1 = (await fixture('deliverable-feedback', 'runMessages', run1.id)).map((m) => m.text ?? '').join('\n');
    expect(answer1).toContain('初版结果：39');
    expect(answer1).not.toContain('42');

    await app.open(`/runs/${run1.id}`);
    await expect(screen.getByText('交付验收', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(screen.getByText('尚未验收', { exact: true })).toBeVisible({ timeout: 30_000 });
    await screen.getByRole('button', { name: '退回', exact: true }).tap();
    const rejDlg = screen.getByRole('dialog', '退回本次成果');
    await expect(rejDlg).toBeVisible({ timeout: 15_000 });
    await rejDlg.getByRole('button', { name: '2 星' }).tap();
    await rejDlg.getByLabel('评论').fill('请修正');
    await rejDlg.getByLabel(/退回原因/).fill('结果数字不正确');
    await Bun.sleep(400);
    expect((await saveShot(app, shots, 'deliverable-feedback-reject-dialog')).length).toBeGreaterThan(0);
    await rejDlg.getByRole('button', { name: '退回', exact: true }).tap();

    const rejected = await waitUntil(
      '退回记录落库',
      30_000,
      async () =>
        (await fixture('deliverable-feedback', 'listFeedback', run1.id)).find((r) => r.decision === 'rejected') ?? null,
      500,
    );
    expect(rejected).toMatchObject({
      output_path: 'feedback-report.md',
      rating: 2,
      reason: '结果数字不正确',
      comment: '请修正',
      created_by: businessId,
    });
    expect(rejected.output_sha256).toBe(output1.sha256);
    await expect(screen.getByText('已退回', { exact: true }).first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(rejDlg).toHaveCount(0);
    expect((await saveShot(app, shots, 'deliverable-feedback-rejected')).length).toBeGreaterThan(0);

    await app.open(`/chat?agent=${agentId}&conversation=${run1.conversation_id}`);
    await screen.getByRole('textbox', '消息').fill(`${FEEDBACK_GOOD_MARKER} ${OUTPUT_WRITE_MARKER} 已修正 ${suffix}`);
    await screen.getByRole('button', { name: '发送消息' }).tap();

    const run2 = await waitUntil(
      'run2 进入终态',
      180_000,
      async () => {
        const r = await fixture('deliverable-feedback', 'latestRun', agentId);
        return r && r.id !== run1.id && TERMINAL_RUN.has(r.status) ? r : null;
      },
      500,
    );
    expect(run2.status).toBe('succeeded');
    const msgs2 = await fixture('deliverable-feedback', 'runMessages', run2.id);
    expect(msgs2.map((m) => m.text ?? '').join('\n')).toContain('修正结果：42');

    await app.open(`/runs/${run2.id}`);
    await expect(screen.getByText('尚未验收', { exact: true })).toBeVisible({ timeout: 30_000 });
    await screen.getByRole('button', { name: '采纳', exact: true }).tap();
    const accDlg = screen.getByRole('dialog', '采纳本次成果');
    await expect(accDlg).toBeVisible({ timeout: 15_000 });
    await accDlg.getByRole('button', { name: '5 星' }).tap();
    await Bun.sleep(400);
    expect((await saveShot(app, shots, 'deliverable-feedback-accept-dialog')).length).toBeGreaterThan(0);
    await accDlg.getByRole('button', { name: '采纳', exact: true }).tap();

    const accepted = await waitUntil(
      '采纳记录落库',
      30_000,
      async () =>
        (await fixture('deliverable-feedback', 'listFeedback', run2.id)).find((r) => r.decision === 'accepted') ?? null,
      500,
    );
    expect(accepted).toMatchObject({
      output_path: 'feedback-report.md',
      rating: 5,
      created_by: businessId,
    });
    const run1Rows = await fixture('deliverable-feedback', 'listFeedback', run1.id);
    expect(run1Rows.filter((r) => r.decision === 'rejected')).toHaveLength(1);
    expect(run1Rows.some((r) => r.id === rejected.id)).toBe(true);
    await expect(accDlg).toHaveCount(0);

    await app.open(`/runs/${run1.id}`);
    const convert = screen.getByRole('button', { name: '转为评测用例' });
    await expect(convert).toBeVisible({ timeout: 30_000 });
    await convert.tap();
    const evalDlg = screen.getByRole('dialog', '新建评估用例');
    await expect(evalDlg).toBeVisible({ timeout: 15_000 });
    await evalDlg.getByRole('button', { name: '创建', exact: true }).tap();
    await expect(evalDlg.getByText('期望答案需要人工填写。', { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    expect(await fixture('deliverable-feedback', 'evalCaseForFeedback', rejected.id)).toBeNull();

    await evalDlg.getByLabel(/^期望答案/).fill('42');
    await evalDlg.getByLabel(/我已人工核对期望答案/).tap();
    await Bun.sleep(400);
    expect((await saveShot(app, shots, 'deliverable-feedback-eval-dialog')).length).toBeGreaterThan(0);
    await evalDlg.getByRole('button', { name: '创建', exact: true }).tap();

    const evalCase = await waitUntil(
      '评估用例创建',
      30_000,
      () => fixture('deliverable-feedback', 'evalCaseForFeedback', rejected.id),
      500,
    );
    expect(evalCase.expectation).toBe('42');
    expect(evalCase.expectation).not.toContain('39');
    expect(evalCase.prompt).toContain(FEEDBACK_BAD_MARKER);
    const linked = (await fixture('deliverable-feedback', 'listFeedback', run1.id)).find((r) => r.id === rejected.id);
    if (!linked) throw new Error('退回记录消失');
    expect(linked.eval_case_id).toBe(evalCase.id);
    await expect(evalDlg).toHaveCount(0);

    expect((await browserFetch(browser, 'POST', '/api/eval/runs', { agentId })).status).toBe(202);
    const evalRun = await waitUntil(
      '评估运行终态',
      240_000,
      async () => {
        const r = await fixture('deliverable-feedback', 'latestEvalRun', agentId);
        return r && TERMINAL_RUN.has(r.status) ? r : null;
      },
      500,
    );
    expect(evalRun).toMatchObject({ status: 'succeeded', total: 1, passed: 1 });
    const results = await fixture('deliverable-feedback', 'evalResults', evalRun.id);
    expect(results).toHaveLength(1);
    expect(results[0]?.passed).toBe(true);
    expect(results[0]?.output).toContain('42');

    const origin = (await browser.evaluate(() => location.origin)) as string;
    const anon = await fetch(`${origin}/api/runs/${run1.id}/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accepted' }),
    });
    expect(anon.status).toBe(401);

    const foreignMsg = msgs2.at(-1)?.id;
    if (!foreignMsg) throw new Error('run2 缺少 assistant 消息');
    for (const [path, body] of [
      [`/api/runs/${run1.id}/feedback`, { decision: 'rejected', rating: 2 }],
      [`/api/runs/${run1.id}/feedback`, { decision: 'accepted', messageId: foreignMsg }],
      [`/api/runs/${run1.id}/feedback`, { decision: 'accepted', outputPath: 'missing-report.md' }],
      ['/api/eval/cases/from-run', { runId: run1.id, expectation: answer1, confirmed: true }],
    ] as const) {
      const r = await browserFetch(browser, 'POST', path, body);
      expect(r.status).toBe(400);
      expect(r.text).toContain('INVALID_INPUT');
    }

    const fb2 = await apiOk<{ id: string }>(
      browser,
      'POST',
      `/api/runs/${run1.id}/feedback`,
      { decision: 'rejected', rating: 2, reason: '并发转用例校验' },
      201,
    );
    const convBody = { runId: run1.id, expectation: '42', confirmed: true, feedbackId: fb2.id };
    const [c1, c2] = await Promise.all([
      browserFetch(browser, 'POST', '/api/eval/cases/from-run', convBody),
      browserFetch(browser, 'POST', '/api/eval/cases/from-run', convBody),
    ]);
    expect([c1.status, c2.status].sort((a, b) => a - b)).toEqual([201, 409]);
    expect(await fixture('deliverable-feedback', 'evalCaseForFeedback', fb2.id)).not.toBeNull();
    expect(await fixture('deliverable-feedback', 'countEvalCases', agentId)).toBe(2);

    await browser.setViewport({ width: 1200, height: 900 });
    await app.open(`/runs/${run1.id}`);
    await expect(screen.getByText('交付验收', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(screen.getByText('已退回', { exact: true }).first()).toBeVisible({
      timeout: 30_000,
    });
    expect((await saveShot(app, shots, 'deliverable-feedback-rejected-1200')).length).toBeGreaterThan(0);
  },
);
