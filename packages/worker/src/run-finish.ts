import type { Logger } from '@agentport/core/logger';
import { type Database, newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq, gte, isNotNull, isNull, lt, sql } from 'drizzle-orm';

import { clearRunCancel, publishChannelEventSafely, publishRun, publishUserEvent } from './runner-client.js';

export type RunFinishedEvent = Extract<S.ChatEvent, { type: 'run_finished' }>;
const { agentRuns: AR, budgetLimits: BL } = schema;
const CHANNEL_NOTICE: Record<Exclude<RunFinishedEvent['status'], 'succeeded'>, string> = {
  failed: '运行失败，打开运行详情查看原因。',
  timeout: '运行超时，未完成回复，打开运行详情查看原因。',
  cancelled: '运行已停止，打开运行详情查看状态。',
};
type RunFinishValues = Partial<typeof AR.$inferInsert>;
type RunAudit = { action: string; status: 'ok' | 'error'; dedupeKey?: string; durationMs?: number };
type BaseFinish = { db: Database; logger: Logger; runId: string; event: RunFinishedEvent };

export const writeWorkerAudit = (db: Database, logger: Logger, target: string, audit: RunAudit) =>
  repo.audit.writeAudit(db, logger, { actor: 'worker', actorKind: 'service', target, ...audit });

export async function claimRunTerminal(input: {
  db: Database;
  runId: string;
  status: S.TerminalRunStatus;
  fromStatus?: 'queued' | 'running' | undefined;
  pending?: 'required' | 'absent' | undefined;
  queuedBefore?: Date | undefined;
  values?: RunFinishValues | undefined;
  error?: string | null | undefined;
}) {
  const { db, runId, status, fromStatus, pending, queuedBefore, values, error } = input;
  const pMap = { required: isNotNull(AR.pendingFinish), absent: isNull(AR.pendingFinish) } as const;
  const pCond = fromStatus !== 'queued' && pending ? [pMap[pending]] : [];
  const set = { status, endedAt: new Date(), ...values, ...(pending === 'required' ? { pendingFinish: null } : {}) };
  const where = and(
    eq(AR.id, runId),
    eq(AR.status, fromStatus ?? 'running'),
    ...pCond,
    ...(queuedBefore ? [lt(AR.createdAt, queuedBefore)] : []),
  );
  return db.transaction(async (tx) => {
    const [row] = await tx.update(AR).set(set).where(where).returning({
      id: AR.id,
      channelId: AR.channelId,
      agentId: AR.agentId,
      conversationId: AR.conversationId,
      initiatedBy: AR.initiatedBy,
      departmentId: AR.departmentId,
      scheduleId: AR.scheduleId,
      trigger: AR.trigger,
      costUsd: AR.costUsd,
      metadata: AR.metadata,
    });
    if (row?.initiatedBy) {
      const ev = S.buildRunWebhookEvent({ status, error, eventId: newId('webhookEvent') }, row);
      await repo.security.enqueueWebhookEvent(tx, { ...ev, ownerBusinessId: row.initiatedBy });
    }
    return row;
  });
}

type RunTerminalRow = NonNullable<Awaited<ReturnType<typeof claimRunTerminal>>>;

