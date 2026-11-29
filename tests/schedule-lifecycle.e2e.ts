import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { requireExecutionStack } from './support/execution-stack.js';
import {
  apiClient,
  createAgent,
  createShot,
  fixture,
  pollNonNull,
  pollUntil,
  TERMINAL_RUNS,
  uniqueSuffix,
  vis,
} from './support/fixture.js';

await requireExecutionStack();

type Schedule = { id: string; timezone: string; description: string; nextDueAt: string | null };
type ScheduleRun = { id: string; status: string; error: string | null };
type RunDetail = {
  run: { id: string; status: string; scheduleId?: string | null; error: string | null };
};

function scheduleCronFor(timeZone: string, minutesAhead = 2) {
  const expected = new Date(Date.now() + minutesAhead * 60_000);
  expected.setUTCSeconds(0, 0);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(expected);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value);
  if (!Number.isInteger(hour) || !Number.isInteger(minute))
    throw new Error(`无法为 ${timeZone} 解析本地时/分`);
  return {
    cron: `${minute} ${hour} * * *`,
    expected,
    hm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

test('schedule lifecycle: timezone firing, catch-up, failure notification and retry', {
  session: 'admin',
  timeout: 900_000,
}, async ({ app, screen, browser }) => {
  const startedAt = new Date().toISOString();
  const suffix = uniqueSuffix().slice(0, 8);
  const shots = join('/tmp/schedule-lifecycle-shots', suffix);
  const shot = createShot(app, shots);
  const c = apiClient(browser);

  await app.open('/schedules');
  const agent = await createAgent(browser, {
    slug: `e2e-schedule-${suffix}`,
    name: `E2E 定时任务 ${suffix}`,
    systemPrompt: '你是定时任务验证智能体。收到消息后直接回复内容。',
  });
  const scheduleIds: string[] = [];

  const createSched = async (tz: string, name: string, prompt: string) => {
    const t = scheduleCronFor(tz);
    const s = await c.post<Schedule>(
      '/api/schedules',
      {
        agentId: agent.id,
        name,
        cron: t.cron,
        timezone: tz,
        missedPolicy: 'run_once',
        prompt,
        enabled: true,
      },
      201,
    );
    scheduleIds.push(s.id);
    expect(s.nextDueAt).toBe(t.expected.toISOString());
    return { s, t };
  };
  const getRuns = (id: string) => c.get<ScheduleRun[]>(`/api/schedules/${id}/runs`);

  try {
    const { s: first, t: newYork } = await createSched(
      'America/New_York',
      `E2E 纽约 ${suffix}`,
      `E2E schedule New York ${suffix}`,
    );
    expect([first.timezone, first.description]).toEqual(['America/New_York', `每天 ${newYork.hm}`]);

    const firstRun = await pollNonNull(
      '纽约定时运行成功',
      async () => {
        const runs = await getRuns(first.id);
        const failed = runs.find((r) => r.status === 'failed' || r.status === 'timeout');
        if (failed) throw new Error(`首次定时运行失败：${JSON.stringify(failed)}`);
        return runs.find((r) => r.status === 'succeeded') ?? null;
      },
      () => true,
      { timeoutMs: 240_000 },
    );
    expect((await c.get<RunDetail>(`/api/runs/${firstRun.id}`)).run.scheduleId).toBe(first.id);

    expect(await fixture('schedules', 'countScheduleRuns', first.id)).toBe(1);
    await fixture(
      'schedules',
      'setLastRunAt',
      first.id,
      new Date(Date.now() - 10 * 60_000).toISOString(),
    );
    expect(
      await pollUntil(
        '对账补跑新增 1 条运行',
        () => fixture('schedules', 'countScheduleRuns', first.id),
        (n) => n >= 2,
        { timeoutMs: 90_000 },
      ),
    ).toBe(2);
    await pollUntil(
      '补跑运行成功且没有继续增加',
      () => getRuns(first.id),
      (runs) => runs.length === 2 && runs.every((r) => r.status === 'succeeded'),
      { timeoutMs: 240_000 },
    );
    await sleep(4_000);
    expect(await fixture('schedules', 'countScheduleRuns', first.id)).toBe(2);

    const { s: second, t: shanghai } = await createSched(
      'Asia/Shanghai',
      `E2E 上海 ${suffix}`,
      `E2E-CHANNEL-FAIL 定时失败 ${suffix}`,
    );
    const failedRun = await pollNonNull(
      '定时运行失败',
      async () => (await getRuns(second.id)).find((r) => r.status === 'failed') ?? null,
      () => true,
      { timeoutMs: 600_000 },
    );
    expect(typeof failedRun.error).toBe('string');
    expect(failedRun.error).not.toBe('');

    const notice = await pollNonNull(
      'schedule_failed 通知',
      async () => {
        const items = await c.items<{
          kind: string;
          title: string;
          link: string;
          createdAt: string;
        }>('/api/notifications?limit=100');
        const m = items.filter(
          (i) =>
            i.kind === 'schedule_failed' && i.link === '/schedules' && i.createdAt >= startedAt,
        );
        return m.length === 1 ? (m[0] ?? null) : null;
      },
      () => true,
      { timeoutMs: 60_000 },
    );
    expect(notice.link).toBe('/schedules');

    await c.patch(`/api/schedules/${second.id}`, { prompt: `E2E 定时重试 ${suffix}` }, 200);
    const retriedRun = await c.post<ScheduleRun>(
      `/api/schedules/${second.id}/runs/${failedRun.id}/retry`,
      undefined,
      201,
    );
    const retriedDetail = await pollNonNull(
      '重试运行成功',
      async () => {
        const d = await c.get<RunDetail>(`/api/runs/${retriedRun.id}`);
        if (d.run.status === 'succeeded') return d;
        if (TERMINAL_RUNS.has(d.run.status))
          throw new Error(`重试运行终态 ${d.run.status}：${JSON.stringify(d.run)}`);
        return null;
      },
      () => true,
      { timeoutMs: 300_000 },
    );
    expect(retriedDetail.run.scheduleId).toBe(second.id);
    const history = await getRuns(second.id);
    expect(history.some((r) => r.id === failedRun.id && r.status === 'failed')).toBe(true);
    expect(history.some((r) => r.id === retriedRun.id && r.status === 'succeeded')).toBe(true);

    await browser.setViewport({ width: 1440, height: 900 });
    await app.open('/schedules');
    await vis(screen.getByText(`E2E 纽约 ${suffix}`).first(), 60_000);
    await vis(screen.getByText(/Asia\/Shanghai/).first(), 15_000);
    await vis(screen.getByText(`每天 ${shanghai.hm}`, { exact: false }).first(), 15_000);
    await shot('schedules-1440');

    await screen.getByRole('button', { name: `执行历史 E2E 上海 ${suffix}` }).tap();
    const historyDlg = screen.getByRole('dialog', '执行历史');
    await vis(historyDlg, 15_000);
    await vis(historyDlg.getByText('失败', { exact: true }).first(), 15_000);
    await vis(
      historyDlg.getByText((failedRun.error ?? '').slice(0, 12), { exact: false }).first(),
      15_000,
    );
    await vis(historyDlg.getByRole('button', { name: `重试 ${failedRun.id}` }), 15_000);
    await shot('schedule-history-1440');

    await browser.keyboard.press('Escape');
    await expect(historyDlg).toHaveCount(0, { timeout: 15_000 });
    await browser.setViewport({ width: 1200, height: 900 });
    await app.open('/schedules');
    await vis(screen.getByText(/Asia\/Shanghai/).first(), 60_000);
    await shot('schedules-1200');

    console.log(
      JSON.stringify({
        schedules: { newYork: first.id, shanghai: second.id },
        newYorkRuns: await getRuns(first.id),
        shanghaiRuns: history,
        shots,
      }),
    );
  } finally {
    for (const id of scheduleIds) await c.del(`/api/schedules/${id}`).catch(() => undefined);
    await c.del(`/api/agents/${agent.id}`).catch(() => undefined);
  }
});
