import {
  ALERT_DEFAULTS,
  type AlertSettings,
  type CostGroupBy,
  FAILED_RUN_STATUSES,
  SLO_DEFAULTS,
  type SloSettings,
  utcWindowStart,
} from '@agentport/shared';
import { and, count, eq, gte, inArray, lt, sql } from 'drizzle-orm';

import type { Database, DbHandle } from '../client.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { agentRuns: ar, authUsers: au, departments: dep, platformSettings: ps } = S;

export async function costSummary(db: DbHandle, i: { days: number; groupBy: CostGroupBy }) {
  const since = utcWindowStart(i.days);
  const key = i.groupBy === 'user' ? ar.initiatedBy : i.groupBy === 'department' ? ar.departmentId : ar.model;
  const label =
    i.groupBy === 'user'
      ? sql<string>`coalesce(${au.name}, ${ar.initiatedBy}, '未分配')`
      : i.groupBy === 'department'
        ? sql<string>`coalesce(${dep.name}, ${ar.departmentId}, '未分配')`
        : sql<string>`coalesce(${ar.model}, '未知模型')`;
  const groups = await db
    .select({
      key,
      label,
      runs: count(),
      costUsd: sql<number>`coalesce(sum(${ar.costUsd}),0)::float`,
      inputTokens: sql<number>`coalesce(sum(${ar.inputTokens}),0)::float`,
      outputTokens: sql<number>`coalesce(sum(${ar.outputTokens}),0)::float`,
    })
    .from(ar)
    .leftJoin(au, eq(au.businessId, ar.initiatedBy))
    .leftJoin(dep, eq(dep.id, ar.departmentId))
    .where(and(gte(ar.startedAt, since), lt(ar.startedAt, new Date())))
    .groupBy(key, label)
    .orderBy(sql`coalesce(sum(${ar.costUsd}),0) desc`);
  return {
    ...i,
    since: since.toISOString(),
    groups: groups.map((r) => ({ ...r, key: r.key === null ? 'null:' : `value:${r.key}` })),
  };
}

export async function getAlertSettings(db: DbHandle): Promise<AlertSettings> {
  const [r, d] = [await C.getById(db, ps, 'singleton'), ALERT_DEFAULTS];
  return {
    runFailures: {
      enabled: r?.alertRunFailuresEnabled ?? d.runFailures.enabled,
      threshold: r?.alertRunFailuresThreshold ?? d.runFailures.threshold,
      windowMinutes: r?.alertRunFailuresWindowMinutes ?? d.runFailures.windowMinutes,
    },
    queueFailed: {
      enabled: r?.alertQueueFailedEnabled ?? d.queueFailed.enabled,
      threshold: r?.alertQueueFailedThreshold ?? d.queueFailed.threshold,
    },
    queueWaiting: {
      enabled: r?.alertQueueWaitingEnabled ?? d.queueWaiting.enabled,
      threshold: r?.alertQueueWaitingThreshold ?? d.queueWaiting.threshold,
    },
    updatedAt: r?.updatedAt.toISOString() ?? new Date(0).toISOString(),
  };
}

async function upsertPlatformSingleton(db: Database, values: Partial<typeof ps.$inferInsert>, updatedBy?: string) {
  const row = { ...values, updatedAt: new Date(), ...(updatedBy !== undefined ? { updatedBy } : {}) };
  await C.upsertOne(db, ps, { id: 'singleton', ...row }, ps.id, row);
}

export async function updateAlertSettings(db: Database, i: AlertSettings, updatedBy?: string) {
  await upsertPlatformSingleton(
    db,
    {
      alertRunFailuresEnabled: i.runFailures.enabled,
      alertRunFailuresThreshold: i.runFailures.threshold,
      alertRunFailuresWindowMinutes: i.runFailures.windowMinutes,
      alertQueueFailedEnabled: i.queueFailed.enabled,
      alertQueueFailedThreshold: i.queueFailed.threshold,
      alertQueueWaitingEnabled: i.queueWaiting.enabled,
      alertQueueWaitingThreshold: i.queueWaiting.threshold,
    },
    updatedBy,
  );
  return getAlertSettings(db);
}

export async function getSloSettings(db: DbHandle): Promise<SloSettings> {
  const [r, s] = [await C.getById(db, ps, 'singleton'), SLO_DEFAULTS];
  return {
    enabled: r?.sloEnabled ?? s.enabled,
    windowMinutes: r?.sloWindowMinutes ?? s.windowMinutes,
    runSuccessTarget: r?.sloRunSuccessTarget === undefined ? s.runSuccessTarget : Number(r.sloRunSuccessTarget),
    runP95LatencyMs: r?.sloRunP95LatencyMs ?? s.runP95LatencyMs,
    queueOldestWaitMs: r?.sloQueueOldestWaitMs ?? s.queueOldestWaitMs,
    providerErrorRateTarget:
      r?.sloProviderErrorRateTarget === undefined ? s.providerErrorRateTarget : Number(r.sloProviderErrorRateTarget),
  };
}

export async function updateSloSettings(db: Database, i: SloSettings, updatedBy?: string): Promise<SloSettings> {
  await upsertPlatformSingleton(
    db,
    {
      sloEnabled: i.enabled,
      sloWindowMinutes: i.windowMinutes,
      sloRunSuccessTarget: String(i.runSuccessTarget),
      sloRunP95LatencyMs: i.runP95LatencyMs,
      sloQueueOldestWaitMs: i.queueOldestWaitMs,
      sloProviderErrorRateTarget: String(i.providerErrorRateTarget),
    },
    updatedBy,
  );
  return getSloSettings(db);
}

export const countRecentFailedRuns = (db: DbHandle, since: Date) =>
  C.countWhere(db, ar, inArray(ar.status, [...FAILED_RUN_STATUSES]), gte(ar.endedAt, since));
