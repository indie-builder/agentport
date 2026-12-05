import { overviewContract } from '@agentport/contract/overview';
import { schema } from '@agentport/db';
import { FAILED_RUN_STATUSES, utcWindowStart } from '@agentport/shared';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { accessFilter } from '../../http/access.js';
import { routerFor } from '../../http/orpc.js';

const os = routerFor(overviewContract);
const { agentRuns: R, agents: A, servers: S } = schema;
const isoOrNull = (v: unknown): string | null => {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export const overviewRouter = os.router({
  snapshot: os.snapshot.handler(
    async ({
      input: {
        query: { days },
      },
      context: c,
    }) => {
      const since = utcWindowStart(days).toISOString();
      const access = accessFilter(c, 'overview.read');
      const own = !access.scopes.includes('platform');
      const runScope = own ? eq(R.initiatedBy, access.businessId) : undefined;
      const agentScope = own ? eq(A.createdBy, access.businessId) : undefined;
      const inWin = sql`${R.startedAt} >= ${since}`;
      const isFail = inArray(R.status, [...FAILED_RUN_STATUSES]);
      const tok = sql`coalesce(${R.inputTokens},0)::bigint + coalesce(${R.outputTokens},0)::bigint`;
      const stats = c.db
        .select({
          agentId: R.agentId,
          lastRunStartTime: sql<Date | null>`max(${R.startedAt})`.as('last_run_start_time'),
          runCount: sql<number>`count(${R.id})::int`.as('run_count'),
          totalCost: sql<number>`coalesce(sum(${R.costUsd}), 0)::float`.as('total_cost'),
          errorRate:
            sql<number>`coalesce(count(*) filter (where ${isFail})::float / nullif(count(${R.id}), 0), 0)::float`.as(
              'error_rate',
            ),
          latencyP50: sql<
            number | null
          >`percentile_cont(0.5) within group (order by ${R.latencyMs})`.as('latency_p50'),
          latencyP99: sql<
            number | null
          >`percentile_cont(0.99) within group (order by ${R.latencyMs})`.as('latency_p99'),
          totalTokens: sql<number>`coalesce(sum(${tok}), 0)::float8`.as('total_tokens'),
        })
        .from(R)
        .where(and(inWin, runScope))
        .groupBy(R.agentId)
        .as('agent_run_stats');

      const [[agg], agentRows, recent] = await Promise.all([
        c.db
          .select({
            servers: own
              ? sql<number>`0::int`
              : sql<number>`(select count(*)::int from ${S} where ${S.kind} not in ('knowledge', 'data_domain'))`,
            agents: own
              ? sql<number>`(select count(*)::int from ${A} where ${A.createdBy} = ${access.businessId} and ${A.isDefault} = false)`
              : sql<number>`(select count(*)::int from ${A} where ${A.isDefault} = false)`,
            running: sql<number>`count(*) filter (where ${R.status} = 'running')::int`,
            total: sql<number>`count(*) filter (where ${inWin})::int`,
            failed: sql<number>`count(*) filter (where ${inWin} and ${isFail})::int`,
            tokens: sql<number>`coalesce(sum(${tok}) filter (where ${inWin}), 0)::float8`,
            cost: sql<number>`coalesce(sum(${R.costUsd}) filter (where ${inWin}), 0)::float`,
            avgLatency: sql<string | null>`avg(${R.latencyMs}) filter (where ${inWin})`,
          })
          .from(R)
          .where(
            runScope
              ? and(or(inWin, eq(R.status, 'running')), runScope)
              : or(inWin, eq(R.status, 'running')),
          ),
        c.db
          .select({
            agentId: A.id,
            name: A.name,
            slug: A.slug,
            createdAt: A.createdAt,
            enabled: A.enabled,
            lastRunStartTime: stats.lastRunStartTime,
            runCount: sql<number>`coalesce(${stats.runCount}, 0)`,
            totalCost: sql<number>`coalesce(${stats.totalCost}, 0)`,
            errorRate: sql<number>`coalesce(${stats.errorRate}, 0)`,
            latencyP50: stats.latencyP50,
            latencyP99: stats.latencyP99,
            totalTokens: sql<number>`coalesce(${stats.totalTokens}, 0)`,
          })
          .from(A)
          .leftJoin(stats, eq(stats.agentId, A.id))
          .where(and(eq(A.isDefault, false), agentScope))
          .orderBy(desc(stats.lastRunStartTime)),
        c.db
          .select({
            id: R.id,
            agentId: R.agentId,
            agentName: A.name,
            status: R.status,
            startedAt: R.startedAt,
            endedAt: R.endedAt,
            costUsd: R.costUsd,
            turns: R.turns,
            latencyMs: R.latencyMs,
            error: R.error,
          })
          .from(R)
          .leftJoin(A, eq(A.id, R.agentId))
          .where(runScope)
          .orderBy(desc(R.startedAt))
          .limit(20),
      ]);

      return {
        window: { days, since },
        counts: {
          servers: agg?.servers ?? 0,
          agents: agg?.agents ?? 0,
          runs: Number(agg?.total ?? 0),
          running: agg?.running ?? 0,
          failed: Number(agg?.failed ?? 0),
          tokens: Number(agg?.tokens ?? 0),
          costUsd: Number(agg?.cost ?? 0),
          avgLatencyMs: agg?.avgLatency === null ? null : Number(agg?.avgLatency ?? 0),
        },
        agents: agentRows.map((r) => ({
          ...r,
          createdAt: isoOrNull(r.createdAt),
          lastRunStartTime: isoOrNull(r.lastRunStartTime),
          latencyP50: r.latencyP50 === null ? null : Math.round(Number(r.latencyP50)),
          latencyP99: r.latencyP99 === null ? null : Math.round(Number(r.latencyP99)),
        })),
        recent: recent.map((r) => ({
          ...r,
          startedAt: isoOrNull(r.startedAt),
          endedAt: isoOrNull(r.endedAt),
        })),
      };
    },
  ),

  timeseries: os.timeseries.handler(
    async ({
      input: {
        query: { days },
      },
      context: c,
    }) => {
      const since = utcWindowStart(days).toISOString();
      const access = accessFilter(c, 'overview.read');
      const own = access.scopes.includes('platform')
        ? sql``
        : sql`and r.initiated_by = ${access.businessId}`;
      const result = await c.db.execute(sql`
      with days as (
        select generate_series(date_trunc('day', ${since}::timestamptz at time zone 'UTC'),
          date_trunc('day', now() at time zone 'UTC'), interval '1 day') as day
      )
      select to_char(d.day, 'YYYY-MM-DD') as date, count(r.id)::int as runs,
        count(r.id) filter (where r.status in (${sql.join(
          FAILED_RUN_STATUSES.map((s) => sql`${s}`),
          sql`, `,
        )}))::int as failed,
        coalesce(sum(r.cost_usd), 0)::float as "costUsd",
        coalesce(sum(coalesce(r.input_tokens, 0)::bigint + coalesce(r.output_tokens, 0)::bigint), 0)::float8 as tokens
      from days d left join ${R} r
        on date_trunc('day', r.started_at at time zone 'UTC') = d.day and r.started_at >= ${since} ${own}
      group by d.day order by d.day
    `);
      return result.map((r) => ({
        date: String(r.date),
        runs: Number(r.runs),
        failed: Number(r.failed),
        costUsd: Number(r.costUsd),
        tokens: Number(r.tokens),
      }));
    },
  ),
});
