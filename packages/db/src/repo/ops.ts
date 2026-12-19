import { AppError, fail, isAppError } from '@agentport/core';
import {
  type AccessFilter,
  ACTIVE_RUN_STATUSES,
  errorText,
  FAILED_RUN_STATUSES,
  FINISHED_RUN_STATUSES,
  type NotificationKind,
  RETENTION_DEFAULTS,
  type RetentionUpdate,
  TERMINAL_RUN_STATUSES,
} from '@agentport/shared';
import {
  and,
  type AnyColumn,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sql';

import type { Database, DatabaseClient, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { maintainedAgentScopeWhere } from './access.js';
import { getAgentServerIds, getAgentVersion, isAgentInactive } from './agents.js';
import * as C from './crud.js';
import { assertRunBudget } from './governance.js';
import { providerUsageByPeriod } from './platform.js';
import { consumePolicyApproval, linkPolicyApprovalToRun, POLICY_APPROVAL_STALE_MESSAGE } from './security.js';

export * from './ops-audit.js';

const {
  agentRuns: ar,
  agentSchedules: asch,
  agents: ag,
  agentVersions: av,
  approvalRequests: apr,
  channelMessages: chm,
  conversations: cv,
  evalRuns: er,
  memoryReviews: mr,
  messages: msg,
  notifications: ntf,
  platformSettings: ps,
  providerRequestLogs: prl,
} = S;

export type ScheduleRow = typeof asch.$inferSelect;
export type NotificationRow = typeof ntf.$inferSelect;

// ── Advisory locks ────────────────────────────────────────────────────────────

const { AGENT_BINDINGS_LOCK_KEY, createNotification, keysetPage, lockXactShared } = C;

export const memoryTargetLockKey = (
  target: { kind: 'personal' } | { kind: 'agent_memory' | 'agent_rule'; agentId: string },
  userId: string,
) => (target.kind === 'personal' ? `user:${userId}` : `agent:${target.agentId}`);

const svcErr = (message: string, cause?: unknown) =>
  new AppError('SERVICE_UNAVAILABLE', message, { cause, retryable: true });

function delayReject(ms: number, build: () => Error) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(build()), ms);
    timer.unref?.();
  });
  return { promise, clear: () => clearTimeout(timer) };
}

