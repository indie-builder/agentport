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
import { isoDates, omitIso, pickIso, toIso } from '../../lib/iso.js';
import { getScheduleQueue } from '../../queue/schedule.js';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';

const os = routerFor(opsContract);
const ops = repo.ops;
const SCH_NF = '定时任务不存在';
const SCH_AG_NF = '智能体不存在，无法创建定时任务';
const SCH_RUN_NF = '运行记录不存在';
const SCH_DUP = '任务已触发或已停用，请刷新后重试';
const AG_NF = '智能体不存在';
const RET_KS = ['runDays', 'messageDays', 'agentVersions', 'updatedAt', 'updatedBy'] as const;
const R_CFL: Record<string, string> = {
  agent_disabled: '智能体已停用，无法重试',
  budget_exceeded: '智能体本月预算已用尽，无法重试',
  duplicate: SCH_DUP,
};
type SchLike = Awaited<ReturnType<typeof ops.createSchedule>> & { agentName?: string | null };
const toSch = (r: SchLike, nextDueAt: string | null = null) => {
  const description = S.describeScheduleCron(r.cron);
  const ex = { agentName: r.agentName ?? null, description, nextDueAt };
  return omitIso(r, ['createdBy', 'executeAsBusinessId'], ex);
};
const schQ = (c: Ctx) => getScheduleQueue(c.config.REDIS_URL, c.config.NODE_ENV);
const nextOf = async (q: Pick<Queue<S.ScheduleTriggerJob>, 'getJobScheduler'>, id: string) => {
  const e = await q.getJobScheduler(id);
  return e?.next === undefined ? null : new Date(e.next).toISOString();
};
const aud = (c: Ctx, action: string, target: string, input?: unknown, err?: true) => {
  const a1 = { actor: actorOf(c), action, target, ...(input !== undefined && { input }) };
  const status = err ? ('error' as const) : ('ok' as const);
  return repo.audit.writeAudit(c.db, c.log, { ...a1, status, requestId: c.requestId });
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
type SchSync = { id: string; enabled: boolean; cron: string; timezone: string };
const syncRow = (c: Ctx, r: SchSync, upsert: boolean, rmOff: boolean) =>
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
    const [ap, fl] = await Promise.all([
      ops.listPendingApprovals(c.db),
      ops.listRecentFailedRuns(c.db, 20),
    ]);
    const approvals = ap.map((a) =>
      isoDates(a, { kind: 'approval' as const, createdAt: toIso(a.createdAt) ?? '' }),
    );
    const failedRuns = fl.map((f) => isoDates(f, { kind: 'failed_run' as const }));
    return { approvals, failedRuns, total: approvals.length + failedRuns.length };
  }),
  retention: os.retention.handler(async ({ context: c }) => {
    const r = await ops.getRetentionSettings(c.db);
    return r ? pickIso(r, RET_KS) : { ...S.RETENTION_DEFAULTS, updatedAt: null, updatedBy: null };
  }),
  updateRetention: os.updateRetention.handler(async ({ input: { body: b }, context: c }) => {
    const r = await ops.upsertRetentionSettings(c.db, b, requireUser(c).businessId);
    await aud(c, 'ops.retention.updated', 'retention', b);
    return pickIso(r, RET_KS);
  }),
  schedules: {
    list: os.schedules.list.handler(async ({ input: { query: q }, context: c }) => {
      const access = accessFilter(c, 'schedules.read');
      const o = { access, limit: q.limit, ...cursorOption(q.cursor) };
      const page = requireCursorPage(await ops.listSchedules(c.db, o));
      const sq = schQ(c);
      const mapR = async (r: (typeof page.items)[number]) => toSch(r, await nextOf(sq, r.id));
      return { items: await Promise.all(page.items.map(mapR)), nextCursor: page.nextCursor };
    }),
    create: os.schedules.create.handler(async ({ input: { body: b }, context: c }) => {
      chkCron(b.cron, b.timezone);
      const ag = schema.agents;
      const cols = { id: ag.id, name: ag.name };
      const [a] = await c.db.select(cols).from(ag).where(eq(ag.id, b.agentId)).limit(1);
      if (!a) notFound('agent', SCH_AG_NF);
      await authAg(c, a.id, SCH_AG_NF, true);
      const uid = requireUser(c).businessId;
      const r = await ops.createSchedule(c.db, { ...b, createdBy: uid, executeAsBusinessId: uid });
      await aud(c, 'schedule.created', r.id, { agentId: r.agentId, cron: r.cron });
      const due = r.enabled ? await syncRow(c, r, true, false) : null;
      return toSch({ ...r, agentName: a.name }, due);
    }),
    update: os.schedules.update.handler(async ({ input: { params: p, body: b }, context: c }) => {
      const cur = await reqSch(c, p.id, true);
      chkCron(b.cron ?? cur.cron, b.timezone ?? cur.timezone);
      const { name, timezone, missedPolicy, cron, prompt, enabled } = b;
      const patch = {
        ...(name !== undefined && { name }),
        ...(timezone !== undefined && { timezone }),
        ...(missedPolicy !== undefined && { missedPolicy }),
        ...(cron !== undefined && { cron }),
        ...(prompt !== undefined && { prompt }),
        ...(enabled !== undefined && { enabled }),
      };
      const r =
        (await ops.updateSchedule(c.db, p.id, patch, b.expectedUpdatedAt)) ??
        fail('CONFLICT_STALE', '该定时任务已被修改，请刷新后重试');
      await aud(c, 'schedule.updated', r.id, Object.keys(b));
      const chg = !cur.enabled || cur.cron !== r.cron || cur.timezone !== r.timezone;
      return toSch(r, await syncRow(c, r, chg, true));
    }),
    runs: os.schedules.runs.handler(async ({ input: i, context: c }) => {
      const s = await reqSch(c, i.params.id, false);
      return (await ops.listScheduleRuns(c.db, s.id, i.query.limit)).map((r) => isoDates(r));
    }),
    retry: os.schedules.retry.handler(async ({ input: { params: p }, context: c }) => {
      const s = await reqSch(c, p.id, true);
      const prev = (await ops.getScheduleRun(c.db, s.id, p.runId)) ?? fail('NOT_FOUND', SCH_RUN_NF);
      if (prev.status !== 'failed' && prev.status !== 'timeout')
        fail('CONFLICT', '仅失败或超时的运行可以重试');
      if (!s.enabled) fail('CONFLICT', '定时任务已停用，无法重试');
      if (await ops.scheduleRetryExists(c.db, prev.id)) fail('CONFLICT', SCH_DUP);
      const { db, log, requestId } = c;
      const payload = ([text]: [string, ...string[]]) => ({
        data: text,
        binding: { scheduleId: s.id, previousRunId: prev.id, prompt: text },
      });
      const [actor, origin, sourceKind] = [actorOf(c), 'schedule' as const, 'run_prompt' as const];
      const p1 = { db, log, requestId, actor, agentId: s.agentId, origin, sourceKind };
      const p2 = { anthropicBaseUrl: c.config.ANTHROPIC_BASE_URL, sourceId: `schedule:${s.id}` };
      const texts: [string, ...string[]] = [s.prompt];
      const pol = await enforceContentPolicy({ ...p1, ...p2, texts, payload });
      const [runId, conversationId] = [newId('run'), newId('conversation')];
      const ap = pol.approvalId !== null ? { consumePolicyApprovalId: pol.approvalId } : {};
      const c1 = { scheduleId: s.id, previousRunId: prev.id, runId, conversationId };
      const c2 = { messageId: newId('message'), prompt: pol.payload, ...ap };
      const claimed = await ops.claimScheduleRetry(db, { ...c1, ...c2 });
      if (typeof claimed === 'string' && R_CFL[claimed]) fail('CONFLICT', R_CFL[claimed]);
      const meta = { runId, previousRunId: prev.id };
      const onRolledBack = async () => {
        const body = `定时任务「${s.name}」重试入队失败，请稍后重试`;
        const n1 = { businessId: s.createdBy, scheduleId: s.id, runId, title: '定时任务重试失败' };
        const onE = (err: unknown) =>
          log.warn({ err, scheduleId: s.id, runId }, 'schedule notification failed');
        await repo.notifications.createScheduleFailedNotification(db, { ...n1, body }).catch(onE);
        await aud(c, 'schedule.retry_failed', s.id, meta, true);
      };
      const onEnqueueError = (err: unknown) =>
        log.warn({ err, runId, scheduleId: s.id }, 'schedule retry enqueue failed');
      const enq = { runId, agentId: s.agentId, conversationId, prompt: pol.payload };
      const errM = '重试入队失败，请稍后重试';
      await enqueueRunOrRollback(c, enq, { errorMessage: errM, onEnqueueError, onRolledBack });
      await aud(c, 'schedule.retried', s.id, meta);
      return isoDates((await ops.getScheduleRun(db, s.id, runId)) ?? fail('NOT_FOUND', SCH_RUN_NF));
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
    const errorRate = agg.runCount > 0 ? agg.failed / agg.runCount : 0;
    const [latencyP50, latencyP99] = [rnd(agg.latencyP50), rnd(agg.latencyP99)];
    const ex = { agentId: p.id, errorRate, latencyP50, latencyP99, daily };
    return omitIso(agg, ['latencyP50', 'latencyP99'], ex);
  }),
});
