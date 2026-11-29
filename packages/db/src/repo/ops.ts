import { fail, isAppError } from '@agentport/core';
import {
  ACTIVE_RUN_STATUSES,
  type AccessFilter,
  FAILED_RUN_STATUSES,
  RETENTION_DEFAULTS,
  type RetentionUpdate,
} from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import * as s from '../schema.js';
import { maintainedAgentScopeWhere } from './access.js';
import { getAgentVersion } from './agent-configs.js';
import { getAgentServerIds } from './agents.js';
import * as c from './crud.js';
import { assertRunBudget } from './governance/budgets.js';
import { getDepartmentIdForBusinessId } from './governance/org.js';
import { lockRunResources } from './locks.js';
import { keysetPage } from './pagination.js';
import {
  consumePolicyApproval,
  linkPolicyApprovalToRun,
  POLICY_APPROVAL_STALE_MESSAGE,
} from './security.js';

export type ScheduleRow = typeof s.agentSchedules.$inferSelect;
type ScheduleWrite = Pick<
  ScheduleRow,
  | 'agentId'
  | 'name'
  | 'cron'
  | 'timezone'
  | 'missedPolicy'
  | 'prompt'
  | 'enabled'
  | 'createdBy'
  | 'executeAsBusinessId'
>;
type ScheduleTriggerWrite = {
  scheduleId: string;
  runId: string;
  conversationId: string;
  messageId: string;
  prompt: string;
  triggerAt: number;
  recordedAt?: number;
};
type ScheduleRetryWrite = {
  scheduleId: string;
  previousRunId: string;
  runId: string;
  conversationId: string;
  messageId: string;
  prompt: string;
  consumePolicyApprovalId?: string;
};

const SINGLETON_ID = 'singleton';
const retentionColumns = {
  runDays: s.platformSettings.retentionRunDays,
  messageDays: s.platformSettings.retentionMessageDays,
  agentVersions: s.platformSettings.retentionAgentVersions,
  updatedAt: s.platformSettings.updatedAt,
  updatedBy: s.platformSettings.updatedBy,
};