export async function withAdvisoryLock<T>(
  databaseClient: DatabaseClient,
  key: string,
  fn: (db: Database) => Promise<T>,
  opts?:
    | number
    | {
        holdTimeoutMs?: number | undefined;
        timeoutMessage?: string | undefined;
        controlTimeoutMs?: number | undefined;
      },
): Promise<T> {
  const o = typeof opts === 'object' ? opts : undefined;
  const holdTimeoutMs = typeof opts === 'number' ? opts : o?.holdTimeoutMs;
  const timeoutMessage = o?.timeoutMessage ?? '删除操作超过持锁时间上限，操作未完成';
  const controlTimeoutMs = o?.controlTimeoutMs ?? 5_000;
  const controlTimeout = o?.controlTimeoutMs !== undefined ? `${o.controlTimeoutMs}ms` : '5s';
  const client = await databaseClient.reserve().catch((err: unknown) => {
    throw svcErr('无法取得数据库锁，操作未执行', err);
  });
  let released = false;
  let closing: Promise<void> | undefined;
  let broken: Error | undefined;
  let saved = { s: '0', l: '0' };
  let lockHeld = false;
  let callbackStarted = false;
  let hold: ReturnType<typeof delayReject> | undefined;

  const releaseOnce = (destroy: boolean) => {
    if (released) return;
    released = true;
    closing = destroy ? client.close({ timeout: 0 }) : client.release();
    void closing.catch(() => undefined);
  };
  const destroyControl = (message: string, cause?: unknown) => {
    broken ??= cause instanceof Error ? cause : new Error(String(cause));
    releaseOnce(true);
    return svcErr(message, cause);
  };
  const control = async <R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: string[],
  ) => {
    if (released) throw svcErr('数据库连接已销毁，操作未执行');
    const dl = delayReject(controlTimeoutMs, () =>
      destroyControl(
        `数据库锁控制查询超过客户端 ${controlTimeout} 截止，连接已销毁`,
        new Error('control query client deadline exceeded'),
      ),
    );
    try {
      return await Promise.race([
        client.unsafe<R[]>(text, values).catch((err) => {
          throw destroyControl('数据库锁控制查询失败，连接已销毁', err);
        }),
        dl.promise,
      ]);
    } finally {
      dl.clear();
    }
  };
  const setTimeouts = (st: string, lt?: string) =>
    lt === undefined
      ? control('select set_config($1, $2, false)', ['statement_timeout', st])
      : control('select set_config($1, $2, false), set_config($3, $4, false)', [
          'statement_timeout',
          st,
          'lock_timeout',
          lt,
        ]);
  const bounded = <V>(p: Promise<V>) => (hold ? Promise.race([p, hold.promise]) : p);

  let result: T | undefined;
  let primaryError: unknown;
  let cleanupError: unknown;
  try {
    const [cur] = await control<{ s: string; l: string }>(
      "select current_setting('statement_timeout') as s, current_setting('lock_timeout') as l",
    );
    saved = { s: cur?.s ?? '0', l: cur?.l ?? '0' };
    await setTimeouts(controlTimeout, controlTimeout);
    await control('select pg_advisory_lock(hashtext($1))', [key]);
    lockHeld = true;
    if (holdTimeoutMs !== undefined)
      hold = delayReject(holdTimeoutMs, () => destroyControl(timeoutMessage, new Error('hold deadline exceeded')));
    await bounded(setTimeouts(saved.s));
    if (broken) throw svcErr('数据库连接在取锁后断开，操作未执行', broken);
    callbackStarted = true;
    const callback = Promise.resolve(fn(drizzle(client, { schema: S.schema })));
    void callback.catch(() => undefined);
    result = await bounded(callback);
    if (broken) throw svcErr('数据库连接在操作期间断开，操作未完成', broken);
  } catch (err) {
    primaryError = !callbackStarted && !(err instanceof AppError) ? svcErr('无法取得数据库锁，操作未执行', err) : err;
  }

  if (!released) {
    try {
      if (broken) throw svcErr('数据库连接已失效，取消解锁并销毁连接', broken);
      if (!lockHeld) throw svcErr('无法取得数据库锁，操作未执行');
      await bounded(setTimeouts(controlTimeout));
      const [u] = await bounded(
        control<{ unlocked: boolean }>('select pg_advisory_unlock(hashtext($1)) as unlocked', [key]),
      );
      if (u?.unlocked !== true) throw svcErr('数据库会话锁未按预期释放');
      await bounded(setTimeouts(saved.s, saved.l));
      if (broken) throw svcErr('数据库连接在解锁后失效，操作结果按服务失败处理', broken);
    } catch (err) {
      cleanupError = err;
    }
  }
  hold?.clear();
  releaseOnce(cleanupError !== undefined);
  if (closing) {
    try {
      await closing;
    } catch (err) {
      cleanupError ??= err;
    }
  }
  if (primaryError !== undefined) {
    const thrown =
      broken && !(primaryError instanceof AppError)
        ? svcErr('数据库连接在操作期间断开，操作未完成', primaryError)
        : primaryError instanceof Error
          ? primaryError
          : new Error(errorText(primaryError), { cause: primaryError });
    if (cleanupError !== undefined)
      Object.defineProperty(thrown, 'cleanupError', { value: cleanupError, enumerable: false, configurable: true });
    throw thrown;
  }
  if (cleanupError !== undefined)
    throw cleanupError instanceof AppError ? cleanupError : svcErr('数据库连接清理失败，操作可能未完成', cleanupError);
  return result as T;
}

export const locks = { AGENT_BINDINGS_LOCK_KEY, memoryTargetLockKey, withAdvisoryLock };

// ── Notifications ─────────────────────────────────────────────────────────────

export { createNotification } from './crud.js';

