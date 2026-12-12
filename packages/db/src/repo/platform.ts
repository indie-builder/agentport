import { fail } from '@agentport/core';
import * as SH from '@agentport/shared';
import { and, desc, eq, gt, inArray, isNotNull, ne, notExists, or, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { resourceScopeWhere } from './access.js';
import * as C from './crud.js';
import { providerMonthlyCostUsd, providerUsageByPeriod, selectProviderForModel } from './provider-usage.js';

export * from './data-domains.js';
export { providerMonthlyCostUsd, providerUsageByPeriod, selectProviderForModel };

const { agentRuns: ar, agents: ag, conversations: cv, messages: msg, modelProviders: mp, policyApprovals: pa } = S;
const { providerRequestLogs: prl, runtimeEnvironments: rte, runtimeEnvironmentVersions: rtev } = S;
const [mpC, rteC] = [C.entityCrud(mp), C.entityCrud(rte)];
const rtevC = C.childCrud(rtev, rtev.environmentId, C.orderPair(rtev.createdAt, rtev.id));

export type ModelProviderRow = typeof mp.$inferSelect;
type RteRow = typeof rte.$inferSelect;
export type ProviderUsage = { requests: number; costUsd: number; inputTokens: number; outputTokens: number };
export type ProviderRequestRecord = Omit<typeof prl.$inferInsert, 'id' | 'createdAt'> & {
  logOnly?: boolean;
  error?: string | null;
};
type MpWrite = Pick<
  ModelProviderRow,
  'name' | 'protocol' | 'baseUrl' | 'credentialEncrypted' | 'models' | 'priority' | 'enabled'
> & { monthlyBudgetUsd: number | null; alertRatio: number };

// ── Model providers ───────────────────────────────────────────────────────────

const emptyUsage: ProviderUsage = { requests: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 };

export async function listModelProviders(db: DbHandle) {
  const now = new Date();
  const [rows, usageRows] = await Promise.all([
    mpC.list(db, { orderBy: [mp.priority, mp.id] }),
    providerUsageByPeriod(db, SH.utcMonthStart(now), now),
  ]);
  const byId = new Map(usageRows.map(({ providerId, ...u }) => [providerId, u]));
  return rows.map((r) => ({ ...r, usage: byId.get(r.id) ?? emptyUsage }));
}

export const listHistoricalProviderDestinations = (db: DbHandle, convId: string, runId: string) =>
  db.execute<{ destination: string | null }>(sql`
    with recursive history as (
      select id, parent_id, branch_of_message_id, provider_destination, null::timestamptz as cutoff from ${cv} where id = ${convId}
      union all
      select p.id, p.parent_id, p.branch_of_message_id, p.provider_destination, least(h.cutoff, b.created_at)
      from history h join ${cv} p on p.id = h.parent_id join ${msg} b on b.id = h.branch_of_message_id
    )
    select ${pa.destination} as destination from history h join ${ar} on ${ar.conversationId} = h.id join ${pa} on ${pa.runId} = ${ar.id}
    where ${ar.id} <> ${runId} and ${pa.status} = 'approved' and ${pa.consumedAt} is not null and (h.cutoff is null or ${ar.createdAt} <= h.cutoff)
    union
    select null from history h where provider_destination is null and branch_of_message_id is not null and h.parent_id is not null
      and not exists (select 1 from ${msg} b where b.id = h.branch_of_message_id and b.conversation_id = h.parent_id)
    limit 2
  `);

export const getModelProvider = mpC.get;
export const listEnabledModelProviders = (db: DbHandle) =>
  mpC.list(db, { where: [eq(mp.enabled, true)], orderBy: [mp.priority, mp.id] });
export const markRunServedProvider = async (db: DbHandle, runId: string, providerId: string) => {
  await db.update(ar).set({ servedProviderId: providerId }).where(eq(ar.id, runId));
};
const optStr = (v: number | null) => (v === null ? null : String(v));
export const createModelProvider = (db: Database, i: MpWrite) =>
  mpC.insert(db, {
    id: newId('modelProvider'),
    ...i,
    monthlyBudgetUsd: optStr(i.monthlyBudgetUsd),
    alertRatio: String(i.alertRatio),
  });
export const updateModelProvider = (
  db: Database,
  id: string,
  { monthlyBudgetUsd: b, alertRatio: a, ...rest }: Partial<MpWrite>,
) => {
  const extra = {
    ...(b !== undefined ? { monthlyBudgetUsd: optStr(b) } : {}),
    ...(a !== undefined ? { alertRatio: String(a) } : {}),
    updatedAt: new Date(),
  };
  return mpC.update(db, id, C.patchFields(rest, extra));
};

export const deleteModelProvider = (db: Database, id: string) =>
  db.transaction(async (tx) => {
    if (!(await mpC.lock(tx, id))) return 'not_found' as const;
    const prefix = `provider:${id}:`;
    const [ref] = await tx.execute(sql`
      select 1 where exists (select 1 from ${prl} where ${prl.providerId} = ${id})
        or exists (select 1 from ${ar} where ${ar.providerId} = ${id} or ${ar.servedProviderId} = ${id})
        or exists (select 1 from ${pa} where starts_with(${pa.destination}, ${prefix}))
        or exists (select 1 from ${cv} where starts_with(${cv.providerDestination}, ${prefix}))
    `);
    if (ref) return 'in_use' as const;
    await mpC.del(tx, id);
    return 'deleted' as const;
  });

export async function recordProviderRequest(db: Database, i: ProviderRequestRecord) {
  const ok = i.errorKind == null && i.statusCode != null && i.statusCode >= 200 && i.statusCode < 300;
  const { logOnly, error, ...vals } = i;
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx.insert(prl).values({ id: newId('modelProviderRequest'), ...vals, ...(logOnly ? { runId: null } : {}) });
    if (logOnly) return;
    const errText = error ?? i.errorKind ?? (i.statusCode == null ? '模型请求失败' : `HTTP ${i.statusCode}`);
    await mpC.update(
      tx,
      i.providerId,
      ok ? { lastSuccessAt: now, lastError: null, lastErrorAt: null } : { lastError: errText, lastErrorAt: now },
    );
    if (ok && i.runId != null && i.failoverFromProviderId != null)
      await tx
        .update(ar)
        .set({ providerFailovers: sql`${ar.providerFailovers} + 1` })
        .where(eq(ar.id, i.runId));
  });
}