export async function listPendingApprovals(db: Database) {
  const ar = s.approvalRequests;
  const rows = await db
    .select({
      runId: ar.runId,
      agentId: s.agentRuns.agentId,
      agentName: s.agents.name,
      serverId: ar.serverId,
      toolName: ar.toolName,
      createdAt: ar.createdAt,
      expiresAt: ar.expiresAt,
    })
    .from(ar)
    .innerJoin(s.agentRuns, eq(s.agentRuns.id, ar.runId))
    .leftJoin(s.agents, eq(s.agents.id, s.agentRuns.agentId))
    .where(
      and(
        isNotNull(ar.runId),
        isNotNull(ar.decisionHash),
        isNull(ar.supersededAt),
        isNull(ar.approvedAt),
        isNull(ar.deniedAt),
        sql`(${ar.expiresAt} is null or ${ar.expiresAt} > now())`,
        inArray(s.agentRuns.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
    .orderBy(asc(ar.createdAt));
  return rows.flatMap((row) => (row.runId === null ? [] : [{ ...row, runId: row.runId }]));
}

export const listRecentFailedRuns = (db: Database, limit = 20) =>
  db
    .select({
      runId: s.agentRuns.id,
      agentId: s.agentRuns.agentId,
      agentName: s.agents.name,
      error: s.agentRuns.error,
      endedAt: s.agentRuns.endedAt,
    })
    .from(s.agentRuns)
    .leftJoin(s.agents, eq(s.agents.id, s.agentRuns.agentId))
    .where(inArray(s.agentRuns.status, [...FAILED_RUN_STATUSES]))
    .orderBy(desc(s.agentRuns.endedAt))
    .limit(limit);

export async function agentStats(db: Database, agentId: string, since: Date) {
  const ar = s.agentRuns;
  const utcDay = sql`date_trunc('day', ${ar.createdAt} AT TIME ZONE 'UTC')`;
  const sinceUtcDay = sql`${ar.createdAt} >= ${since.toISOString()}`;
  const [[agg], daily] = await Promise.all([
    db
      .select({
        runCount: sql<number>`count(*)::int`,
        running: sql<number>`count(*) filter (where ${ar.status} = 'running')::int`,
        failed: sql<number>`count(*) filter (where ${inArray(ar.status, [...FAILED_RUN_STATUSES])})::int`,
        succeeded: sql<number>`count(*) filter (where ${ar.status} = 'succeeded')::int`,
        totalCost: sql<number>`coalesce(sum(${ar.costUsd}), 0)::float`,
        totalTokens: sql<number>`coalesce(sum(coalesce(${ar.inputTokens},0)::bigint + coalesce(${ar.outputTokens},0)::bigint), 0)::float8`,
        latencyP50: sql<
          number | null
        >`percentile_cont(0.5) within group (order by ${ar.latencyMs})`,
        latencyP99: sql<
          number | null
        >`percentile_cont(0.99) within group (order by ${ar.latencyMs})`,
        lastRunStartTime: sql<Date | null>`max(${ar.startedAt})`,
      })
      .from(ar)
      .where(and(eq(ar.agentId, agentId), sinceUtcDay)),
    db
      .select({
        day: sql<string>`to_char(${utcDay}, 'YYYY-MM-DD')`,
        runs: sql<number>`count(*)::int`,
        cost: sql<number>`coalesce(sum(${ar.costUsd}), 0)::float`,
      })
      .from(ar)
      .where(and(eq(ar.agentId, agentId), sinceUtcDay))
      .groupBy(utcDay)
      .orderBy(utcDay),
  ]);
  return {
    agg: agg ?? {
      runCount: 0,
      running: 0,
      failed: 0,
      succeeded: 0,
      totalCost: 0,
      totalTokens: 0,
      latencyP50: null,
      latencyP99: null,
      lastRunStartTime: null,
    },
    daily,
  };
}

export const getRetentionSettings = (db: DbHandle) =>
  c.pickOne(db, s.platformSettings, retentionColumns, eq(s.platformSettings.id, SINGLETON_ID));

export async function upsertRetentionSettings(
  db: Database,
  patch: RetentionUpdate,
  updatedBy: string,
) {
  const existing = await getRetentionSettings(db);
  const next = {
    retentionRunDays: patch.runDays ?? existing?.runDays ?? RETENTION_DEFAULTS.runDays,
    retentionMessageDays:
      patch.messageDays ?? existing?.messageDays ?? RETENTION_DEFAULTS.messageDays,
    retentionAgentVersions:
      patch.agentVersions ?? existing?.agentVersions ?? RETENTION_DEFAULTS.agentVersions,
  };
  const rows = await db
    .insert(s.platformSettings)
    .values({ id: SINGLETON_ID, ...next, updatedBy })
    .onConflictDoUpdate({
      target: s.platformSettings.id,
      set: { ...next, updatedAt: new Date(), updatedBy },
    })
    .returning(retentionColumns);
  return c.firstOrNull(rows) ?? fail('INTERNAL_ERROR', 'retention settings insert failed');
}

export async function ensureRetentionDefaults(
  db: Database,
  defaults: { runDays: number; messageDays: number; agentVersions: number },
) {
  await db
    .insert(s.platformSettings)
    .values({
      id: SINGLETON_ID,
      retentionRunDays: defaults.runDays,
      retentionMessageDays: defaults.messageDays,
      retentionAgentVersions: defaults.agentVersions,
    })
    .onConflictDoNothing();
}

export const createSchedule = (db: DbHandle, input: ScheduleWrite) =>
  c.insertNew(db, s.agentSchedules, 'schedule', input);

export const listSchedules = (
  db: Database,
  input: { access: AccessFilter; cursor?: string; limit: number },
) =>
  keysetPage(db, {
    table: s.agentSchedules,
    cursor: input.cursor,
    limit: input.limit,
    where: [maintainedAgentScopeWhere(input.access, s.agentSchedules.agentId)],
    load: ({ where, limit }) =>
      db
        .select({ ...getTableColumns(s.agentSchedules), agentName: s.agents.name })
        .from(s.agentSchedules)
        .leftJoin(s.agents, eq(s.agents.id, s.agentSchedules.agentId))
        .where(where)
        .orderBy(desc(s.agentSchedules.createdAt), desc(s.agentSchedules.id))
        .limit(limit),
  });

export const getSchedule = (db: DbHandle, id: string) => c.getById(db, s.agentSchedules, id);

export const updateSchedule = (
  db: DbHandle,
  id: string,
  patch: Partial<Omit<ScheduleWrite, 'agentId'>>,
  expectedUpdatedAt?: string,
) =>
  c.updateWithStaleCheck(db, s.agentSchedules, {
    where: eq(s.agentSchedules.id, id),
    set: c.definedPatch({
      name: patch.name,
      cron: patch.cron,
      timezone: patch.timezone,
      missedPolicy: patch.missedPolicy,
      prompt: patch.prompt,
      enabled: patch.enabled,
    }),
    expectedUpdatedAt: expectedUpdatedAt === undefined ? undefined : new Date(expectedUpdatedAt),
    staleMessage: '该定时任务已被修改，请刷新后重试',
  });

export const listSchedulesForSync = (db: Database) => {
  const sc = s.agentSchedules;
  return db
    .select({
      id: sc.id,
      cron: sc.cron,
      enabled: sc.enabled,
      timezone: sc.timezone,
      missedPolicy: sc.missedPolicy,
      lastRunAt: sc.lastRunAt,
      createdAt: sc.createdAt,
    })
    .from(sc);
};

const arCols = s.agentRuns;
const scheduleRunColumns = {
  id: arCols.id,
  status: arCols.status,
  createdAt: arCols.createdAt,
  startedAt: arCols.startedAt,
  endedAt: arCols.endedAt,
  latencyMs: arCols.latencyMs,
  error: arCols.error,
  errorKind: arCols.errorKind,
  costUsd: arCols.costUsd,
};

export const listScheduleRuns = (db: Database, scheduleId: string, limit: number) =>
  db
    .select(scheduleRunColumns)
    .from(s.agentRuns)
    .where(eq(s.agentRuns.scheduleId, scheduleId))
    .orderBy(desc(s.agentRuns.createdAt), desc(s.agentRuns.id))
    .limit(limit);

export const getScheduleRun = (db: Database, scheduleId: string, runId: string) =>
  c.pickOne(
    db,
    s.agentRuns,
    scheduleRunColumns,
    and(eq(s.agentRuns.scheduleId, scheduleId), eq(s.agentRuns.id, runId)),
  );

export const deleteSchedule = (db: Database, id: string) => c.deleteById(db, s.agentSchedules, id);

function admitScheduleRun(
  db: Database,
  input: ({ mode: 'trigger' } & ScheduleTriggerWrite) | ({ mode: 'retry' } & ScheduleRetryWrite),
): Promise<'claimed' | 'duplicate' | 'agent_disabled' | 'budget_exceeded'> {
  return db.transaction(async (tx) => {
    const ownerAgentId = await c.pickVal(
      tx,
      s.agentSchedules,
      s.agentSchedules.agentId,
      input.mode === 'retry'
        ? and(eq(s.agentSchedules.id, input.scheduleId), eq(s.agentSchedules.enabled, true))
        : eq(s.agentSchedules.id, input.scheduleId),
    );
    if (!ownerAgentId) return 'duplicate';
    const preVersion = await c.pickVal(
      tx,
      s.agents,
      s.agents.publishedVersion,
      eq(s.agents.id, ownerAgentId),
    );
    const preDefinition =
      preVersion == null
        ? null
        : ((await getAgentVersion(tx, ownerAgentId, preVersion))?.definition ?? null);
    await lockRunResources(tx, ownerAgentId, preDefinition?.agent.subAgentIds);
    const agent = await c.pickOne(
      tx,
      s.agents,
      {
        enabled: s.agents.enabled,
        archivedAt: s.agents.archivedAt,
        deletedAt: s.agents.deletedAt,
        model: s.agents.model,
        publishedVersion: s.agents.publishedVersion,
      },
      eq(s.agents.id, ownerAgentId),
    );

    const schedulePick = {
      agentId: s.agentSchedules.agentId,
      name: s.agentSchedules.name,
      executeAsBusinessId: s.agentSchedules.executeAsBusinessId,
    };
    let schedule: { agentId: string; name: string; executeAsBusinessId: string };
    if (input.mode === 'retry') {
      const [lockedSchedule] = await tx
        .select(schedulePick)
        .from(s.agentSchedules)
        .where(and(eq(s.agentSchedules.id, input.scheduleId), eq(s.agentSchedules.enabled, true)))
        .limit(1)
        .for('share');
      if (!lockedSchedule) return 'duplicate';
      if (!agent || c.isAgentInactive(agent) || !agent.enabled) return 'agent_disabled';
      schedule = lockedSchedule;
    } else {
      if (!agent || c.isAgentInactive(agent) || !agent.enabled) return 'agent_disabled';
      const claimedAtIso = new Date(input.triggerAt).toISOString();
      const [claimed] = await tx
        .update(s.agentSchedules)
        .set({ lastRunAt: new Date(input.recordedAt ?? input.triggerAt) })
        .where(
          and(
            eq(s.agentSchedules.id, input.scheduleId),
            eq(s.agentSchedules.enabled, true),
            sql`(${s.agentSchedules.lastRunAt} is null or ${s.agentSchedules.lastRunAt} < ${claimedAtIso})`,
          ),
        )
        .returning(schedulePick);
      if (!claimed) return 'duplicate';
      schedule = claimed;
    }
    const definition =
      agent.publishedVersion === preVersion
        ? preDefinition
        : agent.publishedVersion === null
          ? null
          : ((await getAgentVersion(tx, ownerAgentId, agent.publishedVersion))?.definition ?? null);
    try {
      await assertRunBudget(tx, {
        agentId: schedule.agentId,
        initiatedBy: schedule.executeAsBusinessId,
        definition,
      });
    } catch (error) {
      if (isAppError(error) && error.code === 'BUDGET_EXCEEDED') return 'budget_exceeded';
      throw error;
    }
    await tx.insert(s.conversations).values({
      id: input.conversationId,
      agentId: schedule.agentId,
      title: `定时: ${schedule.name}`.slice(0, 80),
      createdBy: schedule.executeAsBusinessId,
    });
    const runValues = {
      id: input.runId,
      conversationId: input.conversationId,
      agentId: schedule.agentId,
      scheduleId: input.scheduleId,
      status: 'queued' as const,
      trigger: 'schedule' as const,
      subjectKind: 'user' as const,
      initiatedBy: schedule.executeAsBusinessId,
      agentVersion: agent.publishedVersion,
      model: definition?.agent.model ?? agent.model,
      departmentId: await getDepartmentIdForBusinessId(tx, schedule.executeAsBusinessId),
      serverIds:
        definition === null
          ? await getAgentServerIds(tx, schedule.agentId)
          : definition.agent.serverIds,
      ...(input.mode === 'retry' ? { retryOfRunId: input.previousRunId } : {}),
    };
    if (input.mode === 'retry') {
      const inserted = await tx
        .insert(s.agentRuns)
        .values(runValues)
        .onConflictDoNothing()
        .returning({ id: s.agentRuns.id });
      if (inserted.length === 0) {
        await tx.delete(s.conversations).where(eq(s.conversations.id, input.conversationId));
        return 'duplicate';
      }
      if (input.consumePolicyApprovalId !== undefined) {
        const consumed = await consumePolicyApproval(tx, input.consumePolicyApprovalId);
        if (consumed === null) fail('CONTENT_APPROVAL_REQUIRED', POLICY_APPROVAL_STALE_MESSAGE);
        await linkPolicyApprovalToRun(tx, input.consumePolicyApprovalId, input.runId);
      }
    } else {
      await tx.insert(s.agentRuns).values(runValues);
    }
    await tx.insert(s.messages).values({
      id: input.messageId,
      conversationId: input.conversationId,
      role: 'user',
      senderBusinessId: schedule.executeAsBusinessId,
      content: { type: 'text', text: input.prompt },
      runId: input.runId,
    });
    return 'claimed';
  });
}

export const claimScheduleTrigger = (db: Database, input: ScheduleTriggerWrite) =>
  admitScheduleRun(db, { mode: 'trigger', ...input });
export const scheduleRetryExists = (db: DbHandle, previousRunId: string) =>
  c.existsWhere(db, s.agentRuns, eq(s.agentRuns.retryOfRunId, previousRunId));
export const claimScheduleRetry = (db: Database, input: ScheduleRetryWrite) =>
  admitScheduleRun(db, { mode: 'retry', ...input });
