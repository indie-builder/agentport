import { AppError, canonicalJson, fail, isAppError, sha256Hex } from '@agentport/core';
import {
  type AccessFilter,
  ACTIVE_RUN_STATUSES,
  type AuditActorKind,
  type AuditStatus,
  FAILED_RUN_STATUSES,
  FINISHED_RUN_STATUSES,
  type NotificationKind,
  RETENTION_DEFAULTS,
  type RetentionUpdate,
  TERMINAL_RUN_STATUSES,
} from '@agentport/shared';
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sql';

import type { Database, DatabaseClient, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { maintainedAgentScopeWhere } from './access.js';
import { getAgentServerIds, getAgentVersion, isAgentInactive } from './agents.js';
import * as C from './crud.js';
import { keysetBound, keysetPage } from './crud.js';
import { assertRunBudget, getDepartmentIdForBusinessId } from './governance.js';
import { likePrefix } from './like.js';
import { providerUsageByPeriod } from './platform.js';
import { consumePolicyApproval, linkPolicyApprovalToRun, POLICY_APPROVAL_STALE_MESSAGE } from './security.js';

const {
  agentRuns: ar,
  agentSchedules: asch,
  agents: ag,
  agentVersions: av,
  approvalRequests: apr,
  auditLog: al,
  channelMessages: chm,
  conversations: cv,
  evalRuns: er,
  messages: msg,
  notifications: ntf,
  platformSettings: ps,
  providerRequestLogs: prl,
} = S;

export type ScheduleRow = typeof asch.$inferSelect;
export type NotificationRow = typeof ntf.$inferSelect;

// ── Advisory locks ────────────────────────────────────────────────────────────

const { AGENT_BINDINGS_LOCK_KEY, lockAuditChain } = C;

const lockXactShared = (tx: Transaction, key: string) =>
  tx.execute(sql`select pg_advisory_xact_lock_shared(hashtext(${key}))`);

export const memoryTargetLockKey = (
  target: { kind: 'personal' } | { kind: 'agent_memory' | 'agent_rule'; agentId: string },
  userId: string,
) => (target.kind === 'personal' ? `user:${userId}` : `agent:${target.agentId}`);

const svcErr = (message: string, cause?: unknown) =>
  new AppError('SERVICE_UNAVAILABLE', message, { cause, retryable: true });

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
  const holdTimeoutMs = typeof opts === 'number' ? opts : opts?.holdTimeoutMs;
  const timeoutMessage =
    (typeof opts === 'object' ? opts.timeoutMessage : undefined) ?? '删除操作超过持锁时间上限，操作未完成';
  const controlTimeoutMs = (typeof opts === 'object' ? opts.controlTimeoutMs : undefined) ?? 5_000;
  const controlTimeout =
    typeof opts === 'object' && opts.controlTimeoutMs !== undefined ? `${opts.controlTimeoutMs}ms` : '5s';
  const client = await databaseClient.reserve().catch((err: unknown) => {
    throw svcErr('无法取得数据库锁，操作未执行', err);
  });
  let released = false;
  let closing: Promise<void> | undefined;
  let broken: Error | undefined;
  let statementTimeout: string | undefined;
  let lockTimeout: string | undefined;
  let lockHeld = false;
  let callbackStarted = false;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let holdDeadline: Promise<never> | undefined;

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
  const control = <R extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: string[]) => {
    if (released) return Promise.reject(svcErr('数据库连接已销毁，操作未执行'));
    return new Promise<R[]>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            destroyControl(
              `数据库锁控制查询超过客户端 ${controlTimeout} 截止，连接已销毁`,
              new Error('control query client deadline exceeded'),
            ),
          ),
        controlTimeoutMs,
      );
      timer.unref?.();
      client.unsafe<R[]>(text, values).then(
        (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        (err) => {
          clearTimeout(timer);
          reject(destroyControl('数据库锁控制查询失败，连接已销毁', err));
        },
      );
    });
  };
  const readSetting = async (name: string) =>
    (await control<{ value: string }>('select current_setting($1) as value', [name]))[0]?.value ?? '0';
  const setSetting = (name: string, value: string) => control('select set_config($1, $2, false)', [name, value]);
  const bounded = <V>(p: Promise<V>) => (holdDeadline === undefined ? p : Promise.race([p, holdDeadline]));

  let result: T | undefined;
  let primaryError: unknown;
  let cleanupError: unknown;
  try {
    statementTimeout = await readSetting('statement_timeout');
    lockTimeout = await readSetting('lock_timeout');
    await setSetting('statement_timeout', controlTimeout);
    await setSetting('lock_timeout', controlTimeout);
    await control('select pg_advisory_lock(hashtext($1))', [key]);
    lockHeld = true;
    if (holdTimeoutMs !== undefined) {
      holdDeadline = new Promise<never>((_, reject) => {
        holdTimer = setTimeout(
          () => reject(destroyControl(timeoutMessage, new Error('hold deadline exceeded'))),
          holdTimeoutMs,
        );
        holdTimer.unref?.();
      });
    }
    await bounded(setSetting('statement_timeout', statementTimeout));
    if (broken !== undefined) throw svcErr('数据库连接在取锁后断开，操作未执行', broken);
    callbackStarted = true;
    const callback = Promise.resolve(fn(drizzle(client, { schema: S.schema })));
    void callback.catch(() => undefined);
    result = await bounded(callback);
    if (broken !== undefined) throw svcErr('数据库连接在操作期间断开，操作未完成', broken);
  } catch (err) {
    primaryError = !callbackStarted && !(err instanceof AppError) ? svcErr('无法取得数据库锁，操作未执行', err) : err;
  }

  if (!released) {
    try {
      if (broken !== undefined) throw svcErr('数据库连接已失效，取消解锁并销毁连接', broken);
      if (!lockHeld) throw svcErr('无法取得数据库锁，操作未执行');
      await bounded(setSetting('statement_timeout', controlTimeout));
      const unlock = await bounded(
        control<{ unlocked: boolean }>('select pg_advisory_unlock(hashtext($1)) as unlocked', [key]),
      );
      if (unlock[0]?.unlocked !== true) throw svcErr('数据库会话锁未按预期释放');
      await bounded(setSetting('statement_timeout', statementTimeout ?? '0'));
      await bounded(setSetting('lock_timeout', lockTimeout ?? '0'));
      if (broken !== undefined) throw svcErr('数据库连接在解锁后失效，操作结果按服务失败处理', broken);
    } catch (err) {
      cleanupError = err;
    }
  }
  if (holdTimer !== undefined) clearTimeout(holdTimer);
  releaseOnce(cleanupError !== undefined);
  if (closing !== undefined) {
    try {
      await closing;
    } catch (err) {
      cleanupError ??= err;
    }
  }
  if (primaryError !== undefined) {
    const thrown =
      broken !== undefined && !(primaryError instanceof AppError)
        ? svcErr('数据库连接在操作期间断开，操作未完成', primaryError)
        : primaryError;
    if (cleanupError !== undefined && thrown instanceof Error)
      Object.defineProperty(thrown, 'cleanupError', {
        value: cleanupError,
        enumerable: false,
        configurable: true,
      });
    throw thrown;
  }
  if (cleanupError !== undefined)
    throw cleanupError instanceof AppError ? cleanupError : svcErr('数据库连接清理失败，操作可能未完成', cleanupError);
  return result as T;
}

