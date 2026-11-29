import { fail, notFound } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import {
  describeScheduleCron,
  type ScheduleTriggerJob,
  scheduleTriggerArgs,
} from '@agentport/shared';
import type { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import { accessFilter, authorizeObject, requireUser } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { serializeDates } from '../../http/route-helpers.js';
import { INVALID_CRON_MESSAGE, isSchedulableCron } from '../../lib/cron.js';
import { getScheduleQueue } from '../../queue/schedule.js';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';

const opsRepo = repo.ops;

const SCHEDULE_NOT_FOUND = '定时任务不存在';
const SCHEDULE_AGENT_MISSING = '智能体不存在，无法创建定时任务';
const SCHEDULE_RUN_NOT_FOUND = '运行记录不存在';
const SCHEDULE_RETRY_DUPLICATE = '任务已触发或已停用，请刷新后重试';

type ScheduleLike = Awaited<ReturnType<typeof opsRepo.createSchedule>> & {
  agentName?: string | null;
};

function toSchedule(row: ScheduleLike, nextDueAt: string | null = null) {
  return serializeDates({
    ...row,
    agentName: row.agentName ?? null,
    description: describeScheduleCron(row.cron),
    nextDueAt,
  });
}

async function schedulerNextRun(
  queueLike: Pick<Queue<ScheduleTriggerJob>, 'getJobScheduler'>,
  scheduleId: string,
): Promise<string | null> {
  const entry = await queueLike.getJobScheduler(scheduleId);
  return entry?.next === undefined ? null : new Date(entry.next).toISOString();
}

function assertSchedulableCron(cron: string, timezone: string): void {
  if (!isSchedulableCron(cron, timezone)) {
    fail('INVALID_INPUT', INVALID_CRON_MESSAGE, { path: '/cron' });
  }
}

async function reportScheduleSyncFailure(
  context: RequestContext,
  scheduleId: string,
  err: unknown,
): Promise<void> {
  context.log.warn({ err, scheduleId }, 'schedule sync failed');
  await repo.audit.writeAudit(context.db, context.log, {
    actor: actorOf(context),
    action: 'schedule.sync_failed',
    target: scheduleId,
    status: 'error',
    requestId: context.requestId,
  });
}

async function authorizeScheduleAgent(
  context: RequestContext,
  agentId: string,
  manage: boolean,
  message: string,
): Promise<void> {
  await authorizeObject(context, 'schedules.read', { agentId }, message);
  if (manage) await authorizeObject(context, 'schedules.manage', { agentId }, message);
}

async function requireSchedule(context: RequestContext, id: string, manage: boolean) {
  const schedule = await opsRepo.getSchedule(context.db, id);
  if (!schedule) fail('NOT_FOUND', SCHEDULE_NOT_FOUND);
  await authorizeScheduleAgent(context, schedule.agentId, manage, SCHEDULE_NOT_FOUND);
  return schedule;
}

export async function listSchedules(
  context: RequestContext,
  query: { cursor?: string | undefined; limit: number },
) {
  const page = requireCursorPage(
    await opsRepo.listSchedules(context.db, {
      access: accessFilter(context, 'schedules.read'),
      ...cursorOption(query.cursor),
      limit: query.limit,
    }),
  );
  const queue = getScheduleQueue(context.config.REDIS_URL, context.config.NODE_ENV);
  return {
    items: await Promise.all(
      page.items.map(async (row) => toSchedule(row, await schedulerNextRun(queue, row.id))),
    ),
    nextCursor: page.nextCursor,
  };
}

export async function createSchedule(
  context: RequestContext,
  body: Omit<repo.ops.ScheduleWrite, 'createdBy' | 'executeAsBusinessId'>,
) {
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
  await repo.audit.writeAudit(context.db, context.log, {
    actor: actorOf(context),
    action: 'schedule.created',
    target: row.id,
    input: { agentId: row.agentId, cron: row.cron },
    status: 'ok',
    requestId: context.requestId,
  });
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
}

export async function updateSchedule(
  context: RequestContext,
  id: string,
  body: {
    name?: string | undefined;
    timezone?: string | undefined;
    missedPolicy?: repo.ops.ScheduleRow['missedPolicy'] | undefined;
    cron?: string | undefined;
    prompt?: string | undefined;
    enabled?: boolean | undefined;
    expectedUpdatedAt?: string | undefined;
  },
) {
  const existing = await requireSchedule(context, id, true);
  assertSchedulableCron(body.cron ?? existing.cron, body.timezone ?? existing.timezone);
  const patch = {
    ...(body.name === undefined ? {} : { name: body.name }),
    ...(body.timezone === undefined ? {} : { timezone: body.timezone }),
    ...(body.missedPolicy === undefined ? {} : { missedPolicy: body.missedPolicy }),
    ...(body.cron === undefined ? {} : { cron: body.cron }),
    ...(body.prompt === undefined ? {} : { prompt: body.prompt }),
    ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
  };
  const row = await opsRepo.updateSchedule(context.db, id, patch, body.expectedUpdatedAt);
  if (!row) fail('CONFLICT_STALE', '该定时任务已被修改，请刷新后重试');
  await repo.audit.writeAudit(context.db, context.log, {
    actor: actorOf(context),
    action: 'schedule.updated',
    target: row.id,
    input: Object.keys(body),
    status: 'ok',
    requestId: context.requestId,
  });
  const queue = getScheduleQueue(context.config.REDIS_URL, context.config.NODE_ENV);
  let nextDueAt: string | null = null;
  try {
    if (!row.enabled) {
      await queue.removeJobScheduler(row.id);
    } else {
      if (!existing.enabled || existing.cron !== row.cron || existing.timezone !== row.timezone) {
        await queue.upsertJobScheduler(...scheduleTriggerArgs(row.id, row.cron, row.timezone));
      }
      nextDueAt = await schedulerNextRun(queue, row.id);
    }
  } catch (err) {
    await reportScheduleSyncFailure(context, row.id, err);
  }
  return toSchedule(row, nextDueAt);
}

export async function listScheduleRuns(context: RequestContext, id: string, limit: number) {
  const schedule = await requireSchedule(context, id, false);
  return (await opsRepo.listScheduleRuns(context.db, schedule.id, limit)).map(serializeDates);
}

export async function retryScheduleRun(
  context: RequestContext,
  scheduleId: string,
  previousRunId: string,
) {
  const schedule = await requireSchedule(context, scheduleId, true);
  const previous = await opsRepo.getScheduleRun(context.db, schedule.id, previousRunId);
  if (!previous) fail('NOT_FOUND', SCHEDULE_RUN_NOT_FOUND);
  if (previous.status !== 'failed' && previous.status !== 'timeout') {
    fail('CONFLICT', '仅失败或超时的运行可以重试');
  }
  if (!schedule.enabled) fail('CONFLICT', '定时任务已停用，无法重试');
  if (await opsRepo.scheduleRetryExists(context.db, previous.id)) {
    fail('CONFLICT', SCHEDULE_RETRY_DUPLICATE);
  }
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
  const runId = newId('run');
  const conversationId = newId('conversation');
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
      onEnqueueError: (err) => {
        context.log.warn({ err, runId, scheduleId: schedule.id }, 'schedule retry enqueue failed');
      },
      onRolledBack: async () => {
        await repo.notifications
          .createScheduleFailedNotification(context.db, {
            businessId: schedule.createdBy,
            scheduleId: schedule.id,
            runId,
            title: '定时任务重试失败',
            body: `定时任务「${schedule.name}」重试入队失败，请稍后重试`,
          })
          .catch((notifyErr: unknown) => {
            context.log.warn(
              { err: notifyErr, scheduleId: schedule.id, runId },
              'schedule notification failed',
            );
          });
        await repo.audit.writeAudit(context.db, context.log, {
          actor: actorOf(context),
          action: 'schedule.retry_failed',
          target: schedule.id,
          input: { runId, previousRunId: previous.id },
          status: 'error',
          requestId: context.requestId,
        });
      },
    },
  );
  await repo.audit.writeAudit(context.db, context.log, {
    actor: actorOf(context),
    action: 'schedule.retried',
    target: schedule.id,
    input: { runId, previousRunId: previous.id },
    status: 'ok',
    requestId: context.requestId,
  });
  const run = await opsRepo.getScheduleRun(context.db, schedule.id, runId);
  if (!run) fail('NOT_FOUND', SCHEDULE_RUN_NOT_FOUND);
  return serializeDates(run);
}

export async function removeSchedule(context: RequestContext, id: string): Promise<void> {
  await requireSchedule(context, id, true);
  const removed = await opsRepo.deleteSchedule(context.db, id);
  if (!removed) fail('NOT_FOUND', SCHEDULE_NOT_FOUND);
  await repo.audit.writeAudit(context.db, context.log, {
    actor: actorOf(context),
    action: 'schedule.deleted',
    target: id,
    status: 'ok',
    requestId: context.requestId,
  });
  try {
    await getScheduleQueue(context.config.REDIS_URL, context.config.NODE_ENV).removeJobScheduler(
      id,
    );
  } catch (err) {
    await reportScheduleSyncFailure(context, id, err);
  }
}
