import { AppError } from '@agentport/core';
import {
  ACTIVE_RUN_STATUSES,
  DEFAULT_RUNTIME_DOCKERFILE,
  DEFAULT_RUNTIME_ENVIRONMENT_NAME,
  type ResolvedRuntimeEnvironment,
  type ResourceAccessFilter,
  RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
  type RuntimeEnvironment,
  type RuntimeEnvironmentInput,
  type RuntimeEnvironmentPatch,
  type RuntimeEnvironmentVersion,
  type RuntimeEnvironmentVersionSummary,
  TERMINAL_RUN_STATUSES,
  utcMonthStart,
} from '@agentport/shared';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notExists,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { resourceScopeWhere } from './access.js';
import * as C from './crud.js';
import { type CursorPage, lockDefaultRuntimeEnvironment, paginate } from './crud.js';

const {
  agentRuns: ar,
  agents: ag,
  conversations: cv,
  dataDomainEnrichmentProposals: ddep,
  dataDomainIdentities: ddi,
  dataDomainQueryApprovals: ddqa,
  dataDomainQueryLogs: ddql,
  dataDomains: dd,
  dataDomainVersions: ddv,
  messages: msg,
  modelProviders: mp,
  policyApprovals: pa,
  providerRequestLogs: prl,
  runtimeEnvironments: rte,
  runtimeEnvironmentVersions: rtev,
} = S;

export type ModelProviderRow = typeof mp.$inferSelect;
export type RuntimeEnvironmentRow = typeof rte.$inferSelect;
export type DataDomainRow = typeof dd.$inferSelect;
export type DataDomainVersionRow = typeof ddv.$inferSelect;

export type ProviderUsage = {
  requests: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
};
export type ProviderRequestRecord = {
  providerId: string;
  runId?: string | null;
  model?: string | null;
  statusCode?: number | null;
  errorKind?: (typeof prl.$inferSelect)['errorKind'];
  durationMs: number;
  logOnly?: boolean;
  upstreamRequestId?: string | null;
  failoverFromProviderId?: string | null;
  error?: string | null;
};
export type StaleOnlineRuntimeEnvironment = {
  environmentId: string;
  environmentName: string;
  onlineVersionId: string;
  onlineBaseImageId: string;
};

type ModelProviderWrite = {
  name: string;
  protocol: ModelProviderRow['protocol'];
  baseUrl: string;
  credentialEncrypted: string;
  models: string[];
  priority: number;
  enabled: boolean;
  monthlyBudgetUsd: number | null;
  alertRatio: number;
};

// ── Model providers ───────────────────────────────────────────────────────────

const emptyUsage: ProviderUsage = { requests: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 };

export function providerUsageByPeriod(db: DbHandle, start: Date, end: Date) {
  const successes = db
    .select({
      providerId: prl.providerId,
      requests: sql<number>`count(*)`.as('requests'),
      totalRequests: sql`sum(count(*)) over ()`.as('total_requests'),
    })
    .from(prl)
    .where(
      and(
        eq(prl.runId, ar.id),
        gte(prl.statusCode, 200),
        lt(prl.statusCode, 300),
        isNull(prl.errorKind),
      ),
    )
    .groupBy(prl.providerId)
    .as('successes');
  const attr = sql<
    string | null
  >`coalesce(${ar.servedProviderId}, case when ${ar.status} = 'succeeded' or ${ar.providerFailovers} > 0 then null else ${ar.providerId} end)`;
  const providerId = sql<string>`coalesce(${successes.providerId}, ${attr})`;
  const reqs = sql`coalesce(${successes.requests}, 1)`;
  const totalReqs = sql`coalesce(${successes.totalRequests}, 1)`;
  return db
    .select({
      providerId: providerId.as('provider_id'),
      requests: sql<number>`sum(${reqs})`.mapWith(Number).as('requests'),
      costUsd: sql<number>`coalesce(sum(${ar.costUsd} * ${reqs} / ${totalReqs}), 0)::float`.as(
        'cost_usd',
      ),
      inputTokens:
        sql<number>`coalesce(sum(${ar.inputTokens} * ${reqs} / ${totalReqs}), 0)::float`.as(
          'input_tokens',
        ),
      outputTokens:
        sql<number>`coalesce(sum(${ar.outputTokens} * ${reqs} / ${totalReqs}), 0)::float`.as(
          'output_tokens',
        ),
    })
    .from(ar)
    .leftJoinLateral(successes, sql`true`)
    .where(and(gte(ar.startedAt, start), lt(ar.startedAt, end), sql`${providerId} is not null`))
    .groupBy(providerId);
}

