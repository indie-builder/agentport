import { logEvent } from '@agentport/core/logger';
import { type Database, newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { getNextMillis, Queue, Worker } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';

import { checkRunPromptPolicy } from '../content-policy.js';
import { startIntervalTicker } from '../interval-ticker.js';
import { openQueue } from '../queue-worker.js';
import { checkUserAgentAccess } from '../runs/run-access.js';
import { startSingleFlight } from './single-flight.js';

const ENQUEUE_ATTEMPTS = 3;
const MISSED_GRACE_MS = 60_000;

interface RunQueueJobLike {
  getState: () => Promise<string>;
  remove: () => Promise<void>;
}

interface RunsQueueLike {
  getWaitingCount: () => Promise<number>;
  getJob: (jobId: string) => Promise<RunQueueJobLike | undefined>;
  add: (name: 'run', data: S.AgentRunJob, opts: { jobId: string }) => Promise<unknown>;
}

export interface ScheduleTriggerJobLike {
  data: S.ScheduleTriggerJob;
  opts: { prevMillis?: number };
  updateData: (data: S.ScheduleTriggerJob) => Promise<void>;
}

const audit = (db: Database, logger: Logger, action: string, target: string, input?: unknown) =>
  repo.audit.writeAudit(db, logger, {
    actor: 'worker',
    actorKind: 'service',
    action,
    target,
    status: 'ok',
    input,
  });

const failRun = async (
  db: Database,
  runId: string,
  error: string,
  errorKind: Extract<S.RunErrorKind, 'agent' | 'infra'>,
) =>
  (await repo.runs.failUnstartedRun(db, runId, {
    error,
    errorKind,
    includeNeverStarted: errorKind === 'agent',
  })) !== undefined;

async function peekRunJob(queue: RunsQueueLike, runId: string) {
  const j = await queue.getJob(runId);
  return j === undefined ? null : { j, st: await j.getState() };
}

async function isPermanentlyDoneInDb(db: Database, runId: string): Promise<boolean> {
  const row = await repo.chat.getRun(db, runId);
  return !row || (row.status !== 'queued' && row.status !== 'running' && !repo.runs.isNeverStartedFailure(row));
}

async function enqueueRun(
  db: Database,
  logger: Logger,
  queue: RunsQueueLike,
  job: { runId: string; agentId: string; conversationId: string; prompt: string },
  sched: repo.ops.ScheduleRow,
) {
  for (let attempt = 1; attempt <= ENQUEUE_ATTEMPTS; attempt += 1) {
    try {
      const existing = await peekRunJob(queue, job.runId);
      if (existing) {
        if (S.isActiveJobState(existing.st)) return true;
        if (existing.st === 'completed' || existing.st === 'failed') {
          if (existing.st === 'completed' && (await isPermanentlyDoneInDb(db, job.runId))) return true;
          await existing.j.remove();
        }
      }
      for (let verifyTry = 0; verifyTry < 2; verifyTry += 1) {
        await queue.add('run', job, S.runEnqueueOptions(job.runId));
        const after = await peekRunJob(queue, job.runId);
        if (after && S.isActiveJobState(after.st)) return true;
        if (after && (after.st === 'completed' || after.st === 'failed')) {
          if (after.st === 'completed' && (await isPermanentlyDoneInDb(db, job.runId))) return true;
          if (verifyTry === 0) {
            await after.j.remove().catch(() => undefined);
            continue;
          }
        }
        throw new Error(`schedule run job ${job.runId} not active after enqueue (state=${after?.st ?? 'missing'})`);
      }
    } catch (err) {
      logger.warn({ err, runId: job.runId, attempt }, 'schedule enqueue failed');
    }
  }
  const cur = await peekRunJob(queue, job.runId).catch(() => undefined);
  if (cur === undefined) return false;
  if (cur !== null && S.isActiveJobState(cur.st)) return true;
  if (cur?.st === 'completed') return await isPermanentlyDoneInDb(db, job.runId).catch(() => false);
  if (await failRun(db, job.runId, '定时任务入队失败', 'infra')) {
    const afterMark = await peekRunJob(queue, job.runId).catch(() => undefined);
    if (afterMark === undefined || afterMark?.st === 'completed' || (afterMark && S.isActiveJobState(afterMark.st))) {
      await repo.chat
        .requeueInfraFailedRun(db, job.runId)
        .catch((err: unknown) => logger.warn({ err, runId: job.runId }, 'schedule enqueue rollback revert failed'));
      return Boolean(afterMark && S.isActiveJobState(afterMark.st));
    }
    await repo.notifications
      .createScheduleFailedNotification(db, {
        businessId: sched.executeAsBusinessId,
        scheduleId: sched.id,
        runId: job.runId,
        title: '定时任务触发失败',
        body: `定时任务「${sched.name}」未能启动运行，请打开定时任务查看`,
      })
      .catch((err: unknown) =>
        logger.warn({ err, scheduleId: sched.id, runId: job.runId }, 'schedule notification failed'),
      );
  }
  return false;
}

export async function processScheduleTrigger(
  { db, logger, runsQueue }: { db: Database; logger: Logger; runsQueue: RunsQueueLike },
  job: ScheduleTriggerJobLike,
): Promise<'fired' | 'skipped' | 'duplicate' | 'failed'> {
  const parsed = S.scheduleTriggerJobSchema.safeParse(job.data);
  if (!parsed.success) {
    logger.warn({ data: job.data }, 'skip schedule trigger: invalid payload');
    return 'skipped';
  }
  const data = parsed.data;
  const triggerAt = data.triggerAt ?? job.opts.prevMillis;
  if (triggerAt === undefined) {
    logger.warn({ data }, 'skip schedule trigger: missing planned time');
    return 'skipped';
  }
  const skip = async (target: string, reason: Record<string, unknown>) => {
    await audit(db, logger, 'schedule.skipped', target, reason);
    return 'skipped' as const;
  };

  const sched = await repo.ops.getSchedule(db, data.scheduleId);
  if (!sched?.enabled) return skip(data.scheduleId, { reason: sched ? 'disabled' : 'missing' });
  const agent = await repo.agents.getAgent(db, sched.agentId);
  if (!agent?.enabled) return skip(data.scheduleId, { reason: 'agent_disabled', agentId: sched.agentId });
  const denial = await checkUserAgentAccess(db, {
    businessId: sched.executeAsBusinessId,
    agentId: sched.agentId,
    permissions: ['agents.use', 'schedules.manage'],
  });
  if (denial)
    return skip(data.scheduleId, {
      reason: denial.reason,
      agentId: sched.agentId,
      businessId: sched.executeAsBusinessId,
    });

  const existing = data.runId === undefined ? null : await repo.chat.getRun(db, data.runId);
  const retryingFailed = repo.runs.isNeverStartedFailure(existing);
  if (existing !== null && existing.status !== 'queued' && !retryingFailed) return 'duplicate';

  const missed = Date.now() - triggerAt > MISSED_GRACE_MS;
  if (!existing) {
    if (sched.lastRunAt !== null && triggerAt < sched.lastRunAt.getTime()) return 'duplicate';
    if (sched.missedPolicy === 'skip' && missed) return skip(data.scheduleId, { reason: 'missed' });
    const waiting = await runsQueue.getWaitingCount();
    if (waiting > S.RUN_QUEUE_MAX_WAITING) return skip(data.scheduleId, { reason: 'backlog', waiting });
  }

  let origPrompt = sched.prompt;
  if (existing) {
    const msg = await repo.chat.getLastUserMessage(db, existing.conversationId);
    const stored = msg?.runId === existing.id ? repo.chat.messageText(msg.content) : null;
    if (stored === null) {
      await failRun(db, existing.id, '定时任务运行正文不存在', 'agent');
      return skip(sched.id, { reason: 'missing_run_prompt', runId: existing.id });
    }
    origPrompt = stored;
  }
  const prompt = await checkRunPromptPolicy(db, {
    agentId: sched.agentId,
    prompt: origPrompt,
    sourceId: `schedule:${sched.id}`,
    subject: { kind: 'agent', id: sched.agentId },
  });
  if (prompt === null) {
    if (existing) await failRun(db, existing.id, '定时任务正文命中安全策略', 'agent');
    return skip(sched.id, { reason: 'content_policy', agentId: sched.agentId });
  }

  if (existing) {
    if (retryingFailed || prompt !== origPrompt) {
      const ready = await db.transaction(async (tx) => {
        if (retryingFailed) {
          const AR = schema.agentRuns;
          const requeued = await tx
            .update(AR)
            .set({ status: 'queued', endedAt: null, error: null, errorKind: null })
            .where(and(eq(AR.id, existing.id), repo.runs.neverStartedFailureFilter()))
            .returning({ id: AR.id });
          if (requeued.length !== 1) return false;
        }
        return prompt !== origPrompt ? repo.chat.updateRunUserMessageText(tx, existing.id, prompt) : true;
      });
      if (!ready) return 'duplicate';
    }
    const ok = await enqueueRun(
      db,
      logger,
      runsQueue,
      {
        runId: existing.id,
        agentId: existing.agentId,
        conversationId: existing.conversationId,
        prompt,
      },
      sched,
    );
    return ok ? 'fired' : 'failed';
  }

  const [runId, conversationId, messageId] = [
    data.runId ?? newId('run'),
    data.conversationId ?? newId('conversation'),
    data.messageId ?? newId('message'),
  ];
  await job.updateData({ ...data, runId, conversationId, messageId });
  const claim = await repo.ops.claimScheduleTrigger(db, {
    scheduleId: data.scheduleId,
    runId,
    conversationId,
    messageId,
    prompt,
    triggerAt,
    ...(data.triggerAt !== undefined || missed ? { recordedAt: Date.now() } : {}),
  });
  if (claim === 'duplicate') return 'duplicate';
  if (claim === 'agent_disabled' || claim === 'budget_exceeded') {
    return skip(data.scheduleId, { reason: claim, agentId: sched.agentId });
  }

  if (!(await enqueueRun(db, logger, runsQueue, { runId, agentId: sched.agentId, conversationId, prompt }, sched))) {
    return 'failed';
  }
  await audit(db, logger, 'schedule.fired', data.scheduleId, { runId, agentId: sched.agentId });
  logger.info({ scheduleId: data.scheduleId, runId }, 'schedule fired');
  return 'fired';
}

export function startScheduleScheduler(input: {
  db: Database;
  logger: Logger;
  redisUrl: string;
  reconcileMs: number;
  prefix?: string;
}) {
  const qh = openQueue<S.ScheduleTriggerJob>(input.redisUrl, S.SCHEDULE_TRIGGERS_QUEUE, {
    ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
    onError: (err) => logEvent(input.logger, 'queue error', { queue: S.SCHEDULE_TRIGGERS_QUEUE }, 'error', { err }),
  });
  const opts = {
    connection: qh.connection,
    ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
  };
  const runsQueue = new Queue<S.AgentRunJob>(S.RUNS_QUEUE, opts);
  runsQueue.on('error', (err) => logEvent(input.logger, 'queue error', { queue: S.RUNS_QUEUE }, 'error', { err }));
  const worker = new Worker<S.ScheduleTriggerJob>(
    S.SCHEDULE_TRIGGERS_QUEUE,
    (job) => processScheduleTrigger({ db: input.db, logger: input.logger, runsQueue }, job),
    { ...opts, concurrency: 1, autorun: false },
  );
  worker.on('error', (err) =>
    logEvent(input.logger, 'queue error', { queue: S.SCHEDULE_TRIGGERS_QUEUE }, 'error', { err }),
  );
  worker.on('failed', (job, err) => input.logger.error({ jobId: job?.id, err }, 'schedule trigger failed'));

  let closed = false;
  const ready = Promise.all([qh.queue.waitUntilReady(), runsQueue.waitUntilReady(), worker.waitUntilReady()]).then(
    () => undefined,
  );
  void ready.then(
    () => {
      if (!closed) {
        worker
          .run()
          .catch((err: unknown) =>
            logEvent(input.logger, 'queue error', { queue: S.SCHEDULE_TRIGGERS_QUEUE }, 'error', { err }),
          );
      }
    },
    (err: unknown) => logEvent(input.logger, 'queue error', { queue: S.SCHEDULE_TRIGGERS_QUEUE }, 'error', { err }),
  );

  const syncTask = startSingleFlight(() =>
    (async () => {
      await ready;
      const rows = await repo.ops.listSchedulesForSync(input.db);
      const desired = new Map(rows.filter((r) => r.enabled).map((r) => [r.id, r]));
      const existing = new Map((await qh.queue.getJobSchedulers()).map((e) => [e.key, e]));
      for (const [id, row] of desired) {
        const args = S.scheduleTriggerArgs(id, row.cron, row.timezone);
        const entry = existing.get(id);
        if (entry?.pattern !== row.cron || entry.tz !== row.timezone) await qh.queue.upsertJobScheduler(...args);
        if (row.missedPolicy !== 'run_once') continue;
        try {
          const anchor = row.lastRunAt ?? row.createdAt;
          const next = getNextMillis(anchor.getTime(), { pattern: row.cron, tz: row.timezone });
          if (next !== undefined && next <= Date.now()) {
            const jobId = `catch-up:${id}:${anchor.getTime()}`;
            await qh.queue.add(args[2].name, { scheduleId: id, triggerAt: next }, { ...args[2].opts, jobId });
          }
        } catch (err) {
          input.logger.warn({ err, scheduleId: id }, 'schedule catch-up failed');
        }
      }
      for (const id of existing.keys()) if (!desired.has(id)) await qh.queue.removeJobScheduler(id);
    })().catch((err: unknown) => input.logger.error({ err }, 'schedule reconcile failed')),
  );
  const stopTicker = startIntervalTicker(syncTask.run, input.reconcileMs);

  return {
    sync: syncTask.run,
    waitUntilReady: () => ready,
    close: async () => {
      closed = true;
      await stopTicker();
      await syncTask.idle();
      await worker.close().catch(() => undefined);
      await runsQueue.close().catch(() => undefined);
      await qh.close();
    },
  };
}