export const locks = { AGENT_BINDINGS_LOCK_KEY, memoryTargetLockKey, withAdvisoryLock };

// ── Audit log ─────────────────────────────────────────────────────────────────

export type AuditEvent = {
  actor?: string;
  actorKind?: AuditActorKind;
  subjectBusinessId?: string;
  action: string;
  target?: string;
  input?: unknown;
  detail?: unknown;
  status: AuditStatus;
  durationMs?: number;
  requestId?: string;
  dedupeKey?: string;
};

export type AuditQuery = {
  action?: string;
  status?: AuditStatus;
  target?: string;
  actor?: string;
  actorKind?: AuditActorKind;
  since?: Date;
  limit?: number;
  before?: Date;
  beforeId?: string;
  afterSeq?: number;
  order?: 'asc' | 'desc';
};

export type AuditEntry = typeof al.$inferSelect & { detailType: string | null };

function digest(input: unknown): string | null {
  if (input == null) return null;
  try {
    const s = JSON.stringify(input);
    return s === undefined ? null : sha256Hex(s).slice(0, 32);
  } catch {
    return null;
  }
}

function detailValue(value: unknown): Record<string, string | null> | null {
  if (value == null) return null;
  const parsed: unknown = JSON.parse(JSON.stringify(value) ?? 'null');
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return Object.values(parsed).every((v) => typeof v === 'string' || v === null)
    ? (parsed as Record<string, string | null>)
    : null;
}