const sqlList = (items: readonly string[]) =>
  sql.join(
    items.map((s) => sql`${s}`),
    sql`, `,
  );
const [TERMINAL_RUN_SQL, ACTIVE_RUN_SQL] = [sqlList(SH.TERMINAL_RUN_STATUSES), sqlList(SH.ACTIVE_RUN_STATUSES)];

export const pruneProviderRequestLogs = (db: Database, before: Date) =>
  C.pruneInBatches(async (limit) =>
    C.execCount(
      await db.execute(sql`
        delete from ${prl} where ${prl.id} in (
          select l.id from ${prl} l where l.created_at < ${before}
            and (l.run_id is null or not exists (select 1 from ${ar} r where r.id = l.run_id)
              or exists (select 1 from ${ar} r where r.id = l.run_id and r.status in (${TERMINAL_RUN_SQL}) and coalesce(r.ended_at, r.started_at) < ${before}))
            and not exists (select 1 from ${ar} r where r.id = l.run_id and r.started_at >= date_trunc('month', now(), 'UTC') and (r.provider_id is not null or r.served_provider_id is not null))
          limit ${limit}
        )
      `),
    ),
  );

// ── Runtime environments ──────────────────────────────────────────────────────

export const toRuntimeEnvironment = (r: RteRow): SH.RuntimeEnvironment => ({
  ...C.pickCols(r, 'id', 'name', 'dockerfile', 'isDefault', 'onlineVersionId'),
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});
const toVer = (r: typeof rtev.$inferSelect): SH.RuntimeEnvironmentVersion => ({
  ...r,
  startedAt: r.startedAt?.toISOString() ?? null,
  finishedAt: r.finishedAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
});
const toVerSummary = (r: typeof rtev.$inferSelect): SH.RuntimeEnvironmentVersionSummary => {
  const { dockerfile: _, buildLog: __, ...summary } = toVer(r);
  return summary;
};
const mapRte = (r: RteRow | null) => r && toRuntimeEnvironment(r);
const mapVer = (r: typeof rtev.$inferSelect | null) => r && toVer(r);
const throwNameConflict = (): never => fail('CONFLICT', '运行环境名称已被占用，请换一个');

