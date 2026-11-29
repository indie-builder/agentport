import { type createDb, newId, repo, schema } from '@agentport/db';
import {
  type AgentRunJob,
  RUN_QUEUE_MAX_WAITING,
  RUNS_QUEUE,
  type RunErrorKind,
  runEnqueueOptions,
  SCHEDULE_TRIGGERS_QUEUE,
  type ScheduleTriggerJob,
  scheduleTriggerArgs,
  scheduleTriggerJobSchema,
} from '@agentport/shared';
import { createBunRedisClient, getNextMillis, Queue, Worker } from 'bullmq';
import { RedisClient } from 'bun';
import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { checkRunPromptPolicy } from '../content-policy.js';
import { startIntervalTicker, startSingleFlight } from '../queue-runtime.js';
import { checkUserAgentAccess } from '../runs/run-access.js';

const ENQUEUE_ATTEMPTS = 3;
const TRIGGER_MISSED_GRACE_MS = 60_000;
type Db = ReturnType<typeof createDb>['db'];

interface RunsQueueLike {
  getWaitingCount: () => Promise<number>;
  add: (name: 'run', data: AgentRunJob, opts: { jobId: string }) => Promise<unknown>;
}

export interface ScheduleTriggerJobLike {
  data: ScheduleTriggerJob;
  /** Job Scheduler 每轮写入的计划触发时刻；job.timestamp 是创建时刻，不能当触发时刻。 */
  opts: { prevMillis?: number };
  updateData: (data: ScheduleTriggerJob) => Promise<void>;
}

const audit = (
  db: Db,
  logger: Logger,
  action: string,
  target: string,
  status: 'ok' | 'error',
  input?: unknown,
) =>
  repo.audit.writeAudit(db, logger, {
    actor: 'worker',
    actorKind: 'service',
    action,
    target,
    status,
    input,
  });

const failScheduleRun = async (
  db: Db,
  runId: string,
  error: string,
  errorKind: Extract<RunErrorKind, 'agent' | 'infra'>,
) =>
  (await repo.runs.failUnstartedRun(db, runId, {
    error,
    errorKind,
    includeNeverStarted: errorKind === 'agent',
  })) !== undefined;

async function enqueueRun(
  db: Db,
  logger: Logger,
  queue: RunsQueueLike,
  job: { runId: string; agentId: string; conversationId: string; prompt: string },
  schedule: repo.ops.ScheduleRow,
): Promise<boolean> {
  for (let attempt = 1; attempt <= ENQUEUE_ATTEMPTS; attempt += 1) {
    try {
      await queue.add('run', job, runEnqueueOptions(job.runId));
      return true;
    } catch (err) {
      logger.warn({ err, runId: job.runId, attempt }, 'schedule enqueue failed');
    }
  }
  if (await failScheduleRun(db, job.runId, '定时任务入队失败', 'infra')) {
    await repo.notifications
      .createScheduleFailedNotification(db, {
        businessId: schedule.createdBy,
        scheduleId: schedule.id,
        runId: job.runId,
        title: '定时任务触发失败',
        body: `定时任务「${schedule.name}」未能启动运行，请打开定时任务查看`,
      })
      .catch((err: unknown) => {
        logger.warn(
          { err, scheduleId: schedule.id, runId: job.runId },
          'schedule notification failed',
        );
      });
  }
  return false;
}

