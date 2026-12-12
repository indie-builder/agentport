import { join } from 'node:path';

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

import * as B from './support/browser-api.js';
import { requireExecutionStack } from './support/execution-stack.js';

await requireExecutionStack();
type Sched = { id: string; timezone: string; description: string; nextDueAt: string | null };
type SRun = { id: string; status: string; error: string | null; scheduleId?: string | null };
const [fx, SC] = [B.fixtureFor('schedules'), '/api/schedules'];
function cronAt(timeZone: string, expected: Date) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const parts = fmt.formatToParts(expected);
  const [h, m] = ['hour', 'minute'].map((t) => Number(parts.find((p) => p.type === t)?.value));
  if (!Number.isInteger(h) || !Number.isInteger(m)) throw new Error(`无法解析 ${timeZone} 时/分`);
  return { cron: `${m} ${h} * * *`, expected, hhmm: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` };
}
function nextTriggerMinute(minLeadMs = 15_000) {
  const expected = new Date(Date.now() + minLeadMs);
  expected.setUTCSeconds(0, 0);
  expected.setUTCMinutes(expected.getUTCMinutes() + 1);
  return expected;
}
const NAME = 'schedule lifecycle: timezone firing, catch-up, failure notification and retry';
test(NAME, { session: 'admin', timeout: 900_000 }, async ({ app, screen, browser }) => {
  const [startedAt, s] = [new Date().toISOString(), crypto.randomUUID().slice(0, 8)];
  const [api, u] = [B.browserApi(browser), B.ui(screen, browser, 15_000)];
  const [shots, ids] = [join('/tmp/schedule-lifecycle-shots', s), [] as string[]];
  const runsOf = (id: string) => api.get<SRun[]>(`${SC}/${id}/runs`);
  await app.open('/schedules');
  const sp = { systemPrompt: '你是定时任务验证智能体。收到消息后直接回复内容。' };
  const agent = await B.mkAgent(api, `e2e-schedule-${s}`, `E2E 定时任务 ${s}`, sp);
  const mk = async (name: string, timezone: string, cron: string, prompt: string) => {
    const body = { agentId: agent.id, name, cron, timezone, missedPolicy: 'run_once', prompt, enabled: true };
    const r = await api.post<Sched>(SC, body, 201);
    ids.push(r.id);
    return r;
  };
  try {
    const target = nextTriggerMinute();
    const [ny, sh] = [cronAt('America/New_York', target), cronAt('Asia/Shanghai', target)];
    const first = await mk(`E2E 纽约 ${s}`, 'America/New_York', ny.cron, `E2E schedule New York ${s}`);
    const second = await mk(`E2E 上海 ${s}`, 'Asia/Shanghai', sh.cron, `E2E-CHANNEL-FAIL 定时失败 ${s}`);
    const expDue = target.toISOString();
    expect(first).toMatchObject({ nextDueAt: expDue, timezone: 'America/New_York', description: `每天 ${ny.hhmm}` });
    expect(second).toMatchObject({ nextDueAt: expDue, timezone: 'Asia/Shanghai', description: `每天 ${sh.hhmm}` });
    const run1 = await B.waitUntil('纽约定时运行成功', 240_000, async () => {
      const rs = await runsOf(first.id);
      const bad = rs.find((r) => r.status === 'failed' || r.status === 'timeout');
      if (bad) throw new Error(`首次定时运行失败：${JSON.stringify(bad)}`);
      return rs.find((r) => r.status === 'succeeded') ?? null;
    });
    expect((await api.get<{ run: SRun }>(`/api/runs/${run1.id}`)).run.scheduleId).toBe(first.id);
    expect(await fx('countScheduleRuns', first.id)).toBe(1);
    await fx('setLastRunAt', first.id, new Date(Date.now() - 10 * 60_000).toISOString());
    expect(
      await B.waitUntil('对账补跑新增 1 条运行', 90_000, () =>
        fx('countScheduleRuns', first.id).then((n) => (n >= 2 ? n : null)),
      ),
    ).toBe(2);
    const twoOk = () => runsOf(first.id).then((rs) => rs.length === 2 && rs.every((r) => r.status === 'succeeded'));
    await B.waitUntil('补跑运行成功', 240_000, twoOk);
    await B.sleep(4_000);
    expect(await fx('countScheduleRuns', first.id)).toBe(2);
    const findFail = () => runsOf(second.id).then((rs) => rs.find((r) => r.status === 'failed') ?? null);
    const failed = await B.waitUntil('定时运行失败', 180_000, findFail);
    expect(typeof failed.error === 'string' && failed.error !== '').toBe(true);
    type Note = { kind: string; link: string; createdAt: string };
    const isFail = (x: Note) => x.kind === 'schedule_failed' && x.link === '/schedules' && x.createdAt >= startedAt;
    const findNote = async () => {
      const m = (await api.get<{ items: Note[] }>('/api/notifications?limit=100')).items.filter(isFail);
      return m.length === 1 ? (m[0] ?? null) : null;
    };
    expect((await B.waitUntil('schedule_failed 通知', 60_000, findNote)).link).toBe('/schedules');
    await api.patch(`${SC}/${second.id}`, { prompt: `E2E 定时重试 ${s}` }, 200);
    const retried = await api.post<SRun>(`${SC}/${second.id}/runs/${failed.id}/retry`, undefined, 201);
    const retDet = await B.waitUntil('重试运行成功', 300_000, async () => {
      const d = await api.get<{ run: SRun }>(`/api/runs/${retried.id}`);
      if (d.run.status === 'succeeded') return d;
      if (B.TERMINAL_RUN.has(d.run.status)) throw new Error(`重试终态 ${d.run.status}：${JSON.stringify(d.run)}`);
      return null;
    });
    expect(retDet.run.scheduleId).toBe(second.id);
    const hist = await runsOf(second.id);
    expect(
      hist.some((r) => r.id === failed.id && r.status === 'failed') &&
        hist.some((r) => r.id === retried.id && r.status === 'succeeded'),
    ).toBe(true);
    await browser.setViewport({ width: 1440, height: 900 });
    await app.open('/schedules');
    await u.see1(`E2E 纽约 ${s}`, undefined, 60_000);
    await u.visAll([u.txt(/Asia\/Shanghai/).first(), u.txt(`每天 ${sh.hhmm}`, false).first()]);
    await B.saveShot(app, shots, 'schedules-1440');
    const dlg = await u.openDlg(`执行历史 E2E 上海 ${s}`, '执行历史');
    const errTxt = dlg.getByText((failed.error ?? '').slice(0, 12), { exact: false }).first();
    await u.visAll([
      dlg.getByText('失败', { exact: true }).first(),
      errTxt,
      dlg.getByRole('button', { name: `重试 ${failed.id}` }),
    ]);
    await B.saveShot(app, shots, 'schedule-history-1440');
    await browser.keyboard.press('Escape');
    await expect(dlg).toHaveCount(0, { timeout: 15_000 });
    await browser.setViewport({ width: 1200, height: 900 });
    await app.open('/schedules');
    await u.see1(/Asia\/Shanghai/, undefined, 60_000);
    await B.saveShot(app, shots, 'schedules-1200');
  } finally {
    for (const id of ids) await api.del(`${SC}/${id}`).catch(() => undefined);
    await api.del(`/api/agents/${agent.id}`).catch(() => undefined);
  }
});
