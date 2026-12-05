import { join } from 'node:path';

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

import { apiOk, saveShot, TERMINAL_RUN, waitUntil } from './support/browser-api.js';
import { requireExecutionStack } from './support/execution-stack.js';
import { fixture } from './support/fixture.js';

await requireExecutionStack();

type Schedule = {
  id: string;
  timezone: string;
  description: string;
  nextDueAt: string | null;
  lastRunAt: string | null;
};
type SchedRun = { id: string; status: string; error: string | null };
type RunDetail = {
  run: { id: string; status: string; scheduleId?: string | null; error: string | null };
};

function cronAhead(timeZone: string, mins = 2) {
  const expected = new Date(Date.now() + mins * 60_000);
  expected.setUTCSeconds(0, 0);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(expected);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) throw new Error(`无法解析 ${timeZone} 时/分`);
  return { cron: `${minute} ${hour} * * *`, expected, hour, minute };
}

test(
  'schedule lifecycle: timezone firing, catch-up, failure notification and retry',
  {
    session: 'admin',
    timeout: 900_000,
  },
  async ({ app, screen, browser }) => {
    const startedAt = new Date().toISOString();
    const suffix = crypto.randomUUID().slice(0, 8);
    const shots = join('/tmp/schedule-lifecycle-shots', suffix);
    await app.open('/schedules');
    const agent = await apiOk<{ id: string }>(browser, 'POST', '/api/agents', {
      slug: `e2e-schedule-${suffix}`,
      name: `E2E 定时任务 ${suffix}`,
      systemPrompt: '你是定时任务验证智能体。收到消息后直接回复内容。',
    });
    const scheduleIds: string[] = [];

    try {
      const ny = cronAhead('America/New_York');
      const first = await apiOk<Schedule>(
        browser,
        'POST',
        '/api/schedules',
        {
          agentId: agent.id,
          name: `E2E 纽约 ${suffix}`,
          cron: ny.cron,
          timezone: 'America/New_York',
          missedPolicy: 'run_once',
          prompt: `E2E schedule New York ${suffix}`,
          enabled: true,
        },
        201,
      );
      scheduleIds.push(first.id);
      expect(first.nextDueAt).toBe(ny.expected.toISOString());
      expect(first.timezone).toBe('America/New_York');
      expect(first.description).toBe(`每天 ${String(ny.hour).padStart(2, '0')}:${String(ny.minute).padStart(2, '0')}`);

      const firstRun = await waitUntil('纽约定时运行成功', 240_000, async () => {
        const runs = await apiOk<SchedRun[]>(browser, 'GET', `/api/schedules/${first.id}/runs`);
        const failed = runs.find((r) => r.status === 'failed' || r.status === 'timeout');
        if (failed) throw new Error(`首次定时运行失败：${JSON.stringify(failed)}`);
        return runs.find((r) => r.status === 'succeeded') ?? null;
      });
      expect((await apiOk<RunDetail>(browser, 'GET', `/api/runs/${firstRun.id}`)).run.scheduleId).toBe(first.id);

      expect(await fixture('schedules', 'countScheduleRuns', first.id)).toBe(1);
      await fixture('schedules', 'setLastRunAt', first.id, new Date(Date.now() - 10 * 60_000).toISOString());
      expect(
        await waitUntil('对账补跑新增 1 条运行', 90_000, async () => {
          const n = await fixture('schedules', 'countScheduleRuns', first.id);
          return n >= 2 ? n : null;
        }),
      ).toBe(2);
      await waitUntil('补跑运行成功', 240_000, async () => {
        const runs = await apiOk<SchedRun[]>(browser, 'GET', `/api/schedules/${first.id}/runs`);
        return runs.length === 2 && runs.every((r) => r.status === 'succeeded');
      });
      await Bun.sleep(4_000);
      expect(await fixture('schedules', 'countScheduleRuns', first.id)).toBe(2);

      const sh = cronAhead('Asia/Shanghai');
      const second = await apiOk<Schedule>(
        browser,
        'POST',
        '/api/schedules',
        {
          agentId: agent.id,
          name: `E2E 上海 ${suffix}`,
          cron: sh.cron,
          timezone: 'Asia/Shanghai',
          missedPolicy: 'run_once',
          prompt: `E2E-CHANNEL-FAIL 定时失败 ${suffix}`,
          enabled: true,
        },
        201,
      );
      scheduleIds.push(second.id);
      expect(second.nextDueAt).toBe(sh.expected.toISOString());

      const failedRun = await waitUntil(
        '定时运行失败',
        600_000,
        async () =>
          (await apiOk<SchedRun[]>(browser, 'GET', `/api/schedules/${second.id}/runs`)).find(
            (r) => r.status === 'failed',
          ) ?? null,
      );
      expect(typeof failedRun.error).toBe('string');
      expect(failedRun.error).not.toBe('');

      const notice = await waitUntil('schedule_failed 通知', 60_000, async () => {
        const { items } = await apiOk<{ items: { kind: string; link: string; createdAt: string }[] }>(
          browser,
          'GET',
          '/api/notifications?limit=100',
        );
        const m = items.filter(
          (x) => x.kind === 'schedule_failed' && x.link === '/schedules' && x.createdAt >= startedAt,
        );
        return m.length === 1 ? (m[0] ?? null) : null;
      });
      expect(notice.link).toBe('/schedules');

      await apiOk<Schedule>(browser, 'PATCH', `/api/schedules/${second.id}`, { prompt: `E2E 定时重试 ${suffix}` }, 200);
      const retried = await apiOk<SchedRun>(
        browser,
        'POST',
        `/api/schedules/${second.id}/runs/${failedRun.id}/retry`,
        undefined,
        201,
      );
      const retriedDet = await waitUntil('重试运行成功', 300_000, async () => {
        const d = await apiOk<RunDetail>(browser, 'GET', `/api/runs/${retried.id}`);
        if (d.run.status === 'succeeded') return d;
        if (TERMINAL_RUN.has(d.run.status)) throw new Error(`重试终态 ${d.run.status}：${JSON.stringify(d.run)}`);
        return null;
      });
      expect(retriedDet.run.scheduleId).toBe(second.id);
      const history = await apiOk<SchedRun[]>(browser, 'GET', `/api/schedules/${second.id}/runs`);
      expect(history.some((r) => r.id === failedRun.id && r.status === 'failed')).toBe(true);
      expect(history.some((r) => r.id === retried.id && r.status === 'succeeded')).toBe(true);

      await browser.setViewport({ width: 1440, height: 900 });
      await app.open('/schedules');
      await expect(screen.getByText(`E2E 纽约 ${suffix}`).first()).toBeVisible({ timeout: 60_000 });
      await expect(screen.getByText(/Asia\/Shanghai/).first()).toBeVisible({ timeout: 15_000 });
      await expect(
        screen
          .getByText(`每天 ${String(sh.hour).padStart(2, '0')}:${String(sh.minute).padStart(2, '0')}`, { exact: false })
          .first(),
      ).toBeVisible({ timeout: 15_000 });
      expect((await saveShot(app, shots, 'schedules-1440')).length).toBeGreaterThan(0);

      await screen.getByRole('button', { name: `执行历史 E2E 上海 ${suffix}` }).tap();
      const dlg = screen.getByRole('dialog', '执行历史');
      await expect(dlg).toBeVisible({ timeout: 15_000 });
      await expect(dlg.getByText('失败', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
      await expect(dlg.getByText((failedRun.error ?? '').slice(0, 12), { exact: false }).first()).toBeVisible({
        timeout: 15_000,
      });
      await expect(dlg.getByRole('button', { name: `重试 ${failedRun.id}` })).toBeVisible({
        timeout: 15_000,
      });
      expect((await saveShot(app, shots, 'schedule-history-1440')).length).toBeGreaterThan(0);

      await browser.keyboard.press('Escape');
      await expect(dlg).toHaveCount(0, { timeout: 15_000 });
      await browser.setViewport({ width: 1200, height: 900 });
      await app.open('/schedules');
      await expect(screen.getByText(/Asia\/Shanghai/).first()).toBeVisible({ timeout: 60_000 });
      expect((await saveShot(app, shots, 'schedules-1200')).length).toBeGreaterThan(0);
    } finally {
      for (const id of scheduleIds) await apiOk(browser, 'DELETE', `/api/schedules/${id}`).catch(() => undefined);
      await apiOk(browser, 'DELETE', `/api/agents/${agent.id}`).catch(() => undefined);
    }
  },
);
