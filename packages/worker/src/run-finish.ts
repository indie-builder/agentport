import type { Logger } from '@agentport/core/logger';
import { type Database, newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq, gte, isNotNull, isNull, lt, sql } from 'drizzle-orm';

import { clearRunCancel, publishChannelEventSafely, publishRun } from './runner-client.js';

export type RunFinishedEvent = Extract<S.ChatEvent, { type: 'run_finished' }>;
const { agentRuns: AR, budgetLimits: BL } = schema;

const CHANNEL_NOTICE: Record<Exclude<RunFinishedEvent['status'], 'succeeded'>, string> = {
  failed: '运行失败，打开运行详情查看原因。',
  timeout: '运行超时，未完成回复，打开运行详情查看原因。',
  cancelled: '运行已停止，打开运行详情查看状态。',
};

interface RunFinishValues {
  sandboxId?: string;
  latencyMs?: number | null;
  costUsd?: string | null;
  turns?: number | null;
  sessionId?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  error?: string | null;
  errorKind?: S.RunErrorKind | null;
}

interface RunTerminalRow {
  id: string;
  agentId: string;
  conversationId: string;
  channelId: string | null;
  scheduleId: string | null;
  initiatedBy: string | null;
  departmentId: string | null;
  trigger: typeof AR.$inferSelect.trigger;
  costUsd: string | null;
  metadata: Record<string, string>;
}

export async function claimRunTerminal(input: {
  db: Database;
  runId: string;
  status: S.TerminalRunStatus;
  fromStatus?: 'queued' | 'running' | undefined;
  pending?: 'required' | 'absent' | undefined;
  queuedBefore?: Date | undefined;
  values?: RunFinishValues | undefined;
  error?: string | null | undefined;
}): Promise<RunTerminalRow | undefined> {
  const pendingCond =
    input.fromStatus === 'queued'
      ? undefined
      : input.pending === 'required'
        ? isNotNull(AR.pendingFinish)
        : input.pending === 'absent'
          ? isNull(AR.pendingFinish)
          : undefined;
  return input.db.transaction(async (tx) => {
    const [row] = await tx
      .update(AR)
      .set({
        status: input.status,
        endedAt: new Date(),
        ...input.values,
        ...(input.pending === 'required' ? { pendingFinish: null } : {}),
      })
      .where(
        and(
          eq(AR.id, input.runId),
          eq(AR.status, input.fromStatus ?? 'running'),
          ...(pendingCond ? [pendingCond] : []),
          ...(input.queuedBefore ? [lt(AR.createdAt, input.queuedBefore)] : []),
        ),
      )
      .returning({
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
      await repo.security.enqueueWebhookEvent(tx, {
        ...S.buildRunWebhookEvent({ status: input.status, error: input.error, eventId: newId('webhookEvent') }, row),
        ownerBusinessId: row.initiatedBy,
      });
    }
    return row;
  });
}

export async function notifyRunTerminal(
  input: { db: Database; status: S.TerminalRunStatus; error?: string | null | undefined },
  row: RunTerminalRow,
) {
  const { db, status } = input;
  if (status === 'failed' || status === 'timeout') {
    const body =
      status === 'timeout'
        ? '运行超时，请打开运行详情查看原因'
        : input.error
          ? `运行失败：${input.error}`
          : '运行失败，请打开运行详情查看原因';
    let schedRecipient: string | null = null;
    if (row.trigger === 'schedule' && row.scheduleId !== null) {
      const sched = await repo.ops.getSchedule(db, row.scheduleId);
      schedRecipient = sched?.executeAsBusinessId ?? row.initiatedBy;
      if (schedRecipient) {
        await repo.notifications.createScheduleFailedNotification(db, {
          businessId: schedRecipient,
          scheduleId: row.scheduleId,
          runId: row.id,
          title: '定时任务运行失败',
          body,
        });
      }
    }
    if (row.initiatedBy && row.initiatedBy !== schedRecipient) {
      await repo.notifications.createNotification(db, {
        businessId: row.initiatedBy,
        kind: 'run_failed',
        title: status === 'timeout' ? '运行超时' : '运行失败',
        body,
        link: row.channelId === null ? `/runs/${row.id}` : `/channels/${row.channelId}`,
        sourceId: `run-failed:${row.id}`,
      });
    }
  }
  if (row.costUsd === null) return;
  const now = new Date();
  const [since, until] = [S.utcMonthStart(now), new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))];
  const [agent, agentBudgets] = await Promise.all([
    repo.agents.getAgent(db, row.agentId),
    db
      .select()
      .from(BL)
      .where(and(eq(BL.metric, 'cost_usd_month'), eq(BL.scopeKind, 'agent'), eq(BL.scopeId, row.agentId))),
  ]);
  const budgets = [
    ...agentBudgets.filter((b) => b.enabled).map((b) => ({ limit: Number(b.limitValue), ratio: Number(b.alertRatio) })),
    ...(agent && agent.monthlyBudgetUsd !== null && !agentBudgets.length
      ? [{ limit: Number(agent.monthlyBudgetUsd), ratio: Number(agent.budgetAlertRatio) }]
      : []),
  ];
  if (budgets.length && agent) {
    const [total] = await db
      .select({ spent: sql<number>`coalesce(sum(${AR.costUsd}), 0)::float` })
      .from(AR)
      .where(and(eq(AR.agentId, row.agentId), gte(AR.startedAt, since), lt(AR.startedAt, until)));
    const spent = total?.spent ?? 0;
    await Promise.all(
      budgets.map(async (b) => {
        const tier = spent >= b.limit ? 'exceeded' : spent >= b.limit * b.ratio ? 'alert' : null;
        if (!tier) return;
        const sourceId = `budget:${row.agentId}:${now.toISOString().slice(0, 7)}:${tier}`;
        await db.transaction(async (tx) => {
          await repo.notifications.createNotification(tx, {
            businessId: agent.ownerBusinessId,
            kind: 'budget_alert',
            title: `智能体${tier === 'exceeded' ? '预算已超支' : '预算告警'}`,
            body:
              tier === 'exceeded'
                ? `本月已使用 $${spent.toFixed(2)}，达到或超过 $${b.limit.toFixed(2)} 月度预算上限`
                : `本月已使用 $${spent.toFixed(2)}，达到 $${b.limit.toFixed(2)} 月度预算的 ${Math.round(b.ratio * 100)}%`,
            link: `/agents/${row.agentId}`,
            sourceId,
          });
          const eventId = newId('webhookEvent');
          await repo.security.enqueueWebhookEvent(tx, {
            eventId,
            eventType: 'budget.alert',
            sourceId,
            ownerBusinessId: agent.ownerBusinessId,
            payload: JSON.stringify(
              S.buildWebhookEventEnvelope({
                id: eventId,
                type: 'budget.alert',
                data: {
                  kind: 'agent',
                  scopeId: row.agentId,
                  name: agent.name,
                  used: spent,
                  limit: b.limit,
                  metric: 'cost_usd_month',
                  tier,
                },
              }),
            ),
          });
        });
      }),
    );
  }
  await repo.governance.notifyRunBudgets(db, {
    initiatedBy: row.initiatedBy,
    departmentId: row.departmentId,
  });
}

