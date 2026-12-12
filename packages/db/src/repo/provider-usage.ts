import { utcMonthStart } from '@agentport/shared';
import { and, eq, gte, lt, type SQL, sql, type SQLWrapper } from 'drizzle-orm';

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

export async function providerMonthlyCostUsd(
  db: DbHandle,
  providerId: string,
  start: Date,
  end: Date,
): Promise<number> {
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
  const eff = sql`coalesce(${ok.providerId}, ${attrExpr(ar.servedProviderId, ar.status, ar.providerFailovers, ar.providerId)})`;
  const [reqs, total] = reqPair(ok);
  const range = and(gte(ar.startedAt, start), lt(ar.startedAt, end), sql`${ar.costUsd} > 0`);
  const [[fast], [fallback]] = await Promise.all([
    db
      .select({ cost: sql<number>`coalesce(sum(${ar.costUsd}), 0)::float` })
      .from(ar)
      .where(and(range, sql`${ar.providerFailovers} = 0`, eq(ar.servedProviderId, providerId))),
    db
      .select({ cost: ratioSum(ar.costUsd, reqs, total) })
      .from(ar)
      .leftJoinLateral(ok, sql`true`)
      .where(
        and(range, sql`(${ar.providerFailovers} > 0 or ${ar.servedProviderId} is null)`, sql`${eff} = ${providerId}`),
      ),
  ]);
  return Number(fast?.cost ?? 0) + Number(fallback?.cost ?? 0);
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
  if (opts.allowExhausted) return providers[0]?.id ?? null;
  const now = new Date();
  const monthStart = utcMonthStart(now);
  for (const p of providers)
    if (
      p.monthlyBudgetUsd === null ||
      (await providerMonthlyCostUsd(db, p.id, monthStart, now)) < Number(p.monthlyBudgetUsd)
    )
      return p.id;
  return null;
}
