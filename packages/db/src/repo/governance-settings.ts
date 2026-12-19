import * as SH from '@agentport/shared';
import { and, count, eq, gte, inArray, lt, sql } from 'drizzle-orm';

import type { DbHandle } from '../client.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { agentRuns: ar, authUsers: au, departments: dep, platformSettings: ps } = S;

export async function costSummary(db: DbHandle, i: { days: number; groupBy: SH.CostGroupBy }) {
  const since = SH.utcWindowStart(i.days);
  const [key, label] =
    i.groupBy === 'user'
      ? [ar.initiatedBy, sql<string>`coalesce(${au.name}, ${ar.initiatedBy}, '未分配')`]
      : i.groupBy === 'department'
        ? [ar.departmentId, sql<string>`coalesce(${dep.name}, ${ar.departmentId}, '未分配')`]
        : [ar.model, sql<string>`coalesce(${ar.model}, '未知模型')`];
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

type PsRow = typeof ps.$inferSelect | null;
const toAlert = (r: PsRow): SH.AlertSettings => {
  const d = SH.ALERT_DEFAULTS;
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
};
const toSlo = (r: PsRow): SH.SloSettings => {
  const s = SH.SLO_DEFAULTS;
  return {
    enabled: r?.sloEnabled ?? s.enabled,
    windowMinutes: r?.sloWindowMinutes ?? s.windowMinutes,
    runSuccessTarget: r ? Number(r.sloRunSuccessTarget) : s.runSuccessTarget,
    runP95LatencyMs: r?.sloRunP95LatencyMs ?? s.runP95LatencyMs,
    queueOldestWaitMs: r?.sloQueueOldestWaitMs ?? s.queueOldestWaitMs,
    providerErrorRateTarget: r ? Number(r.sloProviderErrorRateTarget) : s.providerErrorRateTarget,
  };
};
const upsertPs = (db: DbHandle, values: Partial<typeof ps.$inferInsert>, updatedBy?: string) => {
  const row = { ...values, updatedAt: new Date(), ...(updatedBy !== undefined ? { updatedBy } : {}) };
  return C.upsertOne(db, ps, { id: 'singleton', ...row }, ps.id, row);
};

export const getAlertSettings = async (db: DbHandle): Promise<SH.AlertSettings> =>
  toAlert(await C.getById(db, ps, 'singleton'));
export const getSloSettings = async (db: DbHandle): Promise<SH.SloSettings> =>
  toSlo(await C.getById(db, ps, 'singleton'));
export const countRecentFailedRuns = (db: DbHandle, since: Date) =>
  C.countWhere(db, ar, inArray(ar.status, [...SH.FAILED_RUN_STATUSES]), gte(ar.endedAt, since));

export const updateAlertSettings = async (
  db: DbHandle,
  { runFailures: rf, queueFailed: qf, queueWaiting: qw }: SH.AlertSettings,
  by?: string,
) =>
  toAlert(
    await upsertPs(
      db,
      {
        alertRunFailuresEnabled: rf.enabled,
        alertRunFailuresThreshold: rf.threshold,
        alertRunFailuresWindowMinutes: rf.windowMinutes,
        alertQueueFailedEnabled: qf.enabled,
        alertQueueFailedThreshold: qf.threshold,
        alertQueueWaitingEnabled: qw.enabled,
        alertQueueWaitingThreshold: qw.threshold,
      },
      by,
    ),
  );

const toSystem = (r: PsRow): SH.PlatformSystemSettings => ({
  defaultChatModel: r?.defaultChatModel ?? null,
  defaultSummaryModel: r?.defaultSummaryModel ?? null,
  defaultVisionModel: r?.defaultVisionModel ?? null,
  inviteRegisterEnabled: r?.inviteRegisterEnabled ?? false,
  defaultRetrievalSettings: r?.defaultRetrievalSettings ?? null,
  updatedAt: r?.updatedAt.toISOString() ?? null,
  updatedBy: r?.updatedBy ?? null,
});

export const getSystemSettings = async (db: DbHandle): Promise<SH.PlatformSystemSettings> =>
  toSystem(await C.getById(db, ps, 'singleton'));

export const updateSystemSettings = async (
  db: DbHandle,
  patch: SH.PlatformSystemSettingsUpdate,
  by?: string,
): Promise<SH.PlatformSystemSettings> =>
  toSystem(
    await upsertPs(
      db,
      C.patchFields({
        defaultChatModel: patch.defaultChatModel,
        defaultSummaryModel: patch.defaultSummaryModel,
        defaultVisionModel: patch.defaultVisionModel,
        inviteRegisterEnabled: patch.inviteRegisterEnabled,
        defaultRetrievalSettings: patch.defaultRetrievalSettings,
      }),
      by,
    ),
  );

export const updateSloSettings = async (db: DbHandle, i: SH.SloSettings, by?: string): Promise<SH.SloSettings> =>
  toSlo(
    await upsertPs(
      db,
      {
        sloEnabled: i.enabled,
        sloWindowMinutes: i.windowMinutes,
        sloRunSuccessTarget: String(i.runSuccessTarget),
        sloRunP95LatencyMs: i.runP95LatencyMs,
        sloQueueOldestWaitMs: i.queueOldestWaitMs,
        sloProviderErrorRateTarget: String(i.providerErrorRateTarget),
      },
      by,
    ),
  );