export async function publishRunFinished(input: {
  db: Database;
  logger: Logger;
  runId: string;
  event: RunFinishedEvent;
  audit: { action: string; status: 'ok' | 'error'; dedupeKey?: string; durationMs?: number };
}) {
  await publishRun(input.runId, input.event, input.logger);
  await repo.audit.writeAudit(input.db, input.logger, {
    actor: 'worker',
    actorKind: 'service',
    action: input.audit.action,
    target: input.runId,
    status: input.audit.status,
    ...(input.audit.dedupeKey === undefined ? {} : { dedupeKey: input.audit.dedupeKey }),
    ...(input.audit.durationMs === undefined ? {} : { durationMs: input.audit.durationMs }),
  });
}

export async function finalizeRun(input: {
  db: Database;
  logger: Logger;
  runId: string;
  event: RunFinishedEvent;
  fromStatus?: 'queued' | 'running';
  pending?: 'required' | 'absent';
  queuedBefore?: Date;
  values?: RunFinishValues;
  audit: { action: string; status: 'ok' | 'error'; dedupeKey?: string; durationMs?: number };
}): Promise<boolean> {
  const row = await claimRunTerminal({
    ...input,
    status: input.event.status,
    error: input.event.error,
  });
  if (!row) return false;
  if (row.channelId !== null) {
    await repo.runs
      .requeueUndeliveredInstructionWakes(input.db, { runId: row.id, agentId: row.agentId })
      .catch((err: unknown) =>
        input.logger.warn({ err, runId: row.id }, 'requeue undelivered channel instructions failed'),
      );
  }
  await notifyRunTerminal({ db: input.db, status: input.event.status }, row).catch((err: unknown) =>
    input.logger.warn({ err, runId: row.id }, 'run terminal notification failed'),
  );
  await clearRunCancel(input.runId, input.logger).catch((err: unknown) =>
    input.logger.warn({ err, runId: input.runId }, 'clear run cancel failed'),
  );
  if (row.channelId !== null) {
    if (input.event.status !== 'succeeded') {
      const notice = await repo.channels
        .postSystemMessage(input.db, {
          channelId: row.channelId,
          agentId: row.agentId,
          runId: row.id,
          allowArchived: true,
          body: CHANNEL_NOTICE[input.event.status],
        })
        .catch((err: unknown) => {
          input.logger.warn({ err, runId: row.id }, 'channel finish notice failed');
          return null;
        });
      if (notice) {
        await publishChannelEventSafely(
          row.channelId,
          S.channelMessageCreatedEvent(row.channelId, repo.channels.toChannelMessage(notice)),
          input.logger,
          { runId: row.id },
        );
      }
    }
    await publishChannelEventSafely(
      row.channelId,
      S.channelRunFinishedEvent({
        channelId: row.channelId,
        runId: row.id,
        agentId: row.agentId,
        status: input.event.status,
      }),
      input.logger,
      { runId: row.id },
    );
  }
  await publishRunFinished(input);
  return true;
}

export async function handOffPendingFinish(input: {
  db: Database;
  logger: Logger;
  runId: string;
  event: RunFinishedEvent;
  values?: RunFinishValues;
}): Promise<boolean> {
  const [row] = await input.db
    .update(AR)
    .set({ ...input.values, endedAt: null, pendingFinish: input.event })
    .where(and(eq(AR.id, input.runId), eq(AR.status, 'running')))
    .returning({ id: AR.id });
  if (!row) input.logger.warn({ runId: input.runId }, 'run no longer running, pending finish not saved');
  return Boolean(row);
}
