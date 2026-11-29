import { type Database, idSuffix, repo, schema } from '@agentport/db';
import { and, eq, or } from 'drizzle-orm';
import type { Logger } from 'pino';
import { publishChannelEventSafely, publishRun } from '../runner-client.js';

type RunRow = typeof schema.agentRuns.$inferSelect;

export async function claimRunForExecution(
  db: Database,
  runId: string,
  trigger: RunRow['trigger'],
): Promise<'claimed' | 'review_rejected' | 'not_claimable'> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({
        status: schema.agentRuns.status,
        errorKind: schema.agentRuns.errorKind,
        startedAt: schema.agentRuns.startedAt,
      })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, runId))
      .limit(1)
      .for('update');
    if (
      current === undefined ||
      (current.status !== 'queued' && !repo.runPredicates.isNeverStartedFailure(current))
    ) {
      return 'not_claimable';
    }
    if (trigger === 'review') {
      const [review] = await tx
        .select({ decision: schema.memoryReviews.decision })
        .from(schema.memoryReviews)
        .where(eq(schema.memoryReviews.runId, runId))
        .limit(1)
        .for('update');
      if (review?.decision !== 'pending') return 'review_rejected';
    }
    if (current.status === 'failed') {
      await repo.integrations.cancelPendingRunFailedWebhooks(tx, runId);
    }
    const updated = await tx
      .update(schema.agentRuns)
      .set({
        status: 'running',
        startedAt: new Date(),
        endedAt: null,
        error: null,
        errorKind: null,
      })
      .where(
        and(
          eq(schema.agentRuns.id, runId),
          or(eq(schema.agentRuns.status, 'queued'), repo.runPredicates.neverStartedFailureFilter()),
        ),
      )
      .returning({ id: schema.agentRuns.id });
    return updated.length > 0 ? 'claimed' : 'not_claimable';
  });
}

export async function requeueRunningRun(
  db: Database,
  runId: string,
  options: { resetInstructions?: boolean } = {},
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(schema.agentRuns)
      .set({ status: 'queued', startedAt: null })
      .where(and(eq(schema.agentRuns.id, runId), eq(schema.agentRuns.status, 'running')))
      .returning({ id: schema.agentRuns.id });
    if (rows.length > 0 && options.resetInstructions) {
      await repo.runInstructions.resetInstructionDeliveryForRun(tx, runId);
    }
    return rows.length > 0;
  });
}

export async function publishRunStarted(input: {
  db: Database;
  runId: string;
  conversationId: string;
  agentId: string;
  channelId: string | null;
  runLog: Logger;
}): Promise<void> {
  try {
    await publishRun(
      input.runId,
      { type: 'run_started', runId: input.runId, conversationId: input.conversationId },
      input.runLog,
    );
  } catch (err) {
    try {
      await requeueRunningRun(input.db, input.runId);
    } catch (revertError) {
      input.runLog.error({ err: revertError }, 'failed to requeue after publish failure');
    }
    throw err;
  }
  await repo.audit.writeAudit(input.db, input.runLog, {
    actor: 'worker',
    actorKind: 'service',
    action: 'agent.run.started',
    target: input.runId,
    status: 'ok',
    dedupeKey: `aud_started_${idSuffix(input.runId)}`,
  });
  if (input.channelId !== null) {
    await publishChannelEventSafely(
      input.channelId,
      {
        type: 'run.started',
        channelId: input.channelId,
        runId: input.runId,
        agentId: input.agentId,
      },
      input.runLog,
      { runId: input.runId },
    );
  }
}
