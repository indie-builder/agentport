import { opsContract } from '@agentport/contract/ops';
import { fail } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import { RETENTION_DEFAULTS, utcWindowStart } from '@agentport/shared';
import { implement } from '@orpc/server';
import { eq } from 'drizzle-orm';
import { authorizeObject, requireUser } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { serializeDates } from '../../http/route-helpers.js';
import { toIso } from '../../lib/iso.js';
import {
  createSchedule,
  listScheduleRuns,
  listSchedules,
  removeSchedule,
  retryScheduleRun,
  updateSchedule,
} from './schedules.js';

const os = implement(opsContract).$context<RequestContext>();
const opsRepo = repo.ops;
const AGENT_NOT_FOUND = '智能体不存在';

export const opsRouter = os.router({
  attention: os.attention.handler(async ({ context }) => {
    const [approvals, failed] = await Promise.all([
      opsRepo.listPendingApprovals(context.db),
      opsRepo.listRecentFailedRuns(context.db, 20),
    ]);
    const approvalItems = approvals.map((a) => ({
      ...serializeDates(a),
      kind: 'approval' as const,
      createdAt: toIso(a.createdAt) ?? '',
    }));
    const failedItems = failed.map((f) => ({
      ...serializeDates(f),
      kind: 'failed_run' as const,
    }));
    return {
      approvals: approvalItems,
      failedRuns: failedItems,
      total: approvalItems.length + failedItems.length,
    };
  }),

  retention: os.retention.handler(async ({ context }) => {
    const row = await opsRepo.getRetentionSettings(context.db);
    return row ? serializeDates(row) : { ...RETENTION_DEFAULTS, updatedAt: null, updatedBy: null };
  }),

  updateRetention: os.updateRetention.handler(async ({ input, context }) => {
    const principal = requireUser(context);
    const row = await opsRepo.upsertRetentionSettings(context.db, input.body, principal.businessId);
    await repo.audit.writeAudit(context.db, context.log, {
      actor: actorOf(context),
      action: 'ops.retention.updated',
      target: 'retention',
      input: input.body,
      status: 'ok',
      requestId: context.requestId,
    });
    return serializeDates(row);
  }),

  schedules: {
    list: os.schedules.list.handler(({ input, context }) => listSchedules(context, input.query)),
    create: os.schedules.create.handler(({ input, context }) =>
      createSchedule(context, input.body),
    ),
    update: os.schedules.update.handler(({ input, context }) =>
      updateSchedule(context, input.params.id, input.body),
    ),
    runs: os.schedules.runs.handler(({ input, context }) =>
      listScheduleRuns(context, input.params.id, input.query.limit),
    ),
    retry: os.schedules.retry.handler(({ input, context }) =>
      retryScheduleRun(context, input.params.id, input.params.runId),
    ),
    remove: os.schedules.remove.handler(({ input, context }) =>
      removeSchedule(context, input.params.id),
    ),
  },

  agentStats: os.agentStats.handler(async ({ input, context }) => {
    const [agent] = await context.db
      .select({ id: schema.agents.id })
      .from(schema.agents)
      .where(eq(schema.agents.id, input.params.id))
      .limit(1);
    if (!agent) fail('NOT_FOUND', AGENT_NOT_FOUND);
    await authorizeObject(context, 'agents.read', { agentId: agent.id }, AGENT_NOT_FOUND);
    const since = utcWindowStart(input.query.days);
    const { agg, daily } = await opsRepo.agentStats(context.db, input.params.id, since);
    return {
      agentId: input.params.id,
      runCount: agg.runCount,
      running: agg.running,
      failed: agg.failed,
      succeeded: agg.succeeded,
      totalCost: agg.totalCost,
      totalTokens: agg.totalTokens,
      errorRate: agg.runCount > 0 ? agg.failed / agg.runCount : 0,
      latencyP50: agg.latencyP50 === null ? null : Math.round(Number(agg.latencyP50)),
      latencyP99: agg.latencyP99 === null ? null : Math.round(Number(agg.latencyP99)),
      lastRunStartTime: toIso(agg.lastRunStartTime),
      daily: daily.map((d) => ({ day: d.day, runs: d.runs, cost: d.cost })),
    };
  }),
});