function chainHash(r: {
  prevHash: string | null;
  id: string;
  actor: string;
  actorKind: string;
  subjectBusinessId: string | null;
  action: string;
  target: string | null;
  inputDigest: string | null;
  status: string;
  durationMs: number | null;
  requestId: string | null;
  createdAt: Date;
  detail?: unknown;
}) {
  const base = [
    r.prevHash,
    r.id,
    r.actor,
    r.actorKind,
    r.subjectBusinessId,
    r.action,
    r.target,
    r.inputDigest,
    r.status,
    r.durationMs,
    r.requestId,
    r.createdAt.toISOString(),
  ];
  return sha256Hex(JSON.stringify(r.detail == null ? base : [2, ...base, canonicalJson(r.detail)]));
}

export async function writeAuditInTx(tx: Transaction, event: AuditEvent) {
  const row = {
    id: event.dedupeKey ?? newId('audit'),
    actor: event.actor ?? 'system',
    actorKind: event.actorKind ?? (event.actor && event.actor !== 'system' ? 'user' : 'service'),
    subjectBusinessId: event.subjectBusinessId ?? null,
    action: event.action,
    target: event.target ?? null,
    inputDigest: digest(event.input),
    detail: detailValue(event.detail),
    status: event.status,
    durationMs: event.durationMs ?? null,
    requestId: event.requestId ?? null,
    createdAt: new Date(),
  };
  await lockAuditChain(tx);
  const [last] = await tx
    .select({ hash: al.hash })
    .from(al)
    .where(isNotNull(al.hash))
    .orderBy(desc(al.chainSeq))
    .limit(1);
  const chained = { ...row, prevHash: last?.hash ?? null };
  const values = { ...chained, hash: chainHash(chained) };
  await (event.dedupeKey ? tx.insert(al).values(values).onConflictDoNothing() : tx.insert(al).values(values));
}

export async function writeAudit(
  db: DbHandle,
  logger: { warn: (obj: object, msg: string) => void },
  event: AuditEvent,
) {
  try {
    await db.transaction((tx) => writeAuditInTx(tx, event));
  } catch (err) {
    logger.warn({ err, action: event.action }, 'audit write failed');
  }
}

const auditCols = {
  ...getTableColumns(al),
  detailType: sql<string | null>`jsonb_typeof(${al.detail})`,
};

export async function verifyAuditChain(db: Database, opts: { afterSeq?: number; limit?: number } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 5000);
  const afterSeq = opts.afterSeq != null && opts.afterSeq > 0 ? opts.afterSeq : 0;
  let expectedPrev: string | null = null;
  let bound = gt(al.chainSeq, afterSeq);
  if (afterSeq > 0) {
    const [cur] = await db
      .select({ id: al.id, hash: al.hash })
      .from(al)
      .where(and(eq(al.chainSeq, afterSeq), isNotNull(al.hash)))
      .orderBy(asc(al.id))
      .limit(1);
    if (!cur || cur.hash === null)
      return { ok: false, checked: 0, brokenSeq: String(afterSeq), nextAfterSeq: null, complete: false };
    expectedPrev = cur.hash;
    bound = keysetBound(al, cur.id, al.chainSeq, 'asc');
  }
  const rows = await db
    .select(auditCols)
    .from(al)
    .where(and(isNotNull(al.hash), bound))
    .orderBy(asc(al.chainSeq), asc(al.id))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  let checked = 0;
  for (const r of page) {
    const detailOk = r.detailType === null || r.detailType === 'object';
    const detail = r.detailType === 'object' ? r.detail : null;
    if (!detailOk || r.prevHash !== expectedPrev || r.hash !== chainHash({ ...r, detail }))
      return { ok: false, checked, brokenSeq: String(r.chainSeq), nextAfterSeq: null, complete: false };
    expectedPrev = r.hash;
    checked += 1;
  }
  const last = page.at(-1);
  return {
    ok: true,
    checked,
    brokenSeq: null,
    nextAfterSeq: hasMore && last ? last.chainSeq : null,
    complete: !hasMore,
  };
}