export async function listRuntimeEnvironmentPage(
  db: Database,
  o: { access?: SH.ResourceAccessFilter | undefined; cursor?: string | undefined; limit: number },
): Promise<C.CursorPage<SH.RuntimeEnvironment> | null> {
  const scope = o.access && resourceScopeWhere(o.access, rte.id, rte.ownerBusinessId);
  const filters: SQL[] = scope ? [scope] : [];
  if (o.cursor?.includes('\u0000')) return null;
  if (o.cursor !== undefined) {
    const a = await C.getOne(db, rte, ...filters, eq(rte.id, o.cursor));
    if (!a) return null;
    const afterSame = or(gt(rte.createdAt, a.createdAt), and(eq(rte.createdAt, a.createdAt), gt(rte.id, o.cursor)));
    filters.push(or(sql`${rte.isDefault} < ${a.isDefault}`, and(eq(rte.isDefault, a.isDefault), afterSame)) as SQL);
  }
  const orderBy = [desc(rte.isDefault), ...C.orderPair(rte.createdAt, rte.id, 'asc')];
  const rows = await rteC.list(db, { where: filters, orderBy, limit: o.limit + 1 });
  return C.paginate(rows.map(toRuntimeEnvironment), o.limit);
}

export const getRuntimeEnvironmentRow = rteC.get;
export const getRuntimeEnvironment = async (db: Database, id: string) => mapRte(await rteC.get(db, id));
export const getRuntimeEnvironmentByName = async (db: Database, name: string) =>
  mapRte(await C.getOne(db, rte, eq(rte.name, name)));
export const getDefaultRuntimeEnvironment = async (db: Database) =>
  mapRte(await C.getOne(db, rte, eq(rte.isDefault, true)));
export const createRuntimeEnvironment = (db: Database, i: SH.RuntimeEnvironmentInput, ownerBusinessId: string) =>
  C.rethrowUnique(
    async () => toRuntimeEnvironment(await rteC.insert(db, { id: newId('runtimeEnvironment'), ...i, ownerBusinessId })),
    throwNameConflict,
  );
export const updateRuntimeEnvironment = (db: Database, id: string, patch: SH.RuntimeEnvironmentPatch) =>
  C.rethrowUnique(
    async () => mapRte(await rteC.update(db, id, { ...patch, updatedAt: new Date() })),
    throwNameConflict,
  );

export async function deleteRuntimeEnvironment(db: Database, id: string) {
  try {
    return await db.transaction(async (tx) => {
      const row = await rteC.lock(tx, id);
      if (!row) return false;
      if (row.isDefault) fail('CONFLICT', '默认运行环境不能删除');
      if (await C.existsWhere(tx, ag, eq(ag.runtimeEnvironmentId, id)))
        fail('CONFLICT', '运行环境仍被智能体绑定，请先解除绑定');
      const [ref] = await tx.execute<{ blocked: boolean }>(sql`
        select exists (
          select 1 from agents p join agent_versions v on v.agent_id = p.id and v.version = p.published_version where v.definition->'resources'->'runtimeEnvironment'->>'id' = ${id}
          union all select 1 from agent_runs r left join agent_versions av on av.agent_id = r.agent_id and av.version = r.agent_version
            where r.status in (${ACTIVE_RUN_SQL}) and (r.runtime_environment_id = ${id} or coalesce(r.definition_snapshot, av.definition)->'resources'->'runtimeEnvironment'->>'id' = ${id})
          union all select 1 from eval_runs e where e.status = 'running' and e.definition_snapshot->'resources'->'runtimeEnvironment'->>'id' = ${id}
        ) as "blocked"
      `);
      if (ref?.blocked) fail('CONFLICT', '运行环境仍被已发布定义或运行中的任务引用，请先切换并重新发布相关专家');
      if (await C.existsWhere(tx, rtev, eq(rtev.environmentId, id), inArray(rtev.status, ['queued', 'building'])))
        fail('CONFLICT', '运行环境仍有排队或构建中的版本，请等待构建结束');
      await rteC.update(tx, id, { onlineVersionId: null });
      await tx.delete(rtev).where(eq(rtev.environmentId, id));
      await rteC.del(tx, id);
      return true;
    });
  } catch (err) {
    if (C.isPgCode(err, '23503')) fail('CONFLICT', '运行环境正被智能体绑定，请先解除绑定');
    throw err;
  }
}