export async function notifyRunTerminal(
  input: { db: Database; status: S.TerminalRunStatus; error?: string | null | undefined; logger?: Logger },
  row: RunTerminalRow,
) {
  const { db, status, error, logger } = input;
  const { id, agentId, channelId, conversationId, initiatedBy, scheduleId, trigger, costUsd, departmentId } = row;
  const N = repo.notifications;
  const pulseUnread = (userId: string) => {
    if (logger) publishUserEvent(userId, { type: 'notification_unread', conversationId, runId: id }, logger);
  };
  if (status === 'failed' || status === 'timeout') {
    const body =
      status === 'timeout'
        ? '运行超时，请打开运行详情查看原因'
        : error
          ? `运行失败：${error}`
          : '运行失败，请打开运行详情查看原因';
    let schedRecipient: string | null = null;
    if (trigger === 'schedule' && scheduleId !== null) {
      schedRecipient = (await repo.ops.getSchedule(db, scheduleId))?.executeAsBusinessId ?? initiatedBy;
      if (schedRecipient) {
        const n = { businessId: schedRecipient, scheduleId, runId: id, title: '定时任务运行失败', body };
        await N.createScheduleFailedNotification(db, n);
        pulseUnread(schedRecipient);
      }
    }
    if (initiatedBy && initiatedBy !== schedRecipient) {
      const link = channelId === null ? `/runs/${id}` : `/channels/${channelId}`;
      const [title, sourceId] = [status === 'timeout' ? '运行超时' : '运行失败', `run-failed:${id}`];
      const note = { businessId: initiatedBy, kind: 'run_failed' as const, title, body, link, sourceId };
      await N.createNotification(db, note);
      pulseUnread(initiatedBy);
    }
  }
  if (costUsd === null) return;
  const now = new Date();
  const [since, until] = [S.utcMonthStart(now), new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))];
  const blW = and(eq(BL.metric, 'cost_usd_month'), eq(BL.scopeKind, 'agent'), eq(BL.scopeId, agentId));
  const [agent, agentBudgets] = await Promise.all([repo.agents.getAgent(db, agentId), db.select().from(BL).where(blW)]);
  const fallback =
    agent?.monthlyBudgetUsd != null && !agentBudgets.length
      ? [{ limit: Number(agent.monthlyBudgetUsd), ratio: Number(agent.budgetAlertRatio) }]
      : [];
  const enabled = agentBudgets
    .filter((b) => b.enabled)
    .map((b) => ({ limit: Number(b.limitValue), ratio: Number(b.alertRatio) }));
  const budgets = [...enabled, ...fallback];
  if (budgets.length && agent) {
    const spendW = and(eq(AR.agentId, agentId), gte(AR.startedAt, since), lt(AR.startedAt, until));
    const [total] = await db
      .select({ spent: sql<number>`coalesce(sum(${AR.costUsd}), 0)::float` })
      .from(AR)
      .where(spendW);
    const [spent, { name, ownerBusinessId: owner }] = [total?.spent ?? 0, agent];
    const [month, link] = [now.toISOString().slice(0, 7), `/agents/${agentId}`];
    await Promise.all(
      budgets.map(async ({ limit, ratio }) => {
        const tier = spent >= limit ? 'exceeded' : spent >= limit * ratio ? 'alert' : null;
        if (!tier) return;
        const [sourceId, eventId] = [`budget:${agentId}:${month}:${tier}`, newId('webhookEvent')];
        const data = { kind: 'agent', scopeId: agentId, name, used: spent, limit, metric: 'cost_usd_month', tier };
        const body =
          tier === 'exceeded'
            ? `本月已使用 $${spent.toFixed(2)}，达到或超过 $${limit.toFixed(2)} 月度预算上限`
            : `本月已使用 $${spent.toFixed(2)}，达到 $${limit.toFixed(2)} 月度预算的 ${Math.round(ratio * 100)}%`;
        const title = `智能体${tier === 'exceeded' ? '预算已超支' : '预算告警'}`;
        const payload = JSON.stringify(S.buildWebhookEventEnvelope({ id: eventId, type: 'budget.alert', data }));
        const note = { businessId: owner, kind: 'budget_alert' as const, title, body, link, sourceId };
        const wh = { eventId, eventType: 'budget.alert' as const, sourceId, ownerBusinessId: owner, payload };
        await db.transaction(async (tx) => {
          await N.createNotification(tx, note);
          await repo.security.enqueueWebhookEvent(tx, wh);
        });
        pulseUnread(owner);
      }),
    );
  }
  await repo.governance.notifyRunBudgets(db, { initiatedBy, departmentId });
}

export async function publishRunFinished(input: BaseFinish & { audit: RunAudit }) {
  await publishRun(input.runId, input.event, input.logger);
  await writeWorkerAudit(input.db, input.logger, input.runId, input.audit);
}

export async function finalizeRun(
  input: BaseFinish & {
    fromStatus?: 'queued' | 'running';
    pending?: 'required' | 'absent';
    queuedBefore?: Date;
    values?: RunFinishValues;
    audit: RunAudit;
  },
): Promise<boolean> {
  const { db, logger, runId, event } = input;
  const row = await claimRunTerminal({ ...input, status: event.status, error: event.error });
  if (!row) return false;
  const { id, agentId, channelId } = row;
  const warn =
    (msg: string, rid = id) =>
    (err: unknown) =>
      logger.warn({ err, runId: rid }, msg);
  const publishChannel = async () => {
    if (channelId === null) return;
    await repo.runs
      .requeueUndeliveredInstructionWakes(db, { runId: id, agentId })
      .catch(warn('requeue undelivered channel instructions failed'));
    if (event.status !== 'succeeded') {
      const msg = { channelId, agentId, runId: id, allowArchived: true, body: CHANNEL_NOTICE[event.status] };
      const notice = await repo.channels.postSystemMessage(db, msg).catch((err: unknown) => {
        logger.warn({ err, runId: id }, 'channel finish notice failed');
        return null;
      });
      if (notice) {
        const ev = S.channelMessageCreatedEvent(channelId, repo.channels.toChannelMessage(notice));
        await publishChannelEventSafely(channelId, ev, logger, { runId: id });
      }
    }
    const finEv = S.channelRunFinishedEvent({ channelId, runId: id, agentId, status: event.status });
    await publishChannelEventSafely(channelId, finEv, logger, { runId: id });
  };
  await Promise.all([
    publishRun(runId, event, logger),
    clearRunCancel(runId, logger).catch(warn('clear run cancel failed', runId)),
    publishChannel(),
  ]);
  if (row.initiatedBy) {
    publishUserEvent(
      row.initiatedBy,
      { type: 'run_status', conversationId: row.conversationId, runId: id, status: event.status },
      logger,
    );
  }
  await Promise.all([
    writeWorkerAudit(db, logger, runId, input.audit).catch(warn('run finished audit failed', runId)),
    notifyRunTerminal({ db, status: event.status, error: event.error, logger }, row).catch(
      warn('run terminal notification failed'),
    ),
  ]);
  return true;
}

export async function handOffPendingFinish(input: BaseFinish & { values?: RunFinishValues }): Promise<boolean> {
  const set = { ...input.values, endedAt: null, pendingFinish: input.event };
  const [row] = await input.db
    .update(AR)
    .set(set)
    .where(and(eq(AR.id, input.runId), eq(AR.status, 'running')))
    .returning({ id: AR.id });
  if (!row) input.logger.warn({ runId: input.runId }, 'run no longer running, pending finish not saved');
  return Boolean(row);
}