export const createScheduleFailedNotification = (
  db: DbHandle,
  i: { businessId: string; scheduleId: string; runId: string; title: string; body: string },
) =>
  createNotification(db, {
    businessId: i.businessId,
    kind: 'schedule_failed',
    title: i.title,
    body: i.body,
    link: '/schedules',
    sourceId: `schedule-failed:${i.scheduleId}:${i.runId}`,
  });

export const listNotifications = (
  db: Database,
  i: { businessId: string; unreadOnly: boolean; cursor?: string; limit: number },
) =>
  C.listKeyset(db, ntf, {
    cursor: i.cursor,
    limit: i.limit,
    where: [eq(ntf.businessId, i.businessId), i.unreadOnly ? isNull(ntf.readAt) : undefined],
  });

export const countNotificationsByKindSince = async (db: DbHandle, kind: NotificationKind, since: Date) =>
  (
    await db
      .select({ total: sql<number>`count(distinct ${ntf.sourceId})::int` })
      .from(ntf)
      .where(and(eq(ntf.kind, kind), gte(ntf.createdAt, since)))
  )[0]?.total ?? 0;

export const unreadCount = (db: Database, businessId: string) =>
  C.countWhere(db, ntf, eq(ntf.businessId, businessId), isNull(ntf.readAt));
export const markRead = (db: Database, businessId: string, id: string) =>
  C.updateExists(
    db,
    ntf,
    { readAt: sql`coalesce(${ntf.readAt}, now())` },
    eq(ntf.id, id),
    eq(ntf.businessId, businessId),
  );
export const markBySource = (db: DbHandle, kind: NotificationKind, sourceId: string) =>
  C.updateCount(db, ntf, { readAt: sql`now()` }, eq(ntf.kind, kind), eq(ntf.sourceId, sourceId), isNull(ntf.readAt));
export const markAllRead = (db: Database, businessId: string) =>
  C.updateCount(db, ntf, { readAt: sql`now()` }, eq(ntf.businessId, businessId), isNull(ntf.readAt));

export const notifications = {
  createNotification,
  createScheduleFailedNotification,
  listNotifications,
  countNotificationsByKindSince,
  unreadCount,
  markRead,
  markBySource,
  markAllRead,
};

// ── Dashboard & Observability ─────────────────────────────────────────────────