export const ensureDefaultRuntimeEnvironment = (db: Database, i: { imageTag: string; imageId: string }) =>
  db.transaction(async (tx) => {
    await C.lockDefaultRuntimeEnvironment(tx);
    const existing = await C.getOne(tx, rte, eq(rte.isDefault, true));
    if (existing) return toRuntimeEnvironment(existing);
    const [envId, verId, now] = [newId('runtimeEnvironment'), newId('runtimeEnvironmentVersion'), new Date()];
    const base = { dockerfile: SH.DEFAULT_RUNTIME_DOCKERFILE, createdAt: now };
    await tx
      .insert(rte)
      .values({ id: envId, name: SH.DEFAULT_RUNTIME_ENVIRONMENT_NAME, ...base, isDefault: true, updatedAt: now });
    const ver = {
      id: verId,
      environmentId: envId,
      ...base,
      baseImageId: i.imageId,
      status: 'ready' as const,
      ...i,
      buildLog: '',
      startedAt: now,
      finishedAt: now,
    };
    await tx.insert(rtev).values(ver);
    return toRuntimeEnvironment(
      C.mustFirst(await tx.update(rte).set({ onlineVersionId: verId }).where(eq(rte.id, envId)).returning()),
    );
  });

export const listRuntimeEnvironmentVersions = async (db: Database, envId: string) =>
  (await rtevC.listByParent(db, envId)).map(toVerSummary);
export const getRuntimeEnvironmentVersion = async (db: Database, envId: string, verId: string) =>
  mapVer(await rtevC.getByParent(db, envId, verId));

export async function listPendingRuntimeEnvironmentBuilds(db: Database) {
  const rows = await db
    .select(C.pickCols(rtev, 'id', 'status', 'createdAt', 'startedAt'))
    .from(rtev)
    .where(inArray(rtev.status, ['queued', 'building']))
    .orderBy(...C.orderPair(rtev.createdAt, rtev.id, 'asc'));
  return rows.flatMap((r) => (r.status === 'queued' || r.status === 'building' ? [{ ...r, status: r.status }] : []));
}

export const enqueueRuntimeEnvironmentBuild = (db: Database, envId: string, baseImageId: string) =>
  db.transaction(async (tx) => {
    const env = await rteC.share(tx, envId);
    const val = env && {
      id: newId('runtimeEnvironmentVersion'),
      environmentId: envId,
      dockerfile: env.dockerfile,
      baseImageId,
    };
    return val && toVer(await rtevC.insert(tx, val));
  });

const setBuild = async (db: Database, verId: string, set: Partial<typeof rtev.$inferInsert>, cond: SQL) =>
  mapVer(await rtevC.update(db, verId, set, cond));
export const claimRuntimeEnvironmentBuild = (db: Database, verId: string) =>
  setBuild(
    db,
    verId,
    { status: 'building', startedAt: new Date(), finishedAt: null, error: null },
    eq(rtev.status, 'queued'),
  );
export const completeRuntimeEnvironmentBuild = (
  db: Database,
  verId: string,
  img: { imageTag: string; imageId: string; baseImageId: string },
) => setBuild(db, verId, { status: 'ready', ...img, error: null, finishedAt: new Date() }, eq(rtev.status, 'building'));
export const failRuntimeEnvironmentBuild = (db: Database, verId: string, error: string) =>
  setBuild(
    db,
    verId,
    { status: 'failed', error, finishedAt: new Date() },
    inArray(rtev.status, ['queued', 'building']),
  );

