import { observabilityContract } from '@agentport/contract/observability';
import { repo } from '@agentport/db';
import { evaluateSloStatuses, type QueueSnapshot } from '@agentport/shared';
import type { Config } from '../../config.js';
import { requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { getQueues } from '../../queue/catalog.js';
import { jobCounts } from '../../queue/metrics.js';

const os = routerFor(observabilityContract);
const audit = domainAudit('observability');
let queueCache: { at: number; rows: QueueSnapshot[] } | undefined;

async function queueSnapshots(
  redisUrl: string,
  nodeEnv: Config['NODE_ENV'],
  log: RequestContext['log'],
) {
  if (queueCache && Date.now() - queueCache.at < 5000) return queueCache.rows;
  const rows = await Promise.all(
    getQueues(redisUrl, nodeEnv).map(async (q): Promise<QueueSnapshot> => {
      try {
        return { name: q.name, ...(await jobCounts(q)) };
      } catch (err) {
        log.warn({ err, queue: q.name }, 'observability queue snapshot failed');
        return {
          name: q.name,
          waiting: 0,
          active: 0,
          completed: 0,
          failed: 0,
          delayed: 0,
          oldestWaitingMs: null,
        };
      }
    }),
  );
  queueCache = { at: Date.now(), rows };
  return rows;
}

export const observabilityRouter = os.router({
  snapshot: os.snapshot.handler(
    async ({
      input: {
        query: { windowMinutes },
      },
      context: c,
    }) => {
      const now = new Date();
      const since = new Date(now.getTime() - windowMinutes * 60_000);
      const [
        runs,
        queues,
        providerRows,
        providerStats,
        slo,
        openViolations,
        pendingApprovals,
        recentOpsAlerts,
      ] = await Promise.all([
        repo.ops.runWindowStats(c.db, since),
        queueSnapshots(c.config.REDIS_URL, c.config.NODE_ENV, c.log),
        repo.platform.listModelProviders(c.db),
        repo.ops.providerWindowStats(c.db, since),
        repo.governance.getSloSettings(c.db),
        repo.security.countViolationCasesByStatus(c.db, 'open'),
        repo.security.countPolicyApprovalsByStatus(c.db, 'pending'),
        repo.notifications.countNotificationsByKindSince(c.db, 'ops_alert', since),
      ]);
      const statsById = new Map(providerStats.map((r) => [r.providerId, r]));
      const waits = queues.flatMap((r) => (r.oldestWaitingMs === null ? [] : [r.oldestWaitingMs]));
      let sloStatuses: ReturnType<typeof evaluateSloStatuses> = [];
      if (slo.enabled) {
        const sloSince = new Date(now.getTime() - slo.windowMinutes * 60_000);
        const [sRuns, sStats] =
          slo.windowMinutes === windowMinutes
            ? [runs, providerStats]
            : await Promise.all([
                repo.ops.runWindowStats(c.db, sloSince),
                repo.ops.providerWindowStats(c.db, sloSince),
              ]);
        sloStatuses = evaluateSloStatuses({
          settings: slo,
          finishedRuns: sRuns.finished,
          successRate: sRuns.finished > 0 ? sRuns.succeeded / sRuns.finished : 0,
          p95LatencyMs: sRuns.p95LatencyMs,
          latencySamples: sRuns.latencySamples,
          queueOldestWaitMs: waits.length === 0 ? null : Math.max(...waits),
          queueSamples: waits.length,
          providerRequests: sStats.reduce((n, r) => n + r.requests, 0),
          providerErrors: sStats.reduce((n, r) => n + r.errors, 0),
        });
      }
      return {
        window: { minutes: windowMinutes, since: since.toISOString() },
        sloWindowMinutes: slo.windowMinutes,
        sloEnabled: slo.enabled,
        generatedAt: now.toISOString(),
        runs: {
          ...runs,
          successRate: runs.finished > 0 ? runs.succeeded / runs.finished : 0,
          errorRate: runs.finished > 0 ? (runs.failed + runs.timeout) / runs.finished : 0,
        },
        queues,
        providers: providerRows.map((r) => {
          const s = statsById.get(r.id);
          const requests = s?.requests ?? 0;
          const errors = s?.errors ?? 0;
          return {
            providerId: r.id,
            name: r.name,
            enabled: r.enabled,
            priority: r.priority,
            requests,
            errors,
            errorRate: requests > 0 ? errors / requests : 0,
            costUsd: s?.costUsd ?? 0,
            lastError: r.lastError,
            lastErrorAt: r.lastErrorAt?.toISOString() ?? null,
          };
        }),
        slo: sloStatuses,
        alerts: { openViolations, pendingApprovals, recentOpsAlerts },
      };
    },
  ),
  slo: {
    get: os.slo.get.handler(({ context: c }) => repo.governance.getSloSettings(c.db)),
    update: os.slo.update.handler(async ({ input: { body }, context: c }) => {
      const row = await repo.governance.updateSloSettings(c.db, body, requireUser(c).businessId);
      await audit(c, 'slo.updated', 'platform', body);
      return row;
    }),
  },
});