const auditFilters = (q: AuditQuery): SQL[] =>
  [
    q.action ? likePrefix(al.action, q.action) : undefined,
    q.status ? eq(al.status, q.status) : undefined,
    q.target ? eq(al.target, q.target) : undefined,
    q.actor ? eq(al.actor, q.actor) : undefined,
    q.actorKind ? eq(al.actorKind, q.actorKind) : undefined,
    q.since ? gte(al.createdAt, q.since) : undefined,
    q.before ? lt(al.createdAt, q.before) : undefined,
  ].filter((c): c is SQL => c !== undefined);

export const listAuditPage = (db: Database, query: AuditQuery = {}) =>
  keysetPage(db, {
    table: al,
    cursor: query.beforeId,
    limit: Math.min(Math.max(query.limit ?? 100, 1), 1001),
    where: auditFilters(query),
    load: ({ where, limit }) =>
      db.select(auditCols).from(al).where(where).orderBy(desc(al.createdAt), desc(al.id)).limit(limit),
  });

export async function listAudit(
  db: Database,
  query?: AuditQuery & { beforeId?: never; afterSeq?: never },
): Promise<AuditEntry[]>;
export async function listAudit(db: Database, query: AuditQuery): Promise<AuditEntry[] | null>;
export async function listAudit(db: Database, query: AuditQuery = {}): Promise<AuditEntry[] | null> {
  if (query.beforeId !== undefined) return (await listAuditPage(db, query))?.items ?? null;
  const filters = auditFilters(query);
  if (query.afterSeq !== undefined && query.afterSeq > 0) {
    const [anchor] = await db
      .select({ id: al.id })
      .from(al)
      .where(and(...filters, eq(al.chainSeq, query.afterSeq)))
      .orderBy(asc(al.id))
      .limit(1);
    if (!anchor) return null;
    filters.push(keysetBound(al, anchor.id, al.chainSeq, 'asc'));
  }
  return db
    .select(auditCols)
    .from(al)
    .where(and(...filters))
    .orderBy(...(query.order === 'asc' ? [asc(al.chainSeq), asc(al.id)] : [desc(al.createdAt), desc(al.id)]))
    .limit(Math.min(Math.max(query.limit ?? 100, 1), 1001));
}

export const audit = { writeAudit, writeAuditInTx, verifyAuditChain, listAuditPage, listAudit };

// ── Notifications ─────────────────────────────────────────────────────────────

export { createNotification } from './crud.js';

const { createNotification } = C;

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

export async function countNotificationsByKindSince(db: DbHandle, kind: NotificationKind, since: Date) {
  const [r] = await db
    .select({ total: sql<number>`count(distinct ${ntf.sourceId})::int` })
    .from(ntf)
    .where(and(eq(ntf.kind, kind), gte(ntf.createdAt, since)));
  return r?.total ?? 0;
}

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
    .select({
      runId: ar.id,
      agentId: ar.agentId,
      agentName: ag.name,
      error: ar.error,
      endedAt: ar.endedAt,
    })
    .from(ar)
    .leftJoin(ag, eq(ag.id, ar.agentId))
    .where(inArray(ar.status, [...FAILED_RUN_STATUSES]))
    .orderBy(desc(ar.endedAt))
    .limit(limit);