export async function processScheduleTrigger(
  input: { db: Db; logger: Logger; runsQueue: RunsQueueLike },
  job: ScheduleTriggerJobLike,
): Promise<'fired' | 'skipped' | 'duplicate' | 'failed'> {
  const skip = async (reason: string, extra?: Record<string, unknown>) => {
    await audit(input.db, input.logger, 'schedule.skipped', job.data.scheduleId ?? '', 'ok', {
      reason,
      ...extra,
    });
    return 'skipped' as const;
  };
  const parsed = scheduleTriggerJobSchema.safeParse(job.data);
  if (!parsed.success) {
    input.logger.warn({ data: job.data }, 'skip schedule trigger: invalid payload');
    return 'skipped';
  }
  const data = parsed.data;
  const triggerAt = data.triggerAt ?? job.opts.prevMillis;
  if (triggerAt === undefined) {
    input.logger.warn({ data }, 'skip schedule trigger: missing planned time');
    return 'skipped';
  }
  const schedule = await repo.ops.getSchedule(input.db, data.scheduleId);
  if (!schedule?.enabled) return skip(schedule ? 'disabled' : 'missing');
  const agent = await repo.agents.getAgent(input.db, schedule.agentId);
  if (!agent?.enabled) return skip('agent_disabled', { agentId: schedule.agentId });
  const denial = await checkUserAgentAccess(input.db, {
    businessId: schedule.executeAsBusinessId,
    agentId: schedule.agentId,
    permissions: ['agents.use', 'schedules.manage'],
  });
  if (denial !== null)
    return skip(denial.reason, {
      agentId: schedule.agentId,
      businessId: schedule.executeAsBusinessId,
    });

  const existing = data.runId === undefined ? null : await repo.chat.getRun(input.db, data.runId);
  const retryingFailed = repo.runPredicates.isNeverStartedFailure(existing);
  if (existing !== null && existing.status !== 'queued' && !retryingFailed) return 'duplicate';

  const missed = Date.now() - triggerAt > TRIGGER_MISSED_GRACE_MS;
  if (existing === null) {
    if (schedule.lastRunAt !== null && triggerAt < schedule.lastRunAt.getTime()) return 'duplicate';
    if (schedule.missedPolicy === 'skip' && missed) return skip('missed');
    const waiting = await input.runsQueue.getWaitingCount();
    if (waiting > RUN_QUEUE_MAX_WAITING) return skip('backlog', { waiting });
  }

  let originalPrompt = schedule.prompt;
  if (existing !== null) {
    const message = await repo.chat.getLastUserMessage(input.db, existing.conversationId);
    const storedPrompt =
      message?.runId === existing.id ? repo.chat.messageText(message.content) : null;
    if (storedPrompt === null) {
      await failScheduleRun(input.db, existing.id, '定时任务运行正文不存在', 'agent');
      return skip('missing_run_prompt', { runId: existing.id });
    }
    originalPrompt = storedPrompt;
  }
  const prompt = await checkRunPromptPolicy(input.db, {
    agentId: schedule.agentId,
    prompt: originalPrompt,
    sourceId: `schedule:${schedule.id}`,
    subject: { kind: 'agent', id: schedule.agentId },
  });
  if (prompt === null) {
    if (existing !== null)
      await failScheduleRun(input.db, existing.id, '定时任务正文命中安全策略', 'agent');
    return skip('content_policy', { agentId: schedule.agentId });
  }

  if (existing !== null) {
    if (retryingFailed || prompt !== originalPrompt) {
      const ready = await input.db.transaction(async (tx) => {
        if (retryingFailed) {
          const requeued = await tx
            .update(schema.agentRuns)
            .set({ status: 'queued', endedAt: null, error: null, errorKind: null })
            .where(
              and(
                eq(schema.agentRuns.id, existing.id),
                repo.runPredicates.neverStartedFailureFilter(),
              ),
            )
            .returning({ id: schema.agentRuns.id });
          if (requeued.length !== 1) return false;
        }
        return prompt !== originalPrompt
          ? repo.chat.updateRunUserMessageText(tx, existing.id, prompt)
          : true;
      });
      if (!ready) return 'duplicate';
    }
    const enqueued = await enqueueRun(
      input.db,
      input.logger,
      input.runsQueue,
      {
        runId: existing.id,
        agentId: existing.agentId,
        conversationId: existing.conversationId,
        prompt,
      },
      schedule,
    );
    return enqueued ? 'fired' : 'failed';
  }

  const runId = data.runId ?? newId('run');
  const conversationId = data.conversationId ?? newId('conversation');
  const messageId = data.messageId ?? newId('message');
  await job.updateData({ ...data, runId, conversationId, messageId });
  const claim = await repo.ops.claimScheduleTrigger(input.db, {
    scheduleId: data.scheduleId,
    runId,
    conversationId,
    messageId,
    prompt,
    triggerAt,
    ...(data.triggerAt !== undefined || missed ? { recordedAt: Date.now() } : {}),
  });
  if (claim === 'duplicate') return 'duplicate';
  if (claim === 'agent_disabled' || claim === 'budget_exceeded')
    return skip(claim, { agentId: schedule.agentId });

  const enqueued = await enqueueRun(
    input.db,
    input.logger,
    input.runsQueue,
    { runId, agentId: schedule.agentId, conversationId, prompt },
    schedule,
  );
  if (!enqueued) return 'failed';
  await audit(input.db, input.logger, 'schedule.fired', data.scheduleId, 'ok', {
    runId,
    agentId: schedule.agentId,
  });
  input.logger.info({ scheduleId: data.scheduleId, runId }, 'schedule fired');
  return 'fired';
}