export async function listModelProviders(db: DbHandle) {
  const now = new Date();
  const [rows, usageRows] = await Promise.all([
    C.listRows(db, mp, { orderBy: [mp.priority, mp.id] }),
    providerUsageByPeriod(db, utcMonthStart(now), now),
  ]);
  const byId = new Map(usageRows.map(({ providerId, ...u }) => [providerId, u]));
  return rows.map((r) => ({ ...r, usage: byId.get(r.id) ?? emptyUsage }));
}

export const listHistoricalProviderDestinations = (
  db: DbHandle,
  conversationId: string,
  runId: string,
) =>
  db.execute<{ destination: string | null }>(sql`
    with recursive history as (
      select id, parent_id, branch_of_message_id, provider_destination, null::timestamptz as cutoff from ${cv} where id = ${conversationId}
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

export const getModelProvider = (db: DbHandle, id: string) => C.getById(db, mp, id);

export const createModelProvider = (db: Database, i: ModelProviderWrite) =>
  C.insertOne(db, mp, {
    id: newId('modelProvider'),
    ...i,
    monthlyBudgetUsd: i.monthlyBudgetUsd === null ? null : String(i.monthlyBudgetUsd),
    alertRatio: String(i.alertRatio),
  });

export const updateModelProvider = (db: Database, id: string, p: Partial<ModelProviderWrite>) => {
  const { monthlyBudgetUsd, alertRatio, ...rest } = p;
  return C.updateById(
    db,
    mp,
    id,
    C.patchFields(rest, {
      ...(monthlyBudgetUsd !== undefined
        ? { monthlyBudgetUsd: monthlyBudgetUsd === null ? null : String(monthlyBudgetUsd) }
        : {}),
      ...(alertRatio !== undefined ? { alertRatio: String(alertRatio) } : {}),
      updatedAt: new Date(),
    }),
  );
};

export const deleteModelProvider = (db: Database, id: string) =>
  db.transaction(async (tx) => {
    if (!(await C.forUpd(tx, mp, eq(mp.id, id)))) return 'not_found' as const;
    const prefix = `provider:${id}:`;
    const [ref] = await tx.execute(sql`
      select 1 where exists (select 1 from ${prl} where ${prl.providerId} = ${id})
        or exists (select 1 from ${ar} where ${ar.providerId} = ${id} or ${ar.servedProviderId} = ${id})
        or exists (select 1 from ${pa} where starts_with(${pa.destination}, ${prefix}))
        or exists (select 1 from ${cv} where starts_with(${cv.providerDestination}, ${prefix}))
    `);
    if (ref) return 'in_use' as const;
    await tx.delete(mp).where(eq(mp.id, id));
    return 'deleted' as const;
  });

export const listEnabledModelProviders = (db: DbHandle) =>
  C.listRows(db, mp, { where: [eq(mp.enabled, true)], orderBy: [mp.priority, mp.id] });

export const markRunServedProvider = async (db: DbHandle, runId: string, providerId: string) => {
  await db.update(ar).set({ servedProviderId: providerId }).where(eq(ar.id, runId));
};

export async function recordProviderRequest(db: Database, i: ProviderRequestRecord) {
  const ok =
    i.errorKind == null && i.statusCode != null && i.statusCode >= 200 && i.statusCode < 300;
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx.insert(prl).values({
      id: newId('modelProviderRequest'),
      providerId: i.providerId,
      runId: i.logOnly ? null : (i.runId ?? null),
      model: i.model ?? null,
      statusCode: i.statusCode ?? null,
      errorKind: i.errorKind ?? null,
      durationMs: i.durationMs,
      upstreamRequestId: i.upstreamRequestId ?? null,
      failoverFromProviderId: i.failoverFromProviderId ?? null,
    });
    if (i.logOnly) return;
    await tx
      .update(mp)
      .set(
        ok
          ? { lastSuccessAt: now, lastError: null, lastErrorAt: null }
          : {
              lastError:
                i.error ??
                i.errorKind ??
                (i.statusCode == null ? '模型请求失败' : `HTTP ${i.statusCode}`),
              lastErrorAt: now,
            },
      )
      .where(eq(mp.id, i.providerId));
    if (ok && i.runId != null && i.failoverFromProviderId != null)
      await tx
        .update(ar)
        .set({ providerFailovers: sql`${ar.providerFailovers} + 1` })
        .where(eq(ar.id, i.runId));
  });
}

export async function selectProviderForModel(
  db: DbHandle,
  model: string | null,
  opts: { allowExhausted?: boolean } = {},
) {
  if (model === null) return null;
  const now = new Date();
  const usage = providerUsageByPeriod(db, utcMonthStart(now), now).as('provider_usage');
  const [row] = await db
    .select({ id: mp.id })
    .from(mp)
    .leftJoin(usage, eq(mp.id, usage.providerId))
    .where(
      and(
        eq(mp.enabled, true),
        sql`${mp.models} @> ${JSON.stringify([model])}::jsonb`,
        opts.allowExhausted
          ? undefined
          : or(
              isNull(mp.monthlyBudgetUsd),
              sql`coalesce(${usage.costUsd}, 0) < ${mp.monthlyBudgetUsd}`,
            ),
      ),
    )
    .orderBy(mp.priority, mp.id)
    .limit(1);
  return row?.id ?? null;
}

export const pruneProviderRequestLogs = (db: Database, before: Date) =>
  C.deleteCount(
    db,
    prl,
    lt(prl.createdAt, before),
    or(
      isNull(prl.runId),
      sql`not exists (select 1 from ${ar} where ${ar.id} = ${prl.runId})`,
      sql`exists (select 1 from ${ar} where ${ar.id} = ${prl.runId} and ${inArray(ar.status, [...TERMINAL_RUN_STATUSES])} and coalesce(${ar.endedAt}, ${ar.startedAt}) < ${before})`,
    ),
    sql`not exists (select 1 from ${ar} where ${ar.id} = ${prl.runId} and ${ar.startedAt} >= date_trunc('month', now(), 'UTC') and (${ar.providerId} is not null or ${ar.servedProviderId} is not null))`,
  );

export async function providerUsageForModel(
  db: DbHandle,
  providerId: string,
  monthStartAt: Date,
): Promise<ProviderUsage> {
  const u = providerUsageByPeriod(db, monthStartAt, new Date()).as('provider_usage');
  const [r] = await db
    .select({
      requests: u.requests,
      costUsd: u.costUsd,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
    })
    .from(u)
    .where(eq(u.providerId, providerId));
  return r ?? emptyUsage;
}

// ── Runtime environments ──────────────────────────────────────────────────────

export const toRuntimeEnvironment = (r: RuntimeEnvironmentRow): RuntimeEnvironment => ({
  id: r.id,
  name: r.name,
  dockerfile: r.dockerfile,
  isDefault: r.isDefault,
  onlineVersionId: r.onlineVersionId,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

const toRteVer = (r: typeof rtev.$inferSelect): RuntimeEnvironmentVersion => ({
  ...r,
  startedAt: r.startedAt?.toISOString() ?? null,
  finishedAt: r.finishedAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
});

const toRteVerSummary = (r: typeof rtev.$inferSelect): RuntimeEnvironmentVersionSummary => {
  const { dockerfile: _, buildLog: __, ...summary } = toRteVer(r);
  return summary;
};

const throwNameConflict = (): never => {
  throw new AppError('CONFLICT', '运行环境名称已被占用，请换一个');
};

export async function listRuntimeEnvironmentPage(
  db: Database,
  o: { access?: ResourceAccessFilter | undefined; cursor?: string | undefined; limit: number },
): Promise<CursorPage<RuntimeEnvironment> | null> {
  const filters: SQL[] = [];
  const scope = o.access && resourceScopeWhere(o.access, rte.id, rte.ownerBusinessId);
  if (scope) filters.push(scope);
  if (o.cursor?.includes('\u0000')) return null;
  if (o.cursor !== undefined) {
    const anchor = await C.getOne(db, rte, ...filters, eq(rte.id, o.cursor));
    if (!anchor) return null;
    filters.push(
      or(
        sql`${rte.isDefault} < ${anchor.isDefault}`,
        and(
          eq(rte.isDefault, anchor.isDefault),
          or(
            gt(rte.createdAt, anchor.createdAt),
            and(eq(rte.createdAt, anchor.createdAt), gt(rte.id, o.cursor)),
          ),
        ),
      ) as SQL,
    );
  }
  const rows = await C.listRows(db, rte, {
    where: filters,
    orderBy: [desc(rte.isDefault), asc(rte.createdAt), asc(rte.id)],
    limit: o.limit + 1,
  });
  return paginate(rows.map(toRuntimeEnvironment), o.limit);
}

export const getRuntimeEnvironmentRow = (db: DbHandle, id: string) => C.getById(db, rte, id);
export const getRuntimeEnvironment = async (db: Database, id: string) => {
  const r = await C.getById(db, rte, id);
  return r && toRuntimeEnvironment(r);
};
export const getRuntimeEnvironmentByName = async (db: Database, name: string) => {
  const r = await C.getOne(db, rte, eq(rte.name, name));
  return r && toRuntimeEnvironment(r);
};
export const getDefaultRuntimeEnvironment = async (db: Database) => {
  const r = await C.getOne(db, rte, eq(rte.isDefault, true));
  return r && toRuntimeEnvironment(r);
};

export const createRuntimeEnvironment = (
  db: Database,
  i: RuntimeEnvironmentInput,
  ownerBusinessId: string,
) =>
  C.rethrowUnique(
    async () =>
      toRuntimeEnvironment(
        await C.insertOne(db, rte, {
          id: newId('runtimeEnvironment'),
          name: i.name,
          dockerfile: i.dockerfile,
          ownerBusinessId,
        }),
      ),
    throwNameConflict,
  );

export const updateRuntimeEnvironment = (
  db: Database,
  id: string,
  patch: RuntimeEnvironmentPatch,
) =>
  C.rethrowUnique(async () => {
    const r = await C.updateById(db, rte, id, { ...patch, updatedAt: new Date() });
    return r && toRuntimeEnvironment(r);
  }, throwNameConflict);

export async function deleteRuntimeEnvironment(db: Database, id: string) {
  try {
    return await db.transaction(async (tx) => {
      const row = await C.forUpd(tx, rte, eq(rte.id, id));
      if (!row) return false;
      if (row.isDefault) throw new AppError('CONFLICT', '默认运行环境不能删除');
      if (await C.existsWhere(tx, ag, eq(ag.runtimeEnvironmentId, id)))
        throw new AppError('CONFLICT', '运行环境仍被智能体绑定，请先解除绑定');
      const [ref] = await tx.execute<{ blocked: boolean }>(sql`
        select exists (
          select 1 from agents p join agent_versions v on v.agent_id = p.id and v.version = p.published_version where v.definition->'resources'->'runtimeEnvironment'->>'id' = ${id}
          union all select 1 from agent_runs r left join agent_versions av on av.agent_id = r.agent_id and av.version = r.agent_version
            where r.status in (${sql.join(
              ACTIVE_RUN_STATUSES.map((s) => sql`${s}`),
              sql`, `,
            )})
              and (r.runtime_environment_id = ${id} or coalesce(r.definition_snapshot, av.definition)->'resources'->'runtimeEnvironment'->>'id' = ${id})
          union all select 1 from eval_runs e where e.status = 'running' and e.definition_snapshot->'resources'->'runtimeEnvironment'->>'id' = ${id}
        ) as "blocked"
      `);
      if (ref?.blocked)
        throw new AppError(
          'CONFLICT',
          '运行环境仍被已发布定义或运行中的任务引用，请先切换并重新发布相关专家',
        );
      if (
        await C.existsWhere(
          tx,
          rtev,
          eq(rtev.environmentId, id),
          inArray(rtev.status, ['queued', 'building']),
        )
      )
        throw new AppError('CONFLICT', '运行环境仍有排队或构建中的版本，请等待构建结束');
      await tx.update(rte).set({ onlineVersionId: null }).where(eq(rte.id, id));
      await tx.delete(rtev).where(eq(rtev.environmentId, id));
      await tx.delete(rte).where(eq(rte.id, id));
      return true;
    });
  } catch (err) {
    if (C.isPgCode(err, '23503'))
      throw new AppError('CONFLICT', '运行环境正被智能体绑定，请先解除绑定');
    throw err;
  }
}

export const ensureDefaultRuntimeEnvironment = (
  db: Database,
  i: { imageTag: string; imageId: string },
) =>
  db.transaction(async (tx) => {
    await lockDefaultRuntimeEnvironment(tx);
    const existing = await C.getOne(tx, rte, eq(rte.isDefault, true));
    if (existing) return toRuntimeEnvironment(existing);
    const envId = newId('runtimeEnvironment');
    const verId = newId('runtimeEnvironmentVersion');
    const now = new Date();
    await tx.insert(rte).values({
      id: envId,
      name: DEFAULT_RUNTIME_ENVIRONMENT_NAME,
      dockerfile: DEFAULT_RUNTIME_DOCKERFILE,
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(rtev).values({
      id: verId,
      environmentId: envId,
      dockerfile: DEFAULT_RUNTIME_DOCKERFILE,
      baseImageId: i.imageId,
      status: 'ready',
      imageTag: i.imageTag,
      imageId: i.imageId,
      buildLog: '',
      startedAt: now,
      finishedAt: now,
      createdAt: now,
    });
    return toRuntimeEnvironment(
      C.mustFirst(
        await tx.update(rte).set({ onlineVersionId: verId }).where(eq(rte.id, envId)).returning(),
      ),
    );
  });

export const listRuntimeEnvironmentVersions = async (db: Database, envId: string) =>
  (
    await C.listRows(db, rtev, {
      where: [eq(rtev.environmentId, envId)],
      orderBy: [desc(rtev.createdAt), desc(rtev.id)],
    })
  ).map(toRteVerSummary);

export const getRuntimeEnvironmentVersion = async (db: Database, envId: string, verId: string) => {
  const r = await C.getOne(db, rtev, eq(rtev.id, verId), eq(rtev.environmentId, envId));
  return r && toRteVer(r);
};

export async function listPendingRuntimeEnvironmentBuilds(db: Database) {
  const rows = await db
    .select(C.pickCols(rtev, 'id', 'status', 'createdAt', 'startedAt'))
    .from(rtev)
    .where(inArray(rtev.status, ['queued', 'building']))
    .orderBy(asc(rtev.createdAt), asc(rtev.id));
  return rows.flatMap((r) =>
    r.status === 'queued' || r.status === 'building' ? [{ ...r, status: r.status }] : [],
  );
}

export const enqueueRuntimeEnvironmentBuild = (db: Database, envId: string, baseImageId: string) =>
  db.transaction(async (tx) => {
    const [env] = await tx.select().from(rte).where(eq(rte.id, envId)).limit(1).for('share');
    if (!env) return null;
    return toRteVer(
      await C.insertOne(tx, rtev, {
        id: newId('runtimeEnvironmentVersion'),
        environmentId: envId,
        dockerfile: env.dockerfile,
        baseImageId,
      }),
    );
  });

export const claimRuntimeEnvironmentBuild = async (db: Database, verId: string) => {
  const r = await C.updateById(
    db,
    rtev,
    verId,
    { status: 'building', startedAt: new Date(), finishedAt: null, error: null },
    eq(rtev.status, 'queued'),
  );
  return r && toRteVer(r);
};

export async function appendRuntimeEnvironmentBuildLog(db: Database, verId: string, chunk: string) {
  if (!chunk) return;
  const { tail, truncated } = C.logTailFields({
    tailColumn: rtev.buildLog,
    truncatedColumn: rtev.logTruncated,
    chunk,
    limitBytes: RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
  });
  await db
    .update(rtev)
    .set({ buildLog: tail, logTruncated: truncated })
    .where(and(eq(rtev.id, verId), eq(rtev.status, 'building')));
}

export const completeRuntimeEnvironmentBuild = async (
  db: Database,
  verId: string,
  img: { imageTag: string; imageId: string; baseImageId: string },
) => {
  const r = await C.updateById(
    db,
    rtev,
    verId,
    { status: 'ready', ...img, error: null, finishedAt: new Date() },
    eq(rtev.status, 'building'),
  );
  return r && toRteVer(r);
};

export const failRuntimeEnvironmentBuild = async (db: Database, verId: string, error: string) => {
  const r = await C.updateById(
    db,
    rtev,
    verId,
    { status: 'failed', error, finishedAt: new Date() },
    inArray(rtev.status, ['queued', 'building']),
  );
  return r && toRteVer(r);
};

export const publishRuntimeEnvironmentVersion = (db: Database, envId: string, verId: string) =>
  db.transaction(async (tx) => {
    if (!(await C.forUpd(tx, rte, eq(rte.id, envId)))) return null;
    const ver = await C.getOne(tx, rtev, eq(rtev.id, verId), eq(rtev.environmentId, envId));
    if (!ver) throw new AppError('NOT_FOUND', '该版本不属于当前运行环境');
    if (ver.status !== 'ready')
      throw new AppError('CONFLICT', '只有构建完成的版本才能设为线上版本');
    const r = await C.updateById(tx, rte, envId, { onlineVersionId: verId, updatedAt: new Date() });
    return r && toRuntimeEnvironment(r);
  });

export async function resolveOnlineRuntimeEnvironment(
  db: Database,
  envId: string | null,
  verId?: string | null,
): Promise<ResolvedRuntimeEnvironment | null> {
  if (verId === null) return null;
  const [r] = await db
    .select({
      environmentId: rte.id,
      environmentName: rte.name,
      versionId: rtev.id,
      imageId: rtev.imageId,
    })
    .from(rte)
    .innerJoin(
      rtev,
      and(
        verId === undefined ? eq(rtev.id, rte.onlineVersionId) : eq(rtev.id, verId),
        eq(rtev.environmentId, rte.id),
      ),
    )
    .where(
      and(
        envId === null ? eq(rte.isDefault, true) : eq(rte.id, envId),
        eq(rtev.status, 'ready'),
        isNotNull(rtev.imageId),
        ne(rtev.imageId, ''),
      ),
    )
    .limit(1);
  return r && r.imageId !== null ? { ...r, imageId: r.imageId } : null;
}

export function listStaleOnlineRuntimeEnvironments(
  db: Database,
  currentBaseImageId: string,
  sandboxImage: string,
) {
  const online = alias(rtev, 'online_version');
  const attempted = alias(rtev, 'attempted_version');
  const baseCandidates =
    currentBaseImageId === sandboxImage ? [currentBaseImageId] : [currentBaseImageId, sandboxImage];
  const blocking = db
    .select({ id: attempted.id })
    .from(attempted)
    .where(
      and(
        eq(attempted.environmentId, rte.id),
        or(
          and(
            inArray(attempted.baseImageId, baseCandidates),
            inArray(attempted.status, ['queued', 'building']),
          ),
          and(
            eq(attempted.baseImageId, currentBaseImageId),
            eq(attempted.status, 'failed'),
            eq(attempted.dockerfile, rte.dockerfile),
          ),
        ),
      ),
    );
  return db
    .select({
      environmentId: rte.id,
      environmentName: rte.name,
      onlineVersionId: online.id,
      onlineBaseImageId: online.baseImageId,
    })
    .from(rte)
    .innerJoin(online, and(eq(online.id, rte.onlineVersionId), eq(online.environmentId, rte.id)))
    .where(
      and(
        eq(online.status, 'ready'),
        ne(online.baseImageId, currentBaseImageId),
        notExists(blocking),
      ),
    )
    .orderBy(asc(rte.createdAt), asc(rte.id));
}

export const publishRuntimeEnvironmentVersionIfOnlineMatches = (
  db: Database,
  envId: string,
  verId: string,
  expectedOnlineVersionId: string,
) =>
  db.transaction(async (tx) => {
    const locked = await C.forUpd(tx, rte, eq(rte.id, envId));
    if (!locked || locked.onlineVersionId !== expectedOnlineVersionId) return false;
    const ver = await C.getOne(tx, rtev, eq(rtev.id, verId), eq(rtev.environmentId, envId));
    if (ver?.status !== 'ready') return false;
    return C.updateExists(
      tx,
      rte,
      { onlineVersionId: verId, updatedAt: new Date() },
      eq(rte.id, envId),
    );
  });

// ── Data domains ──────────────────────────────────────────────────────────────

const throwSlugConflict = (): never => {
  throw new AppError('CONFLICT', '数据域标识已被占用，请换一个');
};
const ddLogTail = (chunk: string, sourceTruncated: boolean) => {
  const { tail, truncated } = C.logTailFields({
    tailColumn: ddv.logTail,
    truncatedColumn: ddv.logTruncated,
    chunk,
    sourceTruncated,
  });
  return { logTail: tail, logTruncated: truncated };
};

export const listDataDomainPage = (
  db: DbHandle,
  o: { access: ResourceAccessFilter; cursor?: string | undefined; limit: number },
) =>
  C.listKeyset(db, dd, {
    cursor: o.cursor,
    limit: o.limit,
    direction: 'asc',
    where: [resourceScopeWhere(o.access, dd.id, dd.ownerBusinessId)],
  });

export const getDataDomain = (db: DbHandle, id: string) => C.getById(db, dd, id);

export const createDataDomain = (
  db: DbHandle,
  i: Pick<
    typeof dd.$inferInsert,
    | 'name'
    | 'slug'
    | 'description'
    | 'datasource'
    | 'connectionEncrypted'
    | 'queryApprovalMode'
    | 'createdBy'
    | 'ownerBusinessId'
  >,
) =>
  C.rethrowUnique(() => C.insertOne(db, dd, { id: newId('dataDomain'), ...i }), throwSlugConflict);

export const updateDataDomain = (
  db: DbHandle,
  id: string,
  patch: C.PatchOf<
    Pick<
      typeof dd.$inferInsert,
      | 'name'
      | 'slug'
      | 'description'
      | 'datasource'
      | 'connectionEncrypted'
      | 'queryApprovalMode'
      | 'ownerBusinessId'
    >
  >,
) =>
  C.rethrowUnique(
    () => C.updateById(db, dd, id, C.patchFields(patch, { updatedAt: new Date() })),
    throwSlugConflict,
  );

export async function deleteDataDomain(db: Transaction, id: string) {
  if (!(await C.forUpd(db, dd, eq(dd.id, id)))) return false;
  if (
    await C.existsWhere(
      db,
      ddv,
      eq(ddv.dataDomainId, id),
      inArray(ddv.status, ['queued', 'building']),
    )
  )
    throw new AppError('CONFLICT', '数据域仍有排队或构建中的版本，请等待构建结束');
  await db.update(dd).set({ onlineVersionId: null }).where(eq(dd.id, id));
  await db.delete(dd).where(eq(dd.id, id));
  return true;
}

export const insertDataDomainVersion = (
  db: DbHandle,
  dataDomainId: string,
  projectFiles: Record<string, string>,
) => C.insertOne(db, ddv, { id: newId('dataDomainVersion'), dataDomainId, projectFiles });

export const createDataDomainVersion = (
  db: Database,
  dataDomainId: string,
  projectFiles: Record<string, string>,
) =>
  db.transaction(async (tx) => {
    const [d] = await tx
      .select({ id: dd.id })
      .from(dd)
      .where(eq(dd.id, dataDomainId))
      .limit(1)
      .for('share');
    return d ? insertDataDomainVersion(tx, dataDomainId, projectFiles) : null;
  });

export const getDataDomainVersion = (db: DbHandle, id: string) => C.getById(db, ddv, id);
export const listDataDomainVersions = (db: DbHandle, dataDomainId: string) =>
  C.listRows(db, ddv, {
    where: [eq(ddv.dataDomainId, dataDomainId)],
    orderBy: [desc(ddv.createdAt), desc(ddv.id)],
  });

export const claimDataDomainVersionBuild = (db: DbHandle, id: string) =>
  C.updateById(
    db,
    ddv,
    id,
    { status: 'building', updatedAt: new Date() },
    eq(ddv.status, 'queued'),
  );

export const completeDataDomainVersionBuild = (db: DbHandle, id: string, mdlManifest: string) =>
  C.updateById(
    db,
    ddv,
    id,
    { status: 'ready', mdlManifest, updatedAt: new Date() },
    eq(ddv.status, 'building'),
  );

export const failDataDomainVersionBuild = (
  db: DbHandle,
  id: string,
  expectedStatus: 'queued' | 'building',
) =>
  C.updateById(
    db,
    ddv,
    id,
    { status: 'failed', updatedAt: new Date() },
    eq(ddv.status, expectedStatus),
  );

export const listStaleBuildingDataDomainVersions = (db: DbHandle, olderThan: Date) =>
  C.listRows(db, ddv, { where: [eq(ddv.status, 'building'), lt(ddv.updatedAt, olderThan)] });

export const failStaleDataDomainVersionBuild = (
  db: DbHandle,
  id: string,
  olderThan: Date,
  text: string,
) =>
  C.updateById(
    db,
    ddv,
    id,
    { status: 'failed', ...ddLogTail(text, false), updatedAt: new Date() },
    eq(ddv.status, 'building'),
    lt(ddv.updatedAt, olderThan),
  );

export async function appendDataDomainVersionLog(
  db: DbHandle,
  id: string,
  chunk: string,
  sourceTruncated = false,
) {
  if (!chunk && !sourceTruncated) return;
  await db
    .update(ddv)
    .set({ ...ddLogTail(chunk, sourceTruncated), updatedAt: new Date() })
    .where(and(eq(ddv.id, id), eq(ddv.status, 'building')));
}

export const publishDataDomainVersion = (db: Database, dataDomainId: string, versionId: string) =>
  db.transaction(async (tx) => {
    if (!(await C.forUpd(tx, dd, eq(dd.id, dataDomainId)))) return null;
    const ver = await C.getOne(tx, ddv, eq(ddv.id, versionId), eq(ddv.dataDomainId, dataDomainId));
    if (!ver) throw new AppError('NOT_FOUND', '该版本不属于当前数据域');
    if (ver.status !== 'ready')
      throw new AppError('CONFLICT', '只有构建完成的版本才能设为线上版本');
    return C.updateById(tx, dd, dataDomainId, {
      onlineVersionId: versionId,
      updatedAt: new Date(),
    });
  });

export const listDataDomainIdentities = (db: DbHandle, dataDomainId: string) =>
  C.listRows(db, ddi, {
    where: [eq(ddi.dataDomainId, dataDomainId)],
    orderBy: [asc(ddi.businessId)],
  });

export const upsertDataDomainIdentity = (
  db: DbHandle,
  dataDomainId: string,
  businessId: string,
  properties: Record<string, string>,
) =>
  C.upsertOne(
    db,
    ddi,
    { id: newId('dataDomainIdentity'), dataDomainId, businessId, properties },
    [ddi.dataDomainId, ddi.businessId],
    { properties, updatedAt: new Date() },
  );

export const deleteDataDomainIdentity = (db: DbHandle, dataDomainId: string, businessId: string) =>
  C.deleteWhere(db, ddi, eq(ddi.dataDomainId, dataDomainId), eq(ddi.businessId, businessId));

export const resolveDataDomainSessionProperties = async (
  db: DbHandle,
  dataDomainId: string,
  businessId: string,
) =>
  (await C.getOne(db, ddi, eq(ddi.dataDomainId, dataDomainId), eq(ddi.businessId, businessId)))
    ?.properties ?? null;

export const writeDataDomainQueryLog = async (
  db: DbHandle,
  entry: Omit<typeof ddql.$inferInsert, 'id' | 'createdAt'>,
) => {
  await db.insert(ddql).values({ id: newId('dataDomainQueryLog'), ...entry });
};

export const listDataDomainQueryLogs = (
  db: DbHandle,
  o: {
    dataDomainId: string;
    limit: number;
    cursor?: string;
    status?: 'ok' | 'error';
    runId?: string;
  },
) =>
  C.listKeyset(db, ddql, {
    cursor: o.cursor,
    limit: o.limit,
    where: [
      eq(ddql.dataDomainId, o.dataDomainId),
      C.optEq(ddql.status, o.status),
      C.optEq(ddql.runId, o.runId),
    ],
  });

export const getLatestDataDomainQueryApproval = async (
  db: DbHandle,
  o: { dataDomainId: string; runId: string; sqlHash: string },
) =>
  C.first(
    await C.listRows(db, ddqa, {
      where: [
        eq(ddqa.dataDomainId, o.dataDomainId),
        eq(ddqa.runId, o.runId),
        eq(ddqa.sqlHash, o.sqlHash),
      ],
      orderBy: [desc(ddqa.requestedAt), desc(ddqa.id)],
      limit: 1,
    }),
  );

export async function requestDataDomainQueryApproval(
  db: DbHandle,
  entry: Pick<
    typeof ddqa.$inferInsert,
    'dataDomainId' | 'serverId' | 'runId' | 'actorBusinessId' | 'sqlText' | 'sqlHash'
  >,
) {
  const row =
    (await C.insertIgnore(db, ddqa, { id: newId('dataDomainQueryApproval'), ...entry })) ??
    (await getLatestDataDomainQueryApproval(db, entry));
  if (!row) throw new Error('data domain query approval insert returned no row');
  return row;
}

export const decideDataDomainQueryApproval = (
  db: DbHandle,
  o: {
    dataDomainId: string;
    approvalId: string;
    status: 'approved' | 'rejected';
    decidedByBusinessId: string;
    note: string;
  },
) =>
  C.updateById(
    db,
    ddqa,
    o.approvalId,
    {
      status: o.status,
      decidedAt: new Date(),
      decidedByBusinessId: o.decidedByBusinessId,
      decisionNote: o.note,
    },
    eq(ddqa.dataDomainId, o.dataDomainId),
    eq(ddqa.status, 'pending'),
  );

export const listDataDomainQueryApprovals = (
  db: DbHandle,
  o: {
    dataDomainId: string;
    limit: number;
    cursor?: string;
    status?: 'pending' | 'approved' | 'rejected';
  },
) =>
  C.listKeyset(db, ddqa, {
    cursor: o.cursor,
    limit: o.limit,
    column: ddqa.requestedAt,
    where: [eq(ddqa.dataDomainId, o.dataDomainId), C.optEq(ddqa.status, o.status)],
  });

export const createDataDomainEnrichmentProposal = (
  db: Database,
  i: { dataDomainId: string; sourceVersionId: string; instruction: string; createdBy: string },
) =>
  db.transaction(async (tx) => {
    const [d] = await tx
      .select({ id: dd.id })
      .from(dd)
      .where(eq(dd.id, i.dataDomainId))
      .limit(1)
      .for('share');
    return d ? C.insertOne(tx, ddep, { id: newId('dataDomainEnrichmentProposal'), ...i }) : null;
  });

export const getDataDomainEnrichmentProposal = (db: DbHandle, id: string) =>
  C.getById(db, ddep, id);
export const listDataDomainEnrichmentProposals = (db: DbHandle, dataDomainId: string) =>
  C.listRows(db, ddep, {
    where: [eq(ddep.dataDomainId, dataDomainId)],
    orderBy: [desc(ddep.createdAt), desc(ddep.id)],
  });

export const completeDataDomainEnrichmentProposal = (
  db: DbHandle,
  id: string,
  i: { summary: string; projectFiles: Record<string, string> },
) =>
  C.updateById(
    db,
    ddep,
    id,
    { status: 'ready', ...i, updatedAt: new Date() },
    eq(ddep.status, 'generating'),
  );

export const failDataDomainEnrichmentProposal = (db: DbHandle, id: string, error: string) =>
  C.updateById(
    db,
    ddep,
    id,
    { status: 'failed', error, updatedAt: new Date() },
    eq(ddep.status, 'generating'),
  );

export const listStaleGeneratingDataDomainEnrichmentProposals = (db: DbHandle, olderThan: Date) =>
  C.listRows(db, ddep, { where: [eq(ddep.status, 'generating'), lt(ddep.updatedAt, olderThan)] });

export const failStaleDataDomainEnrichmentProposal = (
  db: DbHandle,
  id: string,
  olderThan: Date,
  error: string,
) =>
  C.updateById(
    db,
    ddep,
    id,
    { status: 'failed', error, updatedAt: new Date() },
    eq(ddep.status, 'generating'),
    lt(ddep.updatedAt, olderThan),
  );

export const claimDataDomainEnrichmentProposal = (db: DbHandle, id: string) =>
  C.updateById(db, ddep, id, { updatedAt: new Date() }, eq(ddep.status, 'generating'));

export const decideDataDomainEnrichmentProposal = (
  db: DbHandle,
  i: { id: string; dataDomainId: string; status: 'approved' | 'rejected'; decidedBy: string },
) =>
  C.updateById(
    db,
    ddep,
    i.id,
    {
      status: i.status,
      decidedAt: new Date(),
      decidedByBusinessId: i.decidedBy,
      updatedAt: new Date(),
    },
    eq(ddep.dataDomainId, i.dataDomainId),
    eq(ddep.status, 'ready'),
  );
