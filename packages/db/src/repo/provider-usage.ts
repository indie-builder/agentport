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
const periodRunCols = C.pickCols(
  ar,
  'id',
  'providerId',
  'servedProviderId',
  'status',
  'providerFailovers',
  'costUsd',
  'inputTokens',
  'outputTokens',
);

export function providerUsageByPeriod(db: DbHandle, start: Date, end: Date) {
  const periodRuns = db.$with('period_runs').as(
    db
      .select(periodRunCols)
      .from(ar)
      .where(and(gte(ar.startedAt, start), lt(ar.startedAt, end))),
  );
  const runSuccesses = db.$with('run_successes').as(
    db
      .select({
        runId: prl.runId,
        providerId: prl.providerId,
        requests: sql<number>`count(*)`.as('requests'),
        totalRequests: sql<number>`sum(count(*)) over (partition by ${prl.runId})`.as('total_requests'),
      })
      .from(prl)
      .innerJoin(periodRuns, eq(periodRuns.id, prl.runId))
      .where(PRL_OK)
      .groupBy(prl.runId, prl.providerId),
  );
  const attr = attrExpr(
    periodRuns.servedProviderId,
    periodRuns.status,
    periodRuns.providerFailovers,
    periodRuns.providerId,
  );
  const providerId = sql<string>`coalesce(${runSuccesses.providerId}, ${attr})`;
  const [reqs, totalReqs] = [
    sql`coalesce(${runSuccesses.requests}, 1)`,
    sql`coalesce(${runSuccesses.totalRequests}, 1)`,
  ];
  return db
    .with(periodRuns, runSuccesses)
    .select({
      providerId: providerId.as('provider_id'),
      requests: sql<number>`sum(${reqs})`.mapWith(Number).as('requests'),
      costUsd: ratioSum(periodRuns.costUsd, reqs, totalReqs).as('cost_usd'),
      inputTokens: ratioSum(periodRuns.inputTokens, reqs, totalReqs).as('input_tokens'),
      outputTokens: ratioSum(periodRuns.outputTokens, reqs, totalReqs).as('output_tokens'),
    })
    .from(periodRuns)
    .leftJoin(runSuccesses, eq(runSuccesses.runId, periodRuns.id))
    .where(sql`${providerId} is not null`)
    .groupBy(providerId);
}

export async function providerMonthlyCostUsd(
  db: DbHandle,
  providerId: string,
  start: Date,
  end: Date,
): Promise<number> {
  const successes = db
    .select({
      providerId: prl.providerId,
      requests: sql<number>`count(*)`.as('requests'),
      totalRequests: sql`sum(count(*)) over ()`.as('total_requests'),
    })
    .from(prl)
    .where(and(eq(prl.runId, ar.id), PRL_OK))
    .groupBy(prl.providerId)
    .as('successes');
  const attr = attrExpr(ar.servedProviderId, ar.status, ar.providerFailovers, ar.providerId);
  const effProvider = sql`coalesce(${successes.providerId}, ${attr})`;
  const [reqs, totalReqs] = [sql`coalesce(${successes.requests}, 1)`, sql`coalesce(${successes.totalRequests}, 1)`];
  const [fastCond, fallbackCond] = [
    and(
      sql`${ar.providerFailovers} = 0`,
      eq(ar.servedProviderId, providerId),
      sql`${ar.costUsd} > 0`,
      gte(ar.startedAt, start),
      lt(ar.startedAt, end),
    ),
    and(
      gte(ar.startedAt, start),
      lt(ar.startedAt, end),
      sql`${ar.costUsd} > 0 and (${ar.providerFailovers} > 0 or ${ar.servedProviderId} is null)`,
      sql`${effProvider} = ${providerId}`,
    ),
  ];
  const [[fast], [fallback]] = await Promise.all([
    db
      .select({ cost: sql<number>`coalesce(sum(${ar.costUsd}), 0)::float` })
      .from(ar)
      .where(fastCond),
    db
      .select({ cost: ratioSum(ar.costUsd, reqs, totalReqs) })
      .from(ar)
      .leftJoinLateral(successes, sql`true`)
      .where(fallbackCond),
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
    .where(and(eq(mp.enabled, true), sql`${mp.models} @> ${JSON.stringify([model])}::jsonb`))
    .orderBy(mp.priority, mp.id);
  if (opts.allowExhausted) return providers[0]?.id ?? null;
  const now = new Date();
  const monthStart = utcMonthStart(now);
  for (const p of providers) {
    if (p.monthlyBudgetUsd === null) return p.id;
    if ((await providerMonthlyCostUsd(db, p.id, monthStart, now)) < Number(p.monthlyBudgetUsd)) return p.id;
  }
  return null;
}