export function startScheduleScheduler(input: {
  db: Db;
  logger: Logger;
  redisUrl: string;
  reconcileMs: number;
  prefix?: string;
}): { sync: () => Promise<void>; close: () => Promise<void> } {
  const connection = createBunRedisClient(new RedisClient(input.redisUrl));
  const queueOptions = {
    connection,
    ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
  };
  const queue = new Queue<ScheduleTriggerJob>(SCHEDULE_TRIGGERS_QUEUE, queueOptions);
  const runsQueue = new Queue<AgentRunJob>(RUNS_QUEUE, queueOptions);
  const worker = new Worker<ScheduleTriggerJob>(
    SCHEDULE_TRIGGERS_QUEUE,
    (job) => processScheduleTrigger({ db: input.db, logger: input.logger, runsQueue }, job),
    { ...queueOptions, concurrency: 1 },
  );
  worker.on('failed', (job, err) =>
    input.logger.error({ jobId: job?.id, err }, 'schedule trigger failed'),
  );
  queue.on('error', (err) => input.logger.error({ err }, 'schedule queue error'));

  const syncTask = startSingleFlight(() =>
    (async () => {
      const rows = await repo.ops.listSchedulesForSync(input.db);
      const desired = new Map(rows.filter((r) => r.enabled).map((r) => [r.id, r]));
      const existing = new Map((await queue.getJobSchedulers()).map((e) => [e.key, e]));
      for (const [id, row] of desired) {
        const args = scheduleTriggerArgs(id, row.cron, row.timezone);
        const entry = existing.get(id);
        if (entry?.pattern !== row.cron || entry.tz !== row.timezone)
          await queue.upsertJobScheduler(...args);
        if (row.missedPolicy !== 'run_once') continue;
        try {
          const anchor = row.lastRunAt ?? row.createdAt;
          const next = getNextMillis(anchor.getTime(), { pattern: row.cron, tz: row.timezone });
          if (next !== undefined && next <= Date.now()) {
            await queue.add(
              args[2].name,
              { scheduleId: id, triggerAt: next },
              { ...args[2].opts, jobId: `catch-up:${id}:${anchor.getTime()}` },
            );
          }
        } catch (err) {
          input.logger.warn({ err, scheduleId: id }, 'schedule catch-up failed');
        }
      }
      for (const id of existing.keys()) {
        if (!desired.has(id)) await queue.removeJobScheduler(id);
      }
    })().catch((err: unknown) => {
      input.logger.error({ err }, 'schedule reconcile failed');
    }),
  );
  const stopTicker = startIntervalTicker(syncTask.run, input.reconcileMs);
  return {
    sync: syncTask.run,
    close: async () => {
      await stopTicker();
      await syncTask.idle();
      await worker.close();
      await runsQueue.close();
      await queue.close();
      await connection.quit();
    },
  };
}
