import { join } from 'node:path';

import { test } from '@e2e-dev/web';
import { expect, type Locator } from 'e2e';

import * as B from './support/browser-api.js';
import {
  FEEDBACK_BAD_MARKER,
  FEEDBACK_GOOD_MARKER,
  OUTPUT_WRITE_MARKER,
  requireExecutionStack,
} from './support/execution-stack.js';

await requireExecutionStack();

const [created, fx] = [[] as string[], B.fixtureFor('deliverable-feedback')];
const OPT = { session: 'admin' as const, timeout: 600_000 };
test.afterEach(() => fx('cleanup', { agentIds: created }).then(() => void (created.length = 0)));

test('rejects, accepts and converts a delivered run into an evaluation case', OPT, async ({ app, screen, browser }) => {
  const [s, api, u] = [B.uid(), B.browserApi(browser), B.ui(screen, browser, 30_000)];
  const shots = join('/tmp/deliverable-feedback-shots', s);
  const poll = <T>(l: string, fn: B.PollFn<T>, ms = 30_000) => B.waitUntil(l, ms, fn, 500);
  const snap = async (n: string) => (await B.sleep(400), B.saveShot(app, shots, n));
  await app.open('/agents');
  const me = await api.get<{ authenticated: boolean; user?: { businessId: string } }>('/api/auth/me', 200);
  const bizId = me.user?.businessId;
  if (!me.authenticated || !bizId) throw new Error('当前账户缺少 businessId');
  const sp = { systemPrompt: '你是交付反馈验证智能体。收到消息后写入成果并直接回复内容。' };
  const { id: agentId } = await B.mkAgent(api, `e2e-deliverable-feedback-${s}`, `E2E 交付反馈 ${s}`, sp);
  created.push(agentId);
  const done = <T extends { status: string }>(r: T | null, ok = true) =>
    r && ok && B.TERMINAL_RUN.has(r.status) ? r : null;
  const sendWait = async (url: string, msg: string, label: string, prev?: string) => {
    await app.open(url);
    await u.sendMsg(msg);
    const r = await poll(label, () => fx('latestRun', agentId).then((x) => done(x, x?.id !== prev)), 180_000);
    expect(r.status).toBe('succeeded');
    return r;
  };
  type Ex = (d: Locator) => Promise<void>;
  const review = async (runId: string, btn: string, star: string, shot: string, dec: string, extra?: Ex) => {
    await app.open(`/runs/${runId}`);
    await u.tapTab(/^交付与验收/);
    await u.see('尚未验收', true);
    const d = await u.openDlg(btn, `${btn}本次成果`, true, 15_000);
    await d.getByRole('radio', { name: star }).tap();
    if (extra) await extra(d);
    await snap(shot);
    await d.getByRole('button', { name: btn, exact: true }).tap();
    const find = () => fx('listFeedback', runId).then((rs) => rs.find((r) => r.decision === dec) ?? null);
    const row = await poll(`${btn}记录`, find);
    await expect(d).toHaveCount(0);
    return row;
  };
  const m1 = `${FEEDBACK_BAD_MARKER} ${OUTPUT_WRITE_MARKER} 反馈缺陷 ${s}`;
  const r1 = await sendWait(`/chat?agent=${agentId}`, m1, 'run1');
  type Out = { runId: string; path: string; sha256: string; size: number };
  const findOut = async () => {
    const r = await api.raw('GET', `/api/conversations/${r1.conversation_id}/outputs`);
    if (r.status !== 200) return null;
    const xs = (JSON.parse(r.text) as { items: Out[] }).items;
    return xs.find((x) => x.runId === r1.id && x.path === 'feedback-report.md') ?? null;
  };
  const out1 = await poll('初版成果已发布', findOut, 60_000);
  expect(/^[a-f0-9]{64}$/.test(out1.sha256) && out1.size > 0).toBe(true);
  const ans1 = (await fx('runMessages', r1.id)).map((m) => m.text ?? '').join('\n');
  expect(ans1.includes('初版结果：39') && !ans1.includes('42')).toBe(true);
  const fillRej: Ex = async (d) => {
    await d.getByLabel('评论').fill('请修正');
    await d.getByLabel(/退回原因/).fill('结果数字不正确');
  };
  const rej = await review(r1.id, '退回', '2 星', 'deliverable-feedback-reject-dialog', 'rejected', fillRej);
  const rejShot = async (shot: string) => {
    await u.visAll([u.txt('验收记录', true), u.txt('已退回', true).first()]);
    await B.saveShot(app, shots, shot);
  };
  const baseFb = { output_path: 'feedback-report.md', created_by: bizId };
  const rMeta = { rating: 2, reason: '结果数字不正确', comment: '请修正', output_sha256: out1.sha256 };
  expect(rej).toMatchObject({ ...baseFb, ...rMeta });
  await rejShot('deliverable-feedback-rejected');
  const r2Url = `/chat?agent=${agentId}&conversation=${r1.conversation_id}`;
  const r2 = await sendWait(r2Url, `${FEEDBACK_GOOD_MARKER} ${OUTPUT_WRITE_MARKER} 已修正 ${s}`, 'run2', r1.id);
  const msgs2 = await fx('runMessages', r2.id);
  expect(msgs2.map((m) => m.text ?? '').join('\n')).toContain('修正结果：42');
  const acc = await review(r2.id, '采纳', '5 星', 'deliverable-feedback-accept-dialog', 'accepted');
  expect(acc).toMatchObject({ ...baseFb, rating: 5 });
  const r1Rows = await fx('listFeedback', r1.id);
  const rejRows = r1Rows.filter((r) => r.decision === 'rejected');
  expect(rejRows.length === 1 && r1Rows.some((r) => r.id === rej.id)).toBe(true);
  await app.open(`/runs/${r1.id}`);
  await u.tapTab(/^交付与验收/);
  await u.vis(u.btn('转为评测用例'));
  const evDlg = await u.openDlg('转为评测用例', '新建评估用例', undefined, 15_000);
  const createBtn = evDlg.getByRole('button', { name: '创建', exact: true });
  await createBtn.tap();
  await u.visAll(
    [
      evDlg.getByText('不能为空，请填写后再保存', { exact: true }),
      evDlg.getByText('请确认已人工核对期望答案。', { exact: true }),
    ],
    15_000,
  );
  expect(await fx('evalCaseForFeedback', rej.id)).toBeNull();
  await evDlg.getByLabel(/^期望答案/).fill('42');
  await evDlg.getByLabel(/我已人工核对期望答案/).tap();
  await snap('deliverable-feedback-eval-dialog');
  await createBtn.tap();
  const evCase = await poll('评估用例创建', () => fx('evalCaseForFeedback', rej.id));
  const okEv = evCase.expectation === '42' && !evCase.expectation.includes('39');
  expect(okEv && evCase.prompt.includes(FEEDBACK_BAD_MARKER)).toBe(true);
  expect((await fx('listFeedback', r1.id)).find((r) => r.id === rej.id)?.eval_case_id).toBe(evCase.id);
  await expect(evDlg).toHaveCount(0);
  expect((await api.raw('POST', '/api/eval/runs', { agentId })).status).toBe(202);
  const evRun = await poll('评估运行终态', () => fx('latestEvalRun', agentId).then((r) => done(r)), 240_000);
  expect(evRun).toMatchObject({ status: 'succeeded', total: 1, passed: 1 });
  const results = await fx('evalResults', evRun.id);
  expect(results.length === 1 && results[0]?.passed === true && results[0]?.output.includes('42')).toBe(true);
  const [origin, fbPath] = [(await browser.evaluate(() => location.origin)) as string, `/api/runs/${r1.id}/feedback`];
  const anon = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"decision":"accepted"}' };
  expect((await fetch(`${origin}${fbPath}`, anon)).status).toBe(401);
  const foreignMsg = msgs2.at(-1)?.id;
  if (!foreignMsg) throw new Error('run2 缺少 assistant 消息');
  const badReqs = [
    [fbPath, { decision: 'rejected', rating: 2 }],
    [fbPath, { decision: 'accepted', messageId: foreignMsg }],
    [fbPath, { decision: 'accepted', outputPath: 'missing-report.md' }],
    ['/api/eval/cases/from-run', { runId: r1.id, expectation: ans1, confirmed: true }],
  ] as const;
  for (const [p, b] of badReqs) await api.bad('POST', p, 400, 'INVALID_INPUT', b);
  const fb2 = await api.post<{ id: string }>(
    fbPath,
    { decision: 'rejected', rating: 2, reason: '并发转用例校验' },
    201,
  );
  const conv = { runId: r1.id, expectation: '42', confirmed: true, feedbackId: fb2.id };
  const [c1, c2] = await Promise.all([0, 1].map(() => api.raw('POST', '/api/eval/cases/from-run', conv)));
  expect([c1!.status, c2!.status].sort((a, b) => a - b)).toEqual([201, 409]);
  expect(await fx('evalCaseForFeedback', fb2.id)).not.toBeNull();
  expect(await fx('countEvalCases', agentId)).toBe(2);
  await browser.setViewport({ width: 1200, height: 900 });
  await app.open(`/runs/${r1.id}`);
  await u.tapTab(/^交付与验收/);
  await rejShot('deliverable-feedback-rejected-1200');
});
