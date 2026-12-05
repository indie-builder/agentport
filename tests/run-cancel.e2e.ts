import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { fixture } from './support/fixture.js';

const created: { agentId: string; conversationId: string; runId: string }[] = [];
const navType = (b: { evaluate(v: string): Promise<unknown> }) =>
  b.evaluate(
    "performance.getEntriesByType('navigation')[0]?.type ?? 'navigate'",
  ) as Promise<string>;

test.afterEach(async () => {
  await fixture('run-cancel', 'cleanup', created);
  created.length = 0;
});

test('cancel a queued run from the detail page and poll to cancelled', {
  session: 'admin',
}, async ({ app, screen, browser }) => {
  const f = await fixture('run-cancel', 'seedRun', 'queued');
  created.push(f);
  await app.open(`/runs/${f.runId}`);

  await expect(screen.getByText('排队中', { exact: true })).toBeVisible();
  await expect(screen.getByRole('button', '重跑')).toHaveCount(0);
  const cancel = screen.getByRole('button', '取消运行');
  await expect(cancel).toBeVisible();

  await cancel.tap();
  await expect(screen.getByText('已请求取消运行')).toBeVisible();
  await expect(screen.getByText('已取消', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(() => fixture('run-cancel', 'runStatus', f.runId), { timeout: 15_000 })
    .toBe('cancelled');
  await expect(screen.getByRole('button', '取消运行')).toHaveCount(0);
  expect(await navType(browser)).toBe('navigate');
});

test('cancel a running run only signals the worker', { session: 'admin' }, async ({
  app,
  screen,
  browser,
}) => {
  const f = await fixture('run-cancel', 'seedRun', 'running');
  created.push(f);
  await app.open(`/runs/${f.runId}`);

  await expect(screen.getByText('运行中', { exact: true })).toBeVisible();
  const cancel = screen.getByRole('button', '取消运行');
  await expect(cancel).toBeVisible();

  await cancel.tap();
  await expect(screen.getByText('已请求取消运行')).toBeVisible();
  await expect
    .poll(() => fixture('run-cancel', 'cancelRequested', f.runId), { timeout: 5_000 })
    .toBe(true);
  await expect
    .poll(() => fixture('run-cancel', 'runStatus', f.runId), { timeout: 5_000 })
    .toBe('running');
  await expect(screen.getByText('运行中', { exact: true })).toBeVisible();
  expect(await navType(browser)).toBe('navigate');
});