export async function agentStats(db: Database, agentId: string, since: Date) {
  const utcDay = sql`date_trunc('day', ${ar.createdAt} AT TIME ZONE 'UTC')`;
  const cond = and(eq(ar.agentId, agentId), sql`${ar.createdAt} >= ${since.toISOString()}`);
  const [aggRows, daily] = await Promise.all([
    db
      .select({
        runCount: sql<number>`count(*)::int`,
        running: sql<number>`count(*) filter (where ${ar.status} = 'running')::int`,
        failed: sql<number>`count(*) filter (where ${inArray(ar.status, [...FAILED_RUN_STATUSES])})::int`,
        succeeded: sql<number>`count(*) filter (where ${ar.status} = 'succeeded')::int`,
        totalCost: sql<number>`coalesce(sum(${ar.costUsd}), 0)::float`,
        totalTokens: sql<number>`coalesce(sum(coalesce(${ar.inputTokens},0)::bigint + coalesce(${ar.outputTokens},0)::bigint), 0)::float8`,
        latencyP50: sql<number | null>`percentile_cont(0.5) within group (order by ${ar.latencyMs})`,
        latencyP99: sql<number | null>`percentile_cont(0.99) within group (order by ${ar.latencyMs})`,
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
        finished: sql<number>`count(*) filter (where ${fin})::int`,
        succeeded: sql<number>`count(*) filter (where ${ar.status} = 'succeeded')::int`,
        failed: sql<number>`count(*) filter (where ${ar.status} = 'failed')::int`,
        timeout: sql<number>`count(*) filter (where ${ar.status} = 'timeout')::int`,
        cancelled: sql<number>`count(*) filter (where ${ar.status} = 'cancelled')::int`,
        running: sql<number>`count(*) filter (where ${ar.status} = 'running')::int`,
        p50LatencyMs: sql<
          number | null
        >`percentile_cont(0.5) within group (order by ${ar.latencyMs}) filter (where ${fin})`,
        p95LatencyMs: sql<
          number | null
        >`percentile_cont(0.95) within group (order by ${ar.latencyMs}) filter (where ${fin})`,
        p99LatencyMs: sql<
          number | null
        >`percentile_cont(0.99) within group (order by ${ar.latencyMs}) filter (where ${fin})`,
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
        errors: sql<number>`count(*) filter (where ${prl.statusCode} >= 400 or ${prl.errorKind} is not null)::int`,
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
  await db
    .insert(ps)
    .values({
      id: 'singleton',
      retentionRunDays: d.runDays,
      retentionMessageDays: d.messageDays,
      retentionAgentVersions: d.agentVersions,
    })
    .onConflictDoNothing();
}

// ── Schedules ─────────────────────────────────────────────────────────────────

type ScheduleWrite = Pick<
  ScheduleRow,
  'agentId' | 'name' | 'cron' | 'timezone' | 'missedPolicy' | 'prompt' | 'enabled' | 'createdBy' | 'executeAsBusinessId'
>;

export const createSchedule = (db: DbHandle, input: ScheduleWrite) =>
  C.insertOne(db, asch, { id: newId('schedule'), ...input });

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

export const getSchedule = (db: DbHandle, id: string) => C.getById(db, asch, id);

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

export const deleteSchedule = (db: Database, id: string) => C.deleteById(db, asch, id);

export const scheduleRetryExists = (db: DbHandle, previousRunId: string) =>
  C.existsWhere(db, ar, eq(ar.retryOfRunId, previousRunId));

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

function admitScheduleRun(
  db: Database,
  i: ({ mode: 'trigger' } & ScheduleTriggerWrite) | ({ mode: 'retry' } & ScheduleRetryWrite),
) {
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ agentId: asch.agentId })
      .from(asch)
      .where(i.mode === 'retry' ? and(eq(asch.id, i.scheduleId), eq(asch.enabled, true)) : eq(asch.id, i.scheduleId))
      .limit(1);
    if (!owner) return 'duplicate' as const;
    // Acquire binding lock before reading publishedVersion/subAgentIds so no publish can add a sub-agent after lock selection.
    await lockXactShared(tx, AGENT_BINDINGS_LOCK_KEY);
    const publishedVersion = await C.val(tx, ag, ag.publishedVersion, eq(ag.id, owner.agentId));
    const def =
      publishedVersion === null
        ? null
        : ((await getAgentVersion(tx, owner.agentId, publishedVersion))?.definition ?? null);
    const subIds = def?.agent.subAgentIds;
    const scope = subIds === undefined ? eq(ag.parentId, owner.agentId) : inArray(ag.id, subIds);
    const children = subIds?.length === 0 ? [] : await C.pluck(tx, ag, ag.id, { where: [scope, eq(ag.enabled, true)] });
    for (const id of [...new Set([owner.agentId, ...children])].sort()) await lockXactShared(tx, `agent:${id}`);
    const [agent] = await tx
      .select(C.pickCols(ag, 'enabled', 'archivedAt', 'deletedAt', 'model'))
      .from(ag)
      .where(eq(ag.id, owner.agentId))
      .limit(1);
    let schedule: { agentId: string; name: string; executeAsBusinessId: string };
    if (i.mode === 'retry') {
      const [locked] = await tx
        .select(C.pickCols(asch, 'agentId', 'name', 'executeAsBusinessId'))
        .from(asch)
        .where(and(eq(asch.id, i.scheduleId), eq(asch.enabled, true)))
        .limit(1)
        .for('share');
      if (!locked) return 'duplicate' as const;
      if (!agent || isAgentInactive(agent) || !agent.enabled) return 'agent_disabled' as const;
      schedule = locked;
    } else {
      if (!agent || isAgentInactive(agent) || !agent.enabled) return 'agent_disabled' as const;
      const claimedAtIso = new Date(i.triggerAt).toISOString();
      const [claimed] = await tx
        .update(asch)
        .set({ lastRunAt: new Date(i.recordedAt ?? i.triggerAt) })
        .where(
          and(
            eq(asch.id, i.scheduleId),
            eq(asch.enabled, true),
            sql`(${asch.lastRunAt} is null or ${asch.lastRunAt} < ${claimedAtIso})`,
          ),
        )
        .returning(C.pickCols(asch, 'agentId', 'name', 'executeAsBusinessId'));
      if (!claimed) return 'duplicate' as const;
      schedule = claimed;
    }
    try {
      await assertRunBudget(tx, {
        agentId: schedule.agentId,
        initiatedBy: schedule.executeAsBusinessId,
        definition: def,
      });
    } catch (error) {
      if (isAppError(error) && error.code === 'BUDGET_EXCEEDED') return 'budget_exceeded' as const;
      throw error;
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
      departmentId: await getDepartmentIdForBusinessId(tx, schedule.executeAsBusinessId),
      serverIds: def === null ? await getAgentServerIds(tx, schedule.agentId) : def.agent.serverIds,
      ...(i.mode === 'retry' ? { retryOfRunId: i.previousRunId } : {}),
    };
    if (i.mode === 'retry') {
      const inserted = await tx.insert(ar).values(runVals).onConflictDoNothing().returning({ id: ar.id });
      if (inserted.length === 0) {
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

const ACTIVE_SQL = sql.join(
  ACTIVE_RUN_STATUSES.map((s) => sql`${s}`),
  sql`, `,
);
const TERMINAL_SQL = sql.join(
  TERMINAL_RUN_STATUSES.map((s) => sql`${s}`),
  sql`, `,
);

function positive(v: number, name: string) {
  if (!Number.isInteger(v) || v < 1) fail('INVALID_INPUT', `${name} must be a positive integer, got ${v}`);
  return v;
}

export async function pruneAgentVersions(db: Database, keepPerAgent: number) {
  const keep = positive(keepPerAgent, 'keepPerAgent');
  const subRef = sql`jsonb_build_array(jsonb_build_object('id', ${av.agentId}, 'publishedVersion', ${av.version}))`;
  const res = await db.execute(sql`
    delete from ${av}
    where ${av.id} in (select id from (select ${av.id} as id, row_number() over (partition by ${av.agentId} order by ${av.version} desc) as rn from ${av}) r where rn > ${keep})
      and not exists (select 1 from agents a where a.id = ${av.agentId} and a.published_version = ${av.version})
      and not exists (select 1 from ${ar} r where r.agent_id = ${av.agentId} and r.agent_version = ${av.version} and r.status in (${ACTIVE_SQL}))
      and not exists (select 1 from ${av} p join ${ag} a on a.id = p.agent_id and a.published_version = p.version where p.definition->'resources'->'subAgents' @> ${subRef})
      and not exists (select 1 from ${ar} r where r.status in (${ACTIVE_SQL}) and r.definition_snapshot->'resources'->'subAgents' @> ${subRef})
      and not exists (select 1 from ${ar} r join ${av} p on p.agent_id = r.agent_id and p.version = r.agent_version where r.status in (${ACTIVE_SQL}) and p.definition->'resources'->'subAgents' @> ${subRef})
      and not exists (select 1 from ${er} e where e.status = 'running' and e.definition_snapshot->'resources'->'subAgents' @> ${subRef})
  `);
  return (res as typeof res & { count: number }).count;
}

export async function pruneRuns(db: Database, olderThanDays: number, opts: { retainedMessageIds?: string[] } = {}) {
  const days = positive(olderThanDays, 'olderThanDays');
  const retained = sql`${msg.id} = any(${sql.param(db.$client.array(opts.retainedMessageIds ?? [], 'TEXT'))}::text[])`;
  const hasAtt = sql`coalesce(case when jsonb_typeof(${msg.content}->'attachments') = 'array' then jsonb_array_length(${msg.content}->'attachments') else 0 end, 0) > 0`;
  let runs = 0;
  let messages = 0;
  while (true) {
    const [row] = await db.execute(sql`
      with doomed as (
        select r.id from ${ar} r
        where r.status in (${TERMINAL_SQL})
          and (r.started_at is null or r.started_at < date_trunc('month', now(), 'UTC') or (r.provider_id is null and r.served_provider_id is null))
          and coalesce(r.ended_at, r.started_at) < now() - make_interval(days => ${days})
        limit ${C.PRUNE_BATCH}
      ),
      detached as (
        update ${msg} set run_id = null where ${msg.runId} in (select id from doomed)
          and (${retained} or (${msg.role} = 'user' and jsonb_typeof(${msg.content}->'attachments') = 'array' and jsonb_array_length(${msg.content}->'attachments') > 0))
        returning 1
      ),
      deleted as (
        delete from ${msg} where ${msg.runId} in (select id from doomed) and not ${retained} and not (${msg.role} = 'user' and ${hasAtt}) returning 1
      ),
      pruned as (delete from ${ar} where ${ar.id} in (select id from doomed) returning 1)
      select (select count(*)::int from deleted) as messages, (select count(*)::int from pruned) as runs
    `);
    const batchRuns = Number(row?.runs ?? 0);
    runs += batchRuns;
    messages += Number(row?.messages ?? 0);
    if (batchRuns < C.PRUNE_BATCH) return { runs, messages };
  }
}

export async function pruneOrphanMessages(
  db: Database,
  olderThanDays: number,
  opts: { retainedMessageIds?: string[] } = {},
) {
  const days = positive(olderThanDays, 'olderThanDays');
  const retained = sql`${sql.param(db.$client.array(opts.retainedMessageIds ?? [], 'TEXT'))}::text[]`;
  return C.pruneInBatches(async (limit) =>
    C.execCount(
      await db.execute(sql`
        delete from ${msg} where ${msg.id} in (
          select m.id from ${msg} m
          where m.run_id is null and m.created_at < now() - make_interval(days => ${days})
            and not (m.id = any(${retained}))
            and coalesce(case when jsonb_typeof(m.content->'attachments') = 'array' then jsonb_array_length(m.content->'attachments') else 0 end, 0) = 0
            and not exists (select 1 from conversations c where c.id = m.conversation_id and c.branch_of_message_id is not null)
          limit ${limit}
        )
      `),
    ),
  );
}

export function pruneOpenUiApprovals(db: Database, olderThanDays: number) {
  const days = positive(olderThanDays, 'olderThanDays');
  return C.pruneInBatches(async (limit) =>
    C.execCount(
      await db.execute(sql`
        delete from ${apr} where ${apr.id} in (select a.id from ${apr} a where a.run_id is null
          and a.created_at < now() - make_interval(days => ${days})
          and (a.expires_at is null or a.expires_at <= now())
          and (a.authorization_expires_at is null or a.authorization_expires_at <= now()) limit ${limit})
      `),
    ),
  );
}

export async function pruneChannelMessages(db: Database, olderThanDays: number) {
  const days = positive(olderThanDays, 'olderThanDays');
  const out: { id: string; channelId: string }[] = [];
  while (true) {
    const sub = db
      .select({ id: chm.id })
      .from(chm)
      .where(sql`${chm.createdAt} < now() - make_interval(days => ${days})`)
      .limit(C.PRUNE_BATCH);
    const batch = await db.delete(chm).where(inArray(chm.id, sub)).returning({ id: chm.id, channelId: chm.channelId });
    out.push(...batch);
    if (batch.length < C.PRUNE_BATCH) return out;
  }
}
