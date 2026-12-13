import { opsContract } from '@agentport/contract/ops';
import { fail, notFound } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';

import { accessFilter, authorizeObject, requireUser } from '../../http/access.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { INVALID_CRON_MESSAGE, isSchedulableCron } from '../../lib/cron.js';
import { getScheduleQueue } from '../../queue/schedule.js';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';

const [os, ops] = [routerFor(opsContract), repo.ops];
const [SCH_NF, SCH_AG_NF, SCH_RUN_NF, SCH_DUP, AG_NF] = [
  '定时任务不存在',
  '智能体不存在，无法创建定时任务',
  '运行记录不存在',
  '任务已触发或已停用，请刷新后重试',
  '智能体不存在',
];
const R_CFL: Record<string, string> = {
  agent_disabled: '智能体已停用，无法重试',
  budget_exceeded: '智能体本月预算已用尽，无法重试',
  duplicate: SCH_DUP,
};
type SchLike = Awaited<ReturnType<typeof ops.createSchedule>> & { agentName?: string | null };
const toSch = (r: SchLike, nextDueAt: Date | null = null) => ({
  ...r,
  agentName: r.agentName ?? null,
  description: S.describeScheduleCron(r.cron),
  nextDueAt,
});
const schQ = (c: Ctx) => getScheduleQueue(c.config.REDIS_URL, c.config.NODE_ENV);
const nextOf = async (q: Pick<Queue<S.ScheduleTriggerJob>, 'getJobScheduler'>, id: string) => {
  const e = await q.getJobScheduler(id);
  return e?.next === undefined ? null : new Date(e.next);
};
const aud = (c: Ctx, action: string, target: string, input?: unknown, err?: true) => {
  const a1 = { actor: actorOf(c), action, target, ...(input !== undefined && { input }) };
  return repo.audit.writeAudit(c.db, c.log, { ...a1, status: err ? 'error' : 'ok', requestId: c.requestId });
};
async function syncSch<T>(c: Ctx, id: string, fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (err) {
    c.log.warn({ err, scheduleId: id }, 'schedule sync failed');
    await aud(c, 'schedule.sync_failed', id, undefined, true);
    return undefined;
  }
}
const syncRow = (
  c: Ctx,
  r: { id: string; enabled: boolean; cron: string; timezone: string },
  upsert: boolean,
  rmOff: boolean,
) =>
  syncSch(c, r.id, async () => {
    const q = schQ(c);
    if (!r.enabled) {
      if (rmOff) await q.removeJobScheduler(r.id);
      return null;
    }
    if (upsert) await q.upsertJobScheduler(...S.scheduleTriggerArgs(r.id, r.cron, r.timezone));
    return nextOf(q, r.id);
  }).then((v) => v ?? null);
const chkCron = (cron: string, tz: string) => {
  if (!isSchedulableCron(cron, tz)) fail('INVALID_INPUT', INVALID_CRON_MESSAGE, { path: '/cron' });
};
const authAg = async (c: Ctx, agentId: string, msg: string, manage: boolean) => {
  await authorizeObject(c, 'schedules.read', { agentId }, msg);
  if (manage) await authorizeObject(c, 'schedules.manage', { agentId }, msg);
};
async function reqSch(c: Ctx, id: string, manage: boolean) {
  const s = (await ops.getSchedule(c.db, id)) ?? fail('NOT_FOUND', SCH_NF);
  await authAg(c, s.agentId, SCH_NF, manage);
  return s;
}