export async function listPendingApprovals(db: Database) {
  const rows = await db
    .select({
      runId: apr.runId,
      agentId: ar.agentId,
      agentName: ag.name,
      serverId: apr.serverId,
      toolName: apr.toolName,
      createdAt: apr.createdAt,
      expiresAt: apr.expiresAt,
    })
    .from(apr)
    .innerJoin(ar, eq(ar.id, apr.runId))
    .leftJoin(ag, eq(ag.id, ar.agentId))
    .where(
      and(
        isNotNull(apr.runId),
        isNotNull(apr.decisionHash),
        isNull(apr.supersededAt),
        isNull(apr.approvedAt),
        isNull(apr.deniedAt),
        sql`(${apr.expiresAt} is null or ${apr.expiresAt} > now())`,
        inArray(ar.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
    .orderBy(asc(apr.createdAt));
  return rows.flatMap((r) => (r.runId === null ? [] : [{ ...r, runId: r.runId }]));
}

export const listRecentFailedRuns = (db: Database, limit = 20) =>
  db
    .select({ runId: ar.id, agentId: ar.agentId, agentName: ag.name, error: ar.error, endedAt: ar.endedAt })
    .from(ar)
    .leftJoin(ag, eq(ag.id, ar.agentId))
    .where(inArray(ar.status, [...FAILED_RUN_STATUSES]))
    .orderBy(desc(ar.endedAt))
    .limit(limit);

const cntWhere = (cond: SQL) => sql<number>`count(*) filter (where ${cond})::int`;
const pctLat = (p: number, cond?: SQL) =>
  cond
    ? sql<
        number | null
      >`percentile_cont(${sql.raw(String(p))}) within group (order by ${ar.latencyMs}) filter (where ${cond})`
    : sql<number | null>`percentile_cont(${sql.raw(String(p))}) within group (order by ${ar.latencyMs})`;

export async function agentStats(db: Database, agentId: string, since: Date) {
  const utcDay = sql`date_trunc('day', ${ar.createdAt} AT TIME ZONE 'UTC')`;
  const cond = and(eq(ar.agentId, agentId), sql`${ar.createdAt} >= ${since.toISOString()}`);
  const [aggRows, daily] = await Promise.all([
    db
      .select({
        runCount: sql<number>`count(*)::int`,
        running: cntWhere(eq(ar.status, 'running')),
        failed: cntWhere(inArray(ar.status, [...FAILED_RUN_STATUSES])),
        succeeded: cntWhere(eq(ar.status, 'succeeded')),
        totalCost: sql<number>`coalesce(sum(${ar.costUsd}), 0)::float`,
        totalTokens: sql<number>`coalesce(sum(coalesce(${ar.inputTokens},0)::bigint + coalesce(${ar.outputTokens},0)::bigint), 0)::float8`,
        latencyP50: pctLat(0.5),
        latencyP99: pctLat(0.99),
        lastRunStartTime: sql<Date | null>`max(${ar.startedAt})`,
      })
      .from(ar)
      .where(cond),
    db
      .select({
        day: sql<string>`to_char(${utcDay}, 'YYYY-MM-DD')`,
        runs: sql<number>`count(*)::int`,
        cost: sql<number>`coalesce(sum(${ar.costUsd}), 0)::float`,
      })
      .from(ar)
      .where(cond)
      .groupBy(utcDay)
      .orderBy(utcDay),
  ]);
  return { agg: C.mustFirst(aggRows, 'agentStats'), daily };
}

export async function runWindowStats(db: DbHandle, since: Date) {
  const fin = inArray(ar.status, [...FINISHED_RUN_STATUSES]);
  return C.mustFirst(
    await db
      .select({
        total: sql<number>`count(*)::int`,
        finished: cntWhere(fin),
        succeeded: cntWhere(eq(ar.status, 'succeeded')),
        failed: cntWhere(eq(ar.status, 'failed')),
        timeout: cntWhere(eq(ar.status, 'timeout')),
        cancelled: cntWhere(eq(ar.status, 'cancelled')),
        running: cntWhere(eq(ar.status, 'running')),
        p50LatencyMs: pctLat(0.5, fin),
        p95LatencyMs: pctLat(0.95, fin),
        p99LatencyMs: pctLat(0.99, fin),
        latencySamples: sql<number>`count(${ar.latencyMs}) filter (where ${fin})::int`,
        costUsd: sql<number>`coalesce(sum(${ar.costUsd}), 0)::float`,
        inputTokens: sql<number>`coalesce(sum(${ar.inputTokens}), 0)::float`,
        outputTokens: sql<number>`coalesce(sum(${ar.outputTokens}), 0)::float`,
      })
      .from(ar)
      .where(or(gte(ar.startedAt, since), and(isNull(ar.startedAt), gte(ar.createdAt, since)))),
    'runWindowStats',
  );
}

export async function providerWindowStats(db: DbHandle, since: Date) {
  const [logRows, usageRows] = await Promise.all([
    db
      .select({
        providerId: prl.providerId,
        requests: count(),
        errors: cntWhere(sql`${prl.statusCode} >= 400 or ${prl.errorKind} is not null`),
      })
      .from(prl)
      .where(gte(prl.createdAt, since))
      .groupBy(prl.providerId),
    providerUsageByPeriod(db, since, new Date()),
  ]);
  const logsById = new Map(logRows.map((r) => [r.providerId, r]));
  const usageById = new Map(usageRows.map(({ providerId, costUsd }) => [providerId, costUsd]));
  return [...new Set([...logsById.keys(), ...usageById.keys()])].map((providerId) => ({
    providerId,
    requests: logsById.get(providerId)?.requests ?? 0,
    errors: logsById.get(providerId)?.errors ?? 0,
    costUsd: usageById.get(providerId) ?? 0,
  }));
}

// ── Retention settings ────────────────────────────────────────────────────────

const retCols = {
  runDays: ps.retentionRunDays,
  messageDays: ps.retentionMessageDays,
  agentVersions: ps.retentionAgentVersions,
  updatedAt: ps.updatedAt,
  updatedBy: ps.updatedBy,
};

export const getRetentionSettings = async (db: DbHandle) =>
  C.first(await db.select(retCols).from(ps).where(eq(ps.id, 'singleton')).limit(1));

export async function upsertRetentionSettings(db: Database, patch: RetentionUpdate, updatedBy: string) {
  const cur = await getRetentionSettings(db);
  const vals = {
    retentionRunDays: patch.runDays ?? cur?.runDays ?? RETENTION_DEFAULTS.runDays,
    retentionMessageDays: patch.messageDays ?? cur?.messageDays ?? RETENTION_DEFAULTS.messageDays,
    retentionAgentVersions: patch.agentVersions ?? cur?.agentVersions ?? RETENTION_DEFAULTS.agentVersions,
    updatedBy,
  };
  return C.mustFirst(
    await db
      .insert(ps)
      .values({ id: 'singleton', ...vals })
      .onConflictDoUpdate({ target: ps.id, set: { ...vals, updatedAt: new Date() } })
      .returning(retCols),
  );
}

export async function ensureRetentionDefaults(
  db: Database,
  d: { runDays: number; messageDays: number; agentVersions: number },
) {
  await C.insertIgnore(db, ps, {
    id: 'singleton',
    retentionRunDays: d.runDays,
    retentionMessageDays: d.messageDays,
    retentionAgentVersions: d.agentVersions,
  });
}

// ── Schedules ─────────────────────────────────────────────────────────────────

type ScheduleWrite = Pick<
  ScheduleRow,
  'agentId' | 'name' | 'cron' | 'timezone' | 'missedPolicy' | 'prompt' | 'enabled' | 'createdBy' | 'executeAsBusinessId'
>;

export const createSchedule = (db: DbHandle, input: ScheduleWrite) =>
  C.insertOne(db, asch, { id: newId('schedule'), ...input });
export const getSchedule = (db: DbHandle, id: string) => C.getById(db, asch, id);
export const deleteSchedule = (db: Database, id: string) => C.deleteById(db, asch, id);
export const scheduleRetryExists = (db: DbHandle, previousRunId: string) =>
  C.existsWhere(db, ar, eq(ar.retryOfRunId, previousRunId));

export const listSchedules = (db: Database, i: { access: AccessFilter; cursor?: string; limit: number }) =>
  keysetPage(db, {
    table: asch,
    cursor: i.cursor,
    limit: i.limit,
    where: [maintainedAgentScopeWhere(i.access, asch.agentId)],
    load: ({ where, limit }) =>
      db
        .select({ ...getTableColumns(asch), agentName: ag.name })
        .from(asch)
        .leftJoin(ag, eq(ag.id, asch.agentId))
        .where(where)
        .orderBy(desc(asch.createdAt), desc(asch.id))
        .limit(limit),
  });

export const updateSchedule = (
  db: Database,
  id: string,
  patch: Partial<Omit<ScheduleWrite, 'agentId'>>,
  expectedUpdatedAt?: string,
) => {
  const { name, cron, timezone, missedPolicy, prompt, enabled } = patch;
  return C.updateFresh(
    db,
    asch,
    id,
    C.patchFields({ name, cron, timezone, missedPolicy, prompt, enabled }),
    expectedUpdatedAt !== undefined ? new Date(expectedUpdatedAt) : undefined,
    '该定时任务已被修改，请刷新后重试',
  );
};

export const listSchedulesForSync = (db: Database) =>
  db.select(C.pickCols(asch, 'id', 'cron', 'enabled', 'timezone', 'missedPolicy', 'lastRunAt', 'createdAt')).from(asch);

const schedRunCols = C.pickCols(
  ar,
  'id',
  'status',
  'createdAt',
  'startedAt',
  'endedAt',
  'latencyMs',
  'error',
  'errorKind',
  'costUsd',
);

export const listScheduleRuns = (db: Database, scheduleId: string, limit: number) =>
  db
    .select(schedRunCols)
    .from(ar)
    .where(eq(ar.scheduleId, scheduleId))
    .orderBy(desc(ar.createdAt), desc(ar.id))
    .limit(limit);

export const getScheduleRun = async (db: Database, scheduleId: string, runId: string) =>
  C.first(
    await db
      .select(schedRunCols)
      .from(ar)
      .where(and(eq(ar.scheduleId, scheduleId), eq(ar.id, runId)))
      .limit(1),
  );

type ScheduleRunBase = { scheduleId: string; runId: string; conversationId: string; messageId: string; prompt: string };
type ScheduleTriggerWrite = ScheduleRunBase & { triggerAt: number; recordedAt?: number };
type ScheduleRetryWrite = ScheduleRunBase & { previousRunId: string; consumePolicyApprovalId?: string };

function admitScheduleRun(
  db: Database,
  i: ({ mode: 'trigger' } & ScheduleTriggerWrite) | ({ mode: 'retry' } & ScheduleRetryWrite),
) {
  return db.transaction(async (tx) => {
    const agentId = await C.val(
      tx,
      asch,
      asch.agentId,
      eq(asch.id, i.scheduleId),
      i.mode === 'retry' ? eq(asch.enabled, true) : undefined,
    );
    if (!agentId) return 'duplicate' as const;
    await lockXactShared(tx, AGENT_BINDINGS_LOCK_KEY);
    const publishedVersion = await C.val(tx, ag, ag.publishedVersion, eq(ag.id, agentId));
    const def =
      publishedVersion === null ? null : ((await getAgentVersion(tx, agentId, publishedVersion))?.definition ?? null);
    await C.lockAgentTree(tx, agentId, def?.agent.subAgentIds);
    const agent = await C.getById(tx, ag, agentId);
    const inactive = !agent || isAgentInactive(agent) || !agent.enabled;
    const schedule =
      i.mode === 'retry'
        ? await C.forShare(tx, asch, eq(asch.id, i.scheduleId), eq(asch.enabled, true))
        : inactive
          ? null
          : await C.forUpd(
              tx,
              asch,
              eq(asch.id, i.scheduleId),
              eq(asch.enabled, true),
              sql`(${asch.lastRunAt} is null or ${asch.lastRunAt} < ${new Date(i.triggerAt).toISOString()})`,
            );
    if (i.mode === 'trigger' && inactive) return 'agent_disabled' as const;
    if (!schedule) return 'duplicate' as const;
    if (inactive) return 'agent_disabled' as const;
    let departmentId: string | null;
    try {
      departmentId = await assertRunBudget(tx, {
        agentId: schedule.agentId,
        initiatedBy: schedule.executeAsBusinessId,
        definition: def,
      });
    } catch (error) {
      if (isAppError(error) && error.code === 'BUDGET_EXCEEDED') return 'budget_exceeded' as const;
      throw error;
    }
    if (i.mode === 'trigger') {
      await C.updateById(tx, asch, i.scheduleId, { lastRunAt: new Date(i.recordedAt ?? i.triggerAt) });
    }
    await tx.insert(cv).values({
      id: i.conversationId,
      agentId: schedule.agentId,
      title: `定时: ${schedule.name}`.slice(0, 80),
      createdBy: schedule.executeAsBusinessId,
    });
    const runVals = {
      id: i.runId,
      conversationId: i.conversationId,
      agentId: schedule.agentId,
      scheduleId: i.scheduleId,
      status: 'queued' as const,
      trigger: 'schedule' as const,
      subjectKind: 'user' as const,
      initiatedBy: schedule.executeAsBusinessId,
      agentVersion: publishedVersion,
      model: def?.agent.model ?? agent.model,
      departmentId,
      serverIds: def === null ? await getAgentServerIds(tx, schedule.agentId) : def.agent.serverIds,
      ...(i.mode === 'retry' ? { retryOfRunId: i.previousRunId } : {}),
    };
    if (i.mode === 'retry') {
      if (!(await C.insertIgnore(tx, ar, runVals))) {
        await tx.delete(cv).where(eq(cv.id, i.conversationId));
        return 'duplicate' as const;
      }
      if (i.consumePolicyApprovalId !== undefined) {
        if ((await consumePolicyApproval(tx, i.consumePolicyApprovalId)) === null)
          fail('CONTENT_APPROVAL_REQUIRED', POLICY_APPROVAL_STALE_MESSAGE);
        await linkPolicyApprovalToRun(tx, i.consumePolicyApprovalId, i.runId);
      }
    } else {
      await tx.insert(ar).values(runVals);
    }
    await tx.insert(msg).values({
      id: i.messageId,
      conversationId: i.conversationId,
      role: 'user',
      senderBusinessId: schedule.executeAsBusinessId,
      content: { type: 'text', text: i.prompt },
      runId: i.runId,
    });
    return 'claimed' as const;
  });
}

export const claimScheduleTrigger = (db: Database, i: ScheduleTriggerWrite) =>
  admitScheduleRun(db, { mode: 'trigger', ...i });
export const claimScheduleRetry = (db: Database, i: ScheduleRetryWrite) =>
  admitScheduleRun(db, { mode: 'retry', ...i });

// ── Maintenance pruning ───────────────────────────────────────────────────────

const joinStatuses = (list: readonly string[]) =>
  sql.join(
    list.map((s) => sql`${s}`),
    sql`, `,
  );
const ACTIVE_SQL = joinStatuses(ACTIVE_RUN_STATUSES);
const TERMINAL_SQL = joinStatuses(TERMINAL_RUN_STATUSES);
const olderThan = (col: AnyColumn | SQL, days: number) => sql`${col} < now() - make_interval(days => ${days})`;
const attLen = (col: AnyColumn | SQL) =>
  sql`coalesce(case when jsonb_typeof(${col}->'attachments') = 'array' then jsonb_array_length(${col}->'attachments') else 0 end, 0)`;

function positive(v: number, name: string) {
  if (!Number.isInteger(v) || v < 1) fail('INVALID_INPUT', `${name} must be a positive integer, got ${v}`);
  return v;
}

const pruneBatchedSql = (db: Database, olderThanDays: number, build: (days: number, limit: number) => SQL) => {
  const days = positive(olderThanDays, 'olderThanDays');
  return C.pruneInBatches(async (limit) => C.execCount(await db.execute(build(days, limit))));
};

export async function pruneAgentVersions(db: Database, keepPerAgent: number) {
  const keep = positive(keepPerAgent, 'keepPerAgent');
  const subRef = sql`jsonb_build_array(jsonb_build_object('id', ${av.agentId}, 'publishedVersion', ${av.version}))`;
  return C.execCount(
    await db.execute(sql`delete from ${av}
      where ${av.id} in (select id from (select ${av.id} as id, row_number() over (partition by ${av.agentId} order by ${av.version} desc) as rn from ${av}) r where rn > ${keep})
        and not exists (select 1 from agents a where a.id = ${av.agentId} and a.published_version = ${av.version})
        and not exists (select 1 from ${ar} r where r.agent_id = ${av.agentId} and r.agent_version = ${av.version} and r.status in (${ACTIVE_SQL}))
        and not exists (select 1 from ${av} p join ${ag} a on a.id = p.agent_id and a.published_version = p.version where p.definition->'resources'->'subAgents' @> ${subRef})
        and not exists (select 1 from ${ar} r where r.status in (${ACTIVE_SQL}) and r.definition_snapshot->'resources'->'subAgents' @> ${subRef})
        and not exists (select 1 from ${ar} r join ${av} p on p.agent_id = r.agent_id and p.version = r.agent_version where r.status in (${ACTIVE_SQL}) and p.definition->'resources'->'subAgents' @> ${subRef})
        and not exists (select 1 from ${er} e where e.status = 'running' and e.definition_snapshot->'resources'->'subAgents' @> ${subRef})`),
  );
}

const reviewProtectedMsg = (convCol: AnyColumn | SQL, idCol: AnyColumn | SQL) => {
  const byConv = sql`rev.sources @> jsonb_build_array(jsonb_build_object('conversationId', ${convCol}))`;
  const byAnchor = sql`(rev.sources @> jsonb_build_array(jsonb_build_object('conversationId', ${convCol}, 'fromMessageId', ${idCol})) or rev.sources @> jsonb_build_array(jsonb_build_object('conversationId', ${convCol}, 'throughMessageId', ${idCol})))`;
  const byEv = sql`(rev.proposal is not null and rev.proposal->'evidence' @> jsonb_build_array(jsonb_build_object('messageId', ${idCol})))`;
  return sql`exists (select 1 from ${mr} rev where rev.decision in ('pending', 'applied') and (${byEv} or (rev.decision = 'pending' and ${byConv}) or (rev.decision = 'applied' and ${byAnchor})))`;
};

export async function pruneRuns(db: Database, olderThanDays: number, opts: { retainedMessageIds?: string[] } = {}) {
  const days = positive(olderThanDays, 'olderThanDays');
  const retained = sql`${msg.id} = any(${sql.param(db.$client.array(opts.retainedMessageIds ?? [], 'TEXT'))}::text[])`;
  const hasAtt = sql`${attLen(msg.content)} > 0`;
  const keepMsg = sql`(${retained} or (${msg.role} = 'user' and ${hasAtt}) or ${reviewProtectedMsg(msg.conversationId, msg.id)})`;
  let runs = 0;
  let messages = 0;
  while (true) {
    const [row] = await db.execute(sql`
      with doomed as (select r.id from ${ar} r where r.status in (${TERMINAL_SQL})
        and (r.started_at is null or r.started_at < date_trunc('month', now(), 'UTC') or (r.provider_id is null and r.served_provider_id is null))
        and ${olderThan(sql`coalesce(r.ended_at, r.started_at)`, days)}
        and not exists (select 1 from ${mr} rev where rev.run_id = r.id)
        limit ${C.PRUNE_BATCH}),
      detached as (update ${msg} set run_id = null where ${msg.runId} in (select id from doomed) and ${keepMsg} returning 1),
      deleted as (delete from ${msg} where ${msg.runId} in (select id from doomed) and not ${keepMsg} returning 1),
      pruned as (delete from ${ar} where ${ar.id} in (select id from doomed) returning 1)
      select (select count(*)::int from deleted) as messages, (select count(*)::int from pruned) as runs`);
    const batchRuns = Number(row?.runs ?? 0);
    runs += batchRuns;
    messages += Number(row?.messages ?? 0);
    if (batchRuns < C.PRUNE_BATCH) return { runs, messages };
  }
}

export function pruneOrphanMessages(db: Database, olderThanDays: number, opts: { retainedMessageIds?: string[] } = {}) {
  const retained = sql`${sql.param(db.$client.array(opts.retainedMessageIds ?? [], 'TEXT'))}::text[]`;
  return pruneBatchedSql(
    db,
    olderThanDays,
    (days, limit) => sql`delete from ${msg} where ${msg.id} in (select m.id from ${msg} m
      where m.run_id is null and ${olderThan(sql`m.created_at`, days)} and not (m.id = any(${retained})) and ${attLen(sql`m.content`)} = 0
        and not exists (select 1 from conversations c where c.id = m.conversation_id and c.branch_of_message_id is not null)
        and not ${reviewProtectedMsg(sql`m.conversation_id`, sql`m.id`)} limit ${limit})`,
  );
}

export const pruneOpenUiApprovals = (db: Database, olderThanDays: number) =>
  pruneBatchedSql(
    db,
    olderThanDays,
    (days, limit) => sql`delete from ${apr} where ${apr.id} in (select a.id from ${apr} a
      where a.run_id is null and ${olderThan(sql`a.created_at`, days)}
        and (a.expires_at is null or a.expires_at <= now()) and (a.authorization_expires_at is null or a.authorization_expires_at <= now()) limit ${limit})`,
  );

export async function pruneChannelMessages(db: Database, olderThanDays: number) {
  const days = positive(olderThanDays, 'olderThanDays');
  const out: { id: string; channelId: string }[] = [];
  while (true) {
    const sub = db.select({ id: chm.id }).from(chm).where(olderThan(chm.createdAt, days)).limit(C.PRUNE_BATCH);
    const batch = await db.delete(chm).where(inArray(chm.id, sub)).returning({ id: chm.id, channelId: chm.channelId });
    out.push(...batch);
    if (batch.length < C.PRUNE_BATCH) return out;
  }
}
