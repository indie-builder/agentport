import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

import { apiOk, waitUntil } from './support/browser-api.js';
import { requireExecutionStack } from './support/execution-stack.js';

await requireExecutionStack();

type EvalDetail = {
  evalRun: { id: string; status: string; total: number; passed: number; error: string | null };
  results: { name: string; prompt: string; expectation: string; passed: boolean; output: string }[];
};

test(
  'runs an evaluation from the page through worker, sandbox and the stub model',
  {
    session: 'admin',
    timeout: 240_000,
  },
  async ({ app, screen, browser }) => {
    const contract = await requireExecutionStack();
    await app.open('/');
    expect(await browser.evaluate(() => location.origin)).toBe(contract.appUrl);
    const suffix = crypto.randomUUID().slice(0, 8);
    const agent = await apiOk<{ id: string }>(browser, 'POST', '/api/agents', {
      slug: `e2e-eval-exec-${suffix}`,
      name: `E2E 评估执行 ${suffix}`,
    });
    const prompt = `eval-execution-${suffix}`;
    await apiOk(browser, 'POST', '/api/eval/cases', {
      agentId: agent.id,
      name: `case-${suffix}`,
      prompt,
      expectation: prompt,
    });

    await app.open(`/eval?agent=${agent.id}`);
    await screen.getByRole('tab', '用例集').tap();
    await expect(screen.getByText(`case-${suffix}`, { exact: true }).first()).toBeVisible({
      timeout: 60_000,
    });
    const runBtn = screen.getByRole('button', { name: '运行评估' });
    await expect(runBtn).toBeEnabled({ timeout: 60_000 });
    await runBtn.tap();
    await expect(screen.getByText('评估已开始，结果会自动刷新')).toBeVisible({ timeout: 30_000 });

    const detail = await waitUntil<EvalDetail>('评估运行结束', 180_000, async () => {
      const { items } = await apiOk<{ items: { id: string }[] }>(
        browser,
        'GET',
        `/api/eval/runs?agentId=${agent.id}&limit=10`,
      );
      if (!items[0]) return null;
      const d = await apiOk<EvalDetail>(browser, 'GET', `/api/eval/runs/${items[0].id}`);
      return d.evalRun.status !== 'running' ? d : null;
    });

    expect(detail, '评估运行没有出现在列表里').not.toBeNull();
    expect(detail.evalRun, JSON.stringify(detail)).toMatchObject({
      status: 'succeeded',
      total: 1,
      passed: 1,
      error: null,
    });
    expect(detail.results).toHaveLength(1);
    expect(detail.results[0]).toMatchObject({
      name: `case-${suffix}`,
      prompt,
      expectation: prompt,
      passed: true,
    });
    expect(detail.results[0]?.output).toContain(prompt);
  },
);