export const opsRouter = os.router({
  attention: os.attention.handler(async ({ context: c }) => {
    const [ap, fl] = await Promise.all([ops.listPendingApprovals(c.db), ops.listRecentFailedRuns(c.db, 20)]);
    const approvals = ap.map((a) => ({ ...a, kind: 'approval' as const, createdAt: a.createdAt ?? '' }));
    const failedRuns = fl.map((f) => ({ ...f, kind: 'failed_run' as const }));
    return { approvals, failedRuns, total: approvals.length + failedRuns.length };
  }),
  retention: os.retention.handler(
    async ({ context: c }) =>
      (await ops.getRetentionSettings(c.db)) ?? { ...S.RETENTION_DEFAULTS, updatedAt: null, updatedBy: null },
  ),
  updateRetention: os.updateRetention.handler(async ({ input: { body: b }, context: c }) => {
    const r = await ops.upsertRetentionSettings(c.db, b, requireUser(c).businessId);
    await aud(c, 'ops.retention.updated', 'retention', b);
    return r;
  }),
  schedules: {
    list: os.schedules.list.handler(async ({ input: { query: q }, context: c }) => {
      const o = { access: accessFilter(c, 'schedules.read'), limit: q.limit, ...cursorOption(q.cursor) };
      const page = requireCursorPage(await ops.listSchedules(c.db, o));
      const sq = schQ(c);
      const mapR = async (r: (typeof page.items)[number]) => toSch(r, await nextOf(sq, r.id));
      return { items: await Promise.all(page.items.map(mapR)), nextCursor: page.nextCursor };
    }),
    create: os.schedules.create.handler(async ({ input: { body: b }, context: c }) => {
      chkCron(b.cron, b.timezone);
      const ag = schema.agents;
      const [a] = await c.db.select({ id: ag.id, name: ag.name }).from(ag).where(eq(ag.id, b.agentId)).limit(1);
      if (!a) notFound('agent', SCH_AG_NF);
      await authAg(c, a.id, SCH_AG_NF, true);
      const uid = requireUser(c).businessId;
      const r = await ops.createSchedule(c.db, { ...b, createdBy: uid, executeAsBusinessId: uid });
      await aud(c, 'schedule.created', r.id, { agentId: r.agentId, cron: r.cron });
      return toSch({ ...r, agentName: a.name }, r.enabled ? await syncRow(c, r, true, false) : null);
    }),
    update: os.schedules.update.handler(async ({ input: { params: p, body: b }, context: c }) => {
      const cur = await reqSch(c, p.id, true);
      chkCron(b.cron ?? cur.cron, b.timezone ?? cur.timezone);
      const { expectedUpdatedAt, ...fields } = b;
      const patch = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      const stale = '该定时任务已被修改，请刷新后重试';
      const r = (await ops.updateSchedule(c.db, p.id, patch, expectedUpdatedAt)) ?? fail('CONFLICT_STALE', stale);
      await aud(c, 'schedule.updated', r.id, Object.keys(b));
      const chg = !cur.enabled || cur.cron !== r.cron || cur.timezone !== r.timezone;
      return toSch(r, await syncRow(c, r, chg, true));
    }),
    runs: os.schedules.runs.handler(async ({ input: i, context: c }) =>
      ops.listScheduleRuns(c.db, (await reqSch(c, i.params.id, false)).id, i.query.limit),
    ),
    retry: os.schedules.retry.handler(async ({ input: { params: p }, context: c }) => {
      const s = await reqSch(c, p.id, true);
      const prev = (await ops.getScheduleRun(c.db, s.id, p.runId)) ?? fail('NOT_FOUND', SCH_RUN_NF);
      if (prev.status !== 'failed' && prev.status !== 'timeout') fail('CONFLICT', '仅失败或超时的运行可以重试');
      if (!s.enabled) fail('CONFLICT', '定时任务已停用，无法重试');
      if (await ops.scheduleRetryExists(c.db, prev.id)) fail('CONFLICT', SCH_DUP);
      const { db, log, requestId } = c;
      const payload = ([text]: [string, ...string[]]) => ({
        data: text,
        binding: { scheduleId: s.id, previousRunId: prev.id, prompt: text },
      });
      const p1 = { db, log, requestId, actor: actorOf(c), agentId: s.agentId, origin: 'schedule' as const };
      const p2 = { sourceKind: 'run_prompt' as const, anthropicBaseUrl: c.config.ANTHROPIC_BASE_URL };
      const pol = await enforceContentPolicy({
        ...p1,
        ...p2,
        sourceId: `schedule:${s.id}`,
        texts: [s.prompt],
        payload,
      });
      const [runId, conversationId] = [newId('run'), newId('conversation')];
      const c1 = { scheduleId: s.id, previousRunId: prev.id, runId, conversationId, messageId: newId('message') };
      const ap = pol.approvalId !== null ? { consumePolicyApprovalId: pol.approvalId } : {};
      const claimed = await ops.claimScheduleRetry(db, { ...c1, prompt: pol.payload, ...ap });
      if (typeof claimed === 'string' && R_CFL[claimed]) fail('CONFLICT', R_CFL[claimed]);
      const meta = { runId, previousRunId: prev.id };
      const onRolledBack = async () => {
        const n1 = { businessId: s.executeAsBusinessId, scheduleId: s.id, runId, title: '定时任务重试失败' };
        const onE = (err: unknown) => log.warn({ err, scheduleId: s.id, runId }, 'schedule notification failed');
        const body = `定时任务「${s.name}」重试入队失败，请稍后重试`;
        await repo.notifications.createScheduleFailedNotification(db, { ...n1, body }).catch(onE);
        await aud(c, 'schedule.retry_failed', s.id, meta, true);
      };
      const enq = { runId, agentId: s.agentId, conversationId, prompt: pol.payload };
      const onEnqueueError = (err: unknown) =>
        log.warn({ err, runId, scheduleId: s.id }, 'schedule retry enqueue failed');
      await enqueueRunOrRollback(c, enq, { errorMessage: '重试入队失败，请稍后重试', onEnqueueError, onRolledBack });
      await aud(c, 'schedule.retried', s.id, meta);
      return (await ops.getScheduleRun(db, s.id, runId)) ?? fail('NOT_FOUND', SCH_RUN_NF);
    }),
    runNow: os.schedules.runNow.handler(async ({ input: { params: p }, context: c }) => {
      const s = await reqSch(c, p.id, true);
      if (!s.enabled) fail('CONFLICT', '定时任务已停用，无法立即执行');
      const { db, log, requestId } = c;
      const payload = ([text]: [string, ...string[]]) => ({
        data: text,
        binding: { scheduleId: s.id, mode: 'run_now', prompt: text },
      });
      const p1 = { db, log, requestId, actor: actorOf(c), agentId: s.agentId, origin: 'schedule' as const };
      const p2 = { sourceKind: 'run_prompt' as const, anthropicBaseUrl: c.config.ANTHROPIC_BASE_URL };
      const pol = await enforceContentPolicy({
        ...p1,
        ...p2,
        sourceId: `schedule:${s.id}`,
        texts: [s.prompt],
        payload,
      });
      const [runId, conversationId] = [newId('run'), newId('conversation')];
      const now = Date.now();
      const triggerAt = Math.max(now, (s.lastRunAt?.getTime() ?? 0) + 1);
      const claimed = await ops.claimScheduleTrigger(db, {
        scheduleId: s.id,
        runId,
        conversationId,
        messageId: newId('message'),
        prompt: pol.payload,
        triggerAt,
        recordedAt: now,
      });
      if (claimed === 'agent_disabled') fail('AGENT_DISABLED', '关联专家已停用或已归档，无法立即执行');
      if (claimed === 'budget_exceeded') fail('BUDGET_EXCEEDED', '智能体本月预算已用尽，无法立即执行');
      if (claimed === 'duplicate') fail('CONFLICT', SCH_DUP);
      if (pol.approvalId !== null) {
        const approvalId = pol.approvalId;
        await db.transaction(async (tx) => {
          if ((await repo.security.consumePolicyApproval(tx, approvalId)) === null) {
            fail('CONTENT_APPROVAL_REQUIRED', '内容审批已失效，请重新发起');
          }
          await repo.security.linkPolicyApprovalToRun(tx, approvalId, runId);
        });
      }
      const meta = { runId, conversationId, agentId: s.agentId, manual: true };
      const onRolledBack = async () => {
        const n1 = { businessId: s.executeAsBusinessId, scheduleId: s.id, runId, title: '定时任务立即执行失败' };
        const onE = (err: unknown) => log.warn({ err, scheduleId: s.id, runId }, 'schedule notification failed');
        const body = `定时任务「${s.name}」立即执行入队失败，请稍后重试`;
        await repo.notifications.createScheduleFailedNotification(db, { ...n1, body }).catch(onE);
        await aud(c, 'schedule.run_now_failed', s.id, meta, true);
      };
      const enq = { runId, agentId: s.agentId, conversationId, prompt: pol.payload };
      const onEnqueueError = (err: unknown) =>
        log.warn({ err, runId, scheduleId: s.id }, 'schedule run_now enqueue failed');
      await enqueueRunOrRollback(c, enq, {
        errorMessage: '立即执行入队失败，请稍后重试',
        onEnqueueError,
        onRolledBack,
      });
      await aud(c, 'schedule.triggered_manually', s.id, meta);
      return { runId, conversationId };
    }),
    remove: os.schedules.remove.handler(async ({ input: i, context: c }) => {
      await reqSch(c, i.params.id, true);
      if (!(await ops.deleteSchedule(c.db, i.params.id))) fail('NOT_FOUND', SCH_NF);
      await aud(c, 'schedule.deleted', i.params.id);
      await syncSch(c, i.params.id, () => schQ(c).removeJobScheduler(i.params.id));
    }),
  },
  agentStats: os.agentStats.handler(async ({ input: { params: p, query: q }, context: c }) => {
    const ag = schema.agents;
    const [a] = await c.db.select({ id: ag.id }).from(ag).where(eq(ag.id, p.id)).limit(1);
    if (!a) fail('NOT_FOUND', AG_NF);
    await authorizeObject(c, 'agents.read', { agentId: a.id }, AG_NF);
    const { agg, daily } = await ops.agentStats(c.db, p.id, S.utcWindowStart(q.days));
    const rnd = (v: unknown) => (v === null ? null : Math.round(Number(v)));
    const [latencyP50, latencyP99] = [rnd(agg.latencyP50), rnd(agg.latencyP99)];
    return {
      ...agg,
      agentId: p.id,
      errorRate: agg.runCount > 0 ? agg.failed / agg.runCount : 0,
      latencyP50,
      latencyP99,
      daily,
    };
  }),
});
