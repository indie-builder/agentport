import { logEvent, type Logger } from '@agentport/core/logger';
import { type Database, newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { getNextMillis, type Job, type Queue } from 'bullmq';
import { and, eq } from 'drizzle-orm';

import { checkRunPromptPolicy } from '../content-policy.js';
import { startIntervalTicker } from '../interval-ticker.js';
import { openQueue, startRedisWorker } from '../queue-worker.js';
import { checkUserAgentAccess } from '../runs/run-access.js';
import { startSingleFlight } from './single-flight.js';

const [ENQUEUE_ATTEMPTS, MISSED_GRACE_MS] = [3, 60_000];
const audit = (db: Database, log: Logger, action: string, target: string, input?: unknown) =>
  repo.audit.writeAudit(db, log, { actor: 'worker', actorKind: 'service', action, target, status: 'ok', input });
const failRun = async (
  db: Database,
  runId: string,
  error: string,
  errorKind: Extract<S.RunErrorKind, 'agent' | 'infra'>,
) =>
  (await repo.runs.failUnstartedRun(db, runId, { error, errorKind, includeNeverStarted: errorKind === 'agent' })) !==
  undefined;

async function peekRunJob(q: Pick<Queue<S.AgentRunJob>, 'getJob'>, runId: string) {
  const j = await q.getJob(runId);
  return j === undefined ? null : { j, st: await j.getState() };
}

async function isDoneInDb(db: Database, runId: string): Promise<boolean> {
  const r = await repo.chat.getRun(db, runId);
  return !r || (r.status !== 'queued' && r.status !== 'running' && !repo.runs.isNeverStartedFailure(r));
}

export async function enqueueRun(
  db: Database,
  log: Logger,
  q: Pick<Queue<S.AgentRunJob>, 'getJob' | 'add'>,
  job: { runId: string; agentId: string; conversationId: string; prompt: string },
  sched: Pick<repo.ops.ScheduleRow, 'id' | 'name' | 'executeAsBusinessId'>,
  notifyOnFailure = true,
): Promise<void> {
  const check = async (cur: Awaited<ReturnType<typeof peekRunJob>>, quietRm: boolean) => {
    if (!cur) return 'add' as const;
    if (S.isActiveJobState(cur.st)) return 'active' as const;
    if (cur.st === 'completed' || cur.st === 'failed') {
      if (cur.st === 'completed' && (await isDoneInDb(db, job.runId))) return 'active' as const;
      await (quietRm ? cur.j.remove().catch(() => undefined) : cur.j.remove());
      return 'removed' as const;
    }
    return 'other' as const;
  };
  let lastErr: unknown;
  for (let attempt = 1; attempt <= ENQUEUE_ATTEMPTS; attempt += 1) {
    try {
      if ((await check(await peekRunJob(q, job.runId), false)) === 'active') return;
      for (let v = 0; v < 2; v += 1) {
        await q.add('run', job, S.runEnqueueOptions(job.runId));
        const after = await peekRunJob(q, job.runId);
        const st = await check(after, v === 0);
        if (st === 'active') return;
        if (st === 'removed' && v === 0) continue;
        throw new Error(`schedule run job ${job.runId} not active after enqueue (state=${after?.st ?? 'missing'})`);
      }
    } catch (err) {
      lastErr = err;
      log.warn({ err, runId: job.runId, attempt }, 'schedule enqueue failed');
    }
  }
  const failErr = () => (lastErr instanceof Error ? lastErr : new Error('定时任务入队失败'));
  const cur = await peekRunJob(q, job.runId).catch(() => undefined);
  if (cur === undefined) throw failErr();
  if (cur !== null && S.isActiveJobState(cur.st)) return;
  if (cur?.st === 'completed') {
    if (await isDoneInDb(db, job.runId).catch(() => false)) return;
    throw failErr();
  }
  if (await failRun(db, job.runId, '定时任务入队失败', 'infra')) {
    const after = await peekRunJob(q, job.runId).catch(() => undefined);
    if (after === undefined || after?.st === 'completed' || (after && S.isActiveJobState(after.st))) {
      await repo.chat
        .requeueInfraFailedRun(db, job.runId)
        .catch((err: unknown) => log.warn({ err, runId: job.runId }, 'schedule enqueue rollback revert failed'));
      if (after && S.isActiveJobState(after.st)) return;
      throw failErr();
    }
    if (notifyOnFailure) {
      await repo.notifications
        .createScheduleFailedNotification(db, {
          businessId: sched.executeAsBusinessId,
          scheduleId: sched.id,
          runId: job.runId,
          title: '定时任务触发失败',
          body: `定时任务「${sched.name}」未能启动运行，请打开定时任务查看`,
        })
        .catch((err: unknown) =>
          log.warn({ err, scheduleId: sched.id, runId: job.runId }, 'schedule notification failed'),
        );
    }
  }
  throw failErr();
}

async function processScheduleTrigger(
  { db, logger: log, runsQueue }: { db: Database; logger: Logger; runsQueue: Queue<S.AgentRunJob> },
  job: Job<S.ScheduleTriggerJob>,
): Promise<'fired' | 'skipped' | 'duplicate'> {
  const parsed = S.scheduleTriggerJobSchema.safeParse(job.data);
  if (!parsed.success) {
    log.warn({ data: job.data }, 'skip schedule trigger: invalid payload');
    return 'skipped';
  }
  const data = parsed.data;
  const triggerAt = data.triggerAt ?? job.opts.prevMillis;
  if (triggerAt === undefined) {
    log.warn({ data }, 'skip schedule trigger: missing planned time');
    return 'skipped';
  }
  const skip = async (target: string, reason: Record<string, unknown>) => {
    await audit(db, log, 'schedule.skipped', target, reason);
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

  const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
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
    await enqueueRun(
      db,
      log,
      runsQueue,
      { runId: existing.id, agentId: existing.agentId, conversationId: existing.conversationId, prompt },
      sched,
      finalAttempt,
    );
    return 'fired';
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
  await enqueueRun(db, log, runsQueue, { runId, agentId: sched.agentId, conversationId, prompt }, sched, finalAttempt);
  await audit(db, log, 'schedule.fired', data.scheduleId, { runId, agentId: sched.agentId });
  log.info({ scheduleId: data.scheduleId, runId }, 'schedule fired');
  return 'fired';
}

export function startScheduleScheduler(i: {
  db: Database;
  logger: Logger;
  redisUrl: string;
  reconcileMs: number;
  prefix?: string;
}) {
  const onErr = (queue: string) => (err: unknown) => logEvent(i.logger, 'queue error', { queue }, 'error', { err });
  const pfx = i.prefix === undefined ? {} : { prefix: i.prefix };
  const qh = openQueue<S.ScheduleTriggerJob>(i.redisUrl, S.SCHEDULE_TRIGGERS_QUEUE, {
    ...pfx,
    onError: onErr(S.SCHEDULE_TRIGGERS_QUEUE),
  });
  const runsQh = openQueue<S.AgentRunJob>(i.redisUrl, S.RUNS_QUEUE, {
    ...pfx,
    onError: onErr(S.RUNS_QUEUE),
  });
  const worker = startRedisWorker<S.ScheduleTriggerJob>({
    queue: S.SCHEDULE_TRIGGERS_QUEUE,
    redisUrl: i.redisUrl,
    logger: i.logger,
    ...pfx,
    concurrency: 1,
    autorun: false,
    onFailed: (job, err) => i.logger.error({ jobId: job?.id, err }, 'schedule trigger failed'),
    processor: () => (job) => processScheduleTrigger({ db: i.db, logger: i.logger, runsQueue: runsQh.queue }, job),
  });

  let closed = false;
  const ready = Promise.all([qh.queue.waitUntilReady(), runsQh.queue.waitUntilReady(), worker.waitUntilReady()]).then(
    () => undefined,
  );
  void ready.then(() => {
    if (!closed) void worker.run().catch(onErr(S.SCHEDULE_TRIGGERS_QUEUE));
  }, onErr(S.SCHEDULE_TRIGGERS_QUEUE));

  const syncTask = startSingleFlight(() =>
    (async () => {
      await ready;
      const desired = new Map(
        (await repo.ops.listSchedulesForSync(i.db)).filter((r) => r.enabled).map((r) => [r.id, r]),
      );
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
            await qh.queue.add(
              args[2].name,
              { scheduleId: id, triggerAt: next },
              { ...args[2].opts, jobId: `catch-up:${id}:${anchor.getTime()}` },
            );
          }
        } catch (err) {
          i.logger.warn({ err, scheduleId: id }, 'schedule catch-up failed');
        }
      }
      for (const id of existing.keys()) if (!desired.has(id)) await qh.queue.removeJobScheduler(id);
    })().catch((err: unknown) => i.logger.error({ err }, 'schedule reconcile failed')),
  );
  const stopTicker = startIntervalTicker(syncTask.run, i.reconcileMs);

  return {
    sync: syncTask.run,
    waitUntilReady: () => ready,
    close: async () => {
      closed = true;
      await stopTicker();
      await syncTask.idle();
      await worker.close().catch(() => undefined);
      await runsQh.close();
      await qh.close();
    },
  };
}
