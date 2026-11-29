import { opsContract } from '@agentport/contract/ops';
import { fail, notFound } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import {
  describeScheduleCron,
  RETENTION_DEFAULTS,
  type ScheduleTriggerJob,
  scheduleTriggerArgs,
  utcWindowStart,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import type { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import {
  accessFilter,
  auditOk,
  authorizeObject,
  domainAudit,
  requireUser,
} from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { serializeDates } from '../../http/route-helpers.js';
import { INVALID_CRON_MESSAGE, isSchedulableCron } from '../../lib/cron.js';
import { toIso } from '../../lib/iso.js';
import { getScheduleQueue } from '../../queue/schedule.js';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';

const os = implement(opsContract).$context<RequestContext>();
const opsRepo = repo.ops;
const auditSchedule = domainAudit('schedule');
const AGENT_NOT_FOUND = '智能体不存在';
const SCHEDULE_NOT_FOUND = '定时任务不存在';
const SCHEDULE_AGENT_MISSING = '智能体不存在，无法创建定时任务';
const SCHEDULE_RUN_NOT_FOUND = '运行记录不存在';
const SCHEDULE_RETRY_DUPLICATE = '任务已触发或已停用，请刷新后重试';

type ScheduleLike = Awaited<ReturnType<typeof opsRepo.createSchedule>> & {
  agentName?: string | null;
};

const toSchedule = (row: ScheduleLike, nextDueAt: string | null = null) =>
  serializeDates({
    ...row,
    agentName: row.agentName ?? null,
    description: describeScheduleCron(row.cron),
    nextDueAt,
  });

async function schedulerNextRun(
  queueLike: Pick<Queue<ScheduleTriggerJob>, 'getJobScheduler'>,
  scheduleId: string,
) {
  const entry = await queueLike.getJobScheduler(scheduleId);
  return entry?.next === undefined ? null : new Date(entry.next).toISOString();
}

function assertSchedulableCron(cron: string, timezone: string) {
  if (!isSchedulableCron(cron, timezone))
    fail('INVALID_INPUT', INVALID_CRON_MESSAGE, { path: '/cron' });
}

async function reportScheduleSyncFailure(
  context: RequestContext,
  scheduleId: string,
  err: unknown,
) {
  context.log.warn({ err, scheduleId }, 'schedule sync failed');
  await auditSchedule(context, 'sync_failed', scheduleId);
}

async function authorizeScheduleAgent(
  context: RequestContext,
  agentId: string,
  manage: boolean,
  message: string,
) {
  await authorizeObject(context, 'schedules.read', { agentId }, message);
  if (manage) await authorizeObject(context, 'schedules.manage', { agentId }, message);
}

async function requireSchedule(context: RequestContext, id: string, manage: boolean) {
  const schedule = await opsRepo.getSchedule(context.db, id);
  if (!schedule) fail('NOT_FOUND', SCHEDULE_NOT_FOUND);
  await authorizeScheduleAgent(context, schedule.agentId, manage, SCHEDULE_NOT_FOUND);
  return schedule;
}

export const opsRouter = os.router({
  attention: os.attention.handler(async ({ context }) => {
    const [approvals, failed] = await Promise.all([
      opsRepo.listPendingApprovals(context.db),
      opsRepo.listRecentFailedRuns(context.db, 20),
    ]);
    const approvalItems = approvals.map((a) => ({
      ...serializeDates(a),
      kind: 'approval' as const,
      createdAt: toIso(a.createdAt) ?? '',
    }));
    const failedItems = failed.map((f) => ({ ...serializeDates(f), kind: 'failed_run' as const }));
    return {
      approvals: approvalItems,
      failedRuns: failedItems,
      total: approvalItems.length + failedItems.length,
    };
  }),
  retention: os.retention.handler(async ({ context }) => {
    const row = await opsRepo.getRetentionSettings(context.db);
    return row ? serializeDates(row) : { ...RETENTION_DEFAULTS, updatedAt: null, updatedBy: null };
  }),
  updateRetention: os.updateRetention.handler(async ({ input, context }) => {
    const row = await opsRepo.upsertRetentionSettings(
      context.db,
      input.body,
      requireUser(context).businessId,
    );
    await auditOk(context, 'ops.retention.updated', 'retention', input.body);
    return serializeDates(row);
  }),
  schedules: {
    list: os.schedules.list.handler(async ({ input, context }) => {
      const page = requireCursorPage(
        await opsRepo.listSchedules(context.db, {
          access: accessFilter(context, 'schedules.read'),
          ...cursorOption(input.query.cursor),
          limit: input.query.limit,
        }),
      );
      const queue = getScheduleQueue(context.config.REDIS_URL, context.config.NODE_ENV);
      return {
        items: await Promise.all(
          page.items.map(async (row) => toSchedule(row, await schedulerNextRun(queue, row.id))),
        ),
        nextCursor: page.nextCursor,
      };
    }),
    create: os.schedules.create.handler(async ({ input: { body }, context }) => {
      assertSchedulableCron(body.cron, body.timezone);
      const [agent] = await context.db
        .select({ id: schema.agents.id, name: schema.agents.name })
        .from(schema.agents)
        .where(eq(schema.agents.id, body.agentId))
        .limit(1);
      if (!agent) notFound('agent', SCHEDULE_AGENT_MISSING);
      await authorizeScheduleAgent(context, agent.id, true, SCHEDULE_AGENT_MISSING);
      const businessId = requireUser(context).businessId;
      const row = await opsRepo.createSchedule(context.db, {
        ...body,
        createdBy: businessId,
        executeAsBusinessId: businessId,
      });
      await auditSchedule(context, 'created', row.id, { agentId: row.agentId, cron: row.cron });
      let nextDueAt: string | null = null;
      if (row.enabled) {
        const queue = getScheduleQueue(context.config.REDIS_URL, context.config.NODE_ENV);
        try {
          await queue.upsertJobScheduler(...scheduleTriggerArgs(row.id, row.cron, row.timezone));
          nextDueAt = await schedulerNextRun(queue, row.id);
        } catch (err) {
          await reportScheduleSyncFailure(context, row.id, err);
        }
      }
      return toSchedule({ ...row, agentName: agent.name }, nextDueAt);
    }),
    update: os.schedules.update.handler(async ({ input: { params, body }, context }) => {
      const existing = await requireSchedule(context, params.id, true);
      assertSchedulableCron(body.cron ?? existing.cron, body.timezone ?? existing.timezone);
      const row = await opsRepo.updateSchedule(
        context.db,
        params.id,
        {
          ...(body.name === undefined ? {} : { name: body.name }),
          ...(body.timezone === undefined ? {} : { timezone: body.timezone }),
          ...(body.missedPolicy === undefined ? {} : { missedPolicy: body.missedPolicy }),
          ...(body.cron === undefined ? {} : { cron: body.cron }),
          ...(body.prompt === undefined ? {} : { prompt: body.prompt }),
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
        },
        body.expectedUpdatedAt,
      );
      if (!row) fail('CONFLICT_STALE', '该定时任务已被修改，请刷新后重试');
      await auditSchedule(context, 'updated', row.id, Object.keys(body));
      const queue = getScheduleQueue(context.config.REDIS_URL, context.config.NODE_ENV);
      let nextDueAt: string | null = null;
      try {
        if (!row.enabled) await queue.removeJobScheduler(row.id);
        else {
          if (
            !existing.enabled ||
            existing.cron !== row.cron ||
            existing.timezone !== row.timezone
          ) {
            await queue.upsertJobScheduler(...scheduleTriggerArgs(row.id, row.cron, row.timezone));
          }
          nextDueAt = await schedulerNextRun(queue, row.id);
        }
      } catch (err) {
        await reportScheduleSyncFailure(context, row.id, err);
      }
      return toSchedule(row, nextDueAt);
    }),
    runs: os.schedules.runs.handler(async ({ input, context }) => {
      const schedule = await requireSchedule(context, input.params.id, false);
      return (await opsRepo.listScheduleRuns(context.db, schedule.id, input.query.limit)).map(
        serializeDates,
      );
    }),
    retry: os.schedules.retry.handler(async ({ input, context }) => {
      const { id: scheduleId, runId: previousRunId } = input.params;
      const schedule = await requireSchedule(context, scheduleId, true);
      const previous = await opsRepo.getScheduleRun(context.db, schedule.id, previousRunId);
      if (!previous) fail('NOT_FOUND', SCHEDULE_RUN_NOT_FOUND);
      if (previous.status !== 'failed' && previous.status !== 'timeout')
        fail('CONFLICT', '仅失败或超时的运行可以重试');
      if (!schedule.enabled) fail('CONFLICT', '定时任务已停用，无法重试');
      if (await opsRepo.scheduleRetryExists(context.db, previous.id))
        fail('CONFLICT', SCHEDULE_RETRY_DUPLICATE);
      const policyDecision = await enforceContentPolicy({
        db: context.db,
        log: context.log,
        requestId: context.requestId,
        actor: actorOf(context),
        anthropicBaseUrl: context.config.ANTHROPIC_BASE_URL,
        agentId: schedule.agentId,
        origin: 'schedule',
        sourceKind: 'run_prompt',
        sourceId: `schedule:${schedule.id}`,
        texts: [schedule.prompt],
        payload: ([text]) => ({
          data: text,
          binding: { scheduleId: schedule.id, previousRunId: previous.id, prompt: text },
        }),
      });
      const [runId, conversationId] = [newId('run'), newId('conversation')];
      const claimed = await opsRepo.claimScheduleRetry(context.db, {
        scheduleId: schedule.id,
        previousRunId: previous.id,
        runId,
        conversationId,
        messageId: newId('message'),
        prompt: policyDecision.payload,
        ...(policyDecision.approvalId === null
          ? {}
          : { consumePolicyApprovalId: policyDecision.approvalId }),
      });
      if (claimed === 'agent_disabled') fail('CONFLICT', '智能体已停用，无法重试');
      if (claimed === 'budget_exceeded') fail('CONFLICT', '智能体本月预算已用尽，无法重试');
      if (claimed === 'duplicate') fail('CONFLICT', SCHEDULE_RETRY_DUPLICATE);
      await enqueueRunOrRollback(
        context,
        { runId, agentId: schedule.agentId, conversationId, prompt: policyDecision.payload },
        {
          errorMessage: '重试入队失败，请稍后重试',
          onEnqueueError: (err) =>
            context.log.warn(
              { err, runId, scheduleId: schedule.id },
              'schedule retry enqueue failed',
            ),
          onRolledBack: async () => {
            await repo.notifications
              .createScheduleFailedNotification(context.db, {
                businessId: schedule.createdBy,
                scheduleId: schedule.id,
                runId,
                title: '定时任务重试失败',
                body: `定时任务「${schedule.name}」重试入队失败，请稍后重试`,
              })
              .catch((notifyErr: unknown) =>
                context.log.warn(
                  { err: notifyErr, scheduleId: schedule.id, runId },
                  'schedule notification failed',
                ),
              );
            await auditOk(
              context,
              'schedule.retry_failed',
              schedule.id,
              { runId, previousRunId: previous.id },
              { status: 'error' },
            );
          },
        },
      );
      await auditSchedule(context, 'retried', schedule.id, { runId, previousRunId: previous.id });
      const run = await opsRepo.getScheduleRun(context.db, schedule.id, runId);
      if (!run) fail('NOT_FOUND', SCHEDULE_RUN_NOT_FOUND);
      return serializeDates(run);
    }),
    remove: os.schedules.remove.handler(async ({ input, context }) => {
      const id = input.params.id;
      await requireSchedule(context, id, true);
      if (!(await opsRepo.deleteSchedule(context.db, id))) fail('NOT_FOUND', SCHEDULE_NOT_FOUND);
      await auditSchedule(context, 'deleted', id);
      try {
        await getScheduleQueue(
          context.config.REDIS_URL,
          context.config.NODE_ENV,
        ).removeJobScheduler(id);
      } catch (err) {
        await reportScheduleSyncFailure(context, id, err);
      }
      return undefined;
    }),
  },
  agentStats: os.agentStats.handler(async ({ input, context }) => {
    const [agent] = await context.db
      .select({ id: schema.agents.id })
      .from(schema.agents)
      .where(eq(schema.agents.id, input.params.id))
      .limit(1);
    if (!agent) fail('NOT_FOUND', AGENT_NOT_FOUND);
    await authorizeObject(context, 'agents.read', { agentId: agent.id }, AGENT_NOT_FOUND);
    const { agg, daily } = await opsRepo.agentStats(
      context.db,
      input.params.id,
      utcWindowStart(input.query.days),
    );
    return {
      agentId: input.params.id,
      runCount: agg.runCount,
      running: agg.running,
      failed: agg.failed,
      succeeded: agg.succeeded,
      totalCost: agg.totalCost,
      totalTokens: agg.totalTokens,
      errorRate: agg.runCount > 0 ? agg.failed / agg.runCount : 0,
      latencyP50: agg.latencyP50 === null ? null : Math.round(Number(agg.latencyP50)),
      latencyP99: agg.latencyP99 === null ? null : Math.round(Number(agg.latencyP99)),
      lastRunStartTime: toIso(agg.lastRunStartTime),
      daily: daily.map((d) => ({ day: d.day, runs: d.runs, cost: d.cost })),
    };
  }),
});
