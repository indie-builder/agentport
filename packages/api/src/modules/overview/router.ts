import { overviewContract } from '@agentport/contract/overview';
import { schema } from '@agentport/db';
import { FAILED_RUN_STATUSES, utcWindowStart } from '@agentport/shared';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';

import { accessFilter } from '../../http/access.js';
import { routerFor } from '../../http/orpc.js';

const os = routerFor(overviewContract);
const { agentRuns: R, agents: A, servers: S } = schema;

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
      const inWin = sql`${R.startedAt} >= ${since}`;
      const scopedRuns = c.db.$with('scoped_runs').as(
        c.db
          .select({
            id: R.id,
            agentId: R.agentId,
            status: R.status,
            startedAt: R.startedAt,
            costUsd: R.costUsd,
            latencyMs: R.latencyMs,
            tok: sql<number>`coalesce(${R.inputTokens},0)::bigint + coalesce(${R.outputTokens},0)::bigint`.as('tok'),
          })
          .from(R)
          .where(runScope ? and(or(inWin, eq(R.status, 'running')), runScope) : or(inWin, eq(R.status, 'running'))),
      );
      const inScopedWin = sql`${scopedRuns.startedAt} >= ${since}`;
      const isScopedFail = inArray(scopedRuns.status, [...FAILED_RUN_STATUSES]);
      const aggCte = c.db.$with('agg').as(
        c.db
          .select({
            servers: (own
              ? sql<number>`0::int`
              : sql<number>`(select count(*)::int from ${S} where ${S.kind} not in ('knowledge', 'data_domain'))`
            ).as('servers'),
            running: sql<number>`count(*) filter (where ${scopedRuns.status} = 'running')::int`.as('running'),
            total: sql<number>`count(*) filter (where ${inScopedWin})::int`.as('total'),
            failed: sql<number>`count(*) filter (where ${inScopedWin} and ${isScopedFail})::int`.as('failed'),
            tokens: sql<number>`coalesce(sum(${scopedRuns.tok}) filter (where ${inScopedWin}), 0)::float8`.as('tokens'),
            cost: sql<number>`coalesce(sum(${scopedRuns.costUsd}) filter (where ${inScopedWin}), 0)::float`.as('cost'),
            avgLatency: sql<string | null>`avg(${scopedRuns.latencyMs}) filter (where ${inScopedWin})`.as(
              'avg_latency',
            ),
          })
          .from(scopedRuns),
      );
      const agentStats = c.db.$with('agent_run_stats').as(
        c.db
          .select({
            agentId: scopedRuns.agentId,
            lastRunStartTime: sql<Date | string | null>`max(${scopedRuns.startedAt})`.as('last_run_start_time'),
            runCount: sql<number>`count(${scopedRuns.id})::int`.as('run_count'),
            totalCost: sql<number>`coalesce(sum(${scopedRuns.costUsd}), 0)::float`.as('total_cost'),
            errorRate:
              sql<number>`coalesce(count(*) filter (where ${isScopedFail})::float / nullif(count(${scopedRuns.id}), 0), 0)::float`.as(
                'error_rate',
              ),
            latencyP50: sql<number | null>`percentile_cont(0.5) within group (order by ${scopedRuns.latencyMs})`.as(
              'latency_p50',
            ),
            latencyP99: sql<number | null>`percentile_cont(0.99) within group (order by ${scopedRuns.latencyMs})`.as(
              'latency_p99',
            ),
            totalTokens: sql<number>`coalesce(sum(${scopedRuns.tok}), 0)::float8`.as('total_tokens'),
          })
          .from(scopedRuns)
          .where(inScopedWin)
          .groupBy(scopedRuns.agentId),
      );
      const agentJoinOn = own
        ? and(eq(A.isDefault, false), eq(A.createdBy, access.businessId))
        : eq(A.isDefault, false);

      const [combined, recent] = await Promise.all([
        c.db
          .with(scopedRuns, aggCte, agentStats)
          .select({
            servers: aggCte.servers,
            running: aggCte.running,
            total: aggCte.total,
            failed: aggCte.failed,
            tokens: aggCte.tokens,
            cost: aggCte.cost,
            avgLatency: aggCte.avgLatency,
            agentId: A.id,
            name: A.name,
            slug: A.slug,
            createdAt: A.createdAt,
            enabled: A.enabled,
            lastRunStartTime: agentStats.lastRunStartTime,
            runCount: sql<number>`coalesce(${agentStats.runCount}, 0)`,
            totalCost: sql<number>`coalesce(${agentStats.totalCost}, 0)`,
            errorRate: sql<number>`coalesce(${agentStats.errorRate}, 0)`,
            latencyP50: agentStats.latencyP50,
            latencyP99: agentStats.latencyP99,
            totalTokens: sql<number>`coalesce(${agentStats.totalTokens}, 0)`,
          })
          .from(aggCte)
          .leftJoin(A, agentJoinOn)
          .leftJoin(agentStats, eq(agentStats.agentId, A.id))
          .orderBy(desc(agentStats.lastRunStartTime)),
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
          .orderBy(sql`${R.startedAt} desc nulls last`, desc(R.id))
          .limit(20),
      ]);

      const agg = combined[0];
      const agents = combined.flatMap((r) =>
        r.agentId === null || r.name === null || r.slug === null || r.enabled === null
          ? []
          : [
              {
                agentId: r.agentId,
                name: r.name,
                slug: r.slug,
                createdAt: r.createdAt,
                enabled: r.enabled,
                lastRunStartTime: r.lastRunStartTime == null ? null : new Date(r.lastRunStartTime),
                runCount: r.runCount,
                totalCost: r.totalCost,
                errorRate: r.errorRate,
                latencyP50: r.latencyP50 === null ? null : Math.round(Number(r.latencyP50)),
                latencyP99: r.latencyP99 === null ? null : Math.round(Number(r.latencyP99)),
                totalTokens: r.totalTokens,
              },
            ],
      );

      return {
        window: { days, since },
        counts: {
          servers: agg?.servers ?? 0,
          agents: agents.length,
          runs: Number(agg?.total ?? 0),
          running: agg?.running ?? 0,
          failed: Number(agg?.failed ?? 0),
          tokens: Number(agg?.tokens ?? 0),
          costUsd: Number(agg?.cost ?? 0),
          avgLatencyMs: agg?.avgLatency == null ? null : Number(agg.avgLatency),
        },
        agents,
        recent,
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
      const own = access.scopes.includes('platform') ? sql`` : sql`and r.initiated_by = ${access.businessId}`;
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

  onboardingStatus: os.onboardingStatus.handler(async ({ context: c }) => {
    const access = accessFilter(c, 'overview.read');
    const own = !access.scopes.includes('platform');
    const convFilter = own ? sql`where created_by = ${access.businessId}` : sql``;
    const rows = (await c.db.execute(sql`
      select
        exists(select 1 from model_providers where enabled = true) as "hasModelProvider",
        exists(select 1 from knowledge_model_profiles where enabled = true) as "hasKnowledgeProfile",
        exists(select 1 from knowledge_bases where status = 'active') as "hasKnowledgeBase",
        exists(select 1 from knowledge_documents where status = 'ready' and current_version_id is not null) as "hasIndexedDocument",
        exists(select 1 from agents where published_version is not null and enabled = true and archived_at is null and deleted_at is null and is_default = false) as "hasPublishedAgent",
        exists(select 1 from conversations ${convFilter}) as "hasConversation"
    `)) as Array<Record<string, unknown>>;
    const row = rows[0] ?? {};
    return {
      hasModelProvider: Boolean(row.hasModelProvider),
      hasKnowledgeProfile: Boolean(row.hasKnowledgeProfile),
      hasKnowledgeBase: Boolean(row.hasKnowledgeBase),
      hasIndexedDocument: Boolean(row.hasIndexedDocument),
      hasPublishedAgent: Boolean(row.hasPublishedAgent),
      hasConversation: Boolean(row.hasConversation),
    };
  }),
});
