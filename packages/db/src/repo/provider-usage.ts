import { utcMonthStart } from '@agentport/shared';
import { and, eq, gte, inArray, lt, type SQL, sql, type SQLWrapper } from 'drizzle-orm';

import type { DbHandle } from '../client.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { agentRuns: ar, modelProviders: mp, providerRequestLogs: prl } = S;
const PRL_OK = sql`${prl.statusCode} >= 200 and ${prl.statusCode} < 300 and ${prl.errorKind} is null`;
const attrExpr = (served: SQLWrapper, status: SQLWrapper, failovers: SQLWrapper, provider: SQLWrapper) =>
  sql<
    string | null
  >`coalesce(${served}, case when ${status} = 'succeeded' or ${failovers} > 0 then null else ${provider} end)`;
const ratioSum = (col: SQLWrapper, reqs: SQL, total: SQL) =>
  sql<number>`coalesce(sum(${col} * ${reqs} / ${total}), 0)::float`;
const reqPair = (t: { requests: SQLWrapper; totalRequests: SQLWrapper }) =>
  [sql`coalesce(${t.requests}, 1)`, sql`coalesce(${t.totalRequests}, 1)`] as const;
const periodRunCols = {
  ...C.pickCols(ar, 'id', 'providerId', 'servedProviderId', 'status'),
  ...C.pickCols(ar, 'providerFailovers', 'costUsd', 'inputTokens', 'outputTokens'),
};

export function providerUsageByPeriod(db: DbHandle, start: Date, end: Date) {
  const pRuns = db.$with('period_runs').as(
    db
      .select(periodRunCols)
      .from(ar)
      .where(and(gte(ar.startedAt, start), lt(ar.startedAt, end))),
  );
  const ok = db.$with('run_successes').as(
    db
      .select({
        runId: prl.runId,
        providerId: prl.providerId,
        requests: sql<number>`count(*)`.as('requests'),
        totalRequests: sql<number>`sum(count(*)) over (partition by ${prl.runId})`.as('total_requests'),
      })
      .from(prl)
      .innerJoin(pRuns, eq(pRuns.id, prl.runId))
      .where(PRL_OK)
      .groupBy(prl.runId, prl.providerId),
  );
  const pid = sql<string>`coalesce(${ok.providerId}, ${attrExpr(pRuns.servedProviderId, pRuns.status, pRuns.providerFailovers, pRuns.providerId)})`;
  const [reqs, total] = reqPair(ok);
  return db
    .with(pRuns, ok)
    .select({
      providerId: pid.as('provider_id'),
      requests: sql<number>`sum(${reqs})`.mapWith(Number).as('requests'),
      costUsd: ratioSum(pRuns.costUsd, reqs, total).as('cost_usd'),
      inputTokens: ratioSum(pRuns.inputTokens, reqs, total).as('input_tokens'),
      outputTokens: ratioSum(pRuns.outputTokens, reqs, total).as('output_tokens'),
    })
    .from(pRuns)
    .leftJoin(ok, eq(ok.runId, pRuns.id))
    .where(sql`${pid} is not null`)
    .groupBy(pid);
}

async function providerMonthlyCostsUsd(
  db: DbHandle,
  providerIds: readonly string[],
  start: Date,
  end: Date,
): Promise<Map<string, number>> {
  const costs = new Map<string, number>();
  if (providerIds.length === 0) return costs;
  const ids = [...providerIds];
  const ok = db
    .select({
      providerId: prl.providerId,
      requests: sql<number>`count(*)`.as('requests'),
      totalRequests: sql`sum(count(*)) over ()`.as('total_requests'),
    })
    .from(prl)
    .where(and(eq(prl.runId, ar.id), PRL_OK))
    .groupBy(prl.providerId)
    .as('successes');
  const eff = sql<string>`coalesce(${ok.providerId}, ${attrExpr(ar.servedProviderId, ar.status, ar.providerFailovers, ar.providerId)})`;
  const [reqs, total] = reqPair(ok);
  const range = and(gte(ar.startedAt, start), lt(ar.startedAt, end), sql`${ar.costUsd} > 0`);
  const [fastRows, fallbackRows] = await Promise.all([
    db
      .select({
        providerId: ar.servedProviderId,
        cost: sql<number>`coalesce(sum(${ar.costUsd}), 0)::float`,
      })
      .from(ar)
      .where(and(range, sql`${ar.providerFailovers} = 0`, inArray(ar.servedProviderId, ids)))
      .groupBy(ar.servedProviderId),
    db
      .select({
        providerId: eff.as('provider_id'),
        cost: ratioSum(ar.costUsd, reqs, total),
      })
      .from(ar)
      .leftJoinLateral(ok, sql`true`)
      .where(and(range, sql`(${ar.providerFailovers} > 0 or ${ar.servedProviderId} is null)`, inArray(eff, ids)))
      .groupBy(eff),
  ]);
  for (const row of fastRows) {
    if (row.providerId !== null) costs.set(row.providerId, (costs.get(row.providerId) ?? 0) + Number(row.cost ?? 0));
  }
  for (const row of fallbackRows) {
    if (row.providerId) costs.set(row.providerId, (costs.get(row.providerId) ?? 0) + Number(row.cost ?? 0));
  }
  return costs;
}

export async function providerMonthlyCostUsd(
  db: DbHandle,
  providerId: string,
  start: Date,
  end: Date,
): Promise<number> {
  return (await providerMonthlyCostsUsd(db, [providerId], start, end)).get(providerId) ?? 0;
}

export async function selectProviderForModel(
  db: DbHandle,
  model: string | null,
  opts: { allowExhausted?: boolean } = {},
) {
  if (model === null) return null;
  const providers = await db
    .select({ id: mp.id, monthlyBudgetUsd: mp.monthlyBudgetUsd })
    .from(mp)
    .where(and(eq(mp.enabled, true), sql`${mp.models} @> ${JSON.stringify([model])}::text::jsonb`))
    .orderBy(mp.priority, mp.id);
  if (opts.allowExhausted || providers.length === 0) return providers[0]?.id ?? null;
  const firstUnlimitedIdx = providers.findIndex((p) => p.monthlyBudgetUsd === null);
  const budgeted = (firstUnlimitedIdx === -1 ? providers : providers.slice(0, firstUnlimitedIdx)).filter(
    (p) => p.monthlyBudgetUsd !== null,
  );
  if (budgeted.length === 0) return providers[0]?.id ?? null;
  const now = new Date();
  const monthStart = utcMonthStart(now);
  const costs = await providerMonthlyCostsUsd(
    db,
    budgeted.map((p) => p.id),
    monthStart,
    now,
  );
  for (const p of providers) {
    if (p.monthlyBudgetUsd === null || (costs.get(p.id) ?? 0) < Number(p.monthlyBudgetUsd)) return p.id;
  }
  return null;
}
