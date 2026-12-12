import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

import { browserApi, mkAgent, ui, waitUntil } from './support/browser-api.js';
import { requireExecutionStack } from './support/execution-stack.js';

await requireExecutionStack();
type EvalDet = {
  evalRun: { id: string; status: string; total: number; passed: number; error: string | null };
  results: { name: string; prompt: string; expectation: string; passed: boolean; output: string }[];
};
const OPT = { session: 'admin' as const, timeout: 240_000 };
const NAME = 'runs an evaluation from the page through worker, sandbox and the stub model';

test(NAME, OPT, async ({ app, screen, browser }) => {
  const [contract, api, u] = [await requireExecutionStack(), browserApi(browser), ui(screen, browser, 60_000)];
  const s = crypto.randomUUID().slice(0, 8);
  const prompt = `eval-execution-${s}`;
  await app.open('/');
  expect(await browser.evaluate(() => location.origin)).toBe(contract.appUrl);
  const ag = await mkAgent(api, `e2e-eval-exec-${s}`, `E2E 评估执行 ${s}`);
  await api.post('/api/eval/cases', { agentId: ag.id, name: `case-${s}`, prompt, expectation: prompt });
  await app.open(`/eval?agent=${ag.id}`);
  await u.tapTab(/^用例集/);
  await u.vis(u.txt(`case-${s}`, true).first());
  await expect(u.btn('运行评估')).toBeEnabled({ timeout: 60_000 });
  await u.tap('运行评估');
  await u.see('评估已开始，结果会自动刷新', undefined, 30_000);
  const detail = await waitUntil<EvalDet>('评估运行结束', 180_000, async () => {
    const { items } = await api.get<{ items: { id: string }[] }>(`/api/eval/runs?agentId=${ag.id}&limit=10`);
    const d = items[0] ? await api.get<EvalDet>(`/api/eval/runs/${items[0].id}`) : null;
    return d && d.evalRun.status !== 'running' ? d : null;
  });
  expect(detail, '评估运行没有出现在列表里').not.toBeNull();
  const okRun = { status: 'succeeded', total: 1, passed: 1, error: null };
  expect(detail.evalRun, JSON.stringify(detail)).toMatchObject(okRun);
  expect(detail.results).toHaveLength(1);
  expect(detail.results[0]).toMatchObject({ name: `case-${s}`, prompt, expectation: prompt, passed: true });
  expect(detail.results[0]?.output).toContain(prompt);
});