export async function appendRuntimeEnvironmentBuildLog(db: Database, verId: string, chunk: string) {
  if (!chunk) return;
  const { tail, truncated } = C.logTailFields({
    tailColumn: rtev.buildLog,
    truncatedColumn: rtev.logTruncated,
    chunk,
    limitBytes: SH.RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
  });
  await db
    .update(rtev)
    .set({ buildLog: tail, logTruncated: truncated })
    .where(and(eq(rtev.id, verId), eq(rtev.status, 'building')));
}

export const publishRuntimeEnvironmentVersion = (db: Database, envId: string, verId: string) =>
  db.transaction(async (tx) => {
    if (!(await rteC.lock(tx, envId))) return null;
    const ver = await rtevC.getByParent(tx, envId, verId);
    if (!ver) fail('NOT_FOUND', '该版本不属于当前运行环境');
    if (ver.status !== 'ready') fail('CONFLICT', '只有构建完成的版本才能设为线上版本');
    return mapRte(await rteC.update(tx, envId, { onlineVersionId: verId, updatedAt: new Date() }));
  });

export async function resolveOnlineRuntimeEnvironment(
  db: Database,
  envId: string | null,
  verId?: string | null,
): Promise<SH.ResolvedRuntimeEnvironment | null> {
  if (verId === null) return null;
  const joinCond = and(
    verId === undefined ? eq(rtev.id, rte.onlineVersionId) : eq(rtev.id, verId),
    eq(rtev.environmentId, rte.id),
  );
  const cond = and(
    envId === null ? eq(rte.isDefault, true) : eq(rte.id, envId),
    eq(rtev.status, 'ready'),
    isNotNull(rtev.imageId),
    ne(rtev.imageId, ''),
  );
  const cols = { environmentId: rte.id, environmentName: rte.name, versionId: rtev.id, imageId: rtev.imageId };
  const [r] = await db.select(cols).from(rte).innerJoin(rtev, joinCond).where(cond).limit(1);
  return r && r.imageId !== null ? { ...r, imageId: r.imageId } : null;
}

export function listStaleOnlineRuntimeEnvironments(db: Database, curBase: string, sandboxImg: string) {
  const [online, att] = [alias(rtev, 'online_version'), alias(rtev, 'attempted_version')];
  const bases = curBase === sandboxImg ? [curBase] : [curBase, sandboxImg];
  const active = and(inArray(att.baseImageId, bases), inArray(att.status, ['queued', 'building']));
  const failed = and(eq(att.baseImageId, curBase), eq(att.status, 'failed'), eq(att.dockerfile, rte.dockerfile));
  const blocking = db
    .select({ id: att.id })
    .from(att)
    .where(and(eq(att.environmentId, rte.id), or(active, failed)));
  const cols = {
    environmentId: rte.id,
    environmentName: rte.name,
    onlineVersionId: online.id,
    onlineBaseImageId: online.baseImageId,
  };
  return db
    .select(cols)
    .from(rte)
    .innerJoin(online, and(eq(online.id, rte.onlineVersionId), eq(online.environmentId, rte.id)))
    .where(and(eq(online.status, 'ready'), ne(online.baseImageId, curBase), notExists(blocking)))
    .orderBy(...C.orderPair(rte.createdAt, rte.id, 'asc'));
}

export const publishRuntimeEnvironmentVersionIfOnlineMatches = (
  db: Database,
  envId: string,
  verId: string,
  expectedId: string,
) =>
  db.transaction(async (tx) => {
    const locked = await rteC.lock(tx, envId);
    if (
      !locked ||
      locked.onlineVersionId !== expectedId ||
      (await rtevC.getByParent(tx, envId, verId))?.status !== 'ready'
    )
      return false;
    return C.updateExists(tx, rte, { onlineVersionId: verId, updatedAt: new Date() }, eq(rte.id, envId));
  });
