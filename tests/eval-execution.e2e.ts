import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { requireExecutionStack } from './support/execution-stack.js';
import { api, createAgent, pollNonNull, uniqueSuffix } from './support/fixture.js';

await requireExecutionStack();

type EvalRunDetail = {
  evalRun: {
    id: string;
    status: 'running' | 'succeeded' | 'failed' | 'cancelled';
    total: number;
    passed: number;
    error: string | null;
  };
  results: Array<{
    name: string;
    prompt: string;
    expectation: string;
    passed: boolean;
    output: string;
  }>;
};

test('runs an evaluation from the page through worker, sandbox and the stub model', {
  session: 'admin',
  timeout: 240_000,
}, async ({ app, screen, browser }) => {
  const contract = await requireExecutionStack();
  await app.open('/');
  expect(await browser.evaluate(() => location.origin)).toBe(contract.appUrl);
  const suffix = uniqueSuffix().slice(0, 8);
  const agent = await createAgent(browser, {
    slug: `e2e-eval-exec-${suffix}`,
    name: `E2E 评估执行 ${suffix}`,
  });
  const prompt = `eval-execution-${suffix}`;
  await api(browser, '/api/eval/cases', {
    method: 'POST',
    body: { agentId: agent.id, name: `case-${suffix}`, prompt, expectation: prompt },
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

  const detail = await pollNonNull(
    '评估运行没有出现在列表里',
    async () => {
      const run = (
        await api<{ items: Array<{ id: string }> }>(
          browser,
          `/api/eval/runs?agentId=${agent.id}&limit=10`,
        )
      ).items[0];
      return run ? api<EvalRunDetail>(browser, `/api/eval/runs/${run.id}`) : null;
    },
    (v) => v.evalRun.status !== 'running',
    { timeoutMs: 180_000 },
  );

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
});
