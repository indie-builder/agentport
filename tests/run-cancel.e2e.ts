import { type Browser, test } from '@e2e-dev/web';
import { type App, expect, type Screen } from 'e2e';

import { fixtureFor, ui } from './support/browser-api.js';

const [fx, ADM] = [fixtureFor('run-cancel'), { session: 'admin' as const }];
const created: { agentId: string; conversationId: string; runId: string }[] = [];
test.afterEach(() => fx('cleanup', created).then(() => void (created.length = 0)));

async function runCancel(ctx: { app: App; screen: Screen; browser: Browser }, status: 'queued' | 'running') {
  const [f, u] = [await fx('seedRun', status), ui(ctx.screen)];
  created.push(f);
  await ctx.app.open(`/runs/${f.runId}`);
  await u.see(status === 'queued' ? '排队中' : '运行中', true);
  if (status === 'queued') await expect(u.btn('重跑')).toHaveCount(0);
  await u.vis(u.btn('取消运行'));
  await u.tapSee('取消运行', '已请求取消运行');
  if (status === 'queued') {
    await u.see('已取消', true, 15_000);
    await expect.poll(() => fx('runStatus', f.runId), { timeout: 15_000 }).toBe('cancelled');
    await expect(u.btn('取消运行')).toHaveCount(0);
  } else {
    await expect.poll(() => fx('cancelRequested', f.runId), { timeout: 5_000 }).toBe(true);
    await expect.poll(() => fx('runStatus', f.runId), { timeout: 5_000 }).toBe('running');
    await u.see('运行中', true);
  }
  const nav = await ctx.browser.evaluate("performance.getEntriesByType('navigation')[0]?.type ?? 'navigate'");
  expect(nav).toBe('navigate');
}

test('cancel a queued run from the detail page and poll to cancelled', ADM, ({ app, screen, browser }) =>
  runCancel({ app, screen, browser }, 'queued'),
);
test('cancel a running run only signals the worker', ADM, ({ app, screen, browser }) =>
  runCancel({ app, screen, browser }, 'running'),
);
